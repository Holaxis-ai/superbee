import test from "node:test";
import assert from "node:assert/strict";
import * as viewHostActions from "@superbee/view-host/action-bridge";
import * as viewHostPreparation from "@superbee/view-host/action-preparation";
import {
  BRIDGE_LIMITS,
  GRAPH_MAX_DOCUMENTS as HOST_GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_RELATIONSHIPS as HOST_GRAPH_MAX_RELATIONSHIPS,
  QUERY_ORDERS,
} from "@superbee/view-host/view-bridge-host";
import * as runtime from "../dist/index.js";
import * as runtimeActions from "../dist/action-bridge.js";
import * as runtimePreparation from "../dist/action-preparation.js";
import {
  BRIDGE_QUERY_ORDERS,
  BRIDGE_SERVICE_LIMITS,
  GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_RELATIONSHIPS,
} from "../dist/bridge.js";

test("view-runtime's action contract paths are the View host package's, not a copy", () => {
  assert.deepEqual(Object.keys(runtimeActions).sort(), Object.keys(viewHostActions).sort());
  for (const [name, value] of Object.entries(viewHostActions)) assert.equal(runtimeActions[name], value, name);
  assert.deepEqual(Object.keys(runtimePreparation), ["prepareViewDocumentAction"]);
  assert.equal(runtimePreparation.prepareViewDocumentAction, viewHostPreparation.prepareViewDocumentAction);
  for (const name of [
    "actionError", "actionReply", "parseActionBridgeMessage", "parseDocumentAction", "parseDocumentSetFieldAction",
    "MAX_ACTION_BODY_BYTES",
  ]) assert.equal(runtime[name], viewHostActions[name], name);
  assert.equal(runtime.prepareViewDocumentAction, viewHostPreparation.prepareViewDocumentAction);
});

test("the operation-mapped host's query orders and its graph and edges ceilings equal the bridge service's", () => {
  assert.deepEqual([...QUERY_ORDERS], [...BRIDGE_QUERY_ORDERS]);
  assert.equal(HOST_GRAPH_MAX_DOCUMENTS, GRAPH_MAX_DOCUMENTS);
  assert.equal(HOST_GRAPH_MAX_RELATIONSHIPS, GRAPH_MAX_RELATIONSHIPS);
  assert.equal(BRIDGE_LIMITS.graphDocuments, GRAPH_MAX_DOCUMENTS);
  assert.equal(BRIDGE_LIMITS.graphRelationships, GRAPH_MAX_RELATIONSHIPS);
  assert.equal(BRIDGE_LIMITS.edges, BRIDGE_SERVICE_LIMITS.edges);
});

test("the browser View host and the bridge service answer one View's edges alike, from documents.edges.v1", async () => {
  const { MemoryBackend, writeDoc } = await import("@superbee/core");
  const { createViewBridgeHost } = await import("@superbee/view-host");
  const { documentsEdges, runOperation } = await import("@superbee/operations");
  const { localEdgeSource } = await import("@superbee/operations/local");
  const { BridgeService, BRIDGE_SERVICE_CAPABILITIES, BRIDGE_SERVICE_LIMITS } = runtime;
  const bundle = { root: "mem://edges-agreement", backend: new MemoryBackend() };
  // Written out of from, to, text order, with a repeated link and a link to a missing document.
  await writeDoc(bundle, { id: "notes/b", frontmatter: { type: "Note" }, body: "[z](/notes/a.md) [a](/notes/a.md) [a](/notes/a.md)" });
  await writeDoc(bundle, { id: "notes/a", frontmatter: { type: "Note" }, body: "[gone](/notes/missing.md) [b](/notes/b.md)" });
  const context = () => ({ requestId: "r", now: new Date(), deadline: new Date(8.64e15), signal: new AbortController().signal });
  const replies = [];
  const frame = { postMessage: (message) => replies.push(message) };
  const host = createViewBridgeHost(frame, { id: "b", name: "B" }, async (operation, input) => {
    assert.equal(operation, "documents.edges.v1");
    const { bundleId: _bundle, ...params } = input;
    return runOperation(documentsEdges, params, { edges: localEdgeSource(bundle.backend) }, context());
  }, { operations: ["documents.edges.v1"] });
  const service = new BridgeService({
    bundle,
    launches: { resolve: async () => ({ launchId: "l", capability: "bundle-read" }), revoke() {} },
    config: async () => ({ root: null, name: "B", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: { kind: "oss", capabilities: [...BRIDGE_SERVICE_CAPABILITIES], limits: BRIDGE_SERVICE_LIMITS },
  });
  for (const [index, params] of [{}, { to: "notes/a" }, { from: "notes/", text: "a" }].entries()) {
    await host.receive({ source: frame, origin: "null", data: { bridge: "v0", id: `e${index}`, type: "edges", params } });
    const local = await service.handle("l", { bridge: "v0", id: `e${index}`, type: "edges", params });
    assert.deepEqual(local.reply, replies.at(-1), JSON.stringify(params));
  }
  assert.deepEqual(replies[0].result.edges.map(({ from, to, text }) => `${from}>${to}:${text}`), [
    "notes/a>notes/b:b", "notes/a>notes/missing:gone", "notes/b>notes/a:a", "notes/b>notes/a:a", "notes/b>notes/a:z",
  ]);
});
