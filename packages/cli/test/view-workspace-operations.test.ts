// The local MCP app's seam to operations (`view-workspace/v1`): a workspace runs the local
// operations on its own folder, and the catalog runs a local or Git workspace's reads by id
// instead of stopping; its writes go only through their own tools. The document read and search behind the app's tools go through
// `documents.read.v1` and `documents.search.v1`; its View list is `views.list.v1`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { initBundle, trustTier, versionOfBytes } from "@superbee/core";
import { FilesystemBackend, localInventoryFingerprint } from "@superbee/core/filesystem";
import { localOperations } from "@superbee/operations/local";
import { OPERATION_TOOLS } from "@superbee/operations/tools";

import { localOperationAccess } from "../../operations/test/fixtures/local-operation-access.js";
import { openBundle } from "../src/bundle.js";
import { addCatalogEntry } from "../src/catalog.js";
import { CliError } from "../src/errors.js";
import { runLocalOperation } from "../src/local-operations.js";
import { searchIndexPath } from "../src/local-search.js";
import { canonicalUserStateDir } from "../src/user-state.js";
import { localOperationTools, openViewWorkspace } from "../src/view-workspace.js";
import { createCatalogWorkspaceResolver } from "../src/workspace-resolver.js";
import { withIsolatedUserEnv } from "./support/user-env.js";

const catalogReads = localOperationAccess.filter(([, access]) => access === "read").map(([id]) => id);

async function folder(t: test.TestContext): Promise<{ home: string; dir: string }> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "sb-view-workspace-ops-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const dir = path.join(base, "bundle");
  await initBundle(dir, { okfVersion: "0.2" });
  await mkdir(path.join(dir, "notes"), { recursive: true });
  await writeFile(path.join(dir, "notes", "offsite.md"), "---\ntype: Note\ntitle: Offsite budget\n---\nThe offsite budget is set.\n");
  return { home, dir };
}

test("localOperationTools offers every local operation with its tool row and schemas, except verification", () => {
  const tools = localOperationTools();
  assert.equal(tools.some(({ operationId }) => operationId === "documents.verify.v1"), false, "verification is a person's act");
  assert.deepEqual(
    tools.map(({ operationId, toolName, title, description, annotations }) => ({ operationId, toolName, title, description, annotations })),
    OPERATION_TOOLS.filter(({ operationId }) => operationId !== "documents.verify.v1" && localOperations.some(({ contract }) => contract.id === operationId)).map(
      ({ operationId, toolName, title, description, annotations }) => ({ operationId, toolName, title, description, annotations }),
    ),
  );
  const read = tools.find(({ toolName }) => toolName === "read_document")!;
  assert.equal(read.writes, false);
  assert.deepEqual((read.inputJsonSchema as { required?: string[] }).required, ["documentId"]);
  assert.equal(tools.find(({ toolName }) => toolName === "create_document")!.writes, true);
});

test("a fixed-folder workspace runs operations on its files: read, search and a write attributed to its actor", async (t) => {
  const { home, dir } = await folder(t);
  await withIsolatedUserEnv(home, async () => {
    const workspace = await openViewWorkspace("directory", dir, { actor: "process:agent-test" });

    const read = await workspace.runOperation("documents.read.v1", { documentId: "notes/offsite" });
    assert.equal(read.ok, true);
    const data = (read as { data: { document: { frontmatter: { title: string } }; version: string } }).data;
    assert.equal(data.document.frontmatter.title, "Offsite budget");

    // The read and search behind the app's own tools answer from the same operations.
    const shown = await workspace.document("notes/offsite");
    assert.equal(shown.version, data.version);
    assert.match(shown.html, /offsite budget is set/);
    const found = (await workspace.search({ query: "offsite budget" })) as { hits: { id: string }[] };
    assert.deepEqual(found.hits.map(({ id }) => id), ["notes/offsite"]);
    const searched = await workspace.runOperation("documents.search.v1", { query: "offsite budget" });
    assert.deepEqual(searched.ok && (searched.data as { hits: { id: string }[] }).hits.map(({ id }) => id), ["notes/offsite"]);

    // A refusal is the operation's envelope; the app's own tools get it as a coded error.
    const missing = await workspace.runOperation("documents.read.v1", { documentId: "notes/absent" });
    assert.deepEqual(missing.ok ? undefined : missing.error.code, "document_not_found");
    await assert.rejects(workspace.document("notes/absent"), (error: unknown) => error instanceof CliError && error.code === "NOT_FOUND");
    await assert.rejects(workspace.search({ query: "" }), (error: unknown) => error instanceof CliError && error.code === "USAGE");
    // The app's View list is views.list.v1 (list_views): every registration, the entry unread.
    await mkdir(path.join(dir, "views-registry"), { recursive: true });
    await writeFile(path.join(dir, "views-registry", "board.md"), "---\ntype: View\ntitle: Board\nentry: views/board.html\naccess: bundle-read\n---\n");
    assert.equal(localOperationTools().find(({ operationId }) => operationId === "views.list.v1")?.toolName, "list_views");
    const views = await workspace.runOperation("views.list.v1", {});
    assert.deepEqual(
      views.ok && (views.data as { views: { registryId: string; title: string; access: string }[] }).views.map(({ registryId, title, access }) => [registryId, title, access]),
      [["views-registry/board", "Board", "bundle-read"]],
    );
    const unknown = await workspace.runOperation("bundles.list.v1", {});
    assert.deepEqual(unknown.ok ? undefined : unknown.error.code, "unknown_operation");

    const created = await workspace.runOperation("documents.create.v1", {
      documentId: "notes/agenda",
      expectAbsent: true,
      frontmatter: { type: "Note", title: "Agenda" },
      body: "Agenda.\n",
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.match(await readFile(path.join(dir, "notes", "agenda.md"), "utf8"), /process:agent-test/);
  });
});

test("an approved View uses the workspace link index and sees later edits, including on fallback", async (t) => {
  const { home, dir } = await folder(t);
  await withIsolatedUserEnv(home, async () => {
    const workspace = await openViewWorkspace("directory", dir, { actor: "process:agent-test" });
    const index = await searchIndexPath(canonicalUserStateDir(home), dir);
    const file = path.join(dir, "notes", "agenda.md");
    const link = (text: string) => writeFile(file, `---\ntype: Note\n---\n[${text}](offsite.md)\n`);
    await link("cites");
    const view = await workspace.open({ title: "References", html: "<p>References</p>", access: "bundle-read" });
    // A link parse failure outside both endpoints must not block this View, even on fallback.
    await writeFile(path.join(dir, "other.md"), `---
type: Note
---
[x](notes/agenda.md) ${"a".repeat(270_000)}`);
    const params: { from: string; to?: string } = { from: "notes/", to: "notes/offsite" };
    const read = async () => (await workspace.request(view.id, { bridge: "v0", type: "edges", id: "r", params })).reply;
    assert.equal((await read())?.type, "error");
    await assert.rejects(stat(index), { code: "ENOENT" });
    await workspace.approve(view.id);
    const expected = (text: string) => [{ from: "notes/agenda", to: "notes/offsite", text }];
    assert.deepEqual((await read())?.result, { edges: expected("cites"), count: 1 });
    assert.ok((await stat(index)).size > 0);
    delete params.to; // Discover targets from these sources, still excluding other.md.
    await link("depends on");
    const edited = await read();
    assert.deepEqual(edited?.result, { edges: expected("depends on"), count: 1 });
    const direct = await workspace.runOperation("documents.edges.v1", params);
    assert.deepEqual(direct.ok && direct.data, { edges: expected("depends on") });

    // Make the private index directory unavailable. The in-memory read sees the current file.
    await rm(path.dirname(index), { recursive: true });
    await writeFile(path.dirname(index), "occupied");
    await link("mentions");
    assert.deepEqual((await read())?.result, { edges: expected("mentions"), count: 1 });
    workspace.close(view.id);
  });
});

test("local Views share indexed heads with operations and still see edits on the next poll", async t => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  await withIsolatedUserEnv(home, async () => {
    const file = path.join(dir, "notes", "offsite.md");
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + 4000);
    if (process.platform === "linux") t.mock.method(fs, "statfs", async () => ({ type: 0xef53 }));
    const trusted = await localInventoryFingerprint(new FilesystemBackend(dir), []) !== undefined;
    const params = { type: "Note", limit: 5 };
    const warm = await runLocalOperation(await openBundle(dir), "documents.query.v1", params);
    assert.equal(warm.ok, true);
    for (const [source, selector] of [["directory", dir], ["catalog", "planning"]] as const) {
      const workspace = await openViewWorkspace(source, selector, { actor: "process:agent-test" });
      const view = await workspace.open({ title: "Notes", html: "<p>Notes</p>", access: "bundle-read" });
      const query = async () => (await workspace.request(view.id, { bridge: "v0", type: "query", id: "q", params })).reply;
      await workspace.approve(view.id);
      const opened = t.mock.method(fs, "open");
      assert.partialDeepStrictEqual(await query(), { type: "query:result", result: { count: 1 } });
      const subscription = await workspace.request(view.id, { bridge: "v0", type: "subscribe", id: "s" });
      assert.equal(subscription.subscribed, true);
      assert.equal((await workspace.poll(view.id)).status, "unchanged");
      opened.mock.restore();
      if (trusted) assert.equal(opened.mock.calls.filter(call => call.arguments[0] === file).length, 0,
        `${source} query, subscription and poll should reuse the unchanged Note`);
      await writeFile(file, `---\ntype: Note\ntitle: ${source}\n---\n`);
      assert.equal((await workspace.poll(view.id)).status, "change");
      assert.partialDeepStrictEqual(await query(), { result: { rows: [{ id: "notes/offsite", frontmatter: { title: source } }] } });
      workspace.close(view.id);
    }
  });
});

test("View neighborhoods reuse the local index across pages, with fresh access and endpoints", async (t) => {
  const { home, dir } = await folder(t);
  await withIsolatedUserEnv(home, async () => {
    const workspace = await openViewWorkspace("directory", dir, { actor: "process:agent-test" });
    const view = await workspace.open({ title: "Neighbors", html: "<p>Links</p>", access: "bundle-read" });
    const request = { bridge: "v0", type: "relationships", id: "r", docId: "notes/offsite" };
    const read = async (cursor?: unknown) => (await workspace.request(view.id, { ...request, ...(cursor === undefined ? {} : { cursor }) })).reply;
    const labels = Array.from({ length: 31 }, (_, i) => "a".repeat(260) + i);
    const file = path.join(dir, "notes", "agenda.md");
    await writeFile(file, "---\ntype: Note\n---\n" + [...labels, ...labels].map(label => `[${label}](offsite.md)`).join("\n"));
    await writeFile(path.join(dir, "bad.md"), "---\ntype: [\n---\n");
    assert.equal((await read())?.type, "error");
    await workspace.approve(view.id);
    // Move beyond the filesystem stamp safety window before warming the index.
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + 4000);
    if (process.platform === "linux") t.mock.method(fs, "statfs", async () => ({ type: 0xef53 }));
    const trusted = await localInventoryFingerprint(new FilesystemBackend(dir), []) !== undefined;
    const first = await read();
    assert.equal(first?.type, "relationships:result", JSON.stringify(first?.error));
    const page = first!.result as { rows: unknown[]; cursor: unknown; skipped: { id: string }[] };
    assert.deepEqual(page.skipped.map(row => row.id), ["bad"]);
    const rows = labels.map(label => ({
      direction: "incoming", documentId: "notes/agenda", label: label.slice(0, 256), labelKey: versionOfBytes(label), title: null,
    })).sort((a, b) => a.labelKey < b.labelKey ? -1 : 1);
    assert.deepEqual(page.rows, rows.slice(0, 30));
    const opened = t.mock.method(fs, "open");
    const next = await read(page.cursor);
    opened.mock.restore();
    assert.deepEqual(next?.result, { documentId: request.docId, rows: rows.slice(30), skipped: page.skipped });
    const reads = opened.mock.calls.filter(call => path.basename(String(call.arguments[0])) === "agenda.md");
    if (trusted) assert.equal(reads.length, 0, "a warm neighborhood must not reopen the unchanged linking document");
    const index = await searchIndexPath(canonicalUserStateDir(home), dir);
    assert.ok((await stat(index)).size > 0);
    await rm(file);
    assert.deepEqual((await read())?.result, { documentId: request.docId, rows: [], skipped: page.skipped });
    // With private state unavailable the original reader must still give exactly the same reply.
    await rm(path.dirname(index), { recursive: true });
    await writeFile(path.dirname(index), "occupied");
    assert.deepEqual((await read())?.result, { documentId: request.docId, rows: [], skipped: page.skipped });
    await rm(path.join(dir, "notes", "offsite.md"));
    assert.partialDeepStrictEqual(await read(), { type: "error", error: { code: "NOT_FOUND" } });
    workspace.close(view.id);
    assert.equal((await read())?.type, "error");
  });
});

test("the catalog runs a local workspace's reads by id, and bundleId may name it", async (t) => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  await withIsolatedUserEnv(home, async () => {
    const resolver = createCatalogWorkspaceResolver({ home, actor: "process:agent-test" });
    const listed = await resolver.listOperations!("planning");
    assert.ok("ok" in listed && listed.ok);
    assert.deepEqual(
      listed.listing.operations.map(({ operationId }) => operationId),
      catalogReads,
    );
    assert.ok(listed.listing.operations.every(({ annotations }) => annotations?.readOnlyHint === true));
    const read = listed.listing.operations.find(({ operationId }) => operationId === "documents.read.v1")!;
    assert.equal(read.title, "Read a Superbee document");
    assert.ok(read.dataJsonSchema);

    const [entry] = await resolver.list();
    for (const bundleId of [undefined, "planning", entry!.id]) {
      const ran = await resolver.runOperation!("planning", "documents.read.v1", { documentId: "notes/offsite", ...(bundleId === undefined ? {} : { bundleId }) });
      assert.ok("ok" in ran && ran.ok, JSON.stringify(ran));
      assert.equal((ran.data as { document: { id: string } }).document.id, "notes/offsite");
    }
    const other = await resolver.runOperation!("planning", "documents.read.v1", { documentId: "notes/offsite", bundleId: "elsewhere" });
    assert.deepEqual("ok" in other && !other.ok ? other.refusal.code : undefined, "invalid_input");
    const missing = await resolver.runOperation!(entry!.id, "documents.history.v1", { documentId: "notes/absent" });
    assert.deepEqual("ok" in missing && !missing.ok ? missing.refusal.code : undefined, "document_not_found");
  });
});

test("the catalog refuses every local write by id and leaves the folder unchanged", async (t) => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  const writes = localOperationAccess.filter(([, access]) => access === "write").map(([id]) => id);
  assert.deepEqual(
    writes.filter((operationId) => operationId !== "documents.verify.v1"),
    localOperationTools().filter(({ writes }) => writes).map(({ operationId }) => operationId),
  );
  const before = await readFile(path.join(dir, "notes", "offsite.md"), "utf8");
  await withIsolatedUserEnv(home, async () => {
    const resolver = createCatalogWorkspaceResolver({ home, actor: "process:agent-test" });
    const read = await resolver.runOperation!("planning", "documents.read.v1", { documentId: "notes/offsite" });
    const { version } = (read as { data: { version: string } }).data;
    for (const operationId of writes) {
      const ran = await resolver.runOperation!("planning", operationId, { documentId: "notes/offsite", expectedVersion: version, setFields: { title: "Changed" } });
      assert.ok("ok" in ran && !ran.ok, `${operationId} is refused`);
      assert.equal(ran.refusal.code, "unknown_operation");
      assert.match(ran.refusal.message, /writes, and this door runs reads only/);
    }
    // An input that is not an object reaches the operation's parse, not a TypeError.
    const odd = await resolver.runOperation!("planning", "documents.read.v1", "notes/offsite" as never);
    assert.deepEqual("ok" in odd && !odd.ok ? odd.refusal.code : undefined, "invalid_input");
  });
  assert.equal(await readFile(path.join(dir, "notes", "offsite.md"), "utf8"), before);
});

test("each local door's bundles.inspect.v1 lists exactly the tools that door runs", async (t) => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  const before = await readFile(path.join(dir, "notes", "offsite.md"), "utf8");
  await withIsolatedUserEnv(home, async () => {
    const resolver = createCatalogWorkspaceResolver({ home, actor: "process:agent-test" });
    const workspace = await openViewWorkspace("directory", dir, { actor: "process:agent-test" });
    const bundle = await openBundle(dir);
    type Run = (operationId: string, input: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; code?: string }>;
    const doors: Record<string, Run> = {
      catalog: async (id, input) => {
        const ran = await resolver.runOperation!("planning", id, input);
        assert.ok("ok" in ran);
        return ran.ok ? { ok: true, data: ran.data } : { ok: false, code: ran.refusal.code };
      },
      tools: async (id, input) => {
        const ran = await workspace.runOperation(id, input);
        return ran.ok ? { ok: true, data: ran.data } : { ok: false, code: ran.error.code };
      },
      "op run": async (id, input) => {
        const ran = await runLocalOperation(bundle, id, input);
        return ran.ok ? { ok: true, data: ran.data } : { ok: false, code: ran.error.code };
      },
    };
    const offered: Record<string, string[]> = {};
    for (const [door, run] of Object.entries(doors)) {
      const inspected = await run("bundles.inspect.v1", {});
      assert.ok(inspected.ok, door);
      const listed = (inspected.data as { operations: string[] }).operations;
      // An empty input is refused by every write's parse, so nothing is written.
      const runs: string[] = [];
      for (const { operationId, toolName } of OPERATION_TOOLS) {
        const ran = await run(operationId, {});
        const admitted = ran.ok || ran.code !== "unknown_operation";
        if (door === "catalog") assert.equal(admitted, catalogReads.includes(operationId), operationId);
        if (admitted) runs.push(toolName);
      }
      assert.deepEqual([...listed].sort(), runs.sort(), door);
      offered[door] = listed;
    }
    assert.ok(offered.tools!.includes("create_document") && offered["op run"]!.includes("create_document"));
  });
  assert.equal(await readFile(path.join(dir, "notes", "offsite.md"), "utf8"), before);
});

test("a workspace opened with a producer: its writes are attributed to the person and record the agent as content producer", async (t) => {
  for (const okfVersion of ["0.2", "0.3"] as const) {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "sb-view-workspace-producer-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    const home = path.join(base, "home");
    const dir = path.join(base, "bundle");
    await initBundle(dir, { okfVersion });
    await withIsolatedUserEnv(home, async () => {
      const workspace = await openViewWorkspace("directory", dir, { actor: "human:pat", producer: "acme/agent-1" });
      const created = await workspace.runOperation("documents.create.v1", {
        documentId: "notes/agenda",
        expectAbsent: true,
        frontmatter: { type: "Note", title: "Agenda" },
        body: "Agenda.\n",
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      const read = await workspace.runOperation("documents.read.v1", { documentId: "notes/agenda" });
      const { frontmatter } = (read as { data: { document: { frontmatter: Record<string, unknown> } } }).data.document;
      assert.equal(frontmatter.superbee_updated_by, "human:pat", okfVersion);
      assert.deepEqual((frontmatter.generated as { by: string }).by, "acme/agent-1", okfVersion);
      assert.equal(trustTier(frontmatter, okfVersion), "unverified");

      // Without a producer the actor is both, as before.
      const plain = await openViewWorkspace("directory", dir, { actor: "human:pat" });
      assert.equal((await plain.runOperation("documents.create.v1", { documentId: "notes/minutes", expectAbsent: true, frontmatter: { type: "Note", title: "Minutes" }, body: "M.\n" })).ok, true);
      assert.match(await readFile(path.join(dir, "notes", "minutes.md"), "utf8"), /generated:\n {2}by: 'human:pat'/);

      // A producer that names a person or that the edition cannot record is refused at open, as a
      // bad actor is; a direct run answers the operation's refusal, with nothing written.
      for (const producer of ["Acme Agent", "human:mallory", "HUMAN:mallory"]) {
        await assert.rejects(
          openViewWorkspace("directory", dir, { actor: "human:pat", producer }),
          (error: unknown) => error instanceof CliError && error.code === "USAGE" && error.message.includes(`producer '${producer}'`),
        );
        const refused = await runLocalOperation(await openBundle(dir), "documents.create.v1", { documentId: "notes/never", expectAbsent: true, frontmatter: { type: "Note", title: "N" }, body: "" }, { actor: "human:pat", producer });
        assert.deepEqual(refused.ok ? undefined : [refused.error.code, refused.error.writeState], ["validation_failed", "not_applied"]);
      }
      await assert.rejects(readFile(path.join(dir, "notes", "never.md"), "utf8"));
      // A workspace never offers verification: that is a person's act, through `doc verify`.
      const verified = await workspace.runOperation("documents.verify.v1", { documentId: "notes/agenda" });
      assert.equal(verified.ok ? undefined : verified.error.code, "unknown_operation");
    });
  }
});
