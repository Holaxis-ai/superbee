/**
 * A bounded head query over any store, for `documents.query.v1`. Core decodes, filters and owns the
 * missing-file rules; this reads only enough documents to satisfy the limit.
 *
 * A store with a native head projection (`queryHeads`) keeps it. Any other store is read in
 * code-unit id order, in growing batches under the cancellation and deadline checks, until the
 * limit is met. The first batch is exactly what the limit needs, so a page of matching documents
 * reads nothing past itself: this is a query, not a health scan.
 *
 * `order: "id"` (the default) answers the first `limit` matching ids; with `after`, only ids greater
 * than `after` in code-unit order, which every host computes identically, so a walk that starts at
 * `after: ""` and passes each page's last id pages through the rows without gaps or repeats.
 *
 * `order: "newest"` orders every matching head before the limit applies, so a store without a
 * native projection decodes every listed document.
 *
 * Given `onSkip`, a document whose frontmatter does not parse is reported there and left out, so one
 * bad file never fails the query; any other read failure still fails it.
 *
 * `section` keeps only the documents Core puts in that section (`sectionOf`), before the limit.
 *
 * `select` narrows the heads that pass the filter, before the limit, as Core's selection options
 * do. The internal limit "all" visits every match in growing batches, for counts and local reads.
 */
import { headQueryStore, queryHeads, readBundleOkfVersion } from "@superbee/core/engine";
import { compareCodeUnits } from "@superbee/core/code-unit-order";
import { sortByMeaningfulChange } from "@superbee/core/query-order";
import { MalformedDocumentError, type HeadResult, type QueryFilter, type StorageBackend } from "@superbee/core/storage";
import { sectionOf, type BundleSection } from "@superbee/core/system-documents";
import { QUERY_MAX_DOCUMENTS, type QueryOrder } from "./documents-query-contract.js";

/** A complete, caller-scoped Core queryHeads result in canonical id order. */
export interface HeadInventory {
  readonly heads: readonly HeadResult[];
  readonly skipped: readonly { id: string; reason: string }[];
}

/** Keyset paging, a selection and a count (all optional). */
export interface QueryPaging {
  readonly inventory?: HeadInventory;
  /** An internal listing can reuse a single complete projection with no cursor to skip. */
  readonly wholeProjection?: boolean;
  /** Only rows whose id sorts after this string, in code-unit order ("" starts a walk). Id order only. */
  readonly after?: string;
  /** Keeps the heads, of those that pass the filter, that the query selects. */
  readonly select?: (heads: HeadResult[], store: StorageBackend) => HeadResult[] | Promise<HeadResult[]>;
}

const sortById = (a: HeadResult, b: HeadResult) => compareCodeUnits(a.id, b.id);
/** The first batch of a walk for every match, and the most one batch reads (and holds) at once. */
const FIRST_BATCH = 32;
const MAX_BATCH = 512;

export async function queryLimitedHeads(
  store: StorageBackend,
  filter: QueryFilter & { readonly section?: BundleSection },
  limit: number | "all",
  checkActive: () => void,
  order: QueryOrder = "id",
  onSkip?: (skip: { id: string; reason: string }) => void,
  paging: QueryPaging = {},
): Promise<HeadResult[]> {
  const after = paging.after;
  if (after !== undefined && order !== "id") throw new Error("after pages in id order only");
  const afterCursor = (id: string) => after === undefined || compareCodeUnits(id, after) > 0;
  const options = onSkip ? { onSkip } : {};
  if (limit !== "all" && (!Number.isSafeInteger(limit) || limit < 1 || limit > QUERY_MAX_DOCUMENTS)) throw new Error("Invalid query limit");
  checkActive();
  const inSection = (head: HeadResult) => filter.section === undefined || sectionOf(head) === filter.section;
  const backend = headQueryStore(store);
  const select = (heads: HeadResult[]) => paging.select?.(heads, backend) ?? heads;
  const ordered = async (heads: HeadResult[]) => {
    if (limit === "all") return after === undefined ? heads : heads.filter((head) => afterCursor(head.id));
    if (order !== "newest" || heads.length === 0) {
      if (after === undefined) return heads.slice(0, limit);
      return heads
        .filter((head) => afterCursor(head.id))
        .sort(sortById)
        .slice(0, limit);
    }
    // The clock parses under the bundle's declared edition. An unreadable root means no edition,
    // so `newest` does not fail where an `id` query succeeds.
    const okfVersion = await readBundleOkfVersion(backend).catch(() => undefined);
    checkActive();
    return sortByMeaningfulChange(heads, okfVersion).slice(0, limit);
  };
  // The local watcher already has the unfiltered id walk. Seek directly to the next page,
  // keeping the same transport checks (including filling a page past unlistable heads).
  if (paging.inventory && after !== undefined) {
    const { heads, skipped } = paging.inventory;
    if (limit === "all") {
      for (const skip of skipped) if (afterCursor(skip.id)) onSkip?.(skip);
      return select(heads.filter(head => afterCursor(head.id)));
    }
    let lo = 0, hi = heads.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (afterCursor(heads[mid]!.id)) hi = mid;
      else lo = mid + 1;
    }
    const result: HeadResult[] = [];
    while (lo < heads.length && result.length < limit) {
      checkActive();
      const batch = heads.slice(lo, lo + limit - result.length);
      result.push(...await select(batch));
      lo += batch.length;
    }
    for (const skip of skipped) {
      if (afterCursor(skip.id) && (result.length < limit || skip.id < result[result.length - 1]!.id)) onSkip?.(skip);
    }
    return result;
  }
  // A page bounds candidates, never matches. Both storage paths refill after Core filtering,
  // section checks and selection. A native adapter can ignore the hint and answer once.
  const wanted = order === "newest" || limit === "all" ? Infinity : limit;
  async function collect(read: (size: number) => Promise<{ heads: HeadResult[]; more: boolean }>) {
    const selected: HeadResult[] = [];
    let size = 0;
    let matched = 0;
    while (selected.length < wanted) {
      checkActive();
      const needed = wanted - selected.length;
      // Grow sparse walks, but read exactly one page when every candidate matches.
      if (wanted === Infinity) size = size === 0 ? FIRST_BATCH : Math.min(MAX_BATCH, size * 2);
      else if (size === 0) size = Math.min(MAX_BATCH, needed);
      else if (matched === 0) size = Math.min(MAX_BATCH, size * 2);
      else size = Math.min(MAX_BATCH, Math.max(needed, Math.ceil((needed * size) / matched)));
      const { heads, more } = await read(size);
      checkActive();
      const kept = await select(heads.filter(inSection));
      matched = kept.length;
      for (const head of kept) selected.push(head);
      if (!more) break;
    }
    return ordered(selected);
  }
  // A folder's projection and its scan walk the same listing, once per query.
  let ids: string[] | undefined;
  let offset = 0;
  async function candidates(size: number, more: (id: string) => void) {
    ids ??= (await backend.list(filter.prefix)).filter(afterCursor).sort(compareCodeUnits);
    checkActive();
    const batch = ids.slice(offset, offset + size);
    offset += batch.length;
    if (offset < ids.length) more(batch.at(-1)!);
    return batch;
  }
  if (backend.queryHeads) {
    let cursor = after;
    try {
      return await collect(async (size) => {
        let more = false;
        const start = cursor;
        if (paging.wholeProjection && !start) return { heads: await queryHeads(backend, filter, options), more };
        const onMore = (id: string) => {
          if (more || id <= (start ?? "")) throw new Error("Native query cursor did not advance");
          cursor = id;
          more = true;
        };
        const heads = await queryHeads(backend, filter, {
          ...options,
          ...(start === undefined || wanted === Infinity ? {} : { page: { after: start, limit: size, onMore } }),
          candidates: () => candidates(size, onMore),
        });
        // An adapter may need the complete projection partway through a walk.
        return { heads: start === undefined ? heads : heads.filter(({ id }) => id > start), more };
      });
    } catch (error) {
      // Older stores may reject a malformed projection instead of naming the skipped document.
      if (!onSkip || malformedDetail(error) === null) throw error;
      checkActive();
    }
  }
  offset = 0;
  return collect(async (size) => {
    let more = false;
    const batch = await candidates(size, () => { more = true; });
    const heads = batch.length ? await queryHeads(checkedScanStore(backend, batch), filter, options) : [];
    return { heads, more };
  });
}

/** Check batch identity and normalize foreign parser errors on both local inventories and head scans. */
export function checkedScanStore(backend: StorageBackend, batch?: string[]): StorageBackend {
  // Keep prototype methods and their original receiver (private-field stores and proxies). Only
  // Core's candidate list is bounded; its parser, predicate, sorting and missing-file rules stay.
  return new Proxy(backend, {
    get(target, property) {
      if (property === "list" && batch) return async () => batch;
      if (property === "queryHeads") return undefined;
      if (property === "readMany")
        return async (requested: string[]) => {
          const results = await target.readMany(requested).catch((error: unknown) => {
            throw asMalformed(error, undefined);
          });
          if (
            results.length !== requested.length ||
            results.some((result, index) => result.doc.id !== requested[index])
          )
            throw new Error("Document query identity mismatch");
          return results;
        };
      if (property === "read")
        return async (id: string) => {
          const result = await target.read(id).catch((error: unknown) => {
            throw asMalformed(error, id);
          });
          if (result.doc.id !== id) throw new Error("Document query identity mismatch");
          return result;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The parser detail of an unparsable-document failure, or null. Matched by name (a store package
 * may carry its own copy of Core's error class) and through a wrapper's `cause`. */
function malformedDetail(error: unknown): string | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 3; depth++) {
    if (current.name === "MalformedDocumentError") {
      const detail = (current as { detail?: unknown }).detail;
      return typeof detail === "string" ? detail : current.message;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** Core's own error for an unparsable document, so Core's scan sets that document aside. */
function asMalformed(error: unknown, id: string | undefined): unknown {
  const detail = malformedDetail(error);
  if (detail === null || error instanceof MalformedDocumentError) return error;
  return new MalformedDocumentError(id, new Error(detail));
}
