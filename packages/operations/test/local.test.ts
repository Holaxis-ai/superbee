import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { queryEdges } from "@superbee/core/engine";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { searchDocuments, searchSourceFromBackend } from "@superbee/core/search";
import type { StorageBackend } from "@superbee/core/storage";
import { runOperation, type OperationContext } from "../dist/index.js";
import {
  localEdgeReader,
  localFolderLister,
  localHistoryReader,
  localOperations,
  localPorts,
  localSearchSource,
} from "../dist/local.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});
const run = (id: string, input: unknown, store: StorageBackend) => {
  const operation = localOperations.find((op) => op.id === id)!;
  return runOperation(operation as never, input, localPorts(store, { searchScope: "here" }) as never, context());
};
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  return (answer as { data: any }).data;
};

/** A plain folder of Markdown, written as a person would write it. */
async function folder(t: test.TestContext, files: Record<string, string>): Promise<FilesystemBackend> {
  const root = await mkdtemp(path.join(tmpdir(), "operations-local-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return new FilesystemBackend(root);
}

const doc = (type: string, title: string, body = "") => `---\ntype: ${type}\ntitle: ${title}\n---\n${body}`;

test("the local operations are the seven packaged reads, in id order, each with a distinct id", () => {
  assert.deepEqual(
    localOperations.map((op) => op.id),
    [
      "bundles.folder.v1",
      "bundles.model.v1",
      "documents.edges.v1",
      "documents.history.v1",
      "documents.query.v1",
      "documents.read.v1",
      "documents.search.v1",
    ],
  );
});

test("edges: Core's rows for the selectors, in Core's order, with only from, to and text", async (t) => {
  const store = await folder(t, {
    "tasks/a.md": doc("Task", "A", "See [Bob](../people/bob.md) and [notes](../notes/n.md).\n"),
    "tasks/b.md": doc("Task", "B", "Owner: [owner](../people/bob.md).\n"),
    "notes/n.md": doc("Note", "N", "Back to [A](../tasks/a.md).\n"),
    "broken.md": "---\ntype: [unclosed\n---\nNo [link](tasks/a.md).\n",
  });
  const all = data(await run("documents.edges.v1", {}, store));
  const core = (await queryEdges(store, {}, { onSkip: () => {} })).map(({ from, to, text }) => ({ from, to, text }));
  assert.deepEqual(all.edges, core);
  assert.equal(all.edges.length, 4);
  assert.deepEqual(data(await run("documents.edges.v1", { to: "people/bob" }, store)).edges, [
    { from: "tasks/a", to: "people/bob", text: "Bob" },
    { from: "tasks/b", to: "people/bob", text: "owner" },
  ]);
  assert.deepEqual(data(await run("documents.edges.v1", { from: ["notes/", "tasks/b"], text: "owner" }, store)).edges, [
    { from: "tasks/b", to: "people/bob", text: "owner" },
  ]);
});

test("edges: more rows than the limit is too_large, never a cut page", async () => {
  const store = new MemoryBackend();
  await store.write("a", { id: "a", frontmatter: {}, body: "[b](b.md) [c](c.md)\n" });
  const readEdges = localEdgeReader(store);
  assert.deepEqual(await readEdges({}, 1), { status: "too_large" });
  assert.equal(((await readEdges({}, 2)) as { edges: unknown[] }).edges.length, 2);
});

test("folder: direct children in id order, folders where their first id sorts, paged after a document or past a folder", async (t) => {
  const files: Record<string, string> = { "readme.md": doc("Note", "R"), "a.b.md": doc("Note", "AB") };
  for (let i = 0; i < 30; i++) files[`tasks/t${String(i).padStart(2, "0")}.md`] = doc("Task", `T${i}`);
  files["tasks/deep/x.md"] = doc("Task", "X");
  files["a/one.md"] = doc("Note", "One");
  files["a/two/three.md"] = doc("Note", "Three");
  const store = await folder(t, files);
  assert.deepEqual(data(await run("bundles.folder.v1", {}, store)), { entries: ["a.b", "a/", "readme", "tasks/"] });
  assert.deepEqual(data(await run("bundles.folder.v1", { after: "a/" }, store)), { entries: ["readme", "tasks/"] });
  assert.deepEqual(data(await run("bundles.folder.v1", { after: "a.b" }, store)), { entries: ["a/", "readme", "tasks/"] });
  assert.deepEqual(data(await run("bundles.folder.v1", { folder: "a" }, store)), { entries: ["one", "two/"] });
  const first = data(await run("bundles.folder.v1", { folder: "tasks" }, store));
  assert.equal(first.entries.length, 25);
  assert.equal(first.entries[0], "deep/");
  assert.equal(first.next, "t23");
  const second = data(await run("bundles.folder.v1", { folder: "tasks", after: first.next }, store));
  assert.deepEqual(second, { entries: ["t24", "t25", "t26", "t27", "t28", "t29"] });
  assert.deepEqual(data(await run("bundles.folder.v1", { folder: "nowhere" }, store)), { entries: [] });
});

test("folder: a section keeps only its documents, and a folder only when it holds one", async (t) => {
  const store = await folder(t, {
    "notes/n.md": doc("Note", "N"),
    "conventions/task.md": "---\ntype: Convention\ntitle: Task\ngoverns: Task\nfields: {}\n---\n",
    "broken.md": "---\ntype: [unclosed\n---\n",
  });
  assert.deepEqual(data(await run("bundles.folder.v1", { section: "conventions" }, store)), { entries: ["conventions/"] });
  assert.deepEqual(data(await run("bundles.folder.v1", { section: "documents" }, store)), { entries: ["broken", "notes/"] });
  const listFolder = localFolderLister(store);
  assert.deepEqual(await listFolder("conventions", "", { section: "documents" }), { entries: [] });
});

test("history: a plain folder has one version, seq 1, with its exact bytes on request", async (t) => {
  // Hand-written bytes that Core's serializer would write differently.
  const raw = "---\ntitle:   Spaced\ntype: Note\n---\n\nBody.\n";
  const store = await folder(t, { "notes/n.md": raw });
  const { version } = await store.read("notes/n");
  const listed = data(await run("documents.history.v1", { documentId: "notes/n" }, store));
  assert.deepEqual(listed, { documentId: "notes/n", versions: [{ seq: 1, version, actor: listed.versions[0].actor, timestamp: listed.versions[0].timestamp }], more: false, total: 1 });
  const full = data(await run("documents.history.v1", { documentId: "notes/n", includeContent: true }, store));
  assert.equal(full.versions[0].content, raw);
  assert.deepEqual(data(await run("documents.history.v1", { documentId: "notes/n", before: 1 }, store)), { documentId: "notes/n", versions: [], more: false });
});

test("history: newest first with seq from the oldest, paged with before, total on the first page only", async () => {
  const store = new MemoryBackend();
  for (const body of ["one\n", "two\n", "three\n"]) await store.write("a", { id: "a", frontmatter: { title: "A" }, body });
  const first = data(await run("documents.history.v1", { documentId: "a", limit: 2 }, store));
  assert.deepEqual(first.versions.map((row: { seq: number }) => row.seq), [3, 2]);
  assert.equal(first.more, true);
  assert.equal(first.total, 3);
  const second = data(await run("documents.history.v1", { documentId: "a", limit: 2, before: 2 }, store));
  assert.deepEqual(second.versions.map((row: { seq: number }) => row.seq), [1]);
  assert.equal(second.more, false);
  assert.equal("total" in second, false);
  const current = data(await run("documents.history.v1", { documentId: "a", limit: 1, includeContent: true }, store));
  assert.match(current.versions[0].content, /three/);
});

test("history: an absent document is document_not_found; an older version's content the store no longer holds is internal_error", async () => {
  const store = new MemoryBackend();
  assert.deepEqual(await run("documents.history.v1", { documentId: "missing" }, store), {
    ok: false,
    operationId: "documents.history.v1",
    error: { code: "document_not_found", message: "The document was not found.", retryable: false },
  });
  for (const body of ["one\n", "two\n"]) await store.write("a", { id: "a", frontmatter: {}, body });
  const answer = await run("documents.history.v1", { documentId: "a", includeContent: true }, store);
  assert.equal((answer as { ok: boolean }).ok, false);
  assert.equal((answer as { error: { code: string } }).error.code, "internal_error");
  // The reader stops before reading content when the request is no longer active.
  const reader = localHistoryReader(store);
  await assert.rejects(
    reader("a", { limit: 1, includeContent: true, active: () => { throw new Error("stopped"); } }),
    /stopped/,
  );
});

test("search: Core's answer over Core's source from the store, built once, on the first search", async (t) => {
  const store = await folder(t, {
    "tasks/a.md": doc("Task", "Hive inspection", "Check the bees.\n"),
    "notes/b.md": doc("Note", "Honey", "Bees make honey.\n"),
  });
  let lists = 0;
  const counted = new Proxy(store, {
    get(target, property) {
      if (property === "list") return async (prefix?: string) => (lists++, target.list(prefix));
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const search = localSearchSource(counted);
  assert.equal(lists, 0);
  const request = { query: "bees", match: "auto" as const, limit: 10 };
  const ours = await searchDocuments(search, request, { scope: "here" });
  await searchDocuments(search, request, { scope: "here" });
  assert.equal(lists, 1);
  const core = await searchDocuments(await searchSourceFromBackend(store), request, { scope: "here" });
  assert.deepEqual(ours, core);
  const answer = data(await run("documents.search.v1", { query: "bees" }, store));
  assert.deepEqual(answer.hits.map((hit: { id: string }) => hit.id).sort(), ["notes/b", "tasks/a"]);
});

test("read, query and model answer over the same ports a door hands in", async (t) => {
  const store = await folder(t, {
    "index.md": '---\nokf_version: "0.2"\ntitle: Example\n---\n',
    "notes/n.md": doc("Note", "N", "Hello.\n"),
  });
  assert.equal(data(await run("documents.read.v1", { documentId: "notes/n" }, store)).document.body, "Hello.\n");
  assert.deepEqual(data(await run("documents.query.v1", {}, store)).documents.map((head: { id: string }) => head.id), ["notes/n"]);
  assert.equal(data(await run("bundles.model.v1", {}, store)).okfVersion, "0.2");
});
