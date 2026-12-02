/** `documents.edges.v1`: link facts matching selectors, read through Core's edge interface. */
import { edgeSelection, findEdges, type EdgeSelectionV1, type EdgeSource } from "@superbee/core/edges";
import type { Link } from "@superbee/core/engine";
import { EDGES_MAX_ROWS, documentsEdgesContract } from "./documents-edges-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** The selectors as an index matches them: every facet a list, ids and prefixes apart. A row
 * matches when it matches every facet given, and a facet when it matches any of its values. */
export type EdgeSelection = EdgeSelectionV1;
/** An index's answer: the rows, or why it has none. `pending`: the index does not yet cover the
 * bundle; `uninstalled`: the bundle has no link index; `too_large`: more than `limit` rows, or
 * their text is too large. */
export type EdgeRead =
  | { readonly status: "ready"; readonly edges: readonly { from: string; to: string; text: string }[] }
  | { readonly status: "pending" | "uninstalled" | "too_large" };
/** Reads the rows matching `selection` from a link index, ordered by `from`, `to`, `text` in code
 * points: at most `limit` rows, or `too_large`. A door with its own index may give this in place
 * of an {@link EdgeSource}. */
export type EdgeReader = (selection: EdgeSelection, limit: number) => Promise<EdgeRead>;

/** `edges`: Core's edge source for the bundle. A door with its own link index may give `readEdges`
 * instead, read as a source whose rows are already in order. */
export type EdgesPorts = { readonly edges: EdgeSource } | { readonly readEdges: EdgeReader };

/** A door's index as an edge source: its rows as they are, `too_large` as more. It names no nodes. */
function readerSource(read: EdgeReader): EdgeSource {
  return {
    async edges(selection, limit = Infinity) {
      const result = await read(selection, limit);
      if (result.status !== "ready")
        return result.status === "too_large" ? { status: "ready", edges: [], more: true } : { status: result.status };
      // The index's rows as they are; the operation passes them through unchanged.
      return { status: "ready", edges: result.edges as readonly Link[], more: false };
    },
    async heads() {
      return { status: "uninstalled" };
    },
  };
}

// The source answers; a coverage gap or an unindexed bundle refuses, never a partial answer.
export const documentsEdges = defineOperation(documentsEdgesContract, async (ports: EdgesPorts, input, context) => {
  const source = "edges" in ports ? ports.edges : readerSource(ports.readEdges);
  const result = await findEdges(source, edgeSelection(input), EDGES_MAX_ROWS);
  checkActive(context);
  if (result.status !== "ready")
    throw new OperationRefusal(result.status === "uninstalled" ? "links_unavailable" : "backend_unavailable");
  if (result.more)
    throw new OperationRefusal(
      "result_too_large",
      `More than ${EDGES_MAX_ROWS} links match, or their text is too large. Narrow the selectors.`,
    );
  type Row = { from: string; to: string; text: string };
  // Core's rows carry the written href, which this answer leaves out. A door's rows are answered as
  // they are, so a row the schema does not admit (an extra field included) fails the seal.
  const edges =
    "edges" in ports ? result.edges.map(({ from, to, text }): Row => ({ from, to, text })) : (result.edges as unknown as Row[]);
  return { edges };
});
