/**
 * A View's `query` read from `documents.query.v1`, a page at a time: the one paging rule every View
 * host shares (the local View bridge in `view-runtime` and this package's operation-mapped host), so
 * one View gets the same rows, `count` and `more` on each.
 *
 * The operation answers at most 100 rows a call and pages only in id order (`after`). A View may ask
 * for up to 500. In id order the walk reads pages of at most 100, each starting after the last id of
 * the one before, until a page comes back short or `limit` rows are in. `order: "newest"` is one page,
 * because the operation refuses `after` with `newest`.
 *
 * The pages are separate reads, not one snapshot: a document written between pages is answered at
 * whichever version its page read, or missed when its id sorts before a page already read, and never
 * answered twice. `count` is the rows when the walk ended short (it holds every match); when the walk
 * filled what it asked for, one more read counts the rest (past the last id in id order, everything
 * for `newest`), and `count` never reads below the rows answered.
 *
 * A failing read fails the whole query: the error `read` throws is thrown here, and no partial rows
 * are returned. So does a page whose last id does not sort after the one before (an operation
 * that ignored `after`), rather than reading it again forever.
 */
import { compareCodeUnits } from "@superbee/core/code-unit-order";

/** The most rows a View's `query` answers (`limits.query`), and the default when `limit` is 0. */
export const VIEW_QUERY_MAX_ROWS = 500;
/** `documents.query.v1`'s own row ceiling per call, and so the size of one page and of a `newest`
 * reply. */
export const QUERY_PAGE_ROWS = 100;

/** A document the operation left out, with its reason. */
export interface QuerySkipped {
  id: string;
  reason: string;
}
/** What one `documents.query.v1` call answers, as the walk reads it. */
export interface QueryPage<Row extends { id: string }> {
  documents: readonly Row[];
  skipped?: readonly QuerySkipped[];
  count?: number;
}
/** Runs `documents.query.v1` once with `input` and answers its data, or throws. */
export type QueryPageReader<Row extends { id: string }> = (input: Record<string, unknown>) => Promise<QueryPage<Row>>;

/**
 * Up to `limit` rows (1 to {@link VIEW_QUERY_MAX_ROWS}) matching `selection`: the operation's input
 * without `limit`, `after` or `count` (`type`, `prefix`, `fieldsAnyOf`, `open`, `order`). `skipped`
 * holds each document the reads left out once, in id order. `more` is `count > rows.length`.
 */
export async function readQueryPages<Row extends { id: string }>(
  read: QueryPageReader<Row>,
  selection: Record<string, unknown>,
  limit: number,
): Promise<{ rows: Row[]; count: number; skipped: QuerySkipped[] }> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > VIEW_QUERY_MAX_ROWS)
    throw new RangeError(`limit must be 1 to ${VIEW_QUERY_MAX_ROWS}`);
  const newest = selection.order === "newest";
  const rows = new Map<string, Row>();
  const skipped = new Map<string, string>();
  const note = (page: QueryPage<Row>) => {
    for (const { id, reason } of page.skipped ?? []) if (!skipped.has(id)) skipped.set(id, reason);
  };
  let after = "";
  let filled: boolean;
  for (;;) {
    const want = Math.min(QUERY_PAGE_ROWS, limit - rows.size);
    const page = await read({ ...selection, limit: want, ...(newest ? {} : { after }) });
    note(page);
    // Each page starts after the last id of the one before, so an id is answered once.
    for (const row of page.documents) if (!rows.has(row.id)) rows.set(row.id, row);
    const last = page.documents.at(-1);
    filled = page.documents.length >= want;
    if (!filled || newest || last === undefined || rows.size >= limit) break;
    // A page that does not move past `after` would be read again forever; fail the query instead.
    if (compareCodeUnits(last.id, after) <= 0) throw new Error("documents.query.v1 answered a page that did not advance");
    after = last.id;
  }
  const answered = [...rows.values()];
  let count = answered.length;
  if (filled) {
    const last = answered.at(-1);
    const rest = newest || last === undefined ? {} : { after: last.id };
    const total = await read({ ...selection, ...rest, count: true });
    note(total);
    const counted = total.count ?? 0;
    count = "after" in rest ? answered.length + counted : Math.max(counted, answered.length);
  }
  return {
    rows: answered,
    count,
    skipped: [...skipped]
      .map(([id, reason]) => ({ id, reason }))
      .sort((a, b) => compareCodeUnits(a.id, b.id)),
  };
}
