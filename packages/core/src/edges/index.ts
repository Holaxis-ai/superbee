/**
 * `@superbee/core/edges`: the one interface link reads go through. A store answers through the
 * `EdgeSource` seam, `memoryEdgeSource` holds a complete set of derived link facts in memory, and
 * `findEdges` is the edge read written once over any source. Pure ECMAScript with no dependency, so
 * a Worker, a browser page and the CLI run the same code.
 */
export type {
  EdgeFacetV1,
  EdgeHeadV1,
  EdgeHeadsReadV1,
  EdgeReadV1,
  EdgeSelectionV1,
  EdgeSource,
} from "./source.js";
export { memoryEdgeSource } from "./memory-source.js";
export { edgeSelection, findEdges } from "./find.js";
