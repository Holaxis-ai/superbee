import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sortEdges } from "@superbee/core/edges";
import { queryEdges } from "@superbee/core/engine";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { searchDocuments, searchSourceFromBackend } from "@superbee/core/search";
import { trustTier } from "@superbee/core";
import type { StorageBackend } from "@superbee/core/storage";
import { type OperationContext } from "../dist/index.js";
import {
  localEdgeSource,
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
  const operation = localOperations.find((op) => op.contract.id === id)!;
  return operation.answer(input, localPorts(store, { searchScope: "here" }), context());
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

test("the local operations are the packaged reads, the document, Kind and link writes, Kind drafts, recipe install and evolution and the View list, in id order, only the writes marked as writing", () => {
  assert.deepEqual(
    localOperations.filter((op) => op.contract.writes).map((op) => op.contract.id),
    [
      "documents.create.v1",
      "documents.delete.v1",
      "documents.replace.v1",
      "documents.update.v1",
      "documents.verify.v1",
      "kinds.apply-draft.v1",
      "kinds.change-field.v1",
      "links.add.v1",
      "recipes.apply-evolution.v1",
      "recipes.apply-install.v1",
    ],
  );
  assert.deepEqual(new Set(localOperations.map((op) => op.contract.writes)), new Set([undefined, true]));
  assert.deepEqual(
    localOperations.map((op) => op.contract.id),
    [
      "bundles.folder.v1",
      "bundles.graph.v1",
      "bundles.inspect.v1",
      "bundles.model.v1",
      "documents.connected.v1",
      "documents.create.v1",
      "documents.delete.v1",
      "documents.edges.v1",
      "documents.history.v1",
      "documents.query.v1",
      "documents.read.v1",
      "documents.relationships.v1",
      "documents.replace.v1",
      "documents.search.v1",
      "documents.update.v1",
      "documents.verify.v1",
      "kinds.apply-draft.v1",
      "kinds.change-field.v1",
      "kinds.preview-draft.v1",
      "links.add.v1",
      "recipes.apply-evolution.v1",
      "recipes.apply-install.v1",
      "recipes.preview-evolution.v1",
      "recipes.preview-install.v1",
      "views.list.v1",
    ],
  );
});

test("edges: Core's rows for the selectors, in written order, with only from, to and text", async (t) => {
  const store = await folder(t, {
    "tasks/a.md": doc("Task", "A", "See [Bob](../people/bob.md) and [notes](../notes/n.md).\n"),
    "tasks/b.md": doc("Task", "B", "Owner: [owner](../people/bob.md).\n"),
    "notes/n.md": doc("Note", "N", "Back to [A](../tasks/a.md).\n"),
    "broken.md": "---\ntype: [unclosed\n---\nNo [link](tasks/a.md).\n",
  });
  const all = data(await run("documents.edges.v1", {}, store));
  const core = (await queryEdges(store, {}, { onSkip: () => {} })).map(({ from, to, text }) => ({ from, to, text }));
  // Core's read sorts by from, to and text; the operation answers as written.
  assert.deepEqual(sortEdges(all.edges), core);
  assert.deepEqual(all.edges.slice(1, 3), [
    { from: "tasks/a", to: "people/bob", text: "Bob" },
    { from: "tasks/a", to: "notes/n", text: "notes" },
  ]);
  assert.equal(all.edges.length, 4);
  assert.deepEqual(data(await run("documents.edges.v1", { to: "people/bob" }, store)).edges, [
    { from: "tasks/a", to: "people/bob", text: "Bob" },
    { from: "tasks/b", to: "people/bob", text: "owner" },
  ]);
  assert.deepEqual(data(await run("documents.edges.v1", { from: ["notes/", "tasks/b"], text: "owner" }, store)).edges, [
    { from: "tasks/b", to: "people/bob", text: "owner" },
  ]);
});

test("edges: the local source answers more over the limit, and every row within it", async () => {
  const store = new MemoryBackend();
  await store.write("a", { id: "a", frontmatter: {}, body: "[b](b.md) [c](c.md)\n" });
  const edges = localEdgeSource(store);
  const over = await edges.edges({}, 1);
  assert.equal(over.status === "ready" && over.more, true);
  const within = await edges.edges({}, 2);
  assert.equal(within.status === "ready" && !within.more && within.edges.length, 2);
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

test("search: Core's answer over Core's source from the store, built on each search, so a kept port sees later edits", async (t) => {
  const store = await folder(t, {
    "tasks/a.md": doc("Task", "Hive inspection", "Check the bees.\n"),
    "notes/b.md": doc("Note", "Honey", "Bees make honey.\n"),
  });
  const search = localSearchSource(store);
  const request = { query: "bees", match: "auto" as const, limit: 10 };
  const ours = await searchDocuments(search, request, { scope: "here" });
  const core = await searchDocuments(await searchSourceFromBackend(store), request, { scope: "here" });
  assert.deepEqual(ours, core);
  await store.write("notes/c", { id: "notes/c", frontmatter: { type: "Note", title: "More bees" }, body: "Bees again.\n" });
  const later = await searchDocuments(search, request, { scope: "here" });
  assert.deepEqual(later.hits.map((hit) => hit.id).sort(), ["notes/b", "notes/c", "tasks/a"]);
  // The same through the operation, over one set of ports kept across calls.
  const ports = localPorts(store);
  const operation = localOperations.find((op) => op.contract.id === "documents.search.v1")!;
  const ids = async () =>
    data(await operation.answer({ query: "honey" }, ports, context())).hits.map((hit: { id: string }) => hit.id).sort();
  assert.deepEqual(await ids(), ["notes/b"]);
  await store.write("notes/d", { id: "notes/d", frontmatter: { title: "Jar" }, body: "Honey jar.\n" });
  assert.deepEqual(await ids(), ["notes/b", "notes/d"]);
});

test("search: a failed or cancelled build leaves nothing behind, and a door's own source builder is used", async () => {
  const store = new MemoryBackend();
  await store.write("a", { id: "a", frontmatter: { title: "Bees" }, body: "Bees.\n" });
  let calls = 0;
  const search = localSearchSource(store, async (s, stop) => {
    calls++;
    if (calls === 1) throw new Error("build failed");
    return searchSourceFromBackend(s, stop === undefined ? {} : { stop });
  });
  const request = { query: "bees", match: "auto" as const, limit: 10 };
  await assert.rejects(searchDocuments(search, request, { scope: "here" }), /build failed/);
  assert.deepEqual((await searchDocuments(search, request, { scope: "here" })).hits.map((hit) => hit.id), ["a"]);
  assert.equal(calls, 2);
  // A search cancelled before it answers does not poison the next one on the same ports.
  const ports = localPorts(store);
  const operation = localOperations.find((op) => op.contract.id === "documents.search.v1")!;
  const cancelled = new AbortController();
  cancelled.abort();
  const stopped = await operation.answer({ query: "bees" }, ports, context({ signal: cancelled.signal }));
  assert.equal((stopped as { error?: { code: string } }).error?.code, "cancelled");
  assert.deepEqual(data(await operation.answer({ query: "bees" }, ports, context())).hits.map((hit: { id: string }) => hit.id), ["a"]);
});

test("search: two searches that overlap on one set of ports both answer from their own source", async () => {
  const store = new MemoryBackend();
  await store.write("a", { id: "a", frontmatter: { title: "Bees" }, body: "Bees and honey.\n" });
  await store.write("b", { id: "b", frontmatter: { title: "Jars" }, body: "Honey jars.\n" });
  // The second search starts after the first has its evidence and before the first reads its
  // excerpts, and the second's build finishes only after the first has answered.
  let builds = 0;
  let firstHasEvidence!: () => void;
  const evidenceReady = new Promise<void>((resolve) => (firstHasEvidence = resolve));
  let secondStarted!: () => void;
  const started = new Promise<void>((resolve) => (secondStarted = resolve));
  let firstAnswered!: Promise<unknown>;
  const ports = localPorts(store, {
    searchSource: async (s, stop) => {
      const source = await searchSourceFromBackend(s, stop === undefined ? {} : { stop });
      if (++builds === 1) {
        return {
          evidence: async (...args: Parameters<typeof source.evidence>) => {
            const batch = await source.evidence(...args);
            firstHasEvidence();
            await started;
            return batch;
          },
          text: (hits: Parameters<typeof source.text>[0]) => source.text(hits),
        };
      }
      secondStarted();
      await firstAnswered;
      return source;
    },
  });
  const operation = localOperations.find((op) => op.contract.id === "documents.search.v1")!;
  firstAnswered = operation.answer({ query: "bees" }, ports, context());
  await evidenceReady;
  const secondAnswered = operation.answer({ query: "jars" }, ports, context());
  const [first, second] = await Promise.all([firstAnswered, secondAnswered]);
  assert.deepEqual(data(first).hits.map((hit: { id: string }) => hit.id), ["a"]);
  assert.deepEqual(data(second).hits.map((hit: { id: string }) => hit.id), ["b"]);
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

test("graph and relationships read a folder: every document, its links, and a page of one document's links", async (t) => {
  const store = await folder(t, {
    "index.md": '---\nokf_version: "0.2"\ntitle: Example\n---\n',
    "people/bob.md": doc("Person", "Bob", "Sees [Ann](ann.md).\n"),
    "people/ann.md": doc("Person", "Ann", "Knows [Bob](bob.md).\n"),
  });
  const graph = data(await run("bundles.graph.v1", {}, store));
  assert.deepEqual(graph.documents.map((head: { id: string }) => head.id), ["people/ann", "people/bob"]);
  assert.deepEqual(graph.relationships.map(({ from, to }: { from: string; to: string }) => `${from}>${to}`), ["people/ann>people/bob", "people/bob>people/ann"]);
  assert.deepEqual(data(await run("documents.relationships.v1", { documentId: "people/bob" }, store)), {
    links: [
      { documentId: "people/ann", title: "Ann", label: "Bob", direction: "incoming" },
      { documentId: "people/ann", title: "Ann", label: "Ann", direction: "outgoing" },
    ],
  });
});

test("inspect describes a folder from docs/bundle, its store's declared capabilities, and the tools the door offers", async (t) => {
  const store = await folder(t, {
    "index.md": '---\nokf_version: "0.2"\n---\n',
    "docs/bundle.md": "---\ntype: Bundle Name\ntitle: ' Team notes '\nbundle_id: team-notes\n---\n",
  });
  const inspected = data(await run("bundles.inspect.v1", {}, store));
  assert.deepEqual(inspected.bundle, { bundleId: "team-notes", name: "Team notes", purpose: "", domains: [], lifecycle: "", sensitivity: "" });
  const declared = store.capabilities();
  assert.deepEqual(inspected.capabilities, {
    history: declared.history ?? false,
    enforcedCas: declared.enforced_cas,
    blobs: declared.blobs,
    projections: declared.projections ?? false,
    backlinks: declared.backlinks ?? false,
  });
  assert.equal(inspected.operations.length, localOperations.length);
  assert.ok(inspected.operations.includes("read_bundle_graph") && !inspected.operations.includes("list_bundles"));
  const narrowed = await localOperations
    .find((op) => op.contract.id === "bundles.inspect.v1")!
    .answer({ operations: ["documents.read.v1", "documents.update.v1"] }, localPorts(store, { operations: ["documents.read.v1", "bundles.inspect.v1"] }), context());
  assert.deepEqual(data(narrowed).operations, ["read_document"]);
  // A folder that names itself nowhere, or names itself with another type, has an empty description.
  const bare = await folder(t, { "docs/bundle.md": "---\ntype: Note\ntitle: Mine\nbundle_id: mine\n---\n" });
  assert.deepEqual(data(await run("bundles.inspect.v1", {}, bare)).bundle, { bundleId: "", name: "", purpose: "", domains: [], lifecycle: "", sensitivity: "" });
  const memory = new MemoryBackend();
  assert.deepEqual(data(await run("bundles.inspect.v1", {}, memory)).bundle.name, "");
});

test("a door's producer: writes are attributed to the person and record the agent as content producer; trust is unchanged", async () => {
  const PERSON = "human:pat";
  const AGENT = "acme/agent-1";
  const writes = ["documents.create.v1", "documents.update.v1", "documents.replace.v1", "links.add.v1", "kinds.change-field.v1"];
  for (const edition of ["0.2", "0.3"]) {
    const store = new MemoryBackend();
    await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
    await store.write("conventions/task", {
      id: "conventions/task",
      frontmatter: { type: "Convention", title: "Task", governs: "Task" },
      body: "Tasks.\n",
    });
    const ports = localPorts(store, { actor: PERSON, producer: AGENT });
    const write = (id: string, input: unknown) => localOperations.find((op) => op.contract.id === id)!.answer(input, ports, context());
    const stamped = async (id: string) => {
      const { frontmatter } = (await store.read(id)).doc;
      assert.equal(frontmatter.superbee_updated_by, PERSON, `${edition} ${id}`);
      assert.equal((frontmatter.generated as { by?: unknown }).by, AGENT, `${edition} ${id}`);
      return frontmatter;
    };

    const created = data(await write(writes[0]!, { documentId: "notes/a", expectAbsent: true, frontmatter: { type: "Note", title: "A" }, body: "A.\n" }));
    await stamped("notes/a");
    // An agent-produced document attributed to a person is not reviewed by that person.
    assert.equal(trustTier((await stamped("notes/a")), edition), "unverified");
    const updated = data(await write(writes[1]!, { documentId: "notes/a", expectedVersion: created.version, setFields: { title: "A2" } }));
    await stamped("notes/a");
    await store.write("notes/b", { id: "notes/b", frontmatter: { type: "Note", title: "B" }, body: "B.\n" });
    const replaced = await write(writes[2]!, { documentId: "notes/b", expectedVersion: (await store.read("notes/b")).version, frontmatter: { type: "Note", title: "B2" }, body: "B2.\n" });
    data(replaced);
    await stamped("notes/b");
    data(await write(writes[3]!, { documentId: "notes/a", to: "notes/b", expectedVersion: updated.version }));
    assert.equal(trustTier(await stamped("notes/a"), edition), "unverified");
    data(await write(writes[4]!, { kind: "Task", field: "due", action: "add" }));
    await stamped("conventions/task");

    // No producer: the actor is both, as before.
    const plain = localPorts(store, { actor: PERSON });
    data(await localOperations.find((op) => op.contract.id === "documents.create.v1")!.answer(
      { documentId: "notes/c", expectAbsent: true, frontmatter: { type: "Note", title: "C" }, body: "C.\n" }, plain, context()));
    const c = (await store.read("notes/c")).doc.frontmatter;
    assert.equal(c.superbee_updated_by, PERSON);
    assert.equal((c.generated as { by?: unknown }).by, PERSON);

    // A producer the edition cannot record, or one that claims to be a person, is refused before
    // any write, and nothing is saved.
    for (const producer of ["Acme Agent", "human:mallory", "Human:mallory", PERSON]) {
      for (const id of writes) {
        const input = {
          "documents.create.v1": { documentId: "notes/d", expectAbsent: true, frontmatter: { type: "Note", title: "D" }, body: "D.\n" },
          "documents.update.v1": { documentId: "notes/c", setFields: { title: "Mallory" } },
          "documents.replace.v1": { documentId: "notes/c", expectedVersion: (await store.read("notes/c")).version, frontmatter: { type: "Note", title: "M" }, body: "M.\n" },
          "links.add.v1": { documentId: "notes/c", to: "notes/a" },
          "kinds.change-field.v1": { kind: "Task", field: "owner", action: "add" },
        }[id];
        const before = JSON.stringify(await Promise.all((await store.list()).map(async (doc) => (await store.read(doc)).version)));
        const refused = await localOperations.find((op) => op.contract.id === id)!.answer(input, localPorts(store, { actor: PERSON, producer }), context());
        assert.equal(refused.ok ? undefined : refused.error.code, "validation_failed", `${edition} ${id} ${producer} ${JSON.stringify(refused)}`);
        assert.equal(refused.ok ? undefined : refused.error.writeState, "not_applied");
        assert.equal(JSON.stringify(await Promise.all((await store.list()).map(async (doc) => (await store.read(doc)).version))), before);
      }
    }
    await assert.rejects(store.read("notes/d"));

    // A verification is the person's own act: a door with an agent producer cannot record it, and
    // a door with none still can.
    const verify = localOperations.find((op) => op.contract.id === "documents.verify.v1")!;
    const unverified = await verify.answer({ documentId: "notes/c" }, localPorts(store, { actor: PERSON, producer: AGENT }), context());
    assert.equal(unverified.ok ? undefined : unverified.error.code, "verifier_refused", JSON.stringify(unverified));
    assert.equal(trustTier((await store.read("notes/c")).doc.frontmatter, edition), "unverified");
    data(await verify.answer({ documentId: "notes/c" }, localPorts(store, { actor: PERSON }), context()));
    assert.equal(trustTier((await store.read("notes/c")).doc.frontmatter, edition), "human-reviewed");
  }
});

test("a door's producer on OKF 0.1, which has no content producer: the write saves and stores it nowhere", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.1"\n---\n');
  const answer = await localOperations.find((op) => op.contract.id === "documents.create.v1")!.answer(
    { documentId: "notes/a", expectAbsent: true, frontmatter: { type: "Note", title: "A" }, body: "A.\n" },
    localPorts(store, { actor: "human:pat", producer: "acme/agent-1" }),
    context(),
  );
  data(answer);
  const { doc } = await store.read("notes/a");
  assert.equal(doc.frontmatter.actor, "human:pat");
  assert.doesNotMatch(JSON.stringify(doc), /acme\/agent-1/);
});
