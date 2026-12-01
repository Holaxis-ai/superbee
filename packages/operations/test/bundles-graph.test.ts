import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { HeadResult } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import {
  GRAPH_MAX_DOCUMENTS,
  bundlesGraph,
  bundlesGraphContract,
  ResultTooLargeError,
  canonicalGraphJson,
  canonicalJson,
  runOperation,
  type GraphCache,
  type GraphPorts,
  type OperationContext,
} from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});
const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "bundles.graph.v1",
  error: { code, message, retryable },
});
const UNAVAILABLE = refusal("backend_unavailable", "The bundle backend is unavailable.", true);
const TOO_LARGE = refusal("result_too_large", "The operation result exceeds its safe size limit.");

const PERSON = { type: "Convention", title: "Person", governs: "Person", fields: { required: [], optional: [] } };

async function bundle(edition = "0.2") {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  await store.write("conventions/person", { id: "conventions/person", frontmatter: PERSON, body: "" });
  await store.write("people/bob", { id: "people/bob", frontmatter: { type: "Person", title: "Bob" }, body: "Sees [Ann](ann.md).\n" });
  await store.write("people/ann", { id: "people/ann", frontmatter: { type: "Person", title: "Ann" }, body: "Knows [Bob](bob.md) and [x](../missing.md).\n" });
  await store.write("notes/plain", { id: "notes/plain", frontmatter: { title: "Plain" }, body: "To [Bob](/people/bob.md).\n" });
  return store;
}
const listed = (store: MemoryBackend): GraphPorts => ({ store, listDocumentIds: () => store.list() });
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  return (answer as { data: any }).data;
};

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(bundlesGraphContract.id, "bundles.graph.v1");
  assert.deepEqual(bundlesGraphContract.refusals, [
    "invalid_input",
    "backend_unavailable",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
  assert.equal(bundlesGraphContract.maximumOutputBytes, 2 * 1024 * 1024);
  assert.equal(bundlesGraphContract.largeAnswer, true);
  assert.equal(bundlesGraphContract.input.safeParse({ includeBodies: false }).success, false);
});

test("a graph answers every head, the model and every link in source order, with an identity over the rest", async () => {
  const store = await bundle();
  const graph = data(await runOperation(bundlesGraph, {}, listed(store), context()));
  assert.deepEqual(Object.keys(graph), [
    "okfVersion",
    "rootVersion",
    "definitions",
    "model",
    "modelVersion",
    "complete",
    "counts",
    "documents",
    "relationships",
    "readIdentity",
  ]);
  assert.deepEqual(
    graph.documents.map((doc: { id: string; body?: string }) => [doc.id, doc.body]),
    [["conventions/person", undefined], ["notes/plain", undefined], ["people/ann", undefined], ["people/bob", undefined]],
  );
  assert.equal(graph.documents[2].version, (await store.read("people/ann")).version);
  // A link to a missing document is still a link; links come in id order of their source.
  assert.deepEqual(graph.relationships, [
    { from: "notes/plain", to: "people/bob", text: "Bob", href: "/people/bob.md" },
    { from: "people/ann", to: "people/bob", text: "Bob", href: "bob.md" },
    { from: "people/ann", to: "missing", text: "x", href: "../missing.md" },
    { from: "people/bob", to: "people/ann", text: "Ann", href: "ann.md" },
  ]);
  assert.deepEqual(graph.counts, { documents: 4, relationships: 4 });
  const { readIdentity, ...rest } = graph;
  assert.equal(readIdentity, versionOfBytes(canonicalGraphJson(rest)));
  // A door that names the bundle in its answer has it in the identity, as its answer carries it.
  const scoped = data(await runOperation(bundlesGraph, {}, { ...listed(store), bundleId: "team" }, context()));
  assert.equal(scoped.readIdentity, versionOfBytes(canonicalGraphJson({ bundleId: "team", ...rest })));
  const bodies = data(await runOperation(bundlesGraph, { includeBodies: true }, listed(store), context()));
  assert.equal(bodies.documents[3].body, "Sees [Ann](ann.md).\n");
  assert.notEqual(bodies.readIdentity, readIdentity);
});

test("in OKF 0.3 a link counts only between documents that have a type", async () => {
  const graph = data(await runOperation(bundlesGraph, {}, listed(await bundle("0.3")), context()));
  assert.deepEqual(
    graph.relationships.map(({ from, to }: { from: string; to: string }) => `${from}>${to}`),
    ["people/ann>people/bob", "people/bob>people/ann"],
  );
});

test("an indexed graph answers its heads and links, and reads bodies only when asked", async () => {
  const store = await bundle();
  const heads: HeadResult[] = [];
  for (const id of await store.list()) {
    const { doc, version } = await store.read(id);
    heads.push({ id, frontmatter: doc.frontmatter, version });
  }
  const relationships = [{ from: "people/bob", to: "people/ann", text: "Ann", href: "ann.md" }];
  let reads = 0;
  const counted = new Proxy(store, {
    get: (target, key) =>
      key === "readMany"
        ? (ids: string[]) => ((reads += ids.length), target.readMany(ids))
        : Reflect.get(target, key, target).bind?.(target) ?? Reflect.get(target, key, target),
  });
  const ports: GraphPorts = { store: counted, readIndexedGraph: async () => ({ documents: heads, relationships }) };
  const graph = data(await runOperation(bundlesGraph, {}, ports, context()));
  assert.deepEqual(graph.relationships, relationships);
  assert.equal(reads, 0);
  const bodies = data(await runOperation(bundlesGraph, { includeBodies: true }, ports, context()));
  assert.equal(bodies.documents.find((doc: { id: string }) => doc.id === "people/bob").body, "Sees [Ann](ann.md).\n");
  assert.deepEqual(bodies.relationships, relationships);
  // An index that does not cover the bundle refuses, retryably.
  assert.deepEqual(await runOperation(bundlesGraph, {}, { store, readIndexedGraph: async () => undefined }, context()), UNAVAILABLE);
});

test("no document source, a duplicate or unsafe id, or a definition the documents do not hold is unavailable", async () => {
  const store = await bundle();
  assert.deepEqual(await runOperation(bundlesGraph, {}, { store }, context()), UNAVAILABLE);
  const ids = await store.list();
  for (const listDocumentIds of [async () => [...ids, ids[0]!], async () => [...ids, "../up"], async () => ids.filter((id) => !id.startsWith("conventions/"))])
    assert.deepEqual(await runOperation(bundlesGraph, {}, { store, listDocumentIds }, context()), UNAVAILABLE);
});

test("more documents than the graph holds is result_too_large, never a cut", async () => {
  const store = await bundle();
  const many = Array.from({ length: GRAPH_MAX_DOCUMENTS + 1 }, (_, index) => `notes/n${index}`);
  let asked: number | undefined;
  const listDocumentIds = async (maximum: number) => ((asked = maximum), many);
  assert.deepEqual(await runOperation(bundlesGraph, {}, { store, listDocumentIds }, context()), TOO_LARGE);
  assert.equal(asked, GRAPH_MAX_DOCUMENTS);
});

test("an answer over the canonical JSON node bound that fits the byte bound is answered", async () => {
  // 900 documents with ten fields each make over 10,000 JSON nodes, past canonicalJson's bound:
  // the graph is measured with the graph serializer, as the contract's largeAnswer says.
  const store = await bundle();
  const fields = Object.fromEntries("abcdefghi".split("").map((key) => [key, key]));
  for (let index = 0; index < 900; index++)
    await store.write(`notes/n${index}`, { id: `notes/n${index}`, frontmatter: { title: `N${index}`, ...fields }, body: "" });
  const answer = await runOperation(bundlesGraph, {}, listed(store), context());
  assert.throws(() => canonicalJson(answer), ResultTooLargeError);
  assert.equal(data(answer).counts.documents, 904);
});

test("the snapshot is validated last, a rejection is the door's, and a released graph is cached and answered again", async () => {
  const store = await bundle();
  const kept = new Map<boolean, string>();
  const cache: GraphCache = { get: (bodies) => kept.get(bodies), put: (bodies, text) => void kept.set(bodies, text) };
  let validated = 0;
  const ports: GraphPorts = { ...listed(store), graphCache: cache, validateSnapshot: async () => void validated++ };
  const first = await runOperation(bundlesGraph, {}, ports, context());
  assert.equal(validated, 1);
  assert.equal(kept.get(false), JSON.stringify(data(first)));
  await store.write("notes/new", { id: "notes/new", frontmatter: { title: "New" }, body: "" });
  const again = await runOperation(bundlesGraph, {}, ports, context());
  assert.equal(JSON.stringify(again), JSON.stringify(first));
  assert.equal(validated, 2);
  const moved = await runOperation(bundlesGraph, {}, { ...listed(store), graphCache: { get: () => undefined, put: () => assert.fail("cached") }, validateSnapshot: async () => { throw new Error("moved"); } }, context());
  assert.equal((moved as { error: { code: string } }).error.code, "internal_error");
  // A cache that throws is absent.
  const broken: GraphCache = { get: () => { throw new Error("x"); }, put: () => { throw new Error("x"); } };
  assert.equal((await runOperation(bundlesGraph, {}, { ...listed(store), graphCache: broken }, context())).ok, true);
});

test("a cached graph is stored with its bundle, and one stored for another bundle is a full read", async () => {
  const store = await bundle();
  const kept = new Map<boolean, string>();
  const cache: GraphCache = { get: (bodies) => kept.get(bodies), put: (bodies, text) => void kept.set(bodies, text) };
  const first = await runOperation(bundlesGraph, {}, { ...listed(store), graphCache: cache, bundleId: "team" }, context());
  // The stored text is the bundle's id and then the graph, as the hosted door stores it.
  assert.equal(kept.get(false), JSON.stringify({ bundleId: "team", ...data(first) }));
  await store.write("notes/new", { id: "notes/new", frontmatter: { title: "New" }, body: "" });
  const hit = await runOperation(bundlesGraph, {}, { ...listed(store), graphCache: cache, bundleId: "team" }, context());
  assert.equal(JSON.stringify(hit), JSON.stringify(first));
  // Another bundle under the same key, or a door with no bundle id, reads the store again.
  for (const other of [{ bundleId: "elsewhere" }, {}]) {
    const reread = await runOperation(bundlesGraph, {}, { ...listed(store), graphCache: { get: () => kept.get(false), put: () => {} }, ...other }, context());
    assert.equal(data(reread).counts.documents, data(first).counts.documents + 1);
  }
});

test("a cancelled request answers cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  const answer = await runOperation(bundlesGraph, {}, listed(await bundle()), context({ signal: controller.signal }));
  assert.deepEqual(answer, refusal("cancelled", "The operation was cancelled."));
});
