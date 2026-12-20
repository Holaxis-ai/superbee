/** One page of direct links. A graph offset always resumes against its original graph. */
import type { z } from "zod";
import type { EdgeSource } from "@superbee/core/edges";
import { readBundleEdition } from "@superbee/core/engine";
import { relationshipPage, type RelationshipPageReader } from "@superbee/core/relationships";
import { readGraph, type GraphPorts } from "./bundles-graph.js";
import { modelEditionSchema } from "./bundles-model-contract.js";
import { RELATIONSHIPS_PAGE_SIZE, documentsRelationshipsContract } from "./documents-relationships-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { readEdgeAnswer } from "./documents-edges.js";
import { checkActive } from "./run.js";

type Input = z.output<typeof documentsRelationshipsContract.input>;
type Page = z.output<typeof documentsRelationshipsContract.data>;
type Link = Page["links"][number];

/** A local door's edge source, and the bundle id its index cursors name. */
export interface RelationshipsBeyondGraph {
  readonly edges: EdgeSource;
  readonly bundleId: string;
}

/** A dedicated page reader owns all cursors for its bundle. A scoped local edge source
 * answers new pages and seeks. Unscoped readers and existing offsets use the graph. */
export interface RelationshipsPorts extends GraphPorts {
  readonly readRelationshipPage?: RelationshipPageReader;
  readonly relationshipsBeyondGraph?: RelationshipsBeyondGraph;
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
    let page: Page;
    if (ports.readRelationshipPage) {
      if (ports.bundleId === undefined) throw new Error("A relationship index needs the bundleId its cursor names");
      page = await fromIndex(ports.readRelationshipPage, ports.bundleId, input);
    } else {
      const local = ports.relationshipsBeyondGraph;
      if (!local || (input.cursor && "offset" in input.cursor))
        return project(await readGraph(ports, false, context), input);

      // Link diagnostics tolerate an uninterpretable root. A relationship page needs a known edition.
      page = await fromIndex(async (documentId, limit, after) => {
        if (!modelEditionSchema.safeParse(await readBundleEdition(ports.store)).success)
          throw new OperationRefusal("validation_failed");
        checkActive(context);
        return readEdgeAnswer(local, context, edges => relationshipPage(edges, documentId, limit, after));
      }, local.bundleId, input);
    }
    checkActive(context);
    await ports.validateSnapshot?.();
    checkActive(context);
    return page;
  },
);
