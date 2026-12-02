/** `documents.query.v1`: document heads matching exact filters and Core's selection options, over
 * the store. */
import type { z } from "zod";
import { readBundleOkfVersion } from "@superbee/core/bundle-ops";
import { assertReadableConceptId } from "@superbee/core/engine";
import { PROGRESS_STATUS_FIELD, type KindConvention } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
import { applyQuerySelectionFilters, type QuerySelectionParams } from "@superbee/core/query-selection";
import type { HeadResult, StorageBackend } from "@superbee/core/storage";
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

type Selection = Pick<z.output<typeof documentsQueryContract.input>, "fieldsAnyOf" | "open">;

/**
 * The input's selection options as one step over a batch of heads, or undefined when it names
 * none. Core's `applyQuerySelectionFilters` decides every match; the Kinds, and the edition when
 * `progress_status` is named, are read through the store only when an option needs them.
 */
async function selectionOf(
  store: StorageBackend,
  okfVersion: string | null | undefined,
  { fieldsAnyOf = {}, open }: Selection,
): Promise<((heads: HeadResult[]) => HeadResult[]) | undefined> {
  // One Core call per field, in Core's grammar (`key=a,b`); the contract keeps commas out of the
  // values and `=` out of the names, so each reaches Core as given.
  const steps: QuerySelectionParams[] = Object.entries(fieldsAnyOf).map(([field, values]) => ({
    field: `${field}=${values.join(",")}`,
  }));
  if (open === true) steps.push({ open: true });
  if (steps.length === 0) return undefined;
  const logical = Object.hasOwn(fieldsAnyOf, PROGRESS_STATUS_FIELD);
  let kinds: KindConvention[] = [];
  let edition: string | undefined;
  if (open === true || logical) {
    const bundle = { root: "/bound-bundle", backend: store };
    kinds = [...(await loadKinds(bundle)).kinds.values()];
    // The logical field's storage name depends on the edition, so an unreadable root fails the
    // query rather than matching under a guessed one.
    if (logical) edition = okfVersion === undefined ? await readBundleOkfVersion(bundle) : (okfVersion ?? undefined);
  }
  return (heads) =>
    steps.reduce(
      (rows, step) => applyQuerySelectionFilters(rows, { ...step, ...(edition === undefined ? {} : { okfVersion: edition }) }, kinds).rows,
      heads,
    );
}

export const documentsQuery = defineOperation(
  documentsQueryContract,
  async ({ store, okfVersion }: QueryPorts, input, context) => {
    // Keyset paging is defined in id order only.
    if (input.after !== undefined && input.order === "newest") throw new OperationRefusal("invalid_input");
    const skipped = new Map<string, string>();
    const select = await selectionOf(store, okfVersion, input);
    checkActive(context);
    const counting = input.count === true;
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
        ...(select === undefined ? {} : { select }),
        ...(counting ? { every: true } : {}),
      },
    );
    checkActive(context);
    // One malformed document is named, never a failed query for the whole bundle.
    const named = [...skipped]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, QUERY_MAX_SKIPPED)
      .map(([id, reason]) => ({ id, reason }));
    if (counting)
      return { documents: [], count: selected.length, ...(named.length > 0 ? { skipped: named } : {}) };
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
