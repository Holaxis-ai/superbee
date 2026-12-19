/** `documents.query.v1`: document heads matching filters and Core's selection options, over
 * the store. */
import type { z } from "zod";
import { compareCodeUnits } from "@superbee/core/code-unit-order";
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
import { OperationRefusal, defineOperation, type OperationContext } from "./operation.js";
import { checkedScanStore, queryLimitedHeads, type HeadInventory } from "./query-heads.js";
import { checkActive, refusalFor } from "./run.js";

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

/** A bad stored ID is a storage failure, never an invalid request. */
function assertStoredId(id: string) {
  try {
    assertReadableConceptId(id);
  } catch (error) {
    throw new Error("Stored head has an unreadable document ID", { cause: error });
  }
}

type Query = z.output<typeof documentsQueryContract.input>;

/** One set of matching and omission rules. Only a paged caller supplies a limit. */
async function selectHeads(
  { store, inventory }: QueryPorts,
  input: Omit<Query, "limit"> & { limit: number | "all" },
  context: OperationContext,
) {
  // Keyset paging is defined in id order only.
  if (input.after !== undefined && input.order === "newest") throw new OperationRefusal("invalid_input");
  checkActive(context);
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
  const counting = input.count === true;
  const selected = await queryLimitedHeads(
    store,
    filterOf(input),
    counting ? "all" : input.limit,
    () => checkActive(context),
    input.order ?? "id",
    ({ id, reason }) => name(id, reason),
    {
      ...(input.after === undefined ? {} : { after: input.after }),
      wholeProjection: input.limit === "all",
      select,
      ...(inventory && Object.keys(input).every((key) => key === "after" || key === "limit") && input.after !== undefined
        ? { inventory } : {}),
    },
  );
  // A selection that could not load fails the query even when no document was read.
  await choosing;
  checkActive(context);
  if (!counting) for (const head of selected) assertStoredId(head.id);
  return {
    heads: selected,
    skipped: [...skipped]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, reason]) => ({ id, reason })),
  };
}

/** Complete local selection for CLI reporting, including every skipped document. */
export async function selectLocalDocuments(store: StorageBackend, filter: DocumentQueryFilter & Selection, context: OperationContext) {
  const result = await selectHeads({ store }, { ...filter, after: "", limit: "all" }, context);
  // Native projections and folder scans need not collate the same way.
  result.heads.sort((a, b) => compareCodeUnits(a.id, b.id));
  checkActive(context);
  return result;
}

/** Admit either a complete local snapshot or a requested subset. Both use the same
 * selection and per-row validation. Never return the in-process result as a wire page. */
export async function selectLocalInventory(store: StorageBackend, inventory: HeadInventory | { ids: readonly string[] }, context: OperationContext) {
  const operationId = documentsQueryContract.id;
  try {
    checkActive(context);
    let ports: QueryPorts;
    if ("ids" in inventory) {
      // Only the store's own listing may supply read candidates. A requested
      // path need not be a document, or visible at all.
      const { ids } = inventory;
      const wanted = new Set(ids);
      const first = ids[0] ?? "";
      const prefix = first.slice(0, first.lastIndexOf("/") + 1);
      const listed = ids.length ? await store.list(ids.every(id => id.startsWith(prefix)) ? prefix : "") : [];
      ports = { store: checkedScanStore(store, listed.filter(id => wanted.has(id))) };
    } else ports = { store, inventory };
    const data = await selectHeads(ports, { after: "", limit: "all" }, context);
    const schema = documentsQueryContract.data.shape;
    for (const head of data.heads) schema.documents.element.parse(head);
    // Local paths, including skipped ones, need not fit in a wire cursor.
    const reason = schema.skipped.unwrap().element.shape.reason;
    for (const row of data.skipped) {
      assertStoredId(row.id);
      reason.parse(row.reason);
    }
    checkActive(context);
    return { ok: true as const, operationId, data };
  } catch (error) {
    return refusalFor(documentsQueryContract, error, context);
  }
}

export const documentsQuery = defineOperation(
  documentsQueryContract,
  async (ports: QueryPorts, input, context) => {
    const { heads, skipped } = await selectHeads(ports, input, context);
    return {
      documents: input.count ? [] : heads,
      ...(input.count ? { count: heads.length } : {}),
      ...(skipped.length ? { skipped: skipped.slice(0, QUERY_MAX_SKIPPED) } : {}),
    };
  },
);
