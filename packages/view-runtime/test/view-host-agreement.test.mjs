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

test("the browser View host and the bridge service answer every request they both serve alike, from the same operations", async () => {
  const { MemoryBackend, writeDoc } = await import("@superbee/core");
  const { createViewBridgeHost } = await import("@superbee/view-host");
  const { documentsEdges, documentsQuery, documentsRead, runOperation } = await import("@superbee/operations");
  const { localEdgeSource } = await import("@superbee/operations/local");
  const { BridgeService, BRIDGE_HOST_CAPABILITIES: CAPS, BRIDGE_SERVICE_LIMITS } = runtime;
  const bundle = { root: "mem://view-host-agreement", backend: new MemoryBackend() };
  await bundle.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  await writeDoc(bundle, {
    id: "conventions/task",
    frontmatter: {
      type: "Convention", governs: "Task",
      fields: {
        required: ["title", "superbee_progress_status"], optional: [],
        values: { superbee_progress_status: ["todo", "doing", "done"] }, terminal: { superbee_progress_status: ["done"] },
      },
    },
    body: "",
  });
  // Written out of from, to, text order, with a repeated link and a link to a missing document.
  await writeDoc(bundle, { id: "notes/b", frontmatter: { type: "Note", title: "B", timestamp: "2026-12-01T00:00:00Z" }, body: "[z](/notes/a.md) [a](/notes/a.md) [a](/notes/a.md)" });
  await writeDoc(bundle, { id: "notes/a", frontmatter: { type: "Note", title: "A", timestamp: "2026-12-02T00:00:00Z" }, body: "[gone](/notes/missing.md) [b](/notes/b.md)\n\n# A\n" });
  for (const [n, status] of [[1, "todo"], [2, "done"], [3, "doing"]])
    await writeDoc(bundle, { id: `tasks/${n}`, frontmatter: { type: "Task", title: `T${n}`, superbee_progress_status: status }, body: "" });
  const context = () => ({ requestId: "r", now: new Date(), deadline: new Date(8.64e15), signal: new AbortController().signal });
  const local = {
    "documents.query.v1": [documentsQuery, { store: bundle.backend }],
    "documents.read.v1": [documentsRead, { store: bundle.backend }],
    "documents.edges.v1": [documentsEdges, { edges: localEdgeSource(bundle.backend) }],
  };
  const render = ({ id, body }) => ({ html: `<p data-id="${id}">${body.length}</p>`, bounded: false });
  const replies = [];
  const frame = { postMessage: (message) => replies.push(message) };
  const host = createViewBridgeHost(frame, { id: "b", name: "B" }, async (operation, input) => {
    const { bundleId: _bundle, ...params } = input;
    const [op, ports] = local[operation];
    return runOperation(op, params, ports, context());
  }, { operations: Object.keys(local), renderDocument: render });
  // The browser host's declared capabilities: the laptop declares the same set here, so every reply
  // is comparable (the laptop's own hosts add the Kind projection, relationships, open-page and deltas).
  const service = new BridgeService({
    bundle,
    launches: { resolve: async () => ({ launchId: "l", capability: "bundle-read" }), revoke() {} },
    config: async () => ({ root: null, name: "B", mode: "test" }),
    renderDocument: render,
    host: {
      kind: "oss",
      capabilities: [CAPS.edges, CAPS.queryCount, CAPS.queryFieldOr, CAPS.queryNewest, CAPS.queryOpen, CAPS.renderDocument],
      limits: BRIDGE_SERVICE_LIMITS,
    },
  });
  const requests = [
    ...[
      {}, { type: "Task" }, { prefix: "tasks/" }, { field: "progress_status=todo,doing" }, { field: "progress_status=" },
      { type: "Task", open: true }, { order: "newest", limit: 2 }, { limit: 1 },
      { limit: 501 }, { prefix: "../x" }, { field: `title=${"x".repeat(257)}` }, { cursor: "a" },
    ].map((params) => ({ type: "query", params })),
    ...["notes/a", "notes/missing", "../x", "x".repeat(513)].flatMap((docId) => [
      { type: "read", docId }, { type: "render-document", docId }, { bridge: "v1", type: "read-versioned", docId },
    ]),
    ...[{}, { to: "notes/a" }, { from: "notes/", text: "a" }, { from: "notes/../a" }, { from: [] }, { after: "0:notes/a" }]
      .map((params) => ({ type: "edges", params })),
    { type: "query", params: {}, extra: true },
    { type: "delete", docId: "notes/a" },
    { bridge: "v1", type: "query", params: {} },
    { type: "graph", includeBodies: "yes" },
    { type: "host", capability: "Not A Name" },
  ];
  for (const [index, request] of requests.entries()) {
    const message = { bridge: "v0", id: `r${index}`, ...request };
    await host.receive({ source: frame, origin: "null", data: message });
    const laptop = await service.handle("l", message);
    assert.deepEqual(laptop.reply, replies.at(-1), JSON.stringify(request));
  }
  const open = replies[requests.findIndex(({ params }) => params?.open)];
  assert.deepEqual(open.result.rows.map(({ id }) => id), ["tasks/1", "tasks/3"], "the Kind's terminal value is dropped");
  const edges = replies.find(({ id }) => id === `r${requests.findIndex(({ type }) => type === "edges")}`);
  assert.deepEqual(edges.result.edges.map(({ from, to, text }) => `${from}>${to}:${text}`), [
    "notes/a>notes/b:b", "notes/a>notes/missing:gone", "notes/b>notes/a:a", "notes/b>notes/a:a", "notes/b>notes/a:z",
  ]);
  assert.deepEqual(
    [...new Set(replies.map((reply) => reply.error?.code ?? reply.type))].sort(),
    ["FORBIDDEN", "NOT_FOUND", "USAGE", "edges:result", "query:result", "read-versioned:result", "read:result", "render-document:result"],
    "the table covers answers and each refusal both hosts give",
  );
});
