/** `documents.query.v1`: document heads matching exact filters, over the store. */
import { assertReadableConceptId } from "@superbee/core/engine";
import type { StorageBackend } from "@superbee/core/storage";
import { ResultTooLargeError, canonicalJsonByteLength } from "./canonical-json.js";
import {
  QUERY_MAX_SKIPPED,
  QUERY_SKIPPED_REASON_CHARS,
  documentQueryFilterSchema,
  documentsQueryContract,
  type DocumentQueryFilter,
} from "./documents-query-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { queryLimitedHeads } from "./query-heads.js";
import { checkActive } from "./run.js";

/** The most frontmatter one head may carry, in UTF-8 bytes of canonical JSON. */
export const QUERY_MAX_FRONTMATTER_BYTES = 16 * 1024;

/** The `result_too_large` failure for the first head in row order whose frontmatter the answer
 * cannot carry: over {@link QUERY_MAX_FRONTMATTER_BYTES} (`unencodable` false), or holding what
 * canonical JSON does not encode, such as a non-finite number or nesting past its depth
 * (`unencodable` true). It keeps the unparsable documents the query had named by then. A door in
 * the same process may name them; the answer never does. */
export class QueryHeadTooLargeError extends ResultTooLargeError {
  constructor(
    readonly documentId: string,
    readonly skipped: readonly { readonly id: string; readonly reason: string }[] = [],
    readonly unencodable = false,
  ) {
    super();
    this.name = "QueryHeadTooLargeError";
  }
}

export interface QueryPorts {
  readonly store: StorageBackend;
  /** The bundle's declared OKF edition, when the door has already read it (`null`: it declares
   * none). Absent, `order: "newest"` reads the root `index.md` through the store. */
  readonly okfVersion?: string | null;
}

/** The storage filter in a parsed query input. */
function filterOf(input: Readonly<Record<string, unknown>>): DocumentQueryFilter {
  return Object.fromEntries(
    Object.entries(input).filter(([field]) => Object.hasOwn(documentQueryFilterSchema.shape, field)),
  ) as DocumentQueryFilter;
}

export const documentsQuery = defineOperation(
  documentsQueryContract,
  async ({ store, okfVersion }: QueryPorts, input, context) => {
    // Keyset paging is defined in id order only.
    if (input.after !== undefined && input.order === "newest") throw new OperationRefusal("invalid_input");
    const skipped = new Map<string, string>();
    const selected = await queryLimitedHeads(
      store,
      filterOf(input),
      input.limit,
      () => checkActive(context),
      input.order ?? "id",
      ({ id, reason }) => {
        if (!skipped.has(id)) skipped.set(id, reason.slice(0, QUERY_SKIPPED_REASON_CHARS));
      },
      {
        ...(input.after === undefined ? {} : { after: input.after }),
        ...(okfVersion === undefined ? {} : { okfVersion }),
      },
    );
    checkActive(context);
    // One malformed document is named, never a failed query for the whole bundle.
    const named = [...skipped]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, QUERY_MAX_SKIPPED)
      .map(([id, reason]) => ({ id, reason }));
    for (const head of selected) {
      try {
        assertReadableConceptId(head.id);
      } catch (error) {
        // This id came from the store, so a reserved name is the store's failure, not the caller's.
        throw new Error("Stored head has an unreadable document ID", { cause: error });
      }
      let bytes: number;
      try {
        bytes = canonicalJsonByteLength(head.frontmatter);
      } catch (error) {
        if (error instanceof ResultTooLargeError) throw new QueryHeadTooLargeError(head.id, named, true);
        throw error;
      }
      if (bytes > QUERY_MAX_FRONTMATTER_BYTES) throw new QueryHeadTooLargeError(head.id, named);
    }
    return {
      documents: selected,
      ...(named.length > 0 ? { skipped: named } : {}),
    };
  },
);
