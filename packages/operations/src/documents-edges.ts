/** `documents.edges.v1`: link facts matching selectors, read through Core's edge interface a page
 * at a time. */
import { edgeSelection, type EdgeReadV1, type EdgeSource } from "@superbee/core/edges";
import { canonicalJsonByteLength } from "./canonical-json.js";
import {
  EDGES_MAX_OUTPUT_BYTES,
  EDGES_MAX_ROWS,
  decodeEdgesCursor,
  documentsEdgesContract,
  encodeEdgesCursor,
} from "./documents-edges-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** `edges`: the bundle's edge source. Core's in-memory one for a local folder, or a door's own
 * link index behind the same interface. */
export interface EdgesPorts {
  readonly edges: EdgeSource;
}

/** The rows' bytes one page may carry, leaving room for the envelope and `next`. */
const PAGE_BYTES = EDGES_MAX_OUTPUT_BYTES - 4 * 1024;

// The source answers; a coverage gap or an unindexed bundle refuses, never a partial answer. A page
// holds at most EDGES_MAX_ROWS rows, fewer when their text would not fit the answer.
export const documentsEdges = defineOperation(documentsEdgesContract, async ({ edges }: EdgesPorts, input, context) => {
  const selection = edgeSelection(input);
  // The contract admitted only a cursor that decodes.
  const after = input.after === undefined ? undefined : decodeEdgesCursor(input.after);
  const read = async (limit: number) => {
    const result: EdgeReadV1 = await edges.edges(selection, limit, after);
    checkActive(context);
    if (result.status !== "ready")
      throw new OperationRefusal(result.status === "uninstalled" ? "links_unavailable" : "backend_unavailable");
    return result;
  };
  let page = await read(EDGES_MAX_ROWS);
  // The written href is left out of the answer.
  const rows = (result: typeof page) => result.edges.map(({ from, to, text }) => ({ from, to, text }));
  let answer = rows(page);
  let bytes = 0;
  const fit = answer.findIndex((row) => (bytes += canonicalJsonByteLength(row) + 1) > PAGE_BYTES);
  if (fit === 0) throw new OperationRefusal("result_too_large", "One link's text is too large to answer.");
  if (fit > 0) {
    // Read again for the shorter page, so its `next` is the source's own.
    page = await read(fit);
    answer = rows(page);
  }
  if (page.more && page.next === undefined) throw new Error("An edge source answered more without next");
  return { edges: answer, ...(page.more ? { next: encodeEdgesCursor(page.next!) } : {}) };
});
