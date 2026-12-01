// The local MCP app's seam to operations (`view-workspace/v1`): a workspace runs the local
// operations on its own folder, and the catalog runs a local or Git workspace's reads by id
// instead of stopping; its writes go only through their own tools. The document read and search behind the app's tools go through
// `documents.read.v1` and `documents.search.v1`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { initBundle } from "@superbee/core";
import { localOperations } from "@superbee/operations/local";
import { OPERATION_TOOLS } from "@superbee/operations/tools";

import { openBundle } from "../src/bundle.js";
import { addCatalogEntry } from "../src/catalog.js";
import { CliError } from "../src/errors.js";
import { runLocalOperation } from "../src/local-operations.js";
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
    OPERATION_TOOLS.filter(({ operationId }) => localOperations.some(({ contract }) => contract.id === operationId)).map(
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

test("the catalog runs a local workspace's reads by id, and bundleId may name it", async (t) => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  await withIsolatedUserEnv(home, async () => {
    const resolver = createCatalogWorkspaceResolver({ home, actor: "process:agent-test" });
    const listed = await resolver.listOperations!("planning");
    assert.ok("ok" in listed && listed.ok);
    assert.deepEqual(
      listed.listing.operations.map(({ operationId }) => operationId),
      localOperationTools().filter(({ writes }) => !writes).map(({ operationId }) => operationId),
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

test("the catalog's by-id door refuses every write in the tools table on a local workspace, and the folder is unchanged", async (t) => {
  const { home, dir } = await folder(t);
  await addCatalogEntry("planning", dir, { home });
  const writes = OPERATION_TOOLS.filter(({ annotations }) => !annotations.readOnlyHint).map(({ operationId }) => operationId);
  assert.deepEqual(writes, localOperationTools().filter(({ writes }) => writes).map(({ operationId }) => operationId));
  assert.ok(writes.includes("documents.delete.v1") && writes.includes("recipes.apply-evolution.v1"));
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
        if (ran.ok || ran.code !== "unknown_operation") runs.push(toolName);
      }
      assert.deepEqual([...listed].sort(), runs.sort(), door);
      offered[door] = listed;
    }
    // The read-only door lists no write; the doors that write list them.
    assert.ok(!offered.catalog!.includes("create_document"));
    assert.ok(offered.tools!.includes("create_document") && offered["op run"]!.includes("create_document"));
  });
  assert.equal(await readFile(path.join(dir, "notes", "offsite.md"), "utf8"), before);
});
