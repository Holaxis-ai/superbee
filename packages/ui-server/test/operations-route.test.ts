/**
 * The shell's one data path, `POST /__ui/operations`: it hands the consumer's runner the operation
 * id and input exactly as the shell sent them and answers the runner's envelope as given. Here the
 * runner is the real local read operations over one bundle, as the CLI injects them.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend, writeDoc, type Bundle } from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import { localOperations, localPorts } from "@superbee/operations/local";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_READ_OPERATIONS, bootUiServer, type UiServerHandle } from "../src/server.js";

const SECRET = "operations-route-secret";

async function boot(runOperation: (id: string, input: unknown, signal: AbortSignal) => Promise<unknown>) {
  const bundle: Bundle = { root: "mem://ui-operations", backend: new MemoryBackend() };
  await writeDoc(bundle, { id: "tasks/a", frontmatter: { type: "Task", title: "A" }, body: "See [B](/tasks/b.md)." });
  await writeDoc(bundle, { id: "tasks/b", frontmatter: { type: "Task", title: "B" }, body: "" });
  const server = await bootUiServer({
    mode: "dir",
    bundle,
    sessionSecret: SECRET,
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    serveAsset: () => ({ status: 404, headers: { "content-type": "text/plain; charset=utf-8" }, body: new Uint8Array() }),
    runOperation: (id, input, signal) => runOperation(id, input, signal),
  });
  return { bundle, server };
}

/** The local read operations over `bundle`'s store; any other id is unknown, as the CLI offers it. */
function readsOver(bundle: Bundle) {
  return async (operationId: string, input: unknown, signal: AbortSignal) => {
    const operation = localOperations.find(({ contract }) => contract.id === operationId && contract.writes !== true);
    if (!operation) return { ok: false, operationId, error: { code: "unknown_operation", message: "", retryable: false } };
    const context = { requestId: "test", now: new Date(), deadline: new Date(8.64e15), signal };
    return operation.answer(input, localPorts(backendFor(bundle)), context);
  };
}

function post(server: UiServerHandle, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`http://${server.host}:${server.port}/__ui/operations`, {
    method: "POST",
    headers: {
      cookie: `aslite_ui_session=${SECRET}`,
      "content-type": "application/json",
      "x-requested-with": "superbee-ui",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("the route answers the runner's envelope for the shell's id and input", async () => {
  let runner: ReturnType<typeof readsOver> | undefined;
  const { bundle, server } = await boot((id, input, signal) => runner!(id, input, signal));
  runner = readsOver(bundle);
  try {
    const response = await post(server, { operationId: "documents.read.v1", input: { documentId: "tasks/a" } });
    const model = response.headers.get("X-Superbee-Model");
    assert.ok(model);
    for (const operationId of ["documents.query.v1", "bundles.model.v1"]) {
      const page = await post(server, { operationId, input: {} }, { "X-Superbee-Inventory": "current" });
      assert.equal(page.headers.get("X-Superbee-Model"), model);
      await page.text();
    }
    const read = (await response.json()) as {
      ok: boolean;
      data: { document: { id: string; body: string }; version: string };
    };
    assert.equal(read.ok, true);
    assert.equal(read.data.document.id, "tasks/a");
    assert.match(read.data.version, /^sha256:/);

    const edges = (await (await post(server, { operationId: "documents.edges.v1", input: { to: "tasks/b" } })).json()) as {
      data: { edges: unknown[] };
    };
    assert.deepEqual(edges.data.edges, [{ from: "tasks/a", to: "tasks/b", text: "B" }]);

    const write = (await (
      await post(server, { operationId: "documents.update.v1", input: { documentId: "tasks/a", set: { title: "Z" } } })
    ).json()) as { ok: boolean; error: { code: string } };
    assert.deepEqual([write.ok, write.error.code], [false, "unknown_operation"]);
  } finally {
    await server.close();
  }
});

test("the route takes only the shell's own JSON request", async () => {
  let calls = 0;
  const { server } = await boot(async () => {
    calls++;
    return null;
  });
  try {
    assert.equal((await post(server, { operationId: "documents.read.v1", input: {} }, { "x-requested-with": "" })).status, 403);
    assert.equal((await post(server, { operationId: "documents.read.v1" })).status, 400);
    assert.equal(
      (await fetch(`http://${server.host}:${server.port}/__ui/operations`, { method: "POST", body: "{}" })).status,
      403,
      "no session",
    );
    assert.equal(calls, 0);
  } finally {
    await server.close();
  }
});

test("a runner that fails is a server error, never an empty answer", async () => {
  const { server } = await boot(async () => {
    throw new Error("store unavailable");
  });
  try {
    assert.equal((await post(server, { operationId: "views.list.v1", input: {} })).status, 500);
  } finally {
    await server.close();
  }
});

test("the route runs only the shell's named reads, before the runner sees anything", async () => {
  const allowed = ["bundles.model.v1", "documents.edges.v1", "documents.query.v1", "documents.read.v1", "views.list.v1"];
  const seen: string[] = [];
  const { server } = await boot(async (id) => {
    seen.push(id);
    return { ok: true, operationId: id, data: {} };
  });
  try {
    for (const operationId of [...localOperations.map(({ contract }) => contract.id), "__proto__", 7]) {
      const answer = (await (await post(server, { operationId, input: {} })).json()) as { ok: boolean; error?: { code: string } };
      if (typeof operationId === "string" && allowed.includes(operationId)) assert.ok(answer.ok, operationId);
      else assert.deepEqual([answer.ok, answer.error?.code], [false, "unknown_operation"], String(operationId));
    }
    assert.deepEqual(seen, allowed);
  } finally {
    await server.close();
  }
});

test("the named reads are exactly the ids the shell calls, and each is a read", async () => {
  const uiSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../ui/src");
  const called = new Set<string>();
  for (const entry of await readdir(uiSrc, { recursive: true })) {
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    const source = await readFile(path.join(uiSrc, entry), "utf8");
    for (const match of source.matchAll(/runOperation(?:<[^(]*>)?\(\s*"([^"]+)"/g)) called.add(match[1]!);
  }
  assert.deepEqual([...called].sort(), [...UI_READ_OPERATIONS].sort());
  for (const id of UI_READ_OPERATIONS) {
    const operation = localOperations.find(({ contract }) => contract.id === id);
    assert.ok(operation, `${id} is a local operation`);
    assert.notEqual(operation.contract.writes, true, `${id} must not write`);
  }
});
