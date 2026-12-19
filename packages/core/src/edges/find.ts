/** Edge reads written once over any {@link EdgeSource}. */
import { compareCodePoints } from "../code-point-order.js";
import { assertSafeConceptId } from "../paths.js";
import type { EdgeFilter, Link } from "../types.js";
import type { EdgeFacetV1, EdgeReadV1, EdgeSelectionV1, EdgeSource } from "./source.js";

function facetOf(value: string | string[] | undefined): EdgeFacetV1 | undefined {
  if (value === undefined) return undefined;
  const ids: string[] = [];
  const prefixes: string[] = [];
  for (const selector of new Set(Array.isArray(value) ? value : [value])) {
    if (selector.endsWith("/")) {
      assertSafeConceptId(selector.slice(0, -1));
      prefixes.push(selector);
    } else {
      assertSafeConceptId(selector);
      ids.push(selector);
    }
  }
  return { ids, prefixes };
}

/** `filter` as a source matches it, each selector once. Each must be a canonical id, or one
 * followed by `/`; Core's `InvalidInputError` otherwise. */
export function edgeSelection(filter: EdgeFilter): EdgeSelectionV1 {
  const from = facetOf(filter.from);
  const to = facetOf(filter.to);
  return { ...(from ? { from } : {}), ...(to ? { to } : {}), ...(filter.text === undefined ? {} : { text: filter.text }) };
}

/** Capture before I/O. Without a target selector, follow one hop of authored links.
 * Discovered targets supply heads only. They never widen the source selection. */
export function edgeScope(selection?: EdgeSelectionV1) {
  if (!selection?.from) return undefined;
  const ids = new Set([...selection.from.ids, ...(selection.to?.ids ?? [])]);
  const prefixes = [...selection.from.prefixes, ...(selection.to?.prefixes ?? [])];
  const outgoing = selection.to ? undefined : { from: { ids: [...ids], prefixes }, text: selection.text };
  const underPrefix = (id: string) => prefixes.some(prefix => id.startsWith(prefix));
  const includes = (id: string) => ids.has(id) || underPrefix(id);
  const covers = (facet?: EdgeFacetV1) => !!facet && facet.ids.every(includes) && facet.prefixes.every(underPrefix);
  return {
    includes,
    outgoing,
    covers: ({ from, to, text }: EdgeSelectionV1) =>
      covers(from) && (outgoing ? outgoing.text === undefined || text === outgoing.text : covers(to)),
  };
}

/** Plan once per inventory, including on retry. A full pass already covers every
 * possible head. Otherwise the reader can add target heads after reading the sources. */
export function edgeInventory(scope: ReturnType<typeof edgeScope>, all: string[]) {
  const ids = scope ? all.filter(scope.includes) : all;
  if (!scope || (scope.outgoing && ids.length === all.length)) return { ids: all };
  return { ids, includes: scope.includes, outgoing: scope.outgoing };
}

const byFromToText = (a: Pick<Link, "from" | "to" | "text">, b: Pick<Link, "from" | "to" | "text">) =>
  compareCodePoints(a.from, b.from) || compareCodePoints(a.to, b.to) || compareCodePoints(a.text, b.text);

/** `edges` ordered by `from`, `to` and `text` in code points; equal rows keep their order. A copy. */
export function sortEdges<T extends Pick<Link, "from" | "to" | "text">>(edges: readonly T[]): T[] {
  return [...edges].sort(byFromToText);
}

/**
 * The edges matching `selection`, ordered by `from`, `to` and `text` in code points (UTF-8 byte
 * order, an index's order); equal rows keep their written order. More than `limit` rows answer
 * `more` with no rows, never a cut list.
 */
export async function findEdges(source: EdgeSource, selection: EdgeSelectionV1, limit?: number): Promise<EdgeReadV1> {
  const read = await source.edges(selection, limit);
  if (read.status !== "ready") return read;
  if (read.more) return { status: "ready", edges: [], more: true };
  return { status: "ready", edges: sortEdges(read.edges), more: false };
}
