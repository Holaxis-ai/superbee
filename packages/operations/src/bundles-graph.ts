/** `bundles.graph.v1`: the whole bundle in one bounded read, from a document list or a door's index. */
import type { z } from "zod";
import { memoryEdgeSource, type EdgeSource } from "@superbee/core/edges";
import { relationshipSource } from "@superbee/core/engine";
import { resolveRelationshipSources } from "@superbee/core/relationships";
import { InvalidInputError, type HeadResult, type OkfDocument, type ReadResult } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import {
  GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_OUTPUT_BYTES,
  GRAPH_MAX_RELATIONSHIPS,
  GRAPH_MAX_SOURCE_BYTES,
  bundlesGraphContract,
} from "./bundles-graph-contract.js";
import { bundlesModel } from "./bundles-model.js";
import { canonicalGraphJson, canonicalJson } from "./canonical-json.js";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { OperationRefusal, defineOperation, type OperationContext, type StorePorts } from "./operation.js";
import { checkActive } from "./run.js";

type Graph = z.output<typeof bundlesGraphContract.data>;
type Relationship = Graph["relationships"][number];

/** A door's indexed graph: every document head and every link, from one snapshot. */
export interface IndexedGraph {
  readonly documents: readonly HeadResult[];
  readonly relationships: readonly Relationship[];
}

/** A door's memory of released graphs, keyed by the door to one pinned snapshot of one bundle,
 * never to a request property. `get` answers the stored text or undefined; `put` may decline
 * silently. A handle that throws counts as absent for that call. */
export interface GraphCache {
  get(includeBodies: boolean): string | undefined;
  put(includeBodies: boolean, serialized: string): void;
}

/**
 * What the graph reads. `store` serves the documents and the model. A door gives either
 * `listDocumentIds` (every id; more than `maximum` is answered as is and refused here) or
 * `readIndexedGraph` (heads and links from its index; undefined while the index does not cover the
 * bundle). `validateSnapshot` runs last, after every check, and before a result is cached: a door
 * whose reads share a snapshot rejects there when it moved. `bundleId`, when given, is part of the
 * read identity, as a door that names the bundle in its answer does. With `listDocumentIds`, a door
 * that keeps a link index may give `linksOf`: every link of exactly the documents the graph read
 * (ids at those versions, under that edition's link rule), in written order grouped by document,
 * or undefined when its index holds anything else; the graph then derives them itself.
 */
export interface GraphPorts extends StorePorts {
  readonly listDocumentIds?: (maximum: number) => Promise<readonly string[]>;
  readonly linksOf?: (
    documents: readonly { readonly id: string; readonly version: string }[],
    okfVersion: string | undefined,
  ) => Promise<readonly Relationship[] | undefined>;
  readonly readIndexedGraph?: () => Promise<IndexedGraph | undefined>;
  readonly validateSnapshot?: () => Promise<void>;
  readonly graphCache?: GraphCache;
  readonly bundleId?: string;
}

const BACKEND_UNAVAILABLE = "The bundle backend is unavailable.";
const unavailable = () => new OperationRefusal("backend_unavailable", BACKEND_UNAVAILABLE);
const refuse = (code: "validation_failed" | "result_too_large") => new OperationRefusal(code);

/** The graph, or a refusal whose words are the graph's own whichever operation asked. */
export async function readGraph(ports: GraphPorts, includeBodies: boolean, context: OperationContext): Promise<Graph> {
  const active = () => checkActive(context);
  if (!ports.readIndexedGraph && !ports.listDocumentIds) throw unavailable();
  active();
  // A stored result is this snapshot's own released answer; the snapshot is still validated.
  const cached = ports.readIndexedGraph ? undefined : cachedGraph(ports.graphCache, includeBodies, ports.bundleId);
  if (cached !== undefined) {
    active();
    await ports.validateSnapshot?.();
    active();
    return cached;
  }
  const indexed = await ports.readIndexedGraph?.();
  if (ports.readIndexedGraph && !indexed) throw unavailable();
  const ids = indexed ? indexed.documents.map(({ id }) => id) : await ports.listDocumentIds!(GRAPH_MAX_DOCUMENTS);
  active();
  if (ids.length > GRAPH_MAX_DOCUMENTS) throw refuse("result_too_large");
  if (new Set(ids).size !== ids.length || ids.some((id) => !documentIdSchema.safeParse(id).success)) throw unavailable();
  let declared: Awaited<ReturnType<typeof bundlesModel.run>>;
  try {
    declared = await bundlesModel.run({ store: ports.store }, {}, context);
  } catch (error) {
    if (error instanceof OperationRefusal && error.code === "backend_unavailable") throw unavailable();
    throw error;
  }
  const documents: Graph["documents"] = [];
  const relationships: Relationship[] = [...(indexed?.relationships ?? [])];
  for (const head of indexed?.documents ?? []) {
    if (!versionSchema.safeParse(head.version).success) throw unavailable();
    documents.push({ id: head.id, frontmatter: head.frontmatter, version: head.version });
  }
  if (relationships.length > GRAPH_MAX_RELATIONSHIPS) throw refuse("result_too_large");
  // Only bodies asked for, or a graph without an index, needs the documents themselves.
  if (includeBodies || !indexed)
    await readBodies(ports, [...ids].sort(), documents, relationships, !!indexed, includeBodies, declared.okfVersion, active);
  for (const definition of declared.definitions) {
    if (!documents.some((doc) => doc.id === definition.documentId && doc.version === definition.version))
      throw unavailable();
  }
  const data = {
    ...declared,
    complete: true as const,
    counts: { documents: documents.length, relationships: relationships.length },
    documents,
    relationships,
  };
  const scoped = <T extends object>(value: T) => (ports.bundleId === undefined ? value : { bundleId: ports.bundleId, ...value });
  const result = { ...data, readIdentity: versionOfBytes(canonicalGraphJson(scoped(data))) };
  if (new TextEncoder().encode(canonicalGraphJson(scoped(result))).byteLength > GRAPH_MAX_OUTPUT_BYTES - 1024)
    throw refuse("result_too_large");
  if (!bundlesGraphContract.data.safeParse(result).success) throw refuse("validation_failed");
  active();
  await ports.validateSnapshot?.();
  active();
  // Stored only after the size, schema and snapshot checks, with the bundle it was read as. Plain
  // JSON keeps the key order, so a hit is the object a miss returns.
  try {
    if (!indexed) ports.graphCache?.put(includeBodies, JSON.stringify(scoped(result)));
  } catch {}
  return result;
}

async function readBodies(
  { store, linksOf }: GraphPorts,
  orderedIds: string[],
  documents: Graph["documents"],
  relationships: Relationship[],
  useIndex: boolean,
  includeBodies: boolean,
  edition: Graph["okfVersion"],
  active: () => void,
) {
  const existing = useIndex ? new Map(documents.map((head) => [head.id, head])) : undefined;
  const sources: OkfDocument[] = [];
  let bytes = 0;
  // Bounded batches: a store's readMany may fan out over its whole argument.
  for (let offset = 0; offset < orderedIds.length; offset += 8) {
    active();
    const batch = orderedIds.slice(offset, offset + 8);
    const reads: ReadResult[] = [];
    if (typeof store.readMany === "function") {
      const result = await store.readMany(batch);
      active();
      if (!Array.isArray(result) || result.length !== batch.length) throw unavailable();
      reads.push(...result);
    } else {
      for (const id of batch) {
        active();
        reads.push(await store.read(id));
        active();
      }
    }
    active();
    for (const [index, read] of reads.entries()) {
      active();
      const id = batch[index]!;
      if (read?.doc?.id !== id || !versionSchema.safeParse(read.version).success) throw unavailable();
      if (includeBodies && typeof read.doc.body !== "string") throw unavailable();
      bytes += new TextEncoder().encode(canonicalJson(read.doc)).byteLength;
      if (bytes > GRAPH_MAX_SOURCE_BYTES) throw refuse("result_too_large");
      if (existing) {
        const head = existing.get(id);
        if (!head || head.version !== read.version) throw unavailable();
        head.body = read.doc.body;
        continue;
      }
      documents.push({
        id,
        frontmatter: read.doc.frontmatter,
        version: read.version,
        ...(includeBodies ? { body: read.doc.body } : {}),
      });
      sources.push(read.doc);
    }
  }
  // Every link the edition counts, in the graph's order: documents by id in code units, each one's
  // links as written. A door's index answers them for exactly the documents just read, or Core's
  // edge source derives them from those documents.
  // A graph read from a door's indexed graph already holds its links.
  const known = !useIndex && linksOf ? await linksOf(documents.map(({ id, version }) => ({ id, version })), edition) : undefined;
  active();
  if (known !== undefined) {
    if (known.length > GRAPH_MAX_RELATIONSHIPS - relationships.length) throw refuse("result_too_large");
    relationships.push(...[...known].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0)));
    return;
  }
  let source: EdgeSource;
  try {
    source = memoryEdgeSource(
      resolveRelationshipSources(
        sources.map((doc) => {
          active();
          return relationshipSource(doc, edition);
        }),
        edition,
      ),
    );
  } catch (error) {
    if (error instanceof InvalidInputError) throw refuse("result_too_large");
    throw error;
  }
  const read = await source.edges({}, GRAPH_MAX_RELATIONSHIPS - relationships.length);
  if (read.status !== "ready") throw unavailable();
  if (read.more) throw refuse("result_too_large");
  relationships.push(...[...read.edges].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0)));
}

/** A stored graph, only when it names the bundle this read is for: the cache key and the stored
 * bundle agree today, and a disagreement is a full read rather than another bundle's answer. */
function cachedGraph(cache: GraphCache | undefined, includeBodies: boolean, bundleId: string | undefined): Graph | undefined {
  if (!cache) return undefined;
  try {
    const stored = cache.get(includeBodies);
    if (typeof stored !== "string") return undefined;
    const parsed: unknown = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const { bundleId: storedBundleId, ...graph } = parsed as Graph & { bundleId?: unknown };
    return storedBundleId === bundleId ? graph : undefined;
  } catch {
    return undefined;
  }
}

export const bundlesGraph = defineOperation(bundlesGraphContract, (ports: GraphPorts, { includeBodies }, context) =>
  readGraph(ports, includeBodies === true, context),
);
