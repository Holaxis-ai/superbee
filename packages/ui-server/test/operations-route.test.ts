/**
 * `POST /__ui/operations`: it hands the consumer's runner the operation
 * id and input exactly as the shell sent them and answers the runner's envelope as given. Here the
 * runner is the real local read operations over one bundle, as the CLI injects them.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend, writeDoc, type Bundle } from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import { localOperations, localPorts, selectLocalInventory } from "@superbee/operations/local";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareHome } from "../src/home.js";
import { UI_READ_OPERATIONS, bootUiServer, type UiServerHandle, type UiServerOptions } from "../src/server.js";

const SECRET = "operations-route-secret";

async function boot(runOperation: UiServerOptions["runOperation"], seed?: (bundle: Bundle) => Promise<void>, selectInventory?: UiServerOptions["selectInventory"]) {
  const bundle: Bundle = { root: "mem://ui-operations", backend: new MemoryBackend() };
  await writeDoc(bundle, { id: "tasks/a", frontmatter: { type: "Task", title: "A" }, body: "See [B](/tasks/b.md)." });
  await writeDoc(bundle, { id: "tasks/b", frontmatter: { type: "Task", title: "B" }, body: "" });
  await seed?.(bundle);
  const server = await bootUiServer({
    mode: "dir",
    bundle,
    sessionSecret: SECRET,
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    serveAsset: () => ({ status: 404, headers: { "content-type": "text/plain; charset=utf-8" }, body: new Uint8Array() }),
    runOperation, selectInventory,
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

function post(server: UiServerHandle, body: unknown, headers: Record<string, string> = {}, route = "operations", signal?: AbortSignal) {
  return fetch(`http://${server.host}:${server.port}/__ui/${route}`, {
    method: "POST", signal,
    headers: {
      cookie: `aslite_ui_session=${SECRET}`,
      "content-type": "application/json",
      "x-requested-with": "superbee-ui",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function listing(server: UiServerHandle, body: unknown, headers?: Record<string, string>) {
  return post(server, body, headers, "listing");
}

function admit(bundle: Bundle, inventory: Parameters<NonNullable<UiServerOptions["selectInventory"]>>[0], signal: AbortSignal) {
  return selectLocalInventory(backendFor(bundle), inventory, { requestId: "test", now: new Date(), deadline: new Date(8.64e15), signal });
}

const readRequest = (documentId: string) => ({ operationId: "documents.read.v1", input: { documentId } });

test("a reader, title lookup, stream and citations do not start a Home inventory", async t => {
  const walked: Array<string | undefined> = [];
  const { bundle, server } = await boot(async (id, input, signal) => {
    if (id === "documents.edges.v1") return { ok: true, data: { edges: [] } };
    return readsOver(bundle)(id, input, signal);
  }, async bundle => {
    const store = backendFor(bundle);
    const list = store.list.bind(store);
    store.list = prefix => { walked.push(prefix); return list(prefix); };
  }, (inventory, signal) => admit(bundle, inventory, signal));
  t.after(() => server.close());
  const events = await fetch(`http://${server.host}:${server.port}/events`, { headers: { cookie: `aslite_ui_session=${SECRET}` } });
  await events.body!.cancel();
  assert.equal((await (await post(server, readRequest("tasks/a"))).json()).ok, true);
  const titles = await listing(server, { titles: ["tasks/b", "tasks/missing"] });
  assert.deepEqual((await titles.json()).data.titles, [["tasks/b", "B"]]);
  await post(server, { operationId: "bundles.model.v1", input: {} });
  await post(server, { operationId: "documents.edges.v1", input: { to: "tasks/a" } });
  assert.deepEqual(walked, ["tasks/", "conventions/"]);
  await Promise.all([listing(server, { home: {} }), listing(server, { home: {} })]);
  assert.equal(walked.filter(prefix => !prefix).length, 1);
});

test("a direct read precedes discovery, then joins live updates without starting another walk", { timeout: 5000 }, async t => {
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  let scans = 0;
  const { bundle, server } = await boot(async (id, input, signal) => {
    calls.push(id);
    return readsOver(bundle)(id, input, signal);
  }, async bundle => {
    const store = backendFor(bundle);
    const list = store.list.bind(store);
    store.list = async prefix => {
      if (prefix) return list(prefix);
      scans++;
      started.resolve();
      await held.promise;
      return list(prefix);
    };
  }, (inventory, signal) => admit(bundle, inventory, signal));
  t.after(() => server.close());
  const home = listing(server, { home: {} });
  await started.promise;
  const events = await fetch(`http://${server.host}:${server.port}/events`, { headers: { cookie: `aslite_ui_session=${SECRET}` } });
  const frames = events.body!.pipeThrough(new TextDecoderStream()).getReader();
  const titles = await listing(server, { titles: ["tasks/a"] });
  const edges = post(server, { operationId: "documents.edges.v1", input: { to: "tasks/b" } });
  const pending = Promise.allSettled([home, titles, edges]);
  t.after(async () => { await pending; });
  const read = async (id: string) => (await post(server, readRequest(id))).json();
  assert.equal((await post(server, readRequest("tasks/a"), { cookie: "" })).status, 403);
  assert.equal((await read("tasks/missing")).error.code, "document_not_found");
  assert.equal((await read("tasks/a")).data.document.body, "See [B](/tasks/b.md).\n");
  assert.deepEqual(calls, ["documents.read.v1", "documents.read.v1"]);
  assert.equal(scans, 1);
  await writeDoc(bundle, { id: "tasks/a", frontmatter: { type: "Task", title: "Edited" }, body: "New body" });
  held.resolve();
  const checkHandoff = async (frames: ReadableStreamDefaultReader<string>) => {
    let stream = "";
    while (!stream.includes("data: ") || !stream.endsWith("\n\n")) {
      const chunk = await frames.read();
      assert.ok(!chunk.done);
      stream += chunk.value;
    }
    assert.equal(JSON.parse(stream.split("data: ")[1]!).readerReset, true);
    await frames.cancel();
  };
  await checkHandoff(frames);
  // A reader can finish its first request before the event connection opens.
  const late = await fetch(events.url, { headers: { cookie: `aslite_ui_session=${SECRET}` } });
  await checkHandoff(late.body!.pipeThrough(new TextDecoderStream()).getReader());
  assert.equal((await read("tasks/a")).data.document.body, "New body\n");
  assert.deepEqual((await titles.json()).data.titles, [["tasks/a", "A"]]);
  assert.deepEqual((await (await listing(server, { titles: ["tasks/a"] })).json()).data.titles, [["tasks/a", "Edited"]]);
  assert.equal((await (await home).json()).data.home.groups[0].total, 2);
  assert.deepEqual((await (await edges).json()).data.edges, []);
  assert.equal(calls.filter(id => id === "documents.edges.v1").length, 1);
  assert.ok(!calls.includes("documents.query.v1"));
});

test("disconnecting stops only the active read for that socket", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const { server } = await boot(async (id, _input, signal) => {
    if (id === "documents.edges.v1") {
      signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      started.resolve();
      await stopped.promise;
    } else {
      assert.equal(signal.aborted, false);
    }
    return {};
  });
  t.after(() => server.close());
  const controller = new AbortController();
  const edges = post(server, { operationId: "documents.edges.v1", input: { to: "tasks/a" } }, {}, "operations", controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(edges, { name: "AbortError" });
  await stopped.promise;
  assert.equal((await post(server, readRequest("tasks/a"))).status, 200);
});

test("a disconnected reader leaves the discovery wait without starting a background index", { timeout: 5000 }, async t => {
  const held = Promise.withResolvers<void>();
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const { server } = await boot(async id => { calls.push(id); return {}; }, async bundle => {
    backendFor(bundle).list = async () => { started.resolve(); await held.promise; return []; };
  });
  t.after(() => server.close());
  const home = listing(server, { home: {} });
  await started.promise;
  const controller = new AbortController();
  const edges = post(server, { operationId: "documents.edges.v1", input: { to: "tasks/a" } }, {}, "operations", controller.signal);
  await post(server, readRequest("tasks/a"));
  controller.abort();
  await assert.rejects(edges, { name: "AbortError" });
  await post(server, readRequest("tasks/b"));
  held.resolve();
  await home;
  await post(server, { operationId: "bundles.model.v1", input: {} });
  assert.deepEqual(calls, ["documents.read.v1", "documents.read.v1", "documents.query.v1", "bundles.model.v1"]);
});

test("a failed initial scan leaves listings on the admitted page path", async () => {
  const { server } = await boot(async (id, _input, _signal, inventory) => {
    assert.equal(id, "documents.query.v1");
    assert.equal(inventory, undefined);
    return { ok: false, error: { code: "denied" } };
  }, async bundle => {
    backendFor(bundle).list = async () => { throw new Error("discovery unavailable"); };
  }, async () => assert.fail("no snapshot available"));
  try {
    assert.equal((await (await listing(server, { home: {} })).json()).error.code, "denied");
  } finally {
    await server.close();
  }
});

test("shutdown releases pending listings without executing a late read", { timeout: 3000 }, async () => {
  const held = Promise.withResolvers<void>();
  let calls = 0;
  const { server } = await boot(async () => { calls++; return {}; }, async bundle => {
    backendFor(bundle).list = async () => { await held.promise; return []; };
  });
  const home = listing(server, { home: {} }).catch(() => undefined);
  await post(server, readRequest("tasks/a"));
  await server.close();
  held.resolve();
  await home;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
});

test("the route answers the runner's envelope for the shell's id and input", async () => {
  let runner: ReturnType<typeof readsOver> | undefined;
  const { bundle, server } = await boot((id, input, signal) => runner!(id, input, signal));
  runner = readsOver(bundle);
  try {
    const read = (await (await post(server, { operationId: "documents.read.v1", input: { documentId: "tasks/a" } })).json()) as {
      ok: boolean;
      data: { document: { id: string; body: string }; version: string };
    };
    assert.equal(read.ok, true);
    assert.equal(read.data.document.id, "tasks/a");
    assert.match(read.data.version, /^sha256:/);

    // Existing hosts that only run wire operations leave selection to the browser.
    for (const presentation of [{ home: {} }, { titles: ["tasks/a"] }]) {
      const page = await listing(server, presentation);
      assert.deepEqual((await page.json()).data.documents.map((head: { id: string }) => head.id), ["tasks/a", "tasks/b"]);
    }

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
    assert.equal((await listing(server, { home: {} }, { cookie: "" })).status, 403);
    assert.equal((await listing(server, { titles: [] }, { "x-requested-with": "unknown" })).status, 403);
    assert.equal((await listing(server, { after: 0 })).status, 400);
    assert.equal((await listing(server, { titles: ["界".repeat(180000)] })).status, 413);
    assert.equal((await post(server, { operationId: "documents.query.v1", input: { after: "", limit: 100 }, home: {} })).status, 400);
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
  const sources = (await readdir(uiSrc, { recursive: true })).filter(entry => /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry));
  // The server calls the page operation on behalf of the shell.
  for (const entry of [...sources, "../../ui-server/src/server.ts"]) {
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

test("page-only hosts admit one cursor per request at the watcher revision", async () => {
  const calls: unknown[] = [];
  const { server } = await boot(async (id, input, _, inventory) => {
    calls.push({ id, input });
    assert.ok(inventory?.revision);
    if (calls.length > 1) return { ok: false, error: { code: "denied" } };
    return { ok: true, data: { documents: inventory.heads } };
  });
  try {
    const { data } = await (await listing(server, { home: {} })).json();
    assert.ok(data.revision);
    assert.equal(data.documents[0].id, "tasks/a");
    assert.equal((await (await listing(server, { after: "tasks/a" })).json()).error.code, "denied");
    assert.deepEqual(calls, [
      { id: "documents.query.v1", input: { limit: 100, after: "" } },
      { id: "documents.query.v1", input: { limit: 100, after: "tasks/a" } },
    ]);
  } finally {
    await server.close();
  }
});

test("reader titles narrow candidates, respect admission and leave the full Home listing intact", async () => {
  const operationId = "documents.query.v1";
  const seen: string[][] = [];
  let refuse = false;
  const { server, bundle } = await boot(async () => assert.fail("expected a selection"), undefined, async (inventory, signal) => {
    const result = await admit(bundle, inventory, signal);
    assert.ok(result.ok);
    const { heads } = result.data;
    seen.push(heads.map(h => h.id));
    if (refuse) return { ok: false, operationId, error: { code: "denied", message: "denied" } };
    // The runner can omit a candidate or supply a different title. Never answer from raw heads.
    const documents = heads.filter(h => h.id !== "tasks/a").map(h => ({
      ...h, frontmatter: { title: "  B  ", extra: "detail" },
    }));
    return { ok: true, operationId, data: { heads: documents, skipped: [] } };
  });
  const read = (titles: unknown) => listing(server, { titles });
  try {
    assert.equal((await read([null])).status, 400);
    assert.equal((await listing(server, { titles: [], home: {} })).status, 400);
    assert.deepEqual((await (await read(["tasks/b", "tasks/b", "tasks/gone"])).json()).data, {
      titles: [["tasks/b", "  B  "]],
    });
    await listing(server, { home: {} });
    assert.deepEqual((await (await read(["tasks/a"])).json()).data, { titles: [] });
    assert.deepEqual(seen, [["tasks/b"], ["tasks/a", "tasks/b"], ["tasks/a"]]);
    refuse = true;
    assert.equal((await (await read(["tasks/b"])).json()).error.code, "denied");
  } finally {
    await server.close();
  }
});

test("Home selects a complete snapshot even when intermediate pages would exceed byte or cursor limits", async () => {
  const operationId = "documents.query.v1";
  const operation = localOperations.find(({ contract }) => contract.id === operationId)!;
  for (const wide of [false, true]) {
    let calls = 0;
    const { bundle, server } = await boot(async (_, input, signal, inventory) => {
      assert.equal(inventory, undefined, "ordinary queries must read the store");
      return operation.answer(input, localPorts(backendFor(bundle)), { requestId: "test", now: new Date(), deadline: new Date(8.64e15), signal });
    }, async store => {
      for (let i = 0; i < 101; i++) {
        const id = "tasks/" + (100 + i) + (!wide && i === 99 ? "/" + "x".repeat(520) : "");
        await writeDoc(store, { id, frontmatter: { type: "Task", title: String(i), details: wide ? "x".repeat(6000) : "" }, body: "" });
      }
      // A skipped local path can also exceed the wire ID bound, even beyond the sample.
      for (let i = 0; i <= 20; i++) {
        const id = "tasks/skipped-" + (i < 20 ? i : "z" + ("/" + "a".repeat(180)).repeat(3));
        await writeDoc(store, { id, frontmatter: { type: "Task", details: "x".repeat(17000) }, body: "" });
      }
    }, (inventory, signal) => {
      calls++;
      return selectLocalInventory(backendFor(bundle), inventory, { requestId: "test", now: new Date(), deadline: new Date(8.64e15), signal });
    });
    try {
      const body = { operationId, input: { limit: 100, after: "" } };
      const response = await listing(server, { home: {} });
      const answer = await response.json();
      assert.equal(answer.ok, true, answer.error?.code);
      assert.equal(answer.data.home.groups[0].total, 103);
      assert.equal(answer.data.home.skippedTotal, 21);
      assert.equal(answer.data.home.skipped.length, 20);
      assert.equal(calls, 1);
      const page = await (await post(server, body)).json();
      if (wide) assert.equal(page.error.code, "result_too_large");
      else assert.equal(page.data.documents.length, 100);
    } finally {
      await server.close();
    }
  }
});

test("scattered large heads and long target ids still resolve together across query limits", async () => {
  const titles: string[] = [];
  const { bundle, server } = await boot(async () => assert.fail("expected a selection"), async store => {
    // Full pages fit. Packing only the requested rows together would exceed 512 KiB,
    // and put a valid stored id too long for an after cursor on the page boundary.
    for (let i = 0; i < 200; i++) {
      const large = i % 8 === 1;
      const suffix = large ? ("/" + '"'.repeat(225)).repeat(13) : i === 199 ? "/" + "x".repeat(550) : "";
      const id = "tasks/" + (100 + i) + suffix;
      if (i % 2 === 1) titles.push(id);
      const details = large ? "x".repeat(16250) : "";
      await writeDoc(store, { id, frontmatter: { type: "Task", title: String(i), details }, body: "" });
    }
  }, (inventory, signal) => selectLocalInventory(backendFor(bundle), inventory,
    { requestId: "test", now: new Date(), deadline: new Date(8.64e15), signal }));
  const read = (ids: string[]) => listing(server, { titles: ids });
  try {
    const expected = titles.map((id, i) => [id, String(2 * i + 1)]);
    const large = titles.filter((_, i) => i % 4 === 0);
    assert.equal((await (await read(large)).json()).data.titles.length, large.length);
    assert.deepEqual((await (await read(titles)).json()).data, { titles: expected });
    assert.equal((await (await read([...titles, "tasks/a"])).json()).data.titles.length, 101);
  } finally {
    await server.close();
  }
});

test("Home pages a single admitted listing and still checks admission on a hit", async () => {
  const heads = Array.from({ length: 112 }, (_, i) => ({
    id: "tasks/" + (100 + i), version: "v1",
    frontmatter: { type: "Task", title: "Record " + (211 - i), privateField: "not a browse field" },
  }));
  const sizes: number[] = [];
  const refusal = { ok: false as const, operationId: "documents.query.v1", error: { code: "denied", message: "denied" } };
  let refuse = true;
  const { server } = await boot(async () => assert.fail("expected a selection"), undefined, async inventory => {
    sizes.push("ids" in inventory ? inventory.ids.length : inventory.heads.length);
    if (refuse) return refusal;
    return { ok: true, data: { heads, skipped: [{ id: "tasks/bad", reason: "invalid" }] } };
  });
  const read = (home: unknown) => listing(server, { home });
  try {
    assert.equal((await read({ group: { kind: "Task", offset: -1 } })).status, 400);
    assert.equal((await listing(server, { after: "", home: {} })).status, 400);
    assert.deepEqual(sizes, []);
    const titles = () => listing(server, { titles: ["tasks/211"] });
    assert.deepEqual(await (await titles()).json(), refusal);
    assert.deepEqual(await (await read({})).json(), refusal);
    refuse = false;
    // A runner can return extra rows. Keep only the requested late match.
    assert.deepEqual((await (await titles()).json()).data, { titles: [["tasks/211", "Record 100"]] });
    const { home: data } = (await (await read({})).json()).data;
    const { revision } = data;
    assert.ok(revision);
    assert.equal(data.groups[0].total, 112);
    assert.equal(data.groups[0].rows.length, 6);
    assert.equal(data.groups[0].rows[0].id, heads[0]!.id);
    assert.deepEqual(Object.keys(data.groups[0].rows[0]).sort(), ["id", "kind", "timestamp", "title"]);
    assert.deepEqual(data.activity, heads.slice(0, 8));
    assert.deepEqual(data.skipped, [{ id: "tasks/bad", reason: "invalid" }]);
    sizes.length = 0;
    const paged = await (await read({ group: { kind: "Task", offset: 50 } })).json();
    assert.deepEqual(paged.data.home.groups[0].rows.map((row: { id: string }) => row.id),
      heads.map(h => h.id).slice(50, 100));
    const filtered = await (await read({ filter: " RECORD " })).json();
    assert.equal(filtered.data.home.search.total, 112);
    assert.equal(filtered.data.home.search.rows.length, 40);
    assert.deepEqual((await (await read({ revision })).json()).data, { unchanged: revision });
    assert.deepEqual(sizes, [0, 0, 0]);
    refuse = true;
    assert.deepEqual(await (await read({ revision })).json(), refusal);
  } finally {
    await server.close();
  }
});

test("Home uses the same sections and recency for Activity, Browse and title or id matches", () => {
  const head = (id: string, type: string, title: string, timestamp = "") =>
    ({ id, version: "v1", frontmatter: { type, title, timestamp } });
  const select = prepareHome([
    head("conventions/task", "Convention", "Task"),
    head("views-registry/board", "View", "Board"),
    head("pages-registry/about", "View", "About"),
    head("connectors/feed", "Connector", "Reader"),
    head("docs/bundle", "Bundle Name", "Reader"),
    head("notes/reader", "Design", " ", "2026-07-01T00:00:00Z"),
    head("conventions/notes", "Design", "Reader", "2026-07-02T00:00:00Z"),
    head("tasks/one", "Task", "A"),
  ]);
  const { groups, activity } = select();
  const { search } = select({ filter: "ReAdEr" });
  assert.deepEqual(activity.map(h => h.id), ["conventions/notes", "notes/reader", "tasks/one"]);
  assert.deepEqual(groups.find(g => g.own)?.rows.map(r => r.id), ["connectors/feed", "docs/bundle"]);
  assert.deepEqual(search?.rows.map(r => r.title), ["Reader", "notes/reader"]);
  assert.deepEqual(groups.find(g => g.kind === "Design")?.rows, search?.rows);
  assert.equal(select({ filter: "  " }).search, undefined);
});


test("Browse uses Core matching and edition-aware recency for visible rows and activity", () => {
  const head = (id: string, timestamp: string) => ({ id, version: "v", frontmatter: { type: "Asset", title: "Warehouse", timestamp } });
  const select = prepareHome([
    head("a", "2026-01-01T11:00:00+02:00"), head("b", "2026-01-01T10:00:00Z"),
    head("c", "2026-01-01T12:00:00+02:00"), head("d", "not a date"),
  ], [], "0.2");
  const answer = select({ filter: "warehouse ASSET" });
  const ids = ["b", "c", "a", "d"];
  assert.deepEqual(answer.activity.map(h => h.id), ids);
  assert.deepEqual(answer.search?.rows.map(h => h.id), ids);
  assert.deepEqual(select().groups[0]!.rows.map(h => h.id), ids);
});
