/**
 * The in-memory source: one complete set of derived link facts, held as one list grouped by source
 * document, with a lazy index by target. A host builds one per read of its bundle.
 */
import { compareCodePoints } from "../code-point-order.js";
import type { RelationshipSource } from "../relationships.js";
import type { Link } from "../types.js";
import type { EdgeFacetV1, EdgeHeadV1, EdgeSelectionV1, EdgeSource } from "./source.js";

function matches(value: string, facet: EdgeFacetV1 | undefined): boolean {
  return facet === undefined || facet.ids.includes(value) || facet.prefixes.some((prefix) => value.startsWith(prefix));
}

/** Positions in ascending order, each once. */
function ascending(positions: Iterable<number>): number[] {
  return [...new Set(positions)].sort((a, b) => a - b);
}

/**
 * Builds the source over `sources`, already resolved for their edition (Core's
 * `resolveRelationshipSources`): every source is a node, and its links are the rows it answers.
 */
export function memoryEdgeSource(sources: readonly RelationshipSource[]): EdgeSource {
  const ordered = [...sources].sort((a, b) => compareCodePoints(a.id, b.id));
  const rows: Link[] = [];
  const bySource = new Map<string, readonly [number, number]>();
  const heads = new Map<string, EdgeHeadV1>();
  for (const { id, title, type, links } of ordered) {
    bySource.set(id, [rows.length, rows.length + links.length]);
    rows.push(...links);
    heads.set(id, Object.freeze({ id, title, type: type ?? null }));
  }
  let byTarget: Map<string, number[]> | undefined;
  const targets = () => {
    if (byTarget) return byTarget;
    byTarget = new Map();
    for (const [position, { to }] of rows.entries()) {
      const list = byTarget.get(to);
      if (list) list.push(position);
      else byTarget.set(to, [position]);
    }
    return byTarget;
  };
  const range = ([start, end]: readonly [number, number]) => Array.from({ length: end - start }, (_, i) => start + i);
  /** The rows a facet can match, seeking by source or target id; a prefix scans. */
  const seek = (facet: EdgeFacetV1, by: "from" | "to"): number[] => {
    const found: number[] = [];
    for (const id of facet.ids) {
      if (by === "from") found.push(...(bySource.has(id) ? range(bySource.get(id)!) : []));
      else found.push(...(targets().get(id) ?? []));
    }
    if (facet.prefixes.length > 0)
      for (const [position, row] of rows.entries())
        if (facet.prefixes.some((prefix) => row[by].startsWith(prefix))) found.push(position);
    return ascending(found);
  };

  return Object.freeze({
    async edges(selection: EdgeSelectionV1, limit = Infinity) {
      if (!(limit === Infinity || (Number.isSafeInteger(limit) && limit >= 0)))
        throw new TypeError("An edge read's limit must be a non-negative integer");
      const candidates = selection.from ? seek(selection.from, "from") : selection.to ? seek(selection.to, "to") : undefined;
      const edges: Link[] = [];
      let more = false;
      for (const position of candidates ?? rows.keys()) {
        const row = rows[position]!;
        if (!matches(row.from, selection.from) || !matches(row.to, selection.to)) continue;
        if (selection.text !== undefined && row.text !== selection.text) continue;
        if (edges.length === limit) {
          more = true;
          break;
        }
        edges.push(row);
      }
      return { status: "ready" as const, edges, more };
    },
    async heads(ids: readonly string[]) {
      const found = new Map<string, EdgeHeadV1>();
      for (const id of ids) {
        const head = heads.get(id);
        if (head) found.set(id, head);
      }
      return { status: "ready" as const, heads: found };
    },
  });
}
