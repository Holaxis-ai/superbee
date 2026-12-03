/**
 * A View's `edges` answered from `documents.edges.v1`: the one rule every View host shares (the
 * local View bridge in `view-runtime` and this package's operation-mapped host), so one View gets
 * the same rows in the same order on each.
 *
 * A View's `edges` answers every matching row or none. The operation answers at most
 * {@link VIEW_EDGES_MAX_ROWS} rows a page, in written order, and names a `next` when more match; a
 * page with a `next` is more rows than a View's `edges` answers, so the host refuses it with
 * `TOO_LARGE` rather than a cut list. The rows are ordered as the protocol promises: `from`, `to`,
 * `text` in code points, equal rows in written order.
 */
import { sortEdges } from "@superbee/core/edges";

/** The most rows a View's `edges` answers (`limits.edges`): one page of `documents.edges.v1`. */
export const VIEW_EDGES_MAX_ROWS = 1000;

/** What one `documents.edges.v1` call answers. */
export interface EdgesPage {
  edges: readonly { from: string; to: string; text: string }[];
  next?: string;
}

/** The View's `edges` reply for one page, or undefined when more rows match than one page holds
 * (the host answers `TOO_LARGE`). Each row is exactly `{ from, to, text }`. */
export function edgesReply(page: EdgesPage): { edges: { from: string; to: string; text: string }[]; count: number } | undefined {
  if (page.next !== undefined) return undefined;
  const edges = sortEdges(page.edges.map(({ from, to, text }) => ({ from, to, text })));
  return { edges, count: edges.length };
}
