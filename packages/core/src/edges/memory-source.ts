/**
 * The in-memory source: one complete set of derived link facts, held as one list grouped by source
 * document, with a lazy index by target. A host builds one per read of its bundle.
 */
import { compareCodePoints } from "../code-point-order.js";
import type { RelationshipSource } from "../relationships.js";
import type { Link } from "../types.js";
import type { edgeScope } from "./find.js";
import { assertEdgeReadBounds } from "./read-bounds.js";
import type { EdgeFacetV1, EdgeHeadV1, EdgePositionV1, EdgeSelectionV1, EdgeSource, EdgeStepV1 } from "./source.js";
import { assertWalkBounds } from "./walk.js";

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
  return scopedMemoryEdgeSource(sources, undefined);
}

/** Scoped reads keep the original written positions, including gaps for unresolved links,
 * so an index cursor still works when the disk becomes unavailable between pages. */
export function scopedMemoryEdgeSource(sources: readonly RelationshipSource[], scope: ReturnType<typeof edgeScope>): EdgeSource {
  const conceptsOnly = scope && sources.some(source => source.concept === true);
  const ordered = (scope ? sources.filter(source => source.concept !== false) : [...sources]).sort((a, b) => compareCodePoints(a.id, b.id));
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
  /** The first row past `after`: a source's own range from `after.ordinal + 1`, else the first row
   * of the first source sorting after `after.from`. */
  const firstAfter = ({ from, ordinal }: EdgePositionV1): number => {
    const own = bySource.get(from);
    if (own) return Math.min(own[0] + ordinal + 1, own[1]);
    let low = 0;
    let high = ordered.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compareCodePoints(ordered[middle]!.id, from) <= 0) low = middle + 1;
      else high = middle;
    }
    return low === ordered.length ? rows.length : bySource.get(ordered[low]!.id)![0];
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
    async edges(selection: EdgeSelectionV1, limit = Infinity, after?: EdgePositionV1) {
      assertEdgeReadBounds(limit, after);
      if (scope && !scope.covers(selection)) return { status: "pending" as const };
      const candidates = selection.from ? seek(selection.from, "from") : selection.to ? seek(selection.to, "to") : undefined;
      // Rows are held in the interface's order, so the rows past `after` are those from `first` on.
      const first = after === undefined ? 0 : firstAfter(after);
      const edges: Link[] = [];
      let last: number | undefined;
      let more = false;
      for (const position of candidates ?? rows.keys()) {
        if (position < first) continue;
        const row = rows[position]!;
        if (conceptsOnly && !heads.has(row.to)) continue;
        if (!matches(row.from, selection.from) || !matches(row.to, selection.to)) continue;
        if (selection.text !== undefined && row.text !== selection.text) continue;
        if (edges.length === limit) {
          more = true;
          break;
        }
        edges.push(row);
        last = position;
      }
      if (!more || last === undefined) return { status: "ready" as const, edges, more };
      const from = rows[last]!.from;
      return { status: "ready" as const, edges, more, next: { from, ordinal: last - bySource.get(from)![0] } };
    },
    async heads(ids: readonly string[]) {
      if (scope && !ids.every(scope.includes)) return { status: "pending" as const };
      const found = new Map<string, EdgeHeadV1>();
      for (const id of ids) {
        const head = heads.get(id);
        if (head) found.set(id, head);
      }
      return { status: "ready" as const, heads: found };
    },
    async walk(start: readonly string[], hops: number, limit: number) {
      assertWalkBounds(start, hops, limit);
      if (scope) return { status: "pending" as const };
      const reached = new Set<string>();
      let frontier: string[] = [];
      for (const id of start)
        if (heads.has(id) && !reached.has(id)) {
          reached.add(id);
          frontier.push(id);
        }
      const steps: EdgeStepV1[] = [];
      let more = false;
      for (let hop = 1; hop <= hops && frontier.length > 0 && !more; hop++) {
        // Each new node's least candidate: [rank, direction (0 outgoing), written position, row].
        const best = new Map<string, readonly [number, 0 | 1, number, Link]>();
        const consider = (id: string, candidate: readonly [number, 0 | 1, number, Link]) => {
          if (reached.has(id) || !heads.has(id)) return;
          const held = best.get(id);
          if (held === undefined || (candidate[0] - held[0] || candidate[1] - held[1] || candidate[2] - held[2]) < 0)
            best.set(id, candidate);
        };
        for (const [rank, id] of frontier.entries()) {
          const own = bySource.get(id);
          if (own) for (const position of range(own)) consider(rows[position]!.to, [rank, 0, position - own[0], rows[position]!]);
          for (const position of targets().get(id) ?? []) {
            const row = rows[position]!;
            consider(row.from, [rank, 1, position - bySource.get(row.from)![0], row]);
          }
        }
        const level = [...best].sort(
          ([a, x], [b, y]) => x[0] - y[0] || x[1] - y[1] || compareCodePoints(a, b),
        );
        const room = limit - steps.length;
        if (level.length > room) {
          more = true;
          level.length = room;
        }
        frontier = [];
        for (const [id, [, direction, , { from, to, text, href }]] of level) {
          const head = heads.get(id)!;
          const link = { from, to, text, href };
          steps.push(Object.freeze({ id, title: head.title, type: head.type, hop, direction: direction === 0 ? "outgoing" : "incoming", link }));
          reached.add(id);
          frontier.push(id);
        }
      }
      return { status: "ready" as const, steps, more };
    },
  });
}
