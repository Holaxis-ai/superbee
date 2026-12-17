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
import { queryLimitedHeads, type HeadInventory } from "./query-heads.js";
import { checkActive } from "./run.js";

/** The most frontmatter one head may carry, in UTF-8 bytes of canonical JSON. */
export const QUERY_MAX_FRONTMATTER_BYTES = 16 * 1024;

/** The `skipped` reason for a head whose frontmatter is over {@link QUERY_MAX_FRONTMATTER_BYTES}. */
export const QUERY_OVERSIZED_HEAD_REASON = "frontmatter too large to list (over 16 KiB as JSON)";
/** The `skipped` reason for a head whose frontmatter holds what canonical JSON does not encode,
 * such as a non-finite number or nesting past its depth. */
export const QUERY_UNENCODABLE_HEAD_REASON =
  "frontmatter cannot be listed (a value JSON cannot hold, such as .inf or .nan, or nesting deeper than 16 levels)";

/** Why a head cannot travel in an answer, or undefined when it can. */
function uncarriedReason(head: HeadResult): string | undefined {
  let bytes: number;
  try {
    bytes = canonicalJsonByteLength(head.frontmatter);
  } catch (error) {
    if (error instanceof ResultTooLargeError) return QUERY_UNENCODABLE_HEAD_REASON;
    throw error;
  }
  return bytes > QUERY_MAX_FRONTMATTER_BYTES ? QUERY_OVERSIZED_HEAD_REASON : undefined;
}

/** The store. The operation reads the bundle's edition from its root `index.md` when an answer
 * depends on it. */
export interface QueryPorts {
  readonly store: StorageBackend;
  readonly inventory?: HeadInventory;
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
    if (logical) edition = await readBundleOkfVersion(bundle);
  }
  return (heads) =>
    steps.reduce(
      (rows, step) => applyQuerySelectionFilters(rows, { ...step, ...(edition === undefined ? {} : { okfVersion: edition }) }, kinds).rows,
      heads,
    );
}

export const documentsQuery = defineOperation(
  documentsQueryContract,
  async ({ store, inventory }: QueryPorts, input, context) => {
    // Keyset paging is defined in id order only.
    if (input.after !== undefined && input.order === "newest") throw new OperationRefusal("invalid_input");
    const skipped = new Map<string, string>();
    const name = (id: string, reason: string) => {
      if (!skipped.has(id)) skipped.set(id, reason.slice(0, QUERY_SKIPPED_REASON_CHARS));
    };
    // The Kinds the selection needs load while the store lists and reads its first documents.
    const choosing = selectionOf(store, input);
    choosing.catch(() => {});
    // A head the answer cannot carry is named and left out before the limit, like an unparsable
    // document: one such document never fails the query, and a page is still full when more match.
    const select = async (heads: HeadResult[]) => {
      const chosen = await choosing;
      return (chosen === undefined ? heads : chosen(heads)).filter((head) => {
        const reason = uncarriedReason(head);
        if (reason !== undefined) name(head.id, reason);
        return reason === undefined;
      });
    };
    checkActive(context);
    const counting = input.count === true;
    const selected = await queryLimitedHeads(
      store,
      filterOf(input),
      input.limit,
      () => checkActive(context),
      input.order ?? "id",
      ({ id, reason }) => name(id, reason),
      {
        ...(input.after === undefined ? {} : { after: input.after }),
        select,
        ...(inventory && Object.keys(input).every((key) => key === "after" || key === "limit") && input.after !== undefined
          ? { inventory } : {}),
        ...(counting ? { every: true } : {}),
      },
    );
    // A selection that could not load fails the query even when no document was read.
    await choosing;
    checkActive(context);
    // One malformed or uncarried document is named, never a failed query for the whole bundle.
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
    }
    return {
      documents: selected,
      ...(named.length > 0 ? { skipped: named } : {}),
    };
  },
);
