/** `documents.relationships.v1`: one page of a document's direct links, from a door's relationship
 * index when it has one, else projected from the whole graph. */
import type { z } from "zod";
import type { RelationshipPageReader } from "@superbee/core/relationships";
import { readGraph, type GraphPorts } from "./bundles-graph.js";
import { RELATIONSHIPS_PAGE_SIZE, documentsRelationshipsContract } from "./documents-relationships-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

type Input = z.output<typeof documentsRelationshipsContract.input>;
type Page = z.output<typeof documentsRelationshipsContract.data>;
type Link = Page["links"][number];

/**
 * The graph's ports, and optionally `readRelationshipPage`: a door's relationship index (Core's
 * `RelationshipPageReader`). With it, only the index answers, its cursor names `bundleId` (which the
 * door must give), and `validateSnapshot` runs after the page. Without it, the page is projected
 * from `bundles.graph.v1`'s read, and its cursor is bound to that graph's `readIdentity`.
 */
export interface RelationshipsPorts extends GraphPorts {
  readonly readRelationshipPage?: RelationshipPageReader;
}

const invalid = () => new OperationRefusal("invalid_input");

/** One page projected from a complete graph. A link to a document not in the graph is left out. */
function project(graph: Awaited<ReturnType<typeof readGraph>>, { documentId, cursor }: Input): Page {
  if (cursor && (!("offset" in cursor) || cursor.readIdentity !== graph.readIdentity || cursor.documentId !== documentId))
    throw invalid();
  const heads = new Map(graph.documents.map(({ id, frontmatter }) => [id, frontmatter]));
  if (!heads.has(documentId)) throw new OperationRefusal("document_not_found");
  const offset = cursor && "offset" in cursor ? cursor.offset : 0;
  const links: Link[] = [];
  let matched = 0;
  const seen = new Set<string>();
  for (const { from, to, text } of graph.relationships) {
    if (from === to || (from !== documentId && to !== documentId)) continue;
    const direction = from === documentId ? "outgoing" : "incoming";
    const neighbor = direction === "outgoing" ? to : from;
    const head = heads.get(neighbor);
    if (!head) continue;
    const key = JSON.stringify([direction, neighbor, text]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (matched++ < offset) continue;
    if (links.length === RELATIONSHIPS_PAGE_SIZE)
      return { links, next: { readIdentity: graph.readIdentity, documentId, offset: offset + RELATIONSHIPS_PAGE_SIZE } };
    const title = typeof head.title === "string" && head.title.trim() ? head.title.trim() : neighbor;
    links.push({ documentId: neighbor, title: title.slice(0, 256), label: text.slice(0, 256), direction });
  }
  return { links };
}

/** One page from an index. A coverage gap refuses, retryably, never a partial page. */
async function fromIndex(read: RelationshipPageReader, bundleId: string, { documentId, cursor }: Input): Promise<Page> {
  if (cursor && cursor.documentId !== documentId) throw invalid();
  const seek = cursor && "after" in cursor ? cursor : undefined;
  if (seek && seek.bundleId !== bundleId) throw invalid();
  if (cursor && !seek) throw invalid();
  const result = await read(documentId, RELATIONSHIPS_PAGE_SIZE, seek?.after);
  if (result.status === "not_found") throw new OperationRefusal("document_not_found");
  if (result.status !== "ready") throw new OperationRefusal("backend_unavailable");
  const links = result.rows.map(({ documentId, title, label, direction }) => ({
    documentId,
    title: (title?.trim() || documentId).slice(0, 256),
    label: label.slice(0, 256),
    direction,
  }));
  const last = result.rows.at(-1);
  return {
    links,
    ...(result.more && last
      ? { next: { bundleId, documentId, after: { documentId: last.documentId, labelKey: last.labelKey, direction: last.direction } } }
      : {}),
  };
}

export const documentsRelationships = defineOperation(
  documentsRelationshipsContract,
  async (ports: RelationshipsPorts, input, context) => {
    if (ports.readRelationshipPage) {
      if (ports.bundleId === undefined) throw new Error("A relationship index needs the bundleId its cursor names");
      const page = await fromIndex(ports.readRelationshipPage, ports.bundleId, input);
      checkActive(context);
      await ports.validateSnapshot?.();
      checkActive(context);
      return page;
    }
    return project(await readGraph(ports, false, context), input);
  },
);
