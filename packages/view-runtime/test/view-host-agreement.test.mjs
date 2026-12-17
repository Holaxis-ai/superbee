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

test("the browser View host and the bridge service answer every request they both serve alike, from the same operations", async (t) => {
  const { FilesystemBackend, writeDoc } = await import("@superbee/core");
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { createViewBridgeHost } = await import("@superbee/view-host");
  const { documentsEdges, documentsQuery, documentsRead, runOperation } = await import("@superbee/operations");
  const { localEdgeSource } = await import("@superbee/operations/local");
  const { BridgeService, BRIDGE_HOST_CAPABILITIES: CAPS, BRIDGE_SERVICE_LIMITS } = runtime;
  const root = await mkdtemp(path.join(tmpdir(), "view-host-agreement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = { root, backend: new FilesystemBackend(root) };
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
  // A document whose frontmatter does not parse: `documents.read.v1` refuses it `validation_failed`.
  await mkdir(path.join(root, "notes"), { recursive: true });
  await writeFile(path.join(root, "notes", "bad.md"), "---\ntype: [unclosed\n---\nbody\n");
  // Canonical ids of exactly 512 and 513 UTF-8 bytes, in segments a filesystem accepts.
  const longId = (bytes) => `notes/${Array.from({ length: 6 }, () => "x".repeat(80)).join("/")}/${"y".repeat(bytes - 6 - 6 * 81)}`;
  assert.equal(Buffer.byteLength(longId(512)), 512);
  const context = () => ({ requestId: "r", now: new Date(), deadline: new Date(8.64e15), signal: new AbortController().signal });
  await writeDoc(bundle, {
    id: "bulk/links", frontmatter: { type: "Note", title: "Links" },
    body: "[z](/notes/missing.md) " + "[a](/notes/a.md) ".repeat(1000),
  });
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
  }, { operations: Object.keys(local), renderDocument: render, edgePages: true });
  // The browser host's declared capabilities: the laptop declares the same set here, so every reply
  // is comparable (the laptop's own hosts add the Kind projection, relationships, open-page and deltas).
  const service = new BridgeService({
    bundle,
    launches: { resolve: async () => ({ launchId: "l", capability: "bundle-read" }), revoke() {} },
    config: async () => ({ root: null, name: "B", mode: "test" }),
    renderDocument: render,
    host: {
      kind: "oss",
      capabilities: [CAPS.edges, CAPS.edgesPage, CAPS.queryCount, CAPS.queryFieldOr, CAPS.queryNewest, CAPS.queryOpen, CAPS.renderDocument],
      limits: BRIDGE_SERVICE_LIMITS,
    },
  });
  const requests = [
    ...[
      {}, { type: "Task" }, { prefix: "tasks/" }, { field: "progress_status=todo,doing" }, { field: "progress_status=" },
      { type: "Task", open: true }, { order: "newest", limit: 2 }, { limit: 1 },
      { limit: 501 }, { prefix: "../x" }, { field: `title=${"x".repeat(257)}` }, { cursor: "a" },
    ].map((params) => ({ type: "query", params })),
    ...["notes/a", "notes/missing", "notes/bad", "../x", longId(512), longId(513)].flatMap((docId) => [
      { type: "read", docId }, { type: "render-document", docId }, { bridge: "v1", type: "read-versioned", docId },
    ]),
    ...[{ from: "notes/" }, { from: "notes/", to: "notes/a" }, { from: "notes/", text: "a" }, { from: "notes/../a" }, { from: [] }, { after: "0:notes/a" }]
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
    // Byte for byte, key order included: a View reads the serialized reply.
    assert.equal(JSON.stringify(laptop.reply), JSON.stringify(replies.at(-1)), JSON.stringify(request));
  }
  let serial = 0;
  const ask = async (type, params) => {
    const message = { bridge: "v0", id: "page-" + ++serial, type, params };
    await host.receive({ source: frame, origin: "null", data: message });
    const { reply } = await service.handle("l", message);
    assert.deepEqual(reply, replies.pop());
    return reply;
  };
  const params = { from: "bulk/" };
  assert.equal((await ask("edges", params)).error.code, "TOO_LARGE");
  const first = (await ask("edges-page", { ...params, titles: "to" })).result;
  assert.equal(first.edges.length, 1000);
  assert.equal(first.edges[0].text, "z");
  assert.deepEqual(first.titles, { "notes/a": "A" });
  assert.ok(first.next);
  const last = (await ask("edges-page", { ...params, titles: "to", after: first.next })).result;
  assert.deepEqual(last, { edges: [first.edges.at(-1)], titles: { "notes/a": "A" } });
  assert.equal((await ask("edges-page", { ...params, after: "bogus" })).error.code, "USAGE");
  const { documentsRead: read } = await import("@superbee/operations");
  const bad = await runOperation(read, { documentId: "notes/bad" }, { store: bundle.backend }, context());
  assert.equal(bad.ok ? "ok" : bad.error.code, "validation_failed");
  const codeOf = (docId) => replies[requests.findIndex((request) => request.type === "read" && request.docId === docId)].error?.code;
  assert.equal(codeOf("notes/bad"), "RUNTIME", "stored content the operation cannot read is a host failure");
  assert.equal(codeOf(longId(512)), "NOT_FOUND", "a 512-byte id is read");
  assert.equal(codeOf(longId(513)), "USAGE", "a 513-byte id is refused before any read");
  const open = replies[requests.findIndex(({ params }) => params?.open)];
  assert.deepEqual(open.result.rows.map(({ id }) => id), ["tasks/1", "tasks/3"], "the Kind's terminal value is dropped");
  const edges = replies.find(({ id }) => id === `r${requests.findIndex(({ type }) => type === "edges")}`);
  assert.deepEqual(edges.result.edges.map(({ from, to, text }) => `${from}>${to}:${text}`), [
    "notes/a>notes/b:b", "notes/a>notes/missing:gone", "notes/b>notes/a:a", "notes/b>notes/a:a", "notes/b>notes/a:z",
  ]);
  assert.deepEqual(
    [...new Set(replies.map((reply) => reply.error?.code ?? reply.type))].sort(),
    ["FORBIDDEN", "NOT_FOUND", "RUNTIME", "USAGE", "edges:result", "query:result", "read-versioned:result", "read:result", "render-document:result"],
    "the table covers answers and each refusal both hosts give",
  );
});
