/**
 * A bounded head query over any store, for `documents.query.v1`. Core decodes, filters and owns the
 * missing-file rules; this reads only enough documents to satisfy the limit.
 *
 * A store with a native head projection (`queryHeads`) keeps it. Any other store is read in
 * code-unit id order, 32 documents at a time, under the cancellation and deadline checks, until the
 * limit is met. Errors past a satisfied limit are not read: this is a query, not a health scan.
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
 * do. `every` answers every matching head (after `after`) unordered and ignores the limit, for a
 * count: it reads what `order: "newest"` reads, under the same store bounds.
 */
import { queryHeads, readBundleOkfVersion } from "@superbee/core/engine";
import { compareCodeUnits } from "@superbee/core/code-unit-order";
import { sortByMeaningfulChange } from "@superbee/core/query-order";
import { MalformedDocumentError, type HeadResult, type QueryFilter, type StorageBackend } from "@superbee/core/storage";
import { sectionOf, type BundleSection } from "@superbee/core/system-documents";
import { QUERY_MAX_DOCUMENTS, type QueryOrder } from "./documents-query-contract.js";

/** Keyset paging and the bundle's edition when the door already read it (both optional). */
export interface QueryPaging {
  /** Only rows whose id sorts after this string, in code-unit order ("" starts a walk). Id order only. */
  readonly after?: string;
  /** The bundle's declared OKF edition (`null`: it declares none). When present, `order: "newest"`
   * does not read and parse the root `index.md` again. */
  readonly okfVersion?: string | null;
  /** Keeps the heads, of those that pass the filter, that the query selects. */
  readonly select?: (heads: HeadResult[]) => HeadResult[];
  /** Every matching head, the limit ignored, in no promised order. */
  readonly every?: boolean;
}

const sortById = (a: HeadResult, b: HeadResult) => compareCodeUnits(a.id, b.id);

export async function queryLimitedHeads(
  backend: StorageBackend,
  filter: QueryFilter & { readonly section?: BundleSection },
  limit: number,
  checkActive: () => void,
  order: QueryOrder = "id",
  onSkip?: (skip: { id: string; reason: string }) => void,
  paging: QueryPaging = {},
): Promise<HeadResult[]> {
  const after = paging.after;
  if (after !== undefined && order !== "id") throw new Error("after pages in id order only");
  const afterCursor = (id: string) => after === undefined || compareCodeUnits(id, after) > 0;
  const options = onSkip ? { onSkip } : {};
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > QUERY_MAX_DOCUMENTS) throw new Error("Invalid query limit");
  checkActive();
  const inSection = (head: HeadResult) => filter.section === undefined || sectionOf(head) === filter.section;
  const select = paging.select ?? ((heads: HeadResult[]) => heads);
  const ordered = async (heads: HeadResult[]) => {
    if (paging.every) return after === undefined ? heads : heads.filter((head) => afterCursor(head.id));
    if (order !== "newest") {
      if (after === undefined) return heads.slice(0, limit);
      return heads
        .filter((head) => afterCursor(head.id))
        .sort(sortById)
        .slice(0, limit);
    }
    // The clock parses under the bundle's declared edition. An unreadable root means no edition,
    // so `newest` does not fail where an `id` query succeeds.
    const okfVersion =
      paging.okfVersion !== undefined
        ? (paging.okfVersion ?? undefined)
        : await readBundleOkfVersion(backend).catch(() => undefined);
    checkActive();
    return sortByMeaningfulChange(heads, okfVersion).slice(0, limit);
  };
  if (backend.queryHeads) {
    try {
      const heads = await queryHeads(backend, filter, options);
      checkActive();
      return ordered(select(heads.filter(inSection)));
    } catch (error) {
      // A native head projection fails as a whole on one unparsable document. With a skip sink,
      // fall back to the bounded per-document scan, which names that document and reads the rest.
      if (!onSkip || malformedDetail(error) === null) throw error;
      checkActive();
    }
  }
  const listed = await backend.list(filter.prefix);
  const ids =
    after === undefined ? listed.slice().sort(compareCodeUnits) : listed.filter(afterCursor).sort(compareCodeUnits);
  checkActive();
  const wanted = order === "newest" || paging.every ? Infinity : limit;
  const selected: HeadResult[] = [];
  for (let offset = 0; offset < ids.length && selected.length < wanted; ) {
    checkActive();
    const batch = ids.slice(offset, offset + Math.min(32, wanted - selected.length));
    offset += batch.length;
    // Keep prototype methods and their original receiver (private-field stores and proxies). Only
    // Core's candidate list is bounded; its parser, predicate, sorting and missing-file rules stay.
    const slice = new Proxy(backend, {
      get(target, property) {
        if (property === "list") return async () => batch;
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
    const heads = await queryHeads(slice, filter, options);
    checkActive();
    selected.push(...select(heads.filter(inSection)));
  }
  return ordered(selected);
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
