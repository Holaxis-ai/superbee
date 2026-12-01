// The local MCP app's seam to operations (`view-workspace/v1`): a workspace runs the local
// operations on its own folder, and the catalog runs a local or Git workspace's operations by id
// instead of stopping. The document read and search behind the app's tools go through
// `documents.read.v1` and `documents.search.v1`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { initBundle } from "@superbee/core";
import { OPERATION_TOOLS } from "@superbee/operations/tools";

import { addCatalogEntry } from "../src/catalog.js";
import { CliError } from "../src/errors.js";
import { localOperationTools, openViewWorkspace } from "../src/view-workspace.js";
import { createCatalogWorkspaceResolver } from "../src/workspace-resolver.js";
import { withIsolatedUserEnv } from "./support/user-env.js";

async function folder(t: test.TestContext): Promise<{ home: string; dir: string }> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "sb-view-workspace-ops-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const dir = path.join(base, "bundle");
  await initBundle(dir);
  await mkdir(path.join(dir, "notes"), { recursive: true });
  await writeFile(path.join(dir, "notes", "offsite.md"), "---\ntype: Note\ntitle: Offsite budget\n---\nThe offsite budget is set.\n");
  return { home, dir };
}

test("localOperationTools offers every local operation with its tool row and schemas", () => {
  const tools = localOperationTools();
  assert.deepEqual(
    tools.map(({ operationId, toolName, title, description, annotations }) => ({ operationId, toolName, title, description, annotations })),
    OPERATION_TOOLS.map(({ operationId, toolName, title, description, annotations }) => ({ operationId, toolName, title, description, annotations })),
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
    const unknown = await workspace.runOperation("bundles.graph.v1", {});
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

test("the catalog runs a local workspace's operations by id, and bundleId may name it", async (t) => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  await withIsolatedUserEnv(home, async () => {
    const resolver = createCatalogWorkspaceResolver({ home, actor: "process:agent-test" });
    const listed = await resolver.listOperations!("planning");
    assert.ok("ok" in listed && listed.ok);
    assert.deepEqual(
      listed.listing.operations.map(({ operationId }) => operationId),
      localOperationTools().map(({ operationId }) => operationId),
    );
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
