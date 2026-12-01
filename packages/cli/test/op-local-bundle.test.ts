// `superbee op list` and `superbee op run <id>` on a local bundle: the packaged reads run on the
// folder's own files over ports built from Core, each answer printed as the operation gives it.
import test, { after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { versionOfBytes } from "@superbee/core";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { localOperations, localPorts } from "@superbee/operations/local";
import { decode } from "@toon-format/toon";

import { CliError } from "../src/errors.js";
import { init } from "../src/commands/init.js";
import { op } from "../src/commands/op.js";
import { cliOperationContext } from "../src/local-operations.js";
import { defaultHostedAuthDeps } from "../src/hosted-auth/session.js";

const noNetwork = (async () => assert.fail("a local bundle makes no request")) as typeof fetch;

// `op run documents.search.v1` keeps its search index in private state under the home folder;
// keep it out of the real home.
const searchHome = mkdtempSync(path.join(tmpdir(), "sb-op-local-search-home-"));
const realHome = process.env.HOME;
process.env.HOME = searchHome;
after(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  rmSync(searchHome, { recursive: true, force: true });
});

async function bundle(): Promise<{ dir: string; home: string; cwd: string }> {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "sb-op-local-bundle-")));
  const home = await mkdtemp(path.join(tmpdir(), "sb-op-local-bundle-home-"));
  const dir = path.join(cwd, ".superbee");
  await init(["--dir", dir, "--recipe", "none"], { stdout: () => {} });
  const files: Record<string, string> = {
    "tasks/a.md": "---\ntype: Task\ntitle: Hive inspection\ntags: [bees]\n---\nCheck the bees with [Bob](../people/bob.md).\n",
    "tasks/b.md": "---\ntype: Task\ntitle: Order jars\n---\nJars for the honey. Owner: [owner](../people/bob.md).\n",
    "people/bob.md": "---\ntype: Person\ntitle: Bob\n---\nKeeps bees.\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
  return { dir, home, cwd };
}

async function opIn(where: { dir: string; home: string; cwd: string }, argv: string[]): Promise<string> {
  const out: string[] = [];
  await op([...argv, "--dir", where.dir], {
    stdout: (text) => void out.push(text),
    cwd: where.cwd,
    hosted: { auth: defaultHostedAuthDeps(where.home), fetch: noNetwork },
  });
  return out.join("");
}

/** Runs `op run`, returning stdout and the error it threw, if any. */
async function runIn(where: { dir: string; home: string; cwd: string }, argv: string[]): Promise<{ out: string; error?: CliError }> {
  const out: string[] = [];
  try {
    await op(["run", ...argv, "--dir", where.dir], {
      stdout: (text) => void out.push(text),
      cwd: where.cwd,
      hosted: { auth: defaultHostedAuthDeps(where.home), fetch: noNetwork },
    });
    return { out: out.join("") };
  } catch (error) {
    assert.ok(error instanceof CliError, String(error));
    return { out: out.join(""), error };
  }
}

const INPUTS: Record<string, object> = {
  "bundles.folder.v1": { folder: "tasks" },
  "bundles.model.v1": {},
  "documents.edges.v1": { to: "people/bob" },
  "documents.history.v1": { documentId: "tasks/a", includeContent: true },
  "documents.query.v1": { type: "Task", order: "newest" },
  "documents.read.v1": { documentId: "tasks/a" },
  "documents.search.v1": { query: "bees" },
};

test("op list on a local bundle names every packaged read with its inputs, and asks nothing of a host", async () => {
  const where = await bundle();
  const record = JSON.parse(await opIn(where, ["list", "--json"])) as {
    home: string;
    operations: Array<{ id: string; inputs: { required: string[]; optional: string[] }; read_only: boolean }>;
  };
  assert.equal(record.home, "local");
  assert.deepEqual(record.operations.map(({ id }) => id), localOperations.map(({ contract }) => contract.id));
  assert.deepEqual(Object.keys(INPUTS), localOperations.map(({ contract }) => contract.id), "every local operation has a run below");
  const read = record.operations.find(({ id }) => id === "documents.read.v1")!;
  assert.deepEqual(read, { id: "documents.read.v1", inputs: { required: ["documentId"], optional: [] }, read_only: true });
});

test("op run answers every packaged read on a local bundle with the envelope the operation gives over the same ports", async () => {
  const where = await bundle();
  const ports = localPorts(new FilesystemBackend(where.dir), { searchScope: versionOfBytes(where.dir) });
  for (const operation of localOperations) {
    const input = INPUTS[operation.contract.id]!;
    const { out, error } = await runIn(where, [operation.contract.id, "--input", JSON.stringify(input), "--json"]);
    assert.equal(error, undefined, `${operation.contract.id}: ${error?.message}`);
    const printed = JSON.parse(out) as { ok: boolean; operationId: string };
    assert.deepEqual(Object.keys(printed), ["ok", "operationId", "data"], operation.contract.id);
    assert.equal(printed.ok, true, out);
    assert.deepEqual(printed, await operation.answer(input, ports, cliOperationContext()), operation.contract.id);
  }
});

test("each answer carries the bundle's content: a document, its links, its folder, its history and search hits", async () => {
  const where = await bundle();
  const data = async (id: string, input: object) => (JSON.parse((await runIn(where, [id, "--input", JSON.stringify(input), "--json"])).out) as { data: any }).data;
  assert.equal((await data("documents.read.v1", { documentId: "people/bob" })).document.body, "Keeps bees.\n");
  assert.deepEqual((await data("documents.edges.v1", { to: "people/bob" })).edges, [
    { from: "tasks/a", to: "people/bob", text: "Bob" },
    { from: "tasks/b", to: "people/bob", text: "owner" },
  ]);
  assert.deepEqual(await data("bundles.folder.v1", { folder: "tasks" }), { entries: ["a", "b"] });
  const history = await data("documents.history.v1", { documentId: "tasks/b", includeContent: true });
  assert.equal(history.total, 1);
  assert.equal(history.versions[0].seq, 1);
  assert.match(history.versions[0].content, /^---\ntype: Task\n/);
  assert.deepEqual((await data("documents.search.v1", { query: "honey" })).hits.map((hit: { id: string }) => hit.id), ["tasks/b"]);
  assert.deepEqual((await data("documents.query.v1", { type: "Task" })).documents.map((head: { id: string }) => head.id), ["tasks/a", "tasks/b"]);
});

test("a refusal prints the operation's refusal envelope and exits by its code", async () => {
  const where = await bundle();
  const missing = await runIn(where, ["documents.read.v1", "--input", '{"documentId":"tasks/none"}', "--json"]);
  assert.deepEqual(JSON.parse(missing.out), {
    ok: false,
    operationId: "documents.read.v1",
    error: { code: "document_not_found", message: "The document was not found.", retryable: false },
  });
  assert.equal(missing.error?.code, "NOT_FOUND");
  assert.equal(missing.error?.exitCode, 6);
  assert.equal(missing.error?.handled, true);

  // A door's own key is not an operation input here: a local bundle has no bundleId to fill.
  for (const input of ["{}", '{"documentId":"tasks/a","bundleId":"team.notes"}', '{"documentId":"../up"}']) {
    const invalid = await runIn(where, ["documents.read.v1", "--input", input, "--json"]);
    assert.equal((JSON.parse(invalid.out) as { error: { code: string } }).error.code, "invalid_input", input);
    assert.equal(invalid.error?.code, "USAGE");
    assert.equal(invalid.error?.exitCode, 2);
  }
});

test("an id no packaged operation has is NOT_IMPLEMENTED naming op list, before any read", async () => {
  const where = await bundle();
  const { out, error } = await runIn(where, ["documents.relationships.v1", "--input", '{"documentId":"tasks/a"}']);
  assert.equal(out, "");
  assert.equal(error?.code, "NOT_IMPLEMENTED");
  assert.match(error?.help ?? "", /op list --dir/);
});

test("the default output is TOON of the same envelope, and --input-file reads the input", async () => {
  const where = await bundle();
  const file = path.join(where.cwd, "input.json");
  await writeFile(file, JSON.stringify({ folder: "", after: "people/" }));
  const toon = decode((await runIn(where, ["bundles.folder.v1", "--input-file", file])).out) as Record<string, unknown>;
  const json = JSON.parse((await runIn(where, ["bundles.folder.v1", "--input-file", file, "--json"])).out);
  assert.deepEqual(toon, json);
  assert.deepEqual(json.data, { entries: ["tasks/"] });
});
