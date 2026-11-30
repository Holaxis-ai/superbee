/** `documents.edges.v1`: link facts matching selectors, from the door's link index. */
import { EDGES_MAX_ROWS, documentsEdgesContract } from "./documents-edges-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** The selectors as an index matches them: every facet a list, ids and prefixes apart. A row
 * matches when it matches every facet given, and a facet when it matches any of its values. */
export interface EdgeSelection {
  readonly from?: { readonly ids: readonly string[]; readonly prefixes: readonly string[] };
  readonly to?: { readonly ids: readonly string[]; readonly prefixes: readonly string[] };
  readonly text?: string;
}
/** An index's answer: the rows, or why it has none. `pending`: the index does not yet cover the
 * bundle; `uninstalled`: the bundle has no link index; `too_large`: more than `limit` rows, or
 * their text is too large. */
export type EdgeRead =
  | { readonly status: "ready"; readonly edges: readonly { from: string; to: string; text: string }[] }
  | { readonly status: "pending" | "uninstalled" | "too_large" };
/** Reads the rows matching `selection` from a link index, ordered by `from`, `to`, `text` in code
 * points: at most `limit` rows, or `too_large`. Core's `StorageBackend` keeps no link index, so a
 * door that keeps one provides this. */
export type EdgeReader = (selection: EdgeSelection, limit: number) => Promise<EdgeRead>;

export interface EdgesPorts {
  readonly readEdges: EdgeReader;
}

function facet(value: string | string[] | undefined) {
  if (value === undefined) return undefined;
  const list = [...new Set(Array.isArray(value) ? value : [value])];
  return { ids: list.filter((entry) => !entry.endsWith("/")), prefixes: list.filter((entry) => entry.endsWith("/")) };
}

// The index answers; a coverage gap or an unindexed bundle refuses, never a partial answer.
export const documentsEdges = defineOperation(
  documentsEdgesContract,
  async ({ readEdges }: EdgesPorts, input, context) => {
    const from = facet(input.from);
    const to = facet(input.to);
    const result = await readEdges(
      { ...(from ? { from } : {}), ...(to ? { to } : {}), ...(input.text !== undefined ? { text: input.text } : {}) },
      EDGES_MAX_ROWS,
    );
    checkActive(context);
    if (result.status === "uninstalled") throw new OperationRefusal("links_unavailable");
    if (result.status === "pending") throw new OperationRefusal("backend_unavailable");
    if (result.status !== "ready")
      throw new OperationRefusal(
        "result_too_large",
        `More than ${EDGES_MAX_ROWS} links match, or their text is too large. Narrow the selectors.`,
      );
    // The index's rows as they are: a row the schema does not admit fails the seal.
    return { edges: result.edges as Array<{ from: string; to: string; text: string }> };
  },
);
