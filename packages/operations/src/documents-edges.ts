/** `documents.edges.v1`: link facts matching selectors, read through Core's edge interface. */
import { edgeSelection, findEdges, type EdgeSource } from "@superbee/core/edges";
import { EDGES_MAX_ROWS, documentsEdgesContract } from "./documents-edges-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** `edges`: the bundle's edge source. Core's in-memory one for a local folder, or a door's own
 * link index behind the same interface. */
export interface EdgesPorts {
  readonly edges: EdgeSource;
}

// The source answers; a coverage gap or an unindexed bundle refuses, never a partial answer.
export const documentsEdges = defineOperation(documentsEdgesContract, async ({ edges }: EdgesPorts, input, context) => {
  const result = await findEdges(edges, edgeSelection(input), EDGES_MAX_ROWS);
  checkActive(context);
  if (result.status !== "ready")
    throw new OperationRefusal(result.status === "uninstalled" ? "links_unavailable" : "backend_unavailable");
  if (result.more)
    throw new OperationRefusal(
      "result_too_large",
      `More than ${EDGES_MAX_ROWS} links match, or their text is too large. Narrow the selectors.`,
    );
  // The answer leaves out the written href.
  return { edges: result.edges.map(({ from, to, text }) => ({ from, to, text })) };
});
