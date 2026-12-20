import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_HOST_CAPABILITIES,
  BRIDGE_SERVICE_CAPABILITIES,
  BRIDGE_SERVICE_LIMITS,
  BridgeService,
  GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_RELATIONSHIPS,
  MAX_REPLY_BYTES,
  PageBridgeLaunchAuthority,
  PageLaunchRegistry,
  mintTransientViewLaunch,
  pageLaunchAuthorizationSubject,
  SessionViewAuthorizationStore,
} from "../dist/index.js";
import {
  compareCodeUnits,
  FilesystemBackend,
  MemoryBackend,
  queryEdges,
  writeDoc,
} from "@superbee/core";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CODE_UNIT_ORDER } from "@superbee/core/string-identity-agreement";
import { MODEL_MAX_CANDIDATES, QUERY_MAX_DOCUMENTS } from "@superbee/operations";
import { QUERY_PAGE_ROWS, VIEW_QUERY_MAX_ROWS } from "@superbee/view-host/query-pages";
import { isBridgeEnvelope, parseBridgeRequest as parseShared } from "@superbee/view-host/view-requests";

/** The shared request grammar every View host parses with: the request, or null when refused. */
function parseBridgeRequest(raw) {
  const request = isBridgeEnvelope(raw) ? parseShared(raw) : null;
  return request && request.kind !== "refused" && !(request.kind === "open-page" && request.pageId === null) ? request : null;
}

test("bridge ID query and polling changes share code-unit order", async () => {
  const bundle = { root: "mem://bridge-order", backend: new MemoryBackend() };
  const bridge = new BridgeService({
    bundle,
    launches: { resolve: async () => ({ launchId: "launch", capability: "bundle-read" }), revoke() {} },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
    enablePolling: true,
  });
  await bridge.handle("launch", { bridge: "v0", type: "subscribe", id: "s" });
  for (const id of [...CODE_UNIT_ORDER].reverse()) {
    await bundle.backend.write(id, { id, frontmatter: { type: "Note" }, body: "" });
  }
  const query = await bridge.handle("launch", { bridge: "v0", type: "query", id: "q", params: {} });
  assert.deepEqual(query.reply.result.rows.map(row => row.id), CODE_UNIT_ORDER);
  const changed = await bridge.poll("launch");
  assert.equal(changed.status, "change");
  assert.deepEqual(changed.message.event.changes.map(row => row.id), CODE_UNIT_ORDER);
});

const TEST_HOST = {
  kind: "oss",
  capabilities: [...BRIDGE_SERVICE_CAPABILITIES, BRIDGE_HOST_CAPABILITIES.openPage],
  limits: BRIDGE_SERVICE_LIMITS,
};

function pollingBridge(queryHeads) {
  const backend = Object.assign(new MemoryBackend(), { queryHeads });
  let live = true;
  return new BridgeService({
    bundle: { root: "mem://poll", backend },
    launches: {
      resolve: async () => live ? { launchId: "launch", capability: "bundle-read" } : null,
      revoke() { live = false; },
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
    enablePolling: true,
  });
}

const subscribe = { bridge: "v0", type: "subscribe", id: "s" };

test("a large View follows edits and removals across delivery retries", async () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({
    id: `notes/${i}`, version: "v1", frontmatter: { title: "a".repeat(1024) },
  }));
  const bridge = pollingBridge(async () => rows);
  assert.equal((await bridge.handle("launch", subscribe)).subscribed, true);
  rows.push({ id: "notes/new", version: "v1", frontmatter: {} });
  const added = await bridge.poll("launch");
  assert.deepEqual(added.message.event, { changes: [{ id: "notes/new", version: "v1" }], removed: [] });
  rows[0].version = "v2";
  rows.splice(2, 1);
  assert.deepEqual(await bridge.poll("launch"), added);
  const next = await bridge.poll("launch", added.generation);
  assert.deepEqual(next.message.event, { changes: [{ id: "notes/0", version: "v2" }], removed: ["notes/2"] });
  assert.equal((await bridge.poll("launch", next.generation)).status, "unchanged");
  rows.splice(0, 101);
  assert.equal((await bridge.poll("launch")).status, "reload-required");
});

test("subscription memory is bounded by encoded IDs and versions and never admits a partial baseline", async () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({
    id: `${"é".repeat(420)}/${i}`, version: "v1", frontmatter: {},
  }));
  const bridge = pollingBridge(async () => rows);
  const refused = await bridge.handle("launch", subscribe);
  assert.equal(refused.reply.error.code, "TOO_LARGE");
  assert.equal((await bridge.poll("launch")).status, "reload-required");
});

test("a View closed during a poll cannot publish a late result", async () => {
  let close = false;
  const bridge = pollingBridge(async () => {
    if (close) bridge.revoke("launch");
    return [];
  });
  await bridge.handle("launch", subscribe);
  close = true;
  assert.equal((await bridge.poll("launch")).status, "reload-required");
});

test("bridge parser admits only exact bounded requests", () => {
  assert.deepEqual(
    parseBridgeRequest({
      bridge: "v0",
      type: "query",
      id: "q1",
      params: { type: "Task", open: true, limit: 25 },
    }),
    {
      kind: "query",
      bridge: "v0",
      id: "q1",
      params: { type: "Task", open: true, limit: 25 },
    },
  );
  assert.equal(
    parseBridgeRequest({
      bridge: "v0",
      type: "query",
      id: "q1",
      params: {},
      unexpected: true,
    }),
    null,
  );
  assert.equal(
    parseBridgeRequest({
      bridge: "v1",
      type: "read-versioned",
      id: "r1",
      docId: "../outside",
    })?.docId,
    "../outside",
    "the grammar bounds transport; the canonical-id check is the request's, before any operation runs",
  );
  assert.deepEqual(
    parseBridgeRequest({
      bridge: "v0",
      type: "render-document",
      id: "render-1",
      docId: "docs/one",
    }),
    {
      kind: "render-document",
      bridge: "v0",
      id: "render-1",
      docId: "docs/one",
    },
  );
  assert.equal(
    parseBridgeRequest({
      bridge: "v0",
      type: "render-document",
      id: "render-1",
      docId: "docs/one",
      html: "<p>caller supplied</p>",
    }),
    null,
    "callers cannot inject presentation bytes into a document render",
  );
});

test("edge selectors preserve exact nonblank UTF-8 bytes and retain transport bounds", () => {
  const exactValues = [
    "reviews/ordinary",
    " reviews/leading",
    "reviews/trailing ",
    "reviews/internal space",
    'reviews/"quoted"',
    "--option-like",
    "reviews/café-🚀",
    "reviews/line\nbreak",
  ];
  // A line break is fine in link text but makes no concept id, so it is a text value only.
  const exactIds = exactValues.filter((value) => !value.includes("\n"));
  for (const facet of ["from", "to"]) {
    for (const value of exactIds) {
      const parsed = parseBridgeRequest({
        bridge: "v0",
        type: "edges",
        id: `edge-${facet}`,
        params: { [facet]: value },
      });
      assert.equal(parsed?.params[facet], value, `${facet} ${JSON.stringify(value)}`);
    }
  }
  for (const text of exactValues) {
    const parsed = parseBridgeRequest({
      bridge: "v0",
      type: "edges",
      id: "edge-text",
      params: { text },
    });
    assert.equal(parsed?.params.text, text, JSON.stringify(text));
  }

  const raw1024 = `${"é".repeat(511)}x `;
  const raw1025 = `${"é".repeat(511)}xx `;
  assert.equal(Buffer.byteLength(raw1024, "utf8"), 1024);
  assert.equal(Buffer.byteLength(raw1025, "utf8"), 1025);
  for (const facet of ["from", "to", "text"]) {
    const accepted = parseBridgeRequest({
      bridge: "v0",
      type: "edges",
      id: `bound-${facet}`,
      params: { [facet]: raw1024 },
    });
    assert.equal(accepted?.params[facet], raw1024, `${facet} retains exactly 1,024 raw bytes`);
    assert.equal(
      parseBridgeRequest({
        bridge: "v0",
        type: "edges",
        id: `over-${facet}`,
        params: { [facet]: raw1025 },
      }),
      null,
      `${facet} rejects 1,025 raw bytes even when trimming would fit`,
    );
  }

  for (const facet of ["from", "to"]) {
    const one = [" reviews/one "];
    const duplicates32 = Array.from({ length: 32 }, () => " reviews/duplicate ");
    assert.deepEqual(
      parseBridgeRequest({ bridge: "v0", type: "edges", id: `one-${facet}`, params: { [facet]: one } })?.params[facet],
      one,
    );
    assert.deepEqual(
      parseBridgeRequest({ bridge: "v0", type: "edges", id: `thirty-two-${facet}`, params: { [facet]: duplicates32 } })?.params[facet],
      duplicates32,
      "transport cardinality is measured before semantic matching and preserves duplicates",
    );
    assert.equal(
      parseBridgeRequest({
        bridge: "v0",
        type: "edges",
        id: `thirty-three-${facet}`,
        params: { [facet]: [...duplicates32, " reviews/duplicate "] },
      }),
      null,
    );
  }

  const invalidParams = [
    { from: "" },
    { from: " \t\n" },
    { from: [] },
    { from: ["reviews/one", " "] },
    { from: ["reviews/one", 2] },
    { to: "" },
    { to: [] },
    { text: " \t\n" },
    // Not a canonical id or `id/` prefix: refused here with USAGE, never a Core throw (RUNTIME).
    { from: "reviews/line\nbreak" },
    { from: "../reviews/one" },
    { from: "reviews/../one" },
    { to: "reviews//one" },
    { to: "reviews/./one" },
    { from: "/reviews/one" },
    { from: "/" },
    { to: "reviews//" },
    { to: "reviews\\one" },
    { from: ["reviews/one", "reviews/../one"] },
    { to: ["reviews/one.md/two"] },
  ];
  for (const params of invalidParams) {
    assert.equal(
      parseBridgeRequest({ bridge: "v0", type: "edges", id: "invalid-edge", params }),
      null,
      JSON.stringify(params),
    );
  }
});

test("BridgeService query, graph and subscribe name malformed documents in code-unit order; edges answers without them", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-malformed-"));
  try {
    const bundle = { root, backend: new FilesystemBackend(root) };
    await writeDoc(bundle, {
      id: "tasks/good",
      frontmatter: { type: "Task", title: "Good", timestamp: "2026-08-08T00:00:00.000Z" },
      body: "[other](/tasks/other.md)",
    });
    // An agent's raw edit: an unquoted ': ' makes the YAML invalid.
    const badIds = CODE_UNIT_ORDER.filter(id => ["a-b", "a.b", "a2", "a_b", "ab"].includes(id)).map(id => `tasks/${id}`);
    for (const id of [...badIds].reverse()) {
      await writeFile(path.join(root, `${id}.md`), "---\ntype: Task\ntitle: Import: archive upload\n---\nbody\n");
    }
    const bridge = new BridgeService({
      bundle,
      launches: {
        async resolve(launchId) {
          return launchId === "launch" ? { launchId, capability: "bundle-read" } : null;
        },
        revoke() {},
      },
      config: async () => ({ root: null, name: "Test", mode: "test" }),
      renderDocument: ({ body }) => ({ html: body, bounded: false }),
      host: TEST_HOST,
      enablePolling: true,
    });
    const requests = [
      { bridge: "v0", type: "query", id: "q", params: { type: "Task" } },
      { bridge: "v0", type: "graph", id: "g", includeBodies: false },
    ];
    // `edges` is `documents.edges.v1`, as on the browser View host: a document that does not parse
    // has no links, and the reply is exactly `{ edges, count }`.
    const edges = await bridge.handle("launch", { bridge: "v0", type: "edges", id: "e", params: {} });
    assert.deepEqual(edges.reply?.result, { edges: [{ from: "tasks/good", to: "tasks/other", text: "other" }], count: 1 });
    for (const request of requests) {
      const outcome = await bridge.handle("launch", request);
      assert.equal(outcome.reply?.type, `${request.type}:result`, `${request.type}: ${JSON.stringify(outcome.reply?.error)}`);
      assert.deepEqual(outcome.reply.result.skipped.map((row) => row.id), badIds, request.type);
      assert.match(outcome.reply.result.skipped[0].reason, /mapping/, request.type);
    }
    const query = await bridge.handle("launch", requests[0]);
    assert.deepEqual(query.reply.result.rows.map((row) => row.id), ["tasks/good"]);
    const subscribed = await bridge.handle("launch", { bridge: "v0", type: "subscribe", id: "s" });
    assert.equal(subscribed.reply?.type, "subscribe:result", JSON.stringify(subscribed.reply?.error));
    // Reading the malformed document itself is a storage failure, not a malformed request.
    const read = await bridge.handle("launch", { bridge: "v0", type: "read", id: "r", docId: badIds[0] });
    assert.deepEqual(read.reply.error, { code: "RUNTIME", message: "the View request failed" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("BridgeService edge queries agree with core for exact boundary ids and relation text", async () => {
  const bundle = { root: "mem://bridge-edge-identity", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: " reviews/leading",
    frontmatter: { type: "Review", timestamp: "2026-08-08T00:00:00.000Z" },
    body: "[leading](/targets/one.md)",
  });
  await writeDoc(bundle, {
    id: "reviews/trailing ",
    frontmatter: { type: "Review", timestamp: "2026-08-08T00:00:00.000Z" },
    body: "[trailing](/targets/one.md)",
  });
  await writeDoc(bundle, {
    id: "reviews/plain",
    frontmatter: { type: "Review", timestamp: "2026-08-08T00:00:00.000Z" },
    body: "[ exact relation ](/targets/one.md) and [other](/reviews/other.md)",
  });
  const bridge = new BridgeService({
    bundle,
    launches: {
      async resolve(launchId) {
        return launchId === "launch" ? { launchId, capability: "bundle-read" } : null;
      },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });
  const filters = [
    { from: " reviews/leading" },
    { from: "reviews/trailing " },
    { to: "reviews/ " },
    { text: " exact relation " },
  ];
  for (const [index, params] of filters.entries()) {
    const direct = (await queryEdges(bundle, params)).map(({ from, to, text }) => ({ from, to, text }));
    const outcome = await bridge.handle("launch", {
      bridge: "v0",
      type: "edges",
      id: `edge-${index}`,
      params,
    });
    assert.deepEqual(outcome.reply?.result?.edges, direct, JSON.stringify(params));
    assert.equal(outcome.reply?.result?.count, direct.length, JSON.stringify(params));
  }
});

// The 0.1 bundle has no root index.md at all: the model reads it as OKF 0.1, as the writes do.
for (const row of [
  { version: "0.1", field: "status" },
  { version: "0.2", field: "superbee_progress_status" },
]) {
  test(`BridgeService query exposes logical progress_status over declared ${row.version} storage`, async () => {
    const bundle = { root: `mem://bridge-progress-${row.version}`, backend: new MemoryBackend() };
    if (row.version === "0.2") {
      await bundle.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
    }
    await writeDoc(bundle, {
      id: "conventions/task",
      frontmatter: {
        type: "Convention",
        governs: "Task",
        fields: {
          required: ["title", row.field],
          optional: [],
          values: { [row.field]: ["todo", "done"] },
        },
      },
      body: "",
    });
    await writeDoc(bundle, {
      id: "tasks/one",
      frontmatter: { type: "Task", title: "One", [row.field]: "todo" },
      body: "",
    });
    const bridge = new BridgeService({
      bundle,
      launches: {
        async resolve(launchId) {
          return launchId === "launch" ? { launchId, capability: "bundle-propose" } : null;
        },
        revoke() {},
      },
      config: async () => ({ root: null, name: "Test", mode: "test" }),
      renderDocument: ({ body }) => ({ html: body, bounded: false }),
      host: TEST_HOST,
    });
    const outcome = await bridge.handle("launch", {
      bridge: "v0",
      type: "query",
      id: "progress",
      params: { type: "Task", field: "progress_status=todo" },
    });
    assert.equal(outcome.reply?.result?.count, 1);
    const frontmatter = outcome.reply?.result?.rows?.[0]?.frontmatter;
    assert.equal(frontmatter?.progress_status, "todo");
    assert.equal(frontmatter?.[row.field], "todo", "raw coordinate remains visible");

    const untyped = await bridge.handle("launch", {
      bridge: "v0",
      type: "query",
      id: "progress-feed",
      params: { limit: 10 },
    });
    const task = untyped.reply?.result?.rows?.find((candidate) => candidate.id === "tasks/one");
    assert.equal(task?.frontmatter?.progress_status, "todo", "untyped View feeds receive the same projection");

    for (const type of ["read", "read-versioned"]) {
      const read = await bridge.handle("launch", {
        bridge: type === "read" ? "v0" : "v1",
        type,
        id: `progress-${type}`,
        docId: "tasks/one",
      });
      const doc = type === "read" ? read.reply?.result : read.reply?.result?.doc;
      assert.equal(doc?.frontmatter?.progress_status, "todo", `${type} receives the same logical projection`);
      assert.equal(doc?.frontmatter?.[row.field], "todo", `${type} preserves the raw coordinate`);
    }
  });
}

/** A bridge over `bundle` for one `bundle-read` launch, and a helper that sends one request. */
function kindBridge(bundle) {
  const bridge = new BridgeService({
    bundle,
    launches: { async resolve() { return { launchId: "launch", capability: "bundle-read" }; }, revoke() {} },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });
  let n = 0;
  return (type, extra) => bridge.handle("launch", { bridge: "v0", type, id: `k${++n}`, ...extra }).then((out) => out.reply);
}

async function kindBundle(root, conventions) {
  const bundle = { root: "mem://bridge-kinds", backend: new MemoryBackend() };
  if (root !== null) await bundle.backend.writeReserved("", "index.md", root);
  for (const [id, frontmatter] of Object.entries(conventions)) await bundle.backend.write(id, { id, frontmatter, body: "" });
  await bundle.backend.write("tasks/one", { id: "tasks/one", frontmatter: { type: "Task", title: "One", status: "todo", superbee_progress_status: "todo" }, body: "" });
  return bundle;
}
const TASK_KIND = (field) => ({ type: "Convention", governs: "Task", fields: { required: ["title", field], optional: [], values: { [field]: ["todo", "done"] } } });

test("BridgeService reads Kinds through bundles.model.v1, never a Kind loader of its own", () => {
  const source = readFileSync(new URL("../src/bridge.ts", import.meta.url), "utf8");
  assert.match(source, /bundlesModel/);
  for (const name of ["loadKinds", "buildKindRegistry"]) assert.equal(source.includes(name), false, name);
});

test("BridgeService projects the Kinds that read beside a broken declaration, as the model answers them", async () => {
  const send = kindBridge(await kindBundle("---\nokf_version: '0.2'\n---\n# B\n", {
    "conventions/task": TASK_KIND("superbee_progress_status"),
    "conventions/broken": { type: "Convention", governs: "Note", fields: 7 },
    "conventions/task-again": TASK_KIND("status"),
  }));
  const query = await send("query", { params: { type: "Task" } });
  assert.equal(query.result.rows[0].frontmatter.progress_status, "todo");
  // The first declaration of a governed type wins, as Core's registry keeps it.
  const read = await send("read", { docId: "tasks/one" });
  assert.equal(read.result.frontmatter.progress_status, "todo");
});

for (const [name, root] of [
  ["an edition the model does not read", "---\nokf_version: '0.4'\n---\n# B\n"],
  ["a root index.md that does not parse", "---\nokf_version: [\n---\n"],
]) {
  test(`BridgeService answers raw rows, with no logical Kind field, for ${name}`, async () => {
    const send = kindBridge(await kindBundle(root, { "conventions/task": TASK_KIND("superbee_progress_status") }));
    const query = await send("query", { params: { type: "Task" } });
    assert.equal(query.result?.count, 1, JSON.stringify(query));
    assert.equal(Object.hasOwn(query.result.rows[0].frontmatter, "progress_status"), false);
    const read = await send("read", { docId: "tasks/one" });
    assert.equal(read.result?.frontmatter?.superbee_progress_status, "todo", JSON.stringify(read));
    assert.equal(Object.hasOwn(read.result.frontmatter, "progress_status"), false);
  });
}

test("BridgeService answers TOO_LARGE when the bundle declares more Kinds than the model reads", async () => {
  const conventions = {};
  for (let i = 0; i <= MODEL_MAX_CANDIDATES; i++) {
    conventions[`conventions/kind-${String(i).padStart(3, "0")}`] = { type: "Convention", governs: `Kind ${i}`, fields: { required: [], optional: [] } };
  }
  const send = kindBridge(await kindBundle(null, conventions));
  const query = await send("query", { params: { type: "Task" } });
  assert.equal(query.error?.code, "TOO_LARGE", JSON.stringify(query));
});

test("BridgeService never projects v0.2 lifecycle status as workflow progress", async () => {
  const bundle = { root: "mem://bridge-lifecycle-only", backend: new MemoryBackend() };
  await bundle.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  await writeDoc(bundle, {
    id: "conventions/release",
    frontmatter: {
      type: "Convention",
      governs: "Release",
      fields: { required: ["title", "status"], optional: [], values: { status: ["draft", "stable", "deprecated"] } },
    },
    body: "",
  });
  await writeDoc(bundle, {
    id: "releases/one",
    frontmatter: { type: "Release", title: "One", status: "stable" },
    body: "",
  });
  const bridge = new BridgeService({
    bundle,
    launches: {
      async resolve() { return { launchId: "launch", capability: "bundle-read" }; },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });
  const outcome = await bridge.handle("launch", {
    bridge: "v0",
    type: "query",
    id: "lifecycle",
    params: { type: "Release" },
  });
  const frontmatter = outcome.reply?.result?.rows?.[0]?.frontmatter;
  assert.equal(frontmatter?.status, "stable");
  assert.equal(Object.hasOwn(frontmatter ?? {}, "progress_status"), false);
  const read = await bridge.handle("launch", {
    bridge: "v0",
    type: "read",
    id: "lifecycle-read",
    docId: "releases/one",
  });
  assert.equal(read.reply?.result?.frontmatter?.status, "stable");
  assert.equal(Object.hasOwn(read.reply?.result?.frontmatter ?? {}, "progress_status"), false);
});

test("invalid v0 envelopes correlate only a bounded existing id and perform no launch work", async () => {
  let launchResolutions = 0;
  const bridge = new BridgeService({
    bundle: { root: "mem://invalid-envelope", backend: new MemoryBackend() },
    launches: {
      async resolve() {
        launchResolutions += 1;
        throw new Error("invalid requests must not resolve a launch");
      },
      revoke() {},
    },
    config: async () => {
      throw new Error("invalid requests must not load configuration");
    },
    renderDocument: () => {
      throw new Error("invalid requests must not render bundle data");
    },
    host: TEST_HOST,
  });

  const id128 = "i".repeat(128);
  const correlated = [
    { bridge: "v0", type: "edges", id: "extra", params: {}, extra: true },
    { bridge: "v0", type: "host", id: "host-extra", capability: "record.open", input: {}, extra: true },
    { bridge: "v0", type: "host", id: "host-name", capability: "Record Open" },
    { bridge: "v0", type: "host", id: "host-input", capability: "record.open", input: [] },
    { bridge: "v0", type: "edges", id: "thirty-three", params: { from: Array.from({ length: 33 }, (_, i) => `reviews/${i}`) } },
    { bridge: "v0", type: "edges", id: "selector-bytes", params: { to: `x${"y".repeat(1024)}` } },
    { bridge: "v0", type: "edges", id: "not-canonical", params: { from: "reviews/../one" } },
    { bridge: "v0", type: "edges", id: "not-canonical-prefix", params: { to: ["reviews/", "reviews//"] } },
    { bridge: "v0", type: "edges", id: id128, params: { from: [] } },
  ];
  for (const request of correlated) {
    const outcome = await bridge.handle("launch", request);
    assert.deepEqual(outcome.reply, {
      bridge: "v0",
      id: request.id,
      type: "error",
      error: { code: "USAGE", message: "invalid or unsupported bridge request" },
    });
  }

  const uncorrelated = [
    null,
    [],
    {},
    { bridge: "v0", type: 1, id: "not-string-type" },
    { bridge: "v0", type: "edges", params: {} },
    { bridge: "v0", type: "edges", id: 1, params: {} },
    { bridge: "v0", type: "edges", id: "i".repeat(129), params: {} },
    { bridge: "v2", type: "edges", id: "wrong-protocol", params: {} },
  ];
  for (const request of uncorrelated) {
    const outcome = await bridge.handle("launch", request);
    assert.deepEqual(outcome.reply, {
      bridge: "v0",
      id: undefined,
      type: "error",
      error: { code: "USAGE", message: "invalid or unsupported bridge request" },
    });
  }

  const unsupported = [
    { bridge: "v0", type: "unknown", id: "unknown" },
    { bridge: "v0", type: "graph.model", id: "graph-model" },
    { bridge: "v1", type: "unknown", id: "v1-invalid" },
    { bridge: "v1", type: "action.propose", requestId: "propose", action: {} },
    { bridge: "v0", type: "delete", id: "i".repeat(129) },
  ];
  for (const request of unsupported) {
    const outcome = await bridge.handle("launch", request);
    const id = request.requestId ?? request.id;
    assert.deepEqual(outcome.reply, {
      bridge: request.bridge,
      id: id.length <= 128 ? id : undefined,
      type: "error",
      error: { code: "FORBIDDEN", message: "this host does not offer the requested bridge operation" },
    }, JSON.stringify(request));
  }
  assert.equal(launchResolutions, 0);
});

test("hello declares the host descriptor and the reserved host request is refused unless a handler is registered", async () => {
  const bundle = { root: "mem://bridge-host", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "docs/one",
    frontmatter: { type: "Doc", title: "One", timestamp: "2026-08-02T00:00:00.000Z" },
    body: "Body",
  });
  const launches = {
    async resolve(launchId) {
      return launchId === "launch" ? { launchId, capability: "bundle-read" } : null;
    },
    revoke() {},
  };
  const base = {
    bundle,
    launches,
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
  };
  const plain = new BridgeService({ ...base, host: TEST_HOST });
  const hello = await plain.handle("launch", { bridge: "v0", type: "hello", id: "h" });
  assert.deepEqual(hello.reply.result.host, {
    kind: "oss",
    capabilities: [...TEST_HOST.capabilities].sort(),
    limits: { query: 500, edges: 1000, graphDocuments: 1000, graphRelationships: 10_000, replyBytes: 2 * 1024 * 1024 },
  });
  assert.equal(hello.reply.result.grant, "read");
  assert.equal(hello.reply.result.actionProtocol, undefined);
  const writable = new BridgeService({ ...base, host: TEST_HOST,
    config: async () => ({ root: null, name: "Test", mode: "dir" }),
    launches: { async resolve(launchId) { return { launchId, capability: "bundle-propose" }; }, revoke() {} },
  });
  const writableHello = await writable.handle("launch", { bridge: "v0", type: "hello", id: "write" });
  assert.equal(writableHello.reply.result.actionProtocol, "v1");
  assert.deepEqual(writableHello.reply.result.actions, ["document.set-field", "document.set-body", "document.update"]);

  for (const name of ["query.kind-projection", "query.field-or", "query.open", "query.count", "query.newest", "edges", "graph", "render-document"]) {
    assert.ok(hello.reply.result.host.capabilities.includes(name), name);
  }
  assert.equal(hello.reply.result.host.capabilities.includes("subscribe-deltas"), false);

  const refused = await plain.handle("launch", { bridge: "v0", type: "host", id: "x", capability: "record.open", input: { documentId: "docs/one" } });
  assert.deepEqual(refused.reply, {
    bridge: "v0",
    id: "x",
    type: "error",
    error: { code: "FORBIDDEN", message: "this host does not offer the requested capability" },
  });
  const prototypeKey = await plain.handle("launch", { bridge: "v0", type: "host", id: "proto", capability: "constructor" });
  assert.equal(prototypeKey.reply.error.code, "FORBIDDEN", "handler lookup never reads inherited object keys");

  const seen = [];
  const hostHandlers = {
    "record.open": async (request) => {
      seen.push(request);
      if (request.input?.documentId !== "docs/one") return { ok: false, code: "NOT_FOUND", message: "no such document" };
      return { ok: true, output: { opened: true } };
    },
  };
  const extended = new BridgeService({ ...base, host: TEST_HOST, hostHandlers });
  const advertised = await extended.handle("launch", { bridge: "v0", type: "hello", id: "h2" });
  assert.ok(advertised.reply.result.host.capabilities.includes("record.open"), "a registered handler is always advertised");
  const opened = await extended.handle("launch", { bridge: "v0", type: "host", id: "open", capability: "record.open", input: { documentId: "docs/one" } });
  assert.deepEqual(opened.reply, {
    bridge: "v0",
    id: "open",
    type: "host:result",
    result: { capability: "record.open", output: { opened: true } },
  });
  assert.deepEqual(seen[0].launch, { launchId: "launch", capability: "bundle-read" });
  const missing = await extended.handle("launch", { bridge: "v0", type: "host", id: "missing", capability: "record.open", input: { documentId: "docs/none" } });
  assert.equal(missing.reply.error.code, "NOT_FOUND");
  const noInput = await extended.handle("launch", { bridge: "v0", type: "host", id: "no-input", capability: "record.open" });
  assert.equal(noInput.reply.error.code, "NOT_FOUND");
  assert.equal(seen[2].input, undefined);

  const oversized = await extended.handle("launch", {
    bridge: "v0",
    type: "host",
    id: "big",
    capability: "record.open",
    input: { documentId: "x".repeat(64 * 1024) },
  });
  assert.equal(oversized.reply.error.code, "USAGE", "a host request above 64 KiB is malformed, not forwarded");

  const noAccess = new BridgeService({
    ...base,
    launches: { async resolve(launchId) { return { launchId, capability: "none" }; }, revoke() {} },
    host: TEST_HOST,
    hostHandlers,
  });
  const denied = await noAccess.handle("launch", { bridge: "v0", type: "host", id: "none", capability: "record.open", input: { documentId: "docs/one" } });
  assert.equal(denied.reply.error.code, "FORBIDDEN", "host extensions require a bundle-data grant");
});

test("bridge runtime failures preserve classification without exposing storage diagnostics", async () => {
  const backend = new MemoryBackend();
  Object.defineProperty(backend, "read", {
    configurable: true,
    value: async () => {
      throw new Error("SECRET_BRIDGE_SENTINEL /private/bridge/path");
    },
  });
  const bridge = new BridgeService({
    bundle: { root: "mem://bridge-redaction", backend },
    launches: {
      async resolve(launchId) {
        return { launchId, capability: "bundle-read" };
      },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });

  const outcome = await bridge.handle("launch", {
    bridge: "v0",
    type: "read",
    id: "redaction",
    docId: "docs/secret",
  });
  assert.equal(outcome.reply?.error?.code, "RUNTIME");
  assert.equal(outcome.reply?.error?.message, "the View request failed");
  assert.equal(JSON.stringify(outcome).includes("SECRET_BRIDGE_SENTINEL"), false);
  assert.equal(JSON.stringify(outcome).includes("/private/bridge/path"), false);
});

test("session authorization keys approval to the complete active-View subject", async () => {
  const store = new SessionViewAuthorizationStore();
  const subject = {
    sourceKind: "registered",
    registryId: "views-registry/a",
    contentVersion: "sha256:a",
    contentType: "text/html; charset=utf-8",
    capability: "bundle-read",
    execution: "active",
    policyVersion: "active-view-v1",
  };
  assert.equal(await store.isAuthorized(subject), false);
  await store.authorize(subject);
  assert.equal(await store.isAuthorized(subject), true);
  assert.equal(
    await store.isAuthorized({ ...subject, capability: "bundle-propose" }),
    false,
  );
});

test("transient active Views have exact-byte identity and process-local authorization", async () => {
  const bundle = { root: "mem://transient-view", backend: new MemoryBackend() };
  const launches = new PageLaunchRegistry();
  const authorizations = new SessionViewAuthorizationStore();
  const launch = mintTransientViewLaunch(bundle, launches, {
    title: "Transient proof",
    html: "<!doctype html><script>parent.postMessage({bridge:'v0',type:'hello',id:'h'}, '*')</script>",
  });
  assert.equal(launch.sourceKind, "transient");
  assert.equal(launch.bundleIdentity, bundle.root);
  assert.match(launch.contentVersion, /^sha256:/);
  assert.equal("registryId" in launch, false, "transient identity never fabricates a registry id");

  const authority = new PageBridgeLaunchAuthority(
    bundle,
    launches,
    new SessionViewAuthorizationStore(),
    authorizations,
  );
  assert.equal(await authority.resolve(launch.launchId, true), null);
  await authorizations.authorize(pageLaunchAuthorizationSubject(launch));
  assert.deepEqual(await authority.resolve(launch.launchId, true), {
    launchId: launch.launchId,
    capability: "bundle-read",
  });

  const differentBundle = {
    root: "mem://different-bundle",
    backend: new MemoryBackend(),
  };
  const wrongAuthority = new PageBridgeLaunchAuthority(
    differentBundle,
    launches,
    new SessionViewAuthorizationStore(),
    authorizations,
  );
  assert.equal(await wrongAuthority.resolve(launch.launchId, true), null);
});

test("bridge authority never reuses registered approval for a transient View by default", async () => {
  const bundle = { root: "mem://transient-default-auth", backend: new MemoryBackend() };
  const launches = new PageLaunchRegistry();
  const registeredAuthorizations = new SessionViewAuthorizationStore();
  const launch = mintTransientViewLaunch(bundle, launches, {
    title: "Transient isolation proof",
    html: "<!doctype html><p>Transient</p>",
  });
  await registeredAuthorizations.authorize(pageLaunchAuthorizationSubject(launch));

  const authority = new PageBridgeLaunchAuthority(
    bundle,
    launches,
    registeredAuthorizations,
  );
  assert.equal(
    await authority.resolve(launch.launchId, true),
    null,
    "omitting a transient store must create an isolated session store, not reuse registered approval",
  );
});

test("bridge polling retains a bounded change until acknowledgement and stays read-only when configured", async () => {
  const bundle = { root: "mem://bridge-poll", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "tasks/one",
    frontmatter: {
      type: "Task",
      title: "One",
      status: "todo",
      timestamp: "2026-07-26T12:00:00.000Z",
    },
    body: "",
  });
  let current = true;
  const launches = {
    async resolve(launchId, requireAuthorization) {
      return launchId === "launch" && current && requireAuthorization
        ? { launchId, capability: "bundle-read" }
        : null;
    },
    revoke() {
      current = false;
    },
  };
  const bridge = new BridgeService({
    bundle,
    launches,
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
    enablePolling: true,
  });

  const versionedRead = await bridge.handle("launch", {
    bridge: "v1",
    type: "read-versioned",
    id: "action",
    docId: "tasks/one",
  });
  assert.equal(versionedRead.reply.type, "read-versioned:result", "a read-only host still answers the v1 read");
  assert.equal(versionedRead.reply.result.doc.id, "tasks/one");
  const proposal = await bridge.handle("launch", {
    bridge: "v1",
    type: "action.propose",
    requestId: "propose",
    action: { kind: "document.set-field", docId: "tasks/one", field: "status", value: "done", expectedVersion: versionedRead.reply.result.version },
  });
  assert.deepEqual(proposal.reply, {
    bridge: "v1",
    id: "propose",
    type: "error",
    error: { code: "FORBIDDEN", message: "this host does not offer the requested bridge operation" },
  }, "a write reaching the read service is refused, never dropped");

  const subscribed = await bridge.handle("launch", {
    bridge: "v0",
    type: "subscribe",
    id: "subscribe",
  });
  assert.equal(subscribed.subscribed, true);
  assert.deepEqual(await bridge.poll("launch"), { status: "unchanged" });

  await writeDoc(bundle, {
    id: "tasks/one",
    frontmatter: {
      type: "Task",
      title: "One",
      status: "done",
      timestamp: "2026-07-26T12:01:00.000Z",
    },
    body: "",
  });
  const changed = await bridge.poll("launch");
  assert.equal(changed.status, "change");
  assert.deepEqual(changed.message.event.changes.map((entry) => entry.id), ["tasks/one"]);
  assert.deepEqual(
    await bridge.poll("launch"),
    changed,
    "delivery failure cannot silently advance the server-owned baseline",
  );
  assert.deepEqual(
    await bridge.poll("launch", changed.generation),
    { status: "unchanged" },
  );
  assert.deepEqual(await bridge.poll("launch", changed.generation), {
    status: "reload-required",
    message: "the View poll acknowledgement did not match the pending generation",
  });
  assert.equal(current, false);
});

test("render-document reads one canonical version, bounds it, and revalidates the launch", async () => {
  const bundle = { root: "mem://bridge-render", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "docs/one",
    frontmatter: { type: "Doc", title: "One", timestamp: "2026-08-02T00:00:00.000Z" },
    body: "# One\n\nBody",
  });
  let current = true;
  let revokeDuringRender = false;
  const calls = [];
  const bridge = new BridgeService({
    bundle,
    launches: {
      async resolve(launchId) {
        return launchId === "launch" && current
          ? { launchId, capability: "bundle-read" }
          : null;
      },
      revoke() {
        current = false;
      },
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument(document) {
      calls.push(document);
      if (revokeDuringRender) current = false;
      return { html: `<article>${document.body}</article>`, bounded: false };
    },
    host: TEST_HOST,
  });

  const rendered = await bridge.handle("launch", {
    bridge: "v0",
    type: "render-document",
    id: "render",
    docId: "docs/one",
  });
  assert.deepEqual(calls, [{ id: "docs/one", body: "# One\n\nBody\n" }]);
  assert.deepEqual(rendered.reply.result.document.id, "docs/one");
  assert.match(rendered.reply.result.document.version, /^sha256:/);
  assert.equal(rendered.reply.result.html, "<article># One\n\nBody\n</article>");
  assert.equal(rendered.reply.result.bounded, false);

  const missing = await bridge.handle("launch", {
    bridge: "v0",
    type: "render-document",
    id: "missing",
    docId: "docs/missing",
  });
  assert.equal(missing.reply.error.code, "NOT_FOUND");
  assert.doesNotMatch(JSON.stringify(missing.reply), /ENOENT|mem:\/\//);

  revokeDuringRender = true;
  const revoked = await bridge.handle("launch", {
    bridge: "v0",
    type: "render-document",
    id: "revoked",
    docId: "docs/one",
  });
  assert.equal(revoked.reply.error.code, "REVOKED");
  assert.doesNotMatch(JSON.stringify(revoked.reply), /<article>/);
});

function graphBridge(bundle, capability = "bundle-read") {
  return new BridgeService({
    bundle,
    launches: {
      async resolve(launchId) {
        return launchId === "launch" ? { launchId, capability } : null;
      },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });
}

test("graph parser admits only the exact envelope with an optional boolean includeBodies", () => {
  assert.deepEqual(
    parseBridgeRequest({ bridge: "v0", type: "graph", id: "g" }),
    { kind: "graph", bridge: "v0", id: "g", includeBodies: false },
  );
  assert.deepEqual(
    parseBridgeRequest({ bridge: "v0", type: "graph", id: "g", includeBodies: true }),
    { kind: "graph", bridge: "v0", id: "g", includeBodies: true },
  );
  assert.deepEqual(
    parseBridgeRequest({ bridge: "v0", type: "graph", id: "g", includeBodies: false }),
    { kind: "graph", bridge: "v0", id: "g", includeBodies: false },
  );
  for (const raw of [
    { bridge: "v0", type: "graph", id: "g", includeBodies: "true" },
    { bridge: "v0", type: "graph", id: "g", includeBodies: 1 },
    { bridge: "v0", type: "graph", id: "g", includeBodies: null },
    { bridge: "v0", type: "graph", id: "g", params: {} },
    { bridge: "v0", type: "graph", id: "g", model: true },
    { bridge: "v0", type: "graph" },
    { bridge: "v1", type: "graph", id: "g" },
  ]) {
    assert.equal(parseBridgeRequest(raw), null, JSON.stringify(raw));
  }
});

test("graph answers the whole bundle with projected heads, relationships and counts, and no model", async () => {
  const bundle = { root: "mem://bridge-graph-shape", backend: new MemoryBackend() };
  await bundle.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  await writeDoc(bundle, {
    id: "conventions/task",
    frontmatter: {
      type: "Convention",
      governs: "Task",
      fields: {
        required: ["title", "superbee_progress_status"],
        optional: [],
        values: { superbee_progress_status: ["todo", "done"] },
      },
    },
    body: "",
  });
  await writeDoc(bundle, {
    id: "tasks/one",
    frontmatter: { type: "Task", title: "One", superbee_progress_status: "todo" },
    body: "Blocked by [two](/tasks/two.md) and [the note](/notes/alpha.md).",
  });
  await writeDoc(bundle, {
    id: "tasks/two",
    frontmatter: { type: "Task", title: "Two", superbee_progress_status: "done" },
    body: "",
  });
  await writeDoc(bundle, {
    id: "notes/alpha",
    frontmatter: { type: "Note", title: "Alpha" },
    body: "See [one](/tasks/one.md).",
  });
  const bridge = graphBridge(bundle);
  const outcome = await bridge.handle("launch", { bridge: "v0", type: "graph", id: "g" });
  assert.equal(outcome.reply?.type, "graph:result");
  const result = outcome.reply.result;
  assert.deepEqual(Object.keys(result).sort(), ["counts", "documents", "okfVersion", "relationships"]);
  assert.equal(result.okfVersion, "0.2");
  assert.equal(Object.hasOwn(result, "model"), false, "OSS answers graph without a model");
  assert.equal(Object.hasOwn(result, "definitions"), false, "OSS answers graph without definitions");

  assert.deepEqual(
    result.documents.map((row) => row.id),
    ["conventions/task", "notes/alpha", "tasks/one", "tasks/two"],
    "documents are the complete bundle in id order",
  );
  for (const row of result.documents) {
    assert.deepEqual(Object.keys(row).sort(), ["frontmatter", "id", "version"], row.id);
    assert.match(row.version, /^sha256:/);
  }
  const one = result.documents.find((row) => row.id === "tasks/one");
  assert.equal(one.frontmatter.progress_status, "todo", "graph documents receive the same logical projection as query");
  assert.equal(one.frontmatter.superbee_progress_status, "todo", "raw coordinate remains visible");

  const expectedEdges = (await queryEdges(bundle, {})).map(({ from, to, text }) => ({ from, to, text }));
  assert.deepEqual(result.relationships, expectedEdges);
  assert.deepEqual(result.relationships, [
    { from: "notes/alpha", to: "tasks/one", text: "one" },
    { from: "tasks/one", to: "notes/alpha", text: "the note" },
    { from: "tasks/one", to: "tasks/two", text: "two" },
  ]);
  assert.deepEqual(result.counts, { documents: 4, relationships: 3 });
});

test("graph carries bodies only when includeBodies is true on a launch that may read", async () => {
  const bundle = { root: "mem://bridge-graph-bodies", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "notes/alpha",
    frontmatter: { type: "Note", title: "Alpha" },
    body: "# Alpha\n\nBody text.",
  });
  await writeDoc(bundle, {
    id: "notes/beta",
    frontmatter: { type: "Note", title: "Beta" },
    body: "",
  });

  for (const capability of ["bundle-read", "bundle-propose"]) {
    const bridge = graphBridge(bundle, capability);
    const withBodies = await bridge.handle("launch", { bridge: "v0", type: "graph", id: "b", includeBodies: true });
    assert.equal(withBodies.reply?.type, "graph:result", capability);
    assert.deepEqual(
      withBodies.reply.result.documents.map((row) => [row.id, row.body]),
      // Every backend reports the canonical serialized body, so an authored "" reads back as
      // the serializer's "\n". The claim is unchanged: the empty-bodied doc is still a row.
      [["notes/alpha", "# Alpha\n\nBody text.\n"], ["notes/beta", "\n"]],
      `${capability} receives every body, including the empty one`,
    );
    for (const row of withBodies.reply.result.documents) {
      assert.match(row.version, /^sha256:/);
    }
    for (const request of [
      { bridge: "v0", type: "graph", id: "no-flag" },
      { bridge: "v0", type: "graph", id: "false-flag", includeBodies: false },
    ]) {
      const heads = await bridge.handle("launch", request);
      assert.equal(heads.reply?.type, "graph:result", request.id);
      for (const row of heads.reply.result.documents) {
        assert.equal(Object.hasOwn(row, "body"), false, `${request.id} never carries a body key`);
      }
    }
  }

  const noAccess = graphBridge(bundle, "none");
  for (const includeBodies of [true, false]) {
    const refused = await noAccess.handle("launch", { bridge: "v0", type: "graph", id: "denied", includeBodies });
    assert.equal(refused.reply?.error?.code, "FORBIDDEN", "graph is data-bearing and needs a read-capable launch");
    assert.doesNotMatch(JSON.stringify(refused.reply), /Body text/);
  }
});

test("graph refuses bundles over the declared document and relationship limits with TOO_LARGE", async () => {
  assert.equal(GRAPH_MAX_DOCUMENTS, 1000);
  assert.equal(GRAPH_MAX_RELATIONSHIPS, 10_000);
  assert.equal(MAX_REPLY_BYTES, 2 * 1024 * 1024);

  const documents = { root: "mem://bridge-graph-too-many-documents", backend: new MemoryBackend() };
  for (let index = 0; index < GRAPH_MAX_DOCUMENTS; index += 1) {
    await writeDoc(documents, {
      id: `notes/${String(index).padStart(4, "0")}`,
      frontmatter: { type: "Note", title: `Note ${index}` },
      body: "",
    });
  }
  const atLimit = await graphBridge(documents).handle("launch", { bridge: "v0", type: "graph", id: "at-limit" });
  assert.equal(atLimit.reply?.type, "graph:result");
  assert.equal(atLimit.reply.result.counts.documents, GRAPH_MAX_DOCUMENTS, "exactly the limit is answered");
  await writeDoc(documents, { id: "notes/overflow", frontmatter: { type: "Note", title: "Overflow" }, body: "" });
  const overDocuments = await graphBridge(documents).handle("launch", { bridge: "v0", type: "graph", id: "over" });
  assert.deepEqual(overDocuments.reply, {
    bridge: "v0",
    id: "over",
    type: "error",
    error: { code: "TOO_LARGE", message: `the graph exceeded ${GRAPH_MAX_DOCUMENTS} documents` },
  });

  const relationships = { root: "mem://bridge-graph-too-many-relationships", backend: new MemoryBackend() };
  const links = Array.from({ length: GRAPH_MAX_RELATIONSHIPS + 1 }, (_, index) => `[t${index}](/targets/${index}.md)`);
  await writeDoc(relationships, {
    id: "notes/hub",
    frontmatter: { type: "Note", title: "Hub" },
    body: links.join("\n"),
  });
  const overRelationships = await graphBridge(relationships).handle("launch", { bridge: "v0", type: "graph", id: "edges" });
  assert.deepEqual(overRelationships.reply, {
    bridge: "v0",
    id: "edges",
    type: "error",
    error: { code: "TOO_LARGE", message: `the graph exceeded ${GRAPH_MAX_RELATIONSHIPS} relationships` },
  });
});

test("graph replies above the 2 MiB reply limit answer TOO_LARGE through the shared reply check", async () => {
  const bundle = { root: "mem://bridge-graph-reply-bytes", backend: new MemoryBackend() };
  const body = "x".repeat(800 * 1024);
  for (const id of ["notes/one", "notes/two", "notes/three"]) {
    await writeDoc(bundle, { id, frontmatter: { type: "Note", title: id }, body });
  }
  const bridge = graphBridge(bundle);
  const heads = await bridge.handle("launch", { bridge: "v0", type: "graph", id: "heads" });
  assert.equal(heads.reply?.type, "graph:result", "the head-only graph stays under the reply limit");
  assert.equal(heads.reply.result.counts.documents, 3);
  const bodies = await bridge.handle("launch", { bridge: "v0", type: "graph", id: "bodies", includeBodies: true });
  assert.deepEqual(bodies.reply, {
    bridge: "v0",
    id: "bodies",
    type: "error",
    error: { code: "TOO_LARGE", message: "the bridge reply exceeded the 2 MiB safety limit" },
  });
});

test("a host at this contract declares graph, and a well-formed unknown v0 type is refused, not dropped", async () => {
  // A host built before the host descriptor parsed nothing for `graph` and answered the USAGE
  // error it gave every unknown v0 type (confirmed against origin/main 2c82296e). A host at this
  // contract lists `graph` in `hello.host.capabilities` and refuses a well-formed v0 envelope
  // of a type it does not offer with FORBIDDEN, so a View feature-detects by the descriptor
  // first and by the reply code second. Neither path resolves a launch.
  let launchResolutions = 0;
  const service = new BridgeService({
    bundle: { root: "mem://bridge-graph-declared-host", backend: new MemoryBackend() },
    launches: {
      async resolve(launchId) {
        launchResolutions += 1;
        return launchId === "launch" ? { launchId, capability: "bundle-read" } : null;
      },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });
  const hello = await service.handle("launch", { bridge: "v0", type: "hello", id: "hello" });
  assert.equal(hello.reply?.type, "hello:result");
  assert.ok(hello.reply.result.host.capabilities.includes(BRIDGE_HOST_CAPABILITIES.graph), "graph is declared");
  assert.equal(hello.reply.result.host.capabilities.includes(BRIDGE_HOST_CAPABILITIES.graphModel), false, "no model owner yet");
  assert.equal(hello.reply.result.host.limits.graphDocuments, GRAPH_MAX_DOCUMENTS);
  assert.equal(hello.reply.result.host.limits.graphRelationships, GRAPH_MAX_RELATIONSHIPS);
  const resolutionsAfterHello = launchResolutions;
  assert.ok(resolutionsAfterHello > 0, "hello is data-bearing and resolves the launch");
  for (const request of [
    { bridge: "v0", type: "graph-unsupported", id: "older-1" },
    { bridge: "v0", type: "graph-unsupported", id: "older-2", includeBodies: true },
  ]) {
    assert.deepEqual(await service.handle("launch", request), {
      reply: {
        bridge: "v0",
        id: request.id,
        type: "error",
        error: { code: "FORBIDDEN", message: "this host does not offer the requested bridge operation" },
      },
    });
  }
  assert.equal(launchResolutions, resolutionsAfterHello, "an unsupported type never resolves a launch");
});

test("graph with bodies refuses a document body a plain read would refuse", async () => {
  const bundle = { root: "mem://bridge-graph-big-body", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "docs/big",
    frontmatter: { type: "Note", title: "Big" },
    body: "# big\n\n" + "x".repeat(1024 * 1024 + 10),
  });
  const bridge = graphBridge(bundle, "bundle-read");
  const read = await bridge.handle("launch", { bridge: "v0", id: "r", type: "read", docId: "docs/big" });
  assert.equal(read.reply?.error?.code, "TOO_LARGE");
  const graph = await bridge.handle("launch", { bridge: "v0", id: "g", type: "graph", includeBodies: true });
  assert.equal(graph.reply?.error?.code, "TOO_LARGE");
  assert.deepEqual(Object.keys(graph.reply).sort(), ["bridge", "error", "id", "type"]);
  const heads = await bridge.handle("launch", { bridge: "v0", id: "h", type: "graph" });
  assert.equal(heads.reply?.type, "graph:result", "heads alone stay answerable");
});

test("frame.resize is a registered host capability, and a host that embeds the View passes frame and theme through hello", async () => {
  assert.equal(BRIDGE_HOST_CAPABILITIES.frameResize, "frame.resize");
  const registry = readFileSync(new URL("../../../docs/VIEW-PROTOCOL.md", import.meta.url), "utf8");
  assert.ok(/^\| `frame\.resize` \|/m.test(registry), "the protocol registry carries the frame.resize row");
  assert.ok(registry.includes("`frame` is `{ \"title\": \"host\", \"height\": \"content\", \"maxHeight\": <px> }`"));
  const frame = { title: "host", height: "content", maxHeight: 16000 };
  const theme = {
    scheme: "light",
    ground: "#fff",
    surface: "#fff",
    text: "#111",
    muted: "#666",
    accent: "#06c",
    border: "#ddd",
    focus: "#06c",
    fontSans: "sans-serif",
    fontDisplay: "sans-serif",
    fontMono: "monospace",
    radius: "2px",
    spacing: "8px",
  };
  const service = new BridgeService({
    bundle: { root: "mem://bridge-frame-theme", backend: new MemoryBackend() },
    launches: {
      async resolve(launchId) {
        return launchId === "launch" ? { launchId, capability: "bundle-read" } : null;
      },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: { ...TEST_HOST, frame, theme },
  });
  const hello = await service.handle("launch", { bridge: "v0", type: "hello", id: "hello" });
  assert.deepEqual(hello.reply.result.host.frame, frame);
  assert.deepEqual(hello.reply.result.host.theme, theme);
  const plain = new BridgeService({
    bundle: { root: "mem://bridge-no-frame", backend: new MemoryBackend() },
    launches: {
      async resolve(launchId) {
        return launchId === "launch" ? { launchId, capability: "bundle-read" } : null;
      },
      revoke() {},
    },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: TEST_HOST,
  });
  const bare = await plain.handle("launch", { bridge: "v0", type: "hello", id: "hello" });
  assert.equal("frame" in bare.reply.result.host, false, "the OSS shell declares no frame");
  assert.equal("theme" in bare.reply.result.host, false, "the OSS shell declares no theme");
});

const NEWEST_FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/query-newest-order.json", import.meta.url), "utf8"));

function newestBridge(bundle, capabilities = TEST_HOST.capabilities) {
  return new BridgeService({
    bundle,
    launches: { async resolve(launchId) { return { launchId, capability: "bundle-read" }; }, revoke() {} },
    config: async () => ({ root: null, name: "Test", mode: "test" }),
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    host: { ...TEST_HOST, capabilities },
  });
}

test("query parser admits order id and newest and refuses every other order value and cursor", () => {
  for (const order of ["id", "newest"]) {
    assert.deepEqual(
      parseBridgeRequest({ bridge: "v0", type: "query", id: "q", params: { type: "Task", order, limit: 5 } }),
      { kind: "query", bridge: "v0", id: "q", params: { type: "Task", order, limit: 5 } },
    );
  }
  for (const order of ["oldest", "NEWEST", "Newest", " newest", "", null, 1, true, ["newest"], { by: "newest" }]) {
    assert.equal(parseBridgeRequest({ bridge: "v0", type: "query", id: "q", params: { order } }), null, JSON.stringify(order));
  }
  assert.equal(
    parseBridgeRequest({ bridge: "v0", type: "query", id: "q", params: { order: "newest", cursor: "abc" } }),
    null,
    "the cursor is a separate, unshipped capability; it stays an unknown key",
  );
});

test("query.newest is a service capability declared in hello", async () => {
  assert.equal(BRIDGE_HOST_CAPABILITIES.queryNewest, "query.newest");
  assert.ok(BRIDGE_SERVICE_CAPABILITIES.includes("query.newest"));
  const bundle = { root: "mem://bridge-newest-hello", backend: new MemoryBackend() };
  const hello = await newestBridge(bundle).handle("launch", { bridge: "v0", type: "hello", id: "h" });
  assert.ok(hello.reply.result.host.capabilities.includes("query.newest"));
});

test("unknown order values, cursor, and order on a host without query.newest answer USAGE", async () => {
  const bundle = { root: "mem://bridge-newest-usage", backend: new MemoryBackend() };
  await writeDoc(bundle, { id: "docs/one", frontmatter: { type: "Note", title: "One" }, body: "" });
  const usage = (id) => ({
    bridge: "v0",
    id,
    type: "error",
    error: { code: "USAGE", message: "invalid or unsupported bridge request" },
  });
  const bridge = newestBridge(bundle);
  for (const [id, params] of [
    ["oldest", { order: "oldest" }],
    ["empty", { order: "" }],
    ["number", { order: 1 }],
    ["cursor", { order: "newest", cursor: "eyJ2IjoxfQ" }],
  ]) {
    assert.deepEqual((await bridge.handle("launch", { bridge: "v0", type: "query", id, params })).reply, usage(id));
  }

  const without = newestBridge(bundle, TEST_HOST.capabilities.filter((name) => name !== "query.newest"));
  const hello = await without.handle("launch", { bridge: "v0", type: "hello", id: "h" });
  assert.equal(hello.reply.result.host.capabilities.includes("query.newest"), false);
  for (const order of ["newest", "id"]) {
    assert.deepEqual(
      (await without.handle("launch", { bridge: "v0", type: "query", id: `no-${order}`, params: { order } })).reply,
      usage(`no-${order}`),
      `a host that does not declare query.newest refuses order: ${order}`,
    );
  }
  const plain = await without.handle("launch", { bridge: "v0", type: "query", id: "plain", params: {} });
  assert.deepEqual(plain.reply.result.rows.map((row) => row.id), ["docs/one"], "order-less queries are unchanged");
});

test("a host without query.field-or or query.open refuses those features with USAGE instead of ignoring them", async () => {
  const bundle = { root: "mem://bridge-refuse-not-degrade", backend: new MemoryBackend() };
  await writeDoc(bundle, { id: "docs/one", frontmatter: { type: "Note", title: "One" }, body: "" });
  await writeDoc(bundle, { id: "docs/two", frontmatter: { type: "Memo", title: "Two" }, body: "" });
  const query = async (bridge, id, params) => (await bridge.handle("launch", { bridge: "v0", type: "query", id, params })).reply;

  const full = newestBridge(bundle);
  assert.deepEqual((await query(full, "or", { field: "type=Note,Memo" })).result.rows.map((row) => row.id), ["docs/one", "docs/two"]);
  assert.equal((await query(full, "open", { open: true })).result.count, 2, "the declaring host still honors open");

  const less = newestBridge(bundle, TEST_HOST.capabilities.filter((name) => name !== "query.field-or" && name !== "query.open"));
  for (const [id, params] of [["or", { field: "type=Note,Memo" }], ["or-spaced", { field: "type= Note , Memo" }], ["open", { open: true }]]) {
    const reply = await query(less, id, params);
    assert.equal(reply.type, "error", id);
    assert.equal(reply.id, id);
    assert.equal(reply.error.code, "USAGE", id);
  }
  for (const [id, params, expected] of [
    ["single", { field: "type=Note" }, ["docs/one"]],
    ["trailing-comma", { field: "type=Note," }, ["docs/one"]],
    ["no-key", { field: "=Note,Memo" }, ["docs/one", "docs/two"]],
    ["open-false", { open: false }, ["docs/one", "docs/two"]],
  ]) {
    assert.deepEqual((await query(less, id, params)).result.rows.map((row) => row.id), expected, `${id} names one value or none and is answered`);
  }
});

test("read and read-versioned of a missing document answer NOT_FOUND", async () => {
  const bundle = { root: "mem://bridge-read-missing", backend: new MemoryBackend() };
  await writeDoc(bundle, { id: "docs/one", frontmatter: { type: "Note", title: "One" }, body: "" });
  const bridge = newestBridge(bundle);
  for (const [bridgeVersion, type] of [["v0", "read"], ["v1", "read-versioned"]]) {
    const reply = (await bridge.handle("launch", { bridge: bridgeVersion, type, id: "m", docId: "docs/missing" })).reply;
    assert.deepEqual(reply, {
      bridge: bridgeVersion,
      id: "m",
      type: "error",
      // The operation's own refusal message: `documents.read.v1` answers every read.
      error: { code: "NOT_FOUND", message: "The document was not found." },
    }, type);
  }
});

test("a query reply cut short by its cap says more: true, and a whole reply carries no more key", async () => {
  const bundle = { root: "mem://bridge-more", backend: new MemoryBackend() };
  for (const id of ["docs/a", "docs/b", "docs/c"]) await writeDoc(bundle, { id, frontmatter: { type: "Note", title: id }, body: "" });
  const bridge = newestBridge(bundle);
  const query = async (params) => (await bridge.handle("launch", { bridge: "v0", type: "query", id: "q", params })).reply.result;
  const cut = await query({ limit: 2 });
  assert.equal(cut.rows.length, 2);
  assert.equal(cut.count, 3);
  assert.equal(cut.more, true);
  for (const params of [{}, { limit: 3 }, { limit: 0 }, { order: "newest" }]) {
    assert.equal(Object.hasOwn(await query(params), "more"), false, JSON.stringify(params));
  }
  assert.equal((await query({ order: "newest", limit: 1 })).more, true);
});

/** A bundle of `n` Tasks, `tasks/0000`..., whose status cycles todo, blocked, done (done is terminal). */
async function taskBundle(root, n) {
  const bundle = { root, backend: new MemoryBackend() };
  await bundle.backend.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n# Bundle\n");
  await writeDoc(bundle, {
    id: "conventions/task",
    frontmatter: {
      type: "Convention",
      governs: "Task",
      fields: { required: ["title", "status"], optional: [], values: { status: ["todo", "blocked", "done"] }, terminal: { status: ["done"] } },
    },
    body: "",
  });
  const statuses = ["todo", "blocked", "done"];
  for (let n_ = 0; n_ < n; n_++) {
    const id = `tasks/${String(n_).padStart(4, "0")}`;
    const timestamp = new Date(Date.UTC(2026, 0, 1) + n_ * 60_000).toISOString();
    await writeDoc(bundle, { id, frontmatter: { type: "Task", title: id, status: statuses[n_ % 3], timestamp }, body: "" });
  }
  return bundle;
}

function sendQuery(bridge) {
  return async (params) => (await bridge.handle("launch", { bridge: "v0", type: "query", id: "q", params })).reply;
}

test("a query pages documents.query.v1 up to limits.query (500), with an exact count past it", async () => {
  const send = sendQuery(newestBridge(await taskBundle("mem://bridge-pages-600", 600)));
  assert.equal(BRIDGE_SERVICE_LIMITS.query, 500);
  // The paging rule is the one `@superbee/view-host` shares with every View host: its page is the
  // operation's own ceiling, and its cap is this bridge's.
  assert.equal(QUERY_PAGE_ROWS, QUERY_MAX_DOCUMENTS);
  assert.equal(VIEW_QUERY_MAX_ROWS, BRIDGE_SERVICE_LIMITS.query);
  for (const params of [{ type: "Task" }, { type: "Task", limit: 0 }, { type: "Task", limit: 500 }]) {
    const { result } = await send(params);
    assert.equal(result.rows.length, 500, JSON.stringify(params));
    assert.equal(new Set(result.rows.map((row) => row.id)).size, 500, "no row twice");
    assert.deepEqual(result.rows.map((row) => row.id), result.rows.map((row) => row.id).sort(compareCodeUnits));
    assert.equal(result.rows[499].id, "tasks/0499");
    assert.equal(result.count, 600, "count is every match, past the cap");
    assert.equal(result.more, true);
  }
  const some = (await send({ type: "Task", limit: 250 })).result;
  assert.deepEqual([some.rows.length, some.count, some.more], [250, 600, true]);
  assert.equal((await send({ type: "Task", limit: 501 })).error.code, "USAGE", "above limits.query is malformed");
  // open drops the terminal third: 400 open of 600, across five pages.
  const open = (await send({ type: "Task", open: true })).result;
  assert.deepEqual([open.rows.length, open.count, open.more], [400, 400, undefined]);
  assert.equal(open.rows.some((row) => row.frontmatter.status === "done"), false);
  // Field OR across pages, on the logical progress_status.
  const either = (await send({ type: "Task", field: "progress_status=todo,done" })).result;
  assert.deepEqual([either.rows.length, either.count, either.more], [400, 400, undefined]);
  // Newest first is one page of the operation: 100 rows, the newest, with the count past them.
  const newest = (await send({ type: "Task", order: "newest" })).result;
  assert.deepEqual([newest.rows.length, newest.count, newest.more], [100, 600, true]);
  assert.equal(newest.rows[0].id, "tasks/0599");
});

test("between 101 and 499 matches answer every row with no more key", async () => {
  const send = sendQuery(newestBridge(await taskBundle("mem://bridge-pages-250", 250)));
  const all = (await send({ type: "Task" })).result;
  assert.deepEqual([all.rows.length, all.count, Object.hasOwn(all, "more")], [250, 250, false]);
  const open = (await send({ type: "Task", open: true, limit: 0 })).result;
  assert.deepEqual([open.rows.length, open.count, Object.hasOwn(open, "more")], [167, 167, false]);
  const exact = (await send({ type: "Task", limit: 250 })).result;
  assert.deepEqual([exact.rows.length, exact.count, Object.hasOwn(exact, "more")], [250, 250, false]);
});

test("a write between pages never answers a row twice: a row may be missed or read at its later version", async () => {
  const bundle = await taskBundle("mem://bridge-pages-write", 250);
  const backend = bundle.backend;
  let pages = 0;
  const watched = new Proxy(backend, {
    get(target, property) {
      if (property === "list") {
        return async (prefix) => {
          // The second page's read: one document lands before the walk's cursor, one after it, and
          // one already answered changes.
          if (++pages === 3) {
            await writeDoc(bundle, { id: "tasks/0000a", frontmatter: { type: "Task", title: "early", status: "todo" }, body: "" });
            await writeDoc(bundle, { id: "tasks/0200a", frontmatter: { type: "Task", title: "late", status: "todo" }, body: "" });
            await writeDoc(bundle, { id: "tasks/0001", frontmatter: { type: "Task", title: "changed", status: "todo" }, body: "" });
          }
          return target.list(prefix);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const send = sendQuery(newestBridge({ root: bundle.root, backend: watched }));
  const { result } = await send({ type: "Task" });
  const ids = result.rows.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, "no row twice");
  assert.ok(ids.includes("tasks/0200a"), "a document written past the cursor is answered");
  assert.ok(pages >= 3, "the walk read more than one page");
  assert.equal(result.count, ids.length);
});

test("an operation input rule answers USAGE with the issue it names", async () => {
  const send = sendQuery(newestBridge(await taskBundle("mem://bridge-operation-usage", 1)));
  const prefix = await send({ prefix: "../docs" });
  assert.equal(prefix.error.code, "USAGE");
  assert.match(prefix.error.message, /prefix/);
  const values = Array.from({ length: 33 }, (_, n) => `v${n}`).join(",");
  assert.equal((await send({ field: `title=${values}` })).error.code, "USAGE", "at most 32 values per field");
});

test("a document whose frontmatter is over 16 KiB is skipped and named, and the query answers", async () => {
  const bundle = await taskBundle("mem://bridge-oversized", 3);
  await writeDoc(bundle, { id: "tasks/0001", frontmatter: { type: "Task", title: "big", status: "todo", note: "x".repeat(17_000) }, body: "" });
  const { result } = await sendQuery(newestBridge(bundle))({ type: "Task" });
  assert.deepEqual(result.rows.map((row) => row.id), ["tasks/0000", "tasks/0002"]);
  assert.deepEqual(result.skipped.map((row) => row.id), ["tasks/0001"]);
  assert.match(result.skipped[0].reason, /16 KiB/);
});

test("read answers documents.read.v1's refusals: a non-canonical id is USAGE", async () => {
  const bundle = { root: "mem://bridge-read-usage", backend: new MemoryBackend() };
  const bridge = newestBridge(bundle);
  const reply = (await bridge.handle("launch", { bridge: "v0", type: "read", id: "r", docId: "../outside" })).reply;
  assert.equal(reply.error.code, "USAGE");
});

for (const row of NEWEST_FIXTURE.cases) {
  test(`order: "newest" answers the shared fixture over a ${row.okfVersion} bundle: ${row.name}`, async () => {
    const backend = new MemoryBackend();
    await backend.writeReserved("", "index.md", `---\nokf_version: '${row.okfVersion}'\n---\n# Bundle\n`);
    const bundle = { root: `mem://bridge-newest-${row.okfVersion}`, backend };
    // Raw backend writes keep the invalid and non-string clocks a governed write would refuse.
    for (const doc of row.rows) await backend.write(doc.id, { id: doc.id, frontmatter: doc.frontmatter, body: "" });
    const bridge = newestBridge(bundle);
    const query = async (params) => (await bridge.handle("launch", { bridge: "v0", type: "query", id: "q", params })).reply.result;

    const all = await query({ order: "newest" });
    assert.deepEqual(all.rows.map((r) => r.id), row.expected);
    assert.equal(all.count, row.expected.length);
    for (const limit of [1, 3, row.expected.length - 1]) {
      const page = await query({ order: "newest", limit });
      assert.deepEqual(page.rows.map((r) => r.id), row.expected.slice(0, limit), `limit ${limit} is the newest prefix`);
      assert.equal(page.count, row.expected.length, "count stays the total matched");
    }
    const byId = await query({ order: "id" });
    const implicit = await query({});
    assert.deepEqual(byId, implicit, "order: \"id\" is exactly the default");
    assert.deepEqual(implicit.rows.map((r) => r.id), [...row.expected].sort(),
      "the default order is UTF-16 code-unit ID order");
  });
}

test("a filesystem View pages one neighborhood in a 10,000-document bundle", async (t) => {
  const runtime = await mkdtemp(path.join(tmpdir(), "superbee-relationship-view-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const root = path.join(runtime, "bundle");
  await mkdir(root);
  const content = "---\ntype: Note\ntitle: Target\n---\n\n";
  await writeFile(path.join(root, "target.md"), content + "[self](target.md) [dangling](absent.md)");
  await Promise.all(Array.from({ length: 100 }, async (_, group) => {
    const dir = path.join(root, "docs-" + String(group).padStart(2, "0"));
    await mkdir(dir);
    await Promise.all(Array.from({ length: group === 99 ? 99 : 100 }, (_, index) => {
      const name = String(index).padStart(3, "0") + ".md";
      const body = group === 0 && index < 33 ? "[relates](/target.md) [relates](../target.md)" : "";
      return writeFile(path.join(dir, name), content + body);
    }));
  }));
  const host = {
    kind: "oss",
    capabilities: [...BRIDGE_SERVICE_CAPABILITIES, BRIDGE_HOST_CAPABILITIES.relationships],
    limits: BRIDGE_SERVICE_LIMITS,
  };
  const options = {
    bundle: { root, backend: new FilesystemBackend(root, { hostPolicy: {
      runtimeLockParent: () => runtime,
      runtimeOwnerKey: () => "test",
      enforcePrivateMode: true,
      isTransientOpenError: () => false,
      isReplacementConflict: () => false,
      isDirectoryContentionError: () => false,
    } }) },
    launches: { resolve: async () => ({ launchId: "local", capability: "bundle-read" }), revoke() {} },
    config: async () => ({ root, name: "Fixture", mode: "dir" }),
    renderDocument: () => ({ html: "", bounded: true }),
    host,
  };
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 4000);
  const service = new BridgeService(options);
  const request = { bridge: "v0", type: "relationships", id: "page", docId: "target" };
  const first = (await service.handle("local", request)).reply;
  assert.equal(first.type, "relationships:result");
  assert.equal(first.result.rows.length, 30);
  assert.equal(first.result.rows[0].documentId, "docs-00/000");
  assert.equal(first.result.rows[29].documentId, "docs-00/029");
  assert.ok(first.result.rows.every(row => row.direction === "incoming"));
  const cursor = first.result.cursor;
  const second = (await service.handle("local", { ...request, cursor })).reply;
  assert.deepEqual(second.result.rows.map(row => row.documentId), ["docs-00/030", "docs-00/031", "docs-00/032"]);
  assert.equal(second.result.cursor, undefined);
  assert.equal((await service.handle("local", { ...request, cursor, docId: "absent" })).reply.error.code, "USAGE");
  assert.equal((await service.handle("local", { ...request, docId: "absent" })).reply.error.code, "NOT_FOUND");
  const refused = new BridgeService({ ...options, host: { ...host, capabilities: BRIDGE_SERVICE_CAPABILITIES } });
  assert.equal((await refused.handle("local", request)).reply.error.code, "FORBIDDEN");
  const denied = new BridgeService({ ...options, launches: { resolve: async () => null, revoke() {} } });
  assert.equal((await denied.handle("local", request)).reply.error.code, "FORBIDDEN");
});
