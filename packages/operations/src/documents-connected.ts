/** `documents.connected.v1`: a search (or one known document), then the documents linked to its
 * matches within a few hops, through the door's edge source. */
import type { z } from "zod";
import { reachedFrom } from "@superbee/core/edges";
import {
  CONNECTED_MATCHES,
  CONNECTED_MAX_DOCUMENTS,
  CONNECTED_TEXT_CHARS,
  documentsConnectedContract,
} from "./documents-connected-contract.js";
import { readEdgeAnswer, type EdgesPorts } from "./documents-edges.js";
import { SEARCH_MAX_OUTPUT_BYTES } from "./documents-search-contract.js";
import { runSearch, type SearchPorts } from "./documents-search.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** `search`, as `documents.search.v1` takes it, and `edges`, the same bundle's edge source. */
export interface ConnectedPorts extends SearchPorts, EdgesPorts {}

type Answer = z.output<typeof documentsConnectedContract.data>;
type PathLink = Answer["connected"][number]["path"][number];

const cut = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, CONNECTED_TEXT_CHARS) : undefined;
};

function head(id: string, title: string | null | undefined, type: string | null | undefined) {
  const shownTitle = cut(title);
  const shownType = cut(type);
  return { id, ...(shownTitle === undefined ? {} : { title: shownTitle }), ...(shownType === undefined ? {} : { type: shownType }) };
}

/** An edge source that is not ready refuses, as `documents.edges.v1` does: never a partial answer. */
function unavailable(status: "pending" | "uninstalled"): OperationRefusal {
  return new OperationRefusal(status === "uninstalled" ? "links_unavailable" : "backend_unavailable");
}

// The walk is the edge source's: each connected document once, by the shortest path, in an order
// every source agrees on. A link to a missing document or into another bundle is never followed.
export const documentsConnected = defineOperation(
  documentsConnectedContract,
  async (ports: ConnectedPorts, input, context): Promise<Answer> => {
    if ((input.query === undefined) === (input.documentId === undefined))
      throw new OperationRefusal("invalid_input", "Give query or documentId, not both.");
    let hits: Answer["matches"] | undefined;
    if (input.query !== undefined) {
      const found = await runSearch(ports, { query: input.query, match: "auto", limit: CONNECTED_MATCHES }, context, SEARCH_MAX_OUTPUT_BYTES);
      hits = found.hits.map((hit) => head(hit.id, hit.title, hit.type));
      if (!hits.length) return { matches: [], connected: [], more: false };
    }
    return readEdgeAnswer(ports, context, async (edges) => {
      let matches = hits;
      if (!matches) {
        const read = await edges.heads([input.documentId!]);
        if (read.status !== "ready") throw unavailable(read.status);
        const document = read.heads.get(input.documentId!);
        if (document === undefined)
          throw new OperationRefusal(
            "document_not_found",
            "No such document to start from. In an OKF 0.3 bundle only a document with a type has links that count.",
          );
        matches = [head(document.id, document.title, document.type)];
      }
      checkActive(context);
      const walk = await edges.walk(
        matches.map(({ id }) => id),
        input.hops,
        CONNECTED_MAX_DOCUMENTS - matches.length,
      );
      checkActive(context);
      if (walk.status !== "ready") throw unavailable(walk.status);
      const paths = new Map<string, readonly PathLink[]>(matches.map(({ id }) => [id, []]));
      const connected = walk.steps.map((step) => {
        const before = paths.get(reachedFrom(step));
        if (before === undefined) throw new Error(`The edge source reached ${step.id} from a document it had not reached`);
        const { from, to, text } = step.link;
        const path = [...before, { from, to, text: text.slice(0, CONNECTED_TEXT_CHARS), direction: step.direction }];
        paths.set(step.id, path);
        return { ...head(step.id, step.title, step.type), hops: step.hop, path };
      });
      return { matches, connected, more: walk.more };
    });
  },
);
