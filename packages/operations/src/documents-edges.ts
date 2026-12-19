/** `documents.edges.v1`: link facts matching selectors, read through Core's edge interface a page
 * at a time. */
import { edgeSelection, type EdgeHeadV1, type EdgeReadV1, type EdgeSelectionV1, type EdgeSource } from "@superbee/core/edges";
import { canonicalJsonByteLength } from "./canonical-json.js";
import {
  EDGES_MAX_OUTPUT_BYTES,
  EDGES_MAX_ROWS,
  decodeEdgesCursor,
  documentsEdgesContract,
  encodeEdgesCursor,
} from "./documents-edges-contract.js";
import { OperationRefusal, defineOperation, type OperationContext } from "./operation.js";
import { checkActive } from "./run.js";

/** `edges`: the bundle's edge source. Core's in-memory one for a local folder, or a door's own
 * link index behind the same interface. */
export interface EdgesPorts {
  readonly edges: EdgeSource;
  /** A source for just this selection and its endpoint titles, when cheaper. */
  readonly edgesFor?: (selection: EdgeSelectionV1) => EdgeSource;
}

/** Only a local reader whose pinned index moved can request a fresh attempt.
 * A coverage gap or a generic unavailable response is never a restart signal. */
export class EdgeSourceMoved extends OperationRefusal {
  constructor() {
    super("backend_unavailable");
  }
}

/** Bind the source once for all parts of a buffered answer. A fixed source belongs
 * to an enclosing collection, which alone can discard and restart that collection. */
export async function readEdgeAnswer<T>(
  ports: EdgesPorts,
  context: OperationContext,
  read: (source: EdgeSource) => Promise<T>,
  selection?: EdgeSelectionV1,
): Promise<T> {
  const acquire = () => selection?.from && selection.to && ports.edgesFor ? ports.edgesFor(selection) : ports.edges;
  const edges = acquire();
  try {
    return await read(edges);
  } catch (error) {
    if (!(error instanceof EdgeSourceMoved)) throw error;
    checkActive(context);
    const fresh = acquire();
    if (fresh === edges) throw error;
    return read(fresh);
  }
}

/** The rows' bytes one page may carry, leaving room for the envelope and `next`. */
const PAGE_BYTES = EDGES_MAX_OUTPUT_BYTES - 4 * 1024;

// The source answers; a coverage gap or an unindexed bundle refuses, never a partial answer. A page
// holds at most EDGES_MAX_ROWS rows, fewer when their text would not fit the answer.
export const documentsEdges = defineOperation(documentsEdgesContract, (ports: EdgesPorts, input, context) => {
  const selection = edgeSelection(input);
  return readEdgeAnswer(ports, context, async (edges) => {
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
    const side = input.titles;
    let heads: ReadonlyMap<string, EdgeHeadV1> | undefined;
    if (side && answer.length) {
      const result = await edges.heads([...new Set(answer.map((row) => row[side]))]);
      checkActive(context);
      if (result.status !== "ready")
        throw new OperationRefusal(result.status === "uninstalled" ? "links_unavailable" : "backend_unavailable");
      heads = result.heads;
    }
    // Charge each title once, and only publish entries for the prefix that fits.
    const titles = new Map<string, string>();
    let bytes = 0;
    const fit = answer.findIndex((row) => {
      bytes += canonicalJsonByteLength(row) + 1;
      if (side && !titles.has(row[side])) {
        const id = row[side];
        const title = heads?.get(id)?.title;
        if (title) {
          bytes += canonicalJsonByteLength(id) + canonicalJsonByteLength(title) + 2;
          if (bytes <= PAGE_BYTES) titles.set(id, title);
        }
      }
      return bytes > PAGE_BYTES;
    });
    if (fit === 0)
      throw new OperationRefusal("result_too_large", side ? "One link and its title are too large to answer." : "One link's text is too large to answer.");
    if (fit > 0) {
      // Read again for the shorter page, so its `next` is the source's own.
      page = await read(fit);
      const prefix = rows(page);
      if (side && (prefix.length !== fit || prefix.some((row, i) => row[side] !== answer[i]![side])))
        throw new OperationRefusal("backend_unavailable");
      answer = prefix;
    }
    if (page.more && page.next === undefined) throw new Error("An edge source answered more without next");
    return {
      edges: answer,
      ...(side ? { titles: Object.fromEntries(titles) } : {}),
      ...(page.more ? { next: encodeEdgesCursor(page.next!) } : {}),
    };
  }, selection);
});
