// `superbee op list` and `superbee op run <id>` on a local bundle: the packaged reads run on the
// folder's own files over ports built from Core, each answer printed as the operation gives it.
import test, { after } from "node:test";
import { promises as fs, mkdtempSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { versionOfBytes } from "@superbee/core";
import { FilesystemBackend, localInventoryFingerprint } from "@superbee/core/filesystem";
import { LocalSearchIndexUnavailableError, openLocalSearchIndex } from "@superbee/core/search-index";
import { localOperations, localPorts } from "@superbee/operations/local";
import { decode } from "@toon-format/toon";

import { CliError } from "../src/errors.js";
import { init } from "../src/commands/init.js";
import { list } from "../src/commands/list.js";
import { op } from "../src/commands/op.js";
import { recipe } from "../src/commands/recipe.js";
import { cliOperationContext, runLocalOperation } from "../src/local-operations.js";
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
  "bundles.graph.v1": { includeBodies: true },
  "bundles.inspect.v1": { operations: ["documents.read.v1"] },
  "bundles.model.v1": {},
  "documents.connected.v1": { documentId: "people/bob", hops: 2 },
  "documents.edges.v1": { to: "people/bob" },
  "documents.history.v1": { documentId: "tasks/a", includeContent: true },
  "documents.query.v1": { type: "Task", order: "newest" },
  "documents.read.v1": { documentId: "tasks/a" },
  "documents.relationships.v1": { documentId: "people/bob" },
  "documents.search.v1": { query: "bees" },
  "kinds.preview-draft.v1": { kind: "Task" },
  "views.list.v1": { limit: 10 },
};

test("list and local query pages share current heads without opening files beyond a full page", async t => {
  const where = { ...await bundle(), home: searchHome };
  const store = new FilesystemBackend(where.dir);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 4000);
  if (process.platform === "linux") t.mock.method(fs, "statfs", async () => ({ type: 0xef53 }));
  const trusted = await localInventoryFingerprint(store, []) !== undefined;
  const opened = t.mock.method(fs, "open");
  const files = () => opened.mock.calls.map(call => path.relative(where.dir, String(call.arguments[0])))
    .filter(file => /^(tasks|people)[/\\].*\.md$/.test(file));
  const query = async (input: object) => {
    opened.mock.resetCalls();
    const result = await opIn(where, ["run", "documents.query.v1", "--input", JSON.stringify(input), "--json"]);
    return JSON.parse(result).data.documents.map((row: { id: string }) => row.id);
  };
  assert.deepEqual(await query({ limit: 1 }), ["people/bob"]);
  assert.deepEqual(files(), [path.join("people", "bob.md")]);
  const listed = async (title: string) => {
    let out = "";
    await list(["--dir", where.dir, "--field", `title=${title}`, "--json"], { stdout: text => void (out += text) });
    return JSON.parse(out).docs.map((row: { id: string }) => row.id);
  };
  const ids = await listed("Order jars");
  assert.deepEqual(ids, ["tasks/b"]);
  assert.deepEqual(await query({ after: "", limit: 1, fields: { title: "Order jars" } }), ids);
  if (trusted) assert.deepEqual(files(), []);
  const target = path.join("tasks", "b.md");
  await writeFile(path.join(where.dir, target), "---\ntype: Task\ntitle: Collect jars\n---\n");
  assert.deepEqual(await query({ after: "", limit: 1, fields: { title: "Collect jars" } }), ids);
  if (trusted) assert.deepEqual(files(), [target]);
  opened.mock.resetCalls();
  assert.deepEqual(await listed("Collect jars"), ids);
  if (trusted) assert.deepEqual(files(), []);
  // An unavailable private index must keep the same bound on a reader sharing this store.
  for (const after of [undefined, "people/bob"]) {
    opened.mock.resetCalls();
    const result = await runLocalOperation({ root: where.dir, backend: store }, "documents.query.v1",
      { limit: 1, ...(after ? { after } : {}) }, { search: { home: where.dir } });
    assert.ok(result.ok);
    assert.deepEqual(files(), [after ? path.join("tasks", "a.md") : path.join("people", "bob.md")]);
  }
});

test("a warm local relationship page opens no unchanged documents and sees edits and deletions", async t => {
  const { dir, home } = await bundle();
  const store = new FilesystemBackend(dir);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 4000);
  if (process.platform === "linux") t.mock.method(fs, "statfs", async () => ({ type: 0xef53 }));
  const trusted = await localInventoryFingerprint(store, []) !== undefined;
  const run = (id: string, input: object) => runLocalOperation({ root: dir, backend: store }, id, input, { search: { home } });
  const read = () => run("documents.relationships.v1", { documentId: "people/bob" });
  assert.ok((await run("documents.edges.v1", { to: "people/bob" })).ok);
  const opened = t.mock.method(fs, "open");
  const first = await read();
  assert.ok(first.ok);
  assert.deepEqual(first.data, { links: [
    { documentId: "tasks/a", title: "Hive inspection", label: "Bob", direction: "incoming" },
    { documentId: "tasks/b", title: "Order jars", label: "owner", direction: "incoming" },
  ] });
  if (trusted) assert.deepEqual(opened.mock.calls.map(call => path.relative(dir, String(call.arguments[0])))
    .filter(file => /^(tasks|people)[/\\].*\.md$/.test(file)), []);
  await writeFile(path.join(dir, "tasks/a.md"), "---\ntype: Task\n---\nNo link.\n");
  await fs.unlink(path.join(dir, "tasks/b.md"));
  const after = await read();
  assert.ok(after.ok);
  assert.deepEqual(after.data, { links: [] });
});

test("relationship validation uses the root the edge reader observes, including memory fallback", async () => {
  for (const disk of [true, false]) {
    const { dir, home } = await bundle();
    const answer = await runLocalOperation({ root: dir }, "documents.relationships.v1", { documentId: "people/bob" }, {
      search: {
        home,
        stderr: () => {},
        openIndex: async options => {
          await writeFile(path.join(dir, "index.md"), '---\nokf_version: "9.9"\n---\n');
          if (!disk) throw new LocalSearchIndexUnavailableError("index-unusable");
          return openLocalSearchIndex(options);
        },
      },
    });
    assert.ok(!answer.ok);
    assert.equal(answer.error.code, "validation_failed");
  }
});

test("a local count names only skipped documents after its cursor", async () => {
  const where = await bundle();
  for (const id of ["people/bob", "tasks/b"]) await writeFile(path.join(where.dir, id + ".md"), "---\ntitle: [\n---\n");
  const input = JSON.stringify({ count: true, after: "people/bob" });
  const { data } = JSON.parse(await opIn(where, ["run", "documents.query.v1", "--input", input, "--json"]));
  assert.equal(data.count, 1);
  assert.deepEqual(data.skipped.map((row: { id: string }) => row.id), ["tasks/b"]);
});

test("cancelling a local query during listing stops before the first document read", async t => {
  const { dir, home } = await bundle();
  const opened = t.mock.method(fs, "open");
  const readdir = fs.readdir;
  let controller: AbortController;
  t.mock.method(fs, "readdir", (...args: Parameters<typeof readdir>) => {
    if (args[0] === path.join(dir, "tasks")) controller.abort();
    return readdir(...args);
  });
  for (const input of [{ limit: 1 }, { count: true }, { order: "newest", limit: 1 }]) {
    controller = new AbortController();
    const result = await runLocalOperation({ root: dir, backend: new FilesystemBackend(dir) },
      "documents.query.v1", input, { signal: controller.signal, search: { home } });
    assert.ok(!result.ok && result.error.code === "cancelled");
    const files = opened.mock.calls.map(call => path.relative(dir, String(call.arguments[0])));
    assert.deepEqual(files.filter(file => /^(tasks|people)[/\\].*\.md$/.test(file)), [], JSON.stringify(input));
  }
});

test("op list on a local bundle names every packaged read with its inputs, and asks nothing of a host", async () => {
  const where = await bundle();
  const record = JSON.parse(await opIn(where, ["list", "--json"])) as {
    home: string;
    operations: Array<{ id: string; inputs: { required: string[]; optional: string[] }; read_only: boolean }>;
  };
  assert.equal(record.home, "local");
  assert.deepEqual(record.operations.map(({ id }) => id), localOperations.map(({ contract }) => contract.id));
  const reads = localOperations.filter(({ contract }) => contract.writes !== true && !contract.id.startsWith("recipes."));
  assert.deepEqual(Object.keys(INPUTS), reads.map(({ contract }) => contract.id), "every local document read has a run below");
  const recipes = record.operations.filter(({ id }) => id.startsWith("recipes."));
  assert.deepEqual(recipes, [
    { id: "recipes.apply-evolution.v1", inputs: { required: ["recipe", "planToken"], optional: [] }, read_only: false },
    { id: "recipes.apply-install.v1", inputs: { required: ["recipe", "preparedAt", "planToken"], optional: [] }, read_only: false },
    { id: "recipes.preview-evolution.v1", inputs: { required: ["recipe"], optional: [] }, read_only: true },
    { id: "recipes.preview-install.v1", inputs: { required: ["recipe"], optional: [] }, read_only: true },
  ]);
  assert.deepEqual(record.operations.find(({ id }) => id === "views.list.v1"), {
    id: "views.list.v1",
    inputs: { required: [], optional: ["after", "limit"] },
    read_only: true,
  });
  const read = record.operations.find(({ id }) => id === "documents.read.v1")!;
  assert.deepEqual(read, { id: "documents.read.v1", inputs: { required: ["documentId"], optional: [] }, read_only: true });
});

test("op run answers every packaged read on a local bundle with the envelope the operation gives over the same ports", async () => {
  const where = await bundle();
  const ports = localPorts(new FilesystemBackend(where.dir), { searchScope: versionOfBytes(where.dir) });
  for (const operation of localOperations.filter(({ contract }) => Object.hasOwn(INPUTS, contract.id))) {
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
  const { out, error } = await runIn(where, ["bundles.list.v1", "--input", "{}"]);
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

test("op run previews and applies a recipe evolution on a local bundle, with SUPERBEE_ACTOR checked first", async (t) => {
  const where = await bundle();
  // `op run` names recipes: a built-in, whose installed Convention has drifted from it.
  await recipe(["add", "roadmap", "--dir", where.dir, "--json"], { stdout: () => {} });
  const convention = path.join(where.dir, "conventions/roadmap-item.md");
  await writeFile(convention, (await readFile(convention, "utf8")).replace("    - description\n", ""));
  const recipeName = "roadmap";

  const preview = await runIn(where, ["recipes.preview-evolution.v1", "--input", JSON.stringify({ recipe: recipeName }), "--json"]);
  assert.equal(preview.error, undefined, preview.error?.message);
  const plan = (JSON.parse(preview.out) as { data: { ready: boolean; writes: number; planToken: string } }).data;
  assert.deepEqual([plan.ready, plan.writes], [true, 1]);

  const previous = process.env.SUPERBEE_ACTOR;
  t.after(() => (previous === undefined ? delete process.env.SUPERBEE_ACTOR : (process.env.SUPERBEE_ACTOR = previous)));
  // An actor the bundle's edition cannot record is refused before anything runs.
  process.env.SUPERBEE_ACTOR = "not an actor";
  const refused = await runIn(where, ["recipes.apply-evolution.v1", "--input", JSON.stringify({ recipe: recipeName, planToken: plan.planToken }), "--json"]);
  assert.equal(refused.error?.code, "USAGE");
  assert.equal(refused.out, "");

  process.env.SUPERBEE_ACTOR = "process:op-run-test";
  const applied = await runIn(where, ["recipes.apply-evolution.v1", "--input", JSON.stringify({ recipe: recipeName, planToken: plan.planToken }), "--json"]);
  assert.equal(applied.error, undefined, applied.error?.message);
  assert.equal((JSON.parse(applied.out) as { data: { status: string } }).data.status, "evolved");
  // A plain folder records no writer; the actor reaching the write is the operations package's test.
  const { doc } = await new FilesystemBackend(where.dir).read("conventions/roadmap-item");
  assert.ok((doc.frontmatter.fields as { optional: string[] }).optional.includes("description"));

  // The same token again is a stale preview: a refusal that says nothing was written.
  const again = await runIn(where, ["recipes.apply-evolution.v1", "--input", JSON.stringify({ recipe: recipeName, planToken: plan.planToken }), "--json"]);
  assert.deepEqual(
    (JSON.parse(again.out) as { error: Record<string, unknown> }).error,
    { code: "version_conflict", message: "The preview no longer matches this bundle. Preview the recipe again.", retryable: false, writeState: "not_applied" },
  );
  assert.equal(again.error?.handled, true);
});

test("op run creates a document on a local bundle, attributed to SUPERBEE_ACTOR, and never overwrites", async (t) => {
  const where = await bundle();
  const listed = (JSON.parse(await opIn(where, ["list", "--json"])) as { operations: Array<{ id: string }> }).operations;
  assert.deepEqual(
    listed.find(({ id }) => id === "documents.create.v1"),
    { id: "documents.create.v1", inputs: { required: ["documentId", "expectAbsent"], optional: ["frontmatter", "body"] }, read_only: false },
  );
  const previous = process.env.SUPERBEE_ACTOR;
  t.after(() => (previous === undefined ? delete process.env.SUPERBEE_ACTOR : (process.env.SUPERBEE_ACTOR = previous)));
  process.env.SUPERBEE_ACTOR = "process:op-run-test";
  const input = JSON.stringify({ documentId: "tasks/c", expectAbsent: true, frontmatter: { type: "Task", title: "Label jars" }, body: "See [Bob](../people/bob.md).\n" });

  const created = await runIn(where, ["documents.create.v1", "--input", input, "--json"]);
  assert.equal(created.error, undefined, created.error?.message);
  const { doc, version } = await new FilesystemBackend(where.dir).read("tasks/c");
  assert.deepEqual(JSON.parse(created.out), {
    ok: true,
    operationId: "documents.create.v1",
    data: { documentId: "tasks/c", version, changed: true, links: { count: 1, targets: ["people/bob"], truncated: false } },
  });
  assert.equal(doc.frontmatter.title, "Label jars");

  const again = await runIn(where, ["documents.create.v1", "--input", input, "--json"]);
  assert.deepEqual((JSON.parse(again.out) as { error: Record<string, unknown> }).error, {
    code: "document_exists",
    message: "The document already exists; read it before making changes.",
    retryable: false,
    writeState: "not_applied",
    currentVersion: version,
  });
  assert.equal(again.error?.code, "ALREADY_EXISTS");
  assert.equal(again.error?.exitCode, 5);
  assert.equal((await new FilesystemBackend(where.dir).read("tasks/c")).version, version);
});

test("op run updates, replaces and deletes a document on a local bundle at the version read, attributed to SUPERBEE_ACTOR", async (t) => {
  const where = await bundle();
  const listed = (JSON.parse(await opIn(where, ["list", "--json"])) as { operations: Array<{ id: string }> }).operations;
  assert.deepEqual(
    ["documents.update.v1", "documents.replace.v1", "documents.delete.v1"].map((id) => listed.find((operation) => operation.id === id)),
    [
      {
        id: "documents.update.v1",
        inputs: { required: ["documentId"], optional: ["expectedVersion", "fieldAction", "setFields", "removeFields", "bodyEdit", "body"] },
        read_only: false,
      },
      { id: "documents.replace.v1", inputs: { required: ["documentId", "expectedVersion", "frontmatter", "body"], optional: [] }, read_only: false },
      { id: "documents.delete.v1", inputs: { required: ["documentId", "expectedVersion"], optional: [] }, read_only: false },
    ],
  );
  const previous = process.env.SUPERBEE_ACTOR;
  t.after(() => (previous === undefined ? delete process.env.SUPERBEE_ACTOR : (process.env.SUPERBEE_ACTOR = previous)));
  process.env.SUPERBEE_ACTOR = "process:op-run-test";
  const store = () => new FilesystemBackend(where.dir);
  const answer = async (id: string, input: object) => {
    const ran = await runIn(where, [id, "--input", JSON.stringify(input), "--json"]);
    return { ...ran, printed: JSON.parse(ran.out) as { ok: boolean; data?: Record<string, unknown>; error?: Record<string, unknown> } };
  };

  const read = await store().read("tasks/b");
  // A whole new body is saved only over the version the caller read.
  const unversioned = await answer("documents.update.v1", { documentId: "tasks/b", body: "Mine.\n" });
  assert.equal(unversioned.printed.error?.code, "invalid_input", unversioned.out);
  assert.equal(unversioned.printed.error?.writeState, "not_applied");
  assert.deepEqual(unversioned.printed.error?.inputIssues, [
    { path: "expectedVersion", message: "A whole new body needs expectedVersion, the version you read." },
  ]);
  assert.equal((await store().read("tasks/b")).version, read.version);
  const updated = await answer("documents.update.v1", { documentId: "tasks/b", expectedVersion: read.version, setFields: { title: "Order more jars" } });
  assert.equal(updated.error, undefined, updated.out);
  const afterUpdate = await store().read("tasks/b");
  assert.equal(updated.printed.data?.version, afterUpdate.version);
  assert.equal(afterUpdate.doc.frontmatter.title, "Order more jars");

  const stale = await answer("documents.update.v1", { documentId: "tasks/b", expectedVersion: read.version, setFields: { title: "x" } });
  assert.deepEqual(stale.printed.error, {
    code: "version_conflict",
    message: "The document changed; read it and reconcile your changes before trying again.",
    retryable: false,
    writeState: "not_applied",
    currentVersion: afterUpdate.version,
  });
  assert.equal(stale.error?.code, "STALE_HEAD");
  assert.equal(stale.error?.exitCode, 5);

  const replaced = await answer("documents.replace.v1", {
    documentId: "tasks/b",
    expectedVersion: afterUpdate.version,
    frontmatter: { type: "Task", title: "Order jars" },
    // A link's text may change; dropping it would be refused.
    body: "Jars for the honey. Buyer: [buyer](../people/bob.md).\n",
  });
  assert.equal(replaced.error, undefined, replaced.out);
  const afterReplace = await store().read("tasks/b");
  assert.equal(afterReplace.doc.body, "Jars for the honey. Buyer: [buyer](../people/bob.md).\n");
  assert.equal(afterReplace.doc.frontmatter.superbee_updated_by, "process:op-run-test");

  const deleted = await answer("documents.delete.v1", { documentId: "tasks/b", expectedVersion: afterReplace.version });
  assert.equal(deleted.error, undefined, deleted.out);
  assert.equal(deleted.printed.data?.deletedVersion, afterReplace.version);
  assert.deepEqual(await store().list("tasks/"), ["tasks/a"]);
  // A delete of a document already gone succeeds and removes nothing, as `doc delete` always has.
  const again = await answer("documents.delete.v1", { documentId: "tasks/b", expectedVersion: afterReplace.version });
  assert.equal(again.error, undefined, again.out);
  assert.deepEqual(again.printed, { ok: true, operationId: "documents.delete.v1", data: { documentId: "tasks/b", changed: false, deleted: true } });
});
