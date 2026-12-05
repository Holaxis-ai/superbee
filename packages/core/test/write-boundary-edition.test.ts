/**
 * A document is never saved under one edition's rules after the root has changed to another. Each
 * test changes the root's `okf_version` after the write chose its rules and before the storage write
 * (from `assertCandidate`, or from a wrapper around the backend's own write), then expects the
 * write's refusal and that nothing was written.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { IDBFactory } from "fake-indexeddb";

import { FilesystemBackend } from "../src/backend.js";
import { deleteDoc, writeDocVersioned } from "../src/bundle-ops.js";
import { mutateDocument, type DocumentMutationMode, type MutateDocumentOptions } from "../src/document-mutation.js";
import { applyDocumentTransfer, planDocumentTransfer } from "../src/document-transfer.js";
import { FileJournaledBackend } from "../src/file-journaled-backend.js";
import { IndexedDbBackend } from "../src/indexeddb-backend.js";
import { buildKindRegistry, type KindRegistry } from "../src/kinds.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { applyRecordOverlay, planRecordOverlay, readOverlayPolicy } from "../src/record-overlay/index.js";
import { installRecipe } from "../src/recipe-lifecycle/index.js";
import { parseRecipeFiles } from "../src/recipes.js";
import type { Bundle, OkfDocument, StorageBackend, Version } from "../src/types.js";

const EMPTY_REGISTRY: KindRegistry = { kinds: new Map(), warnings: [] };
const MESSAGE = "The bundle edition changed. Retry against its current declaration.";

const root = (edition: string | null) =>
  edition === null ? "---\ntitle: Bundle\n---\n# Bundle\n" : `---\nokf_version: '${edition}'\n---\n# Bundle\n`;

/** The four ways the root can change: from, to (null: no declaration), and the edition it then means. */
const CHANGES = [
  { name: "0.2 to 0.3", from: "0.2", to: "0.3", actual: "0.3" },
  { name: "0.3 to 0.2", from: "0.3", to: "0.2", actual: "0.2" },
  { name: "declared to undeclared", from: "0.2", to: null, actual: "0.1" },
  { name: "known to unknown", from: "0.2", to: "0.4", actual: "0.4" },
] as const;

interface Store {
  backend: StorageBackend;
  cleanup(): Promise<void>;
}

const BACKENDS: { name: string; open(): Promise<Store> }[] = [
  { name: "memory", open: async () => ({ backend: new MemoryBackend(), cleanup: async () => {} }) },
  {
    name: "filesystem",
    open: async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "superbee-edition-boundary-"));
      return { backend: new FilesystemBackend(dir), cleanup: () => rm(dir, { recursive: true, force: true }) };
    },
  },
  {
    name: "file-journaled",
    open: async () => {
      const base = await mkdtemp(path.join(tmpdir(), "superbee-edition-boundary-journal-"));
      const backend = await FileJournaledBackend.open({ directory: path.join(base, "store"), lock: { lockRoot: path.join(base, "locks"), waitMs: 0 } });
      return { backend, cleanup: async () => { await backend.close(); await rm(base, { recursive: true, force: true }); } };
    },
  },
  {
    name: "IndexedDB",
    open: async () => ({ backend: new IndexedDbBackend({ databaseName: "edition-boundary", indexedDB: new IDBFactory() }), cleanup: async () => {} }),
  },
];

/** The refusal: the typed Core error, with the expected and actual editions, and nothing written. */
function refused(expected: string, actual: string | null) {
  return (error: unknown) => {
    assert.ok(error instanceof Error, String(error));
    assert.equal(error.name, "BundleEditionChanged", error.stack);
    assert.equal(error.message, MESSAGE);
    assert.equal((error as Error & { expected?: string }).expected, expected);
    assert.equal((error as Error & { actual?: string | null }).actual, actual);
    assert.equal((error as Error & { written?: boolean }).written, false);
    return true;
  };
}

async function versionOf(backend: StorageBackend, id: string): Promise<Version | null> {
  return (await backend.exists(id)) ? (await backend.read(id)).version : null;
}

/** A mutation of `notes/a` whose candidate check rewrites the root, as another writer would. */
function flipping(bundle: Bundle, to: string | null, extra: Partial<MutateDocumentOptions>): MutateDocumentOptions {
  return {
    bundle, id: "notes/a", registry: EMPTY_REGISTRY, strict: false, actor: "process:test", now: () => "2026-12-04T00:00:00Z",
    mode: "patch",
    assertCandidate: async () => { await bundle.backend!.writeReserved("", "index.md", root(to)); },
    ...extra,
  } as MutateDocumentOptions;
}

for (const { name: backendName, open } of BACKENDS) {
  for (const change of CHANGES) {
    test(`${backendName}: a patch is refused when the root changes ${change.name} before the write`, async () => {
      const store = await open();
      try {
        const bundle: Bundle = { root: "/edition-boundary", backend: store.backend };
        await store.backend.writeReserved("", "index.md", root(change.from));
        const before = await store.backend.write("notes/a", { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
        await assert.rejects(
          () => mutateDocument(flipping(bundle, change.to, { input: { kind: "assign", assignments: { title: "B" } } })),
          refused(change.from, change.actual),
        );
        assert.equal(await versionOf(store.backend, "notes/a"), before);
      } finally {
        await store.cleanup();
      }
    });
  }

  test(`${backendName}: a create is refused when the root changes 0.3 to 0.2 before the write, and nothing is created`, async () => {
    const store = await open();
    try {
      const bundle: Bundle = { root: "/edition-boundary", backend: store.backend };
      await store.backend.writeReserved("", "index.md", root("0.3"));
      await assert.rejects(
        () => mutateDocument(flipping(bundle, "0.2", { mode: "create-only", buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "New.\n" }) })),
        refused("0.3", "0.2"),
      );
      assert.equal(await store.backend.exists("notes/a"), false);
    } finally {
      await store.cleanup();
    }
  });

  test(`${backendName}: a delete is refused when the root changes 0.2 to 0.3 before it`, async () => {
    const store = await open();
    try {
      const bundle: Bundle = { root: "/edition-boundary", backend: store.backend };
      await store.backend.writeReserved("", "index.md", root("0.2"));
      const before = await store.backend.write("notes/a", { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
      const remove = store.backend.delete.bind(store.backend);
      // Another writer moves the root to 0.3 after Core's edition gate, before the removal.
      store.backend.delete = async (id, options) => {
        await store.backend.writeReserved("", "index.md", root("0.3"));
        return remove(id, options);
      };
      // 0.3 refuses a delete with no version; 0.2 allowed this one.
      await assert.rejects(() => deleteDoc(bundle, "notes/a"), refused("0.2", "0.3"));
      assert.equal(await versionOf(store.backend, "notes/a"), before);
    } finally {
      await store.cleanup();
    }
  });
}

test("journaled writes refuse an edition the root no longer declares, in the write's own transaction", async () => {
  for (const { name, open } of BACKENDS.filter((entry) => entry.name === "file-journaled" || entry.name === "IndexedDB")) {
    const store = await open();
    try {
      const backend = store.backend as FileJournaledBackend | IndexedDbBackend;
      await backend.writeReserved("", "index.md", root("0.3"));
      const doc: OkfDocument = { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" };
      await assert.rejects(() => backend.writeJournaled("notes/a", doc, { expectedEdition: "0.2" }), refused("0.2", "0.3"), name);
      assert.equal(await backend.exists("notes/a"), false, name);
      const { version } = await backend.writeJournaled("notes/a", doc, { expectedEdition: "0.3" });
      await assert.rejects(() => backend.deleteJournaled("notes/a", { expectedVersion: version, expectedEdition: "0.2" }), refused("0.2", "0.3"), name);
      assert.equal(await versionOf(backend, "notes/a"), version, name);
    } finally {
      await store.cleanup();
    }
  }
});

/** Each mode and input of `mutateDocument`, on a 0.2 bundle (0.3 for verify), with the root moved under it. */
const PATHS: { name: string; from: string; to: string | null; actual: string; exists: boolean; options: Partial<MutateDocumentOptions> }[] = [
  { name: "overwrite", from: "0.2", to: "0.3", actual: "0.3", exists: true,
    options: { mode: "overwrite" as DocumentMutationMode, buildCandidate: () => ({ frontmatter: { type: "Note", title: "Replaced" }, body: "Replaced.\n" }) } },
  { name: "overwrite of an absent document", from: "0.2", to: "0.3", actual: "0.3", exists: false,
    options: { mode: "overwrite" as DocumentMutationMode, buildCandidate: () => ({ frontmatter: { type: "Note", title: "New" }, body: "New.\n" }) } },
  { name: "replace-document", from: "0.3", to: "0.2", actual: "0.2", exists: true,
    options: { mode: "replace-document" as DocumentMutationMode, buildCandidate: () => ({ frontmatter: { type: "Note", title: "Replaced" }, body: "Body.\n" }) } },
  { name: "field action", from: "0.2", to: null, actual: "0.1", exists: true,
    options: { input: { kind: "field-action", action: { field: "tags", action: "add", value: "x" } } } as Partial<MutateDocumentOptions> },
  { name: "verify", from: "0.3", to: "0.4", actual: "0.4", exists: true,
    options: { input: { kind: "verify", event: { by: "human:reviewer", at: "2026-12-04T00:00:00Z" } } } as Partial<MutateDocumentOptions> },
  { name: "patch with a body", from: "0.2", to: "0.4", actual: "0.4", exists: true,
    options: { input: { kind: "assign", assignments: {}, body: "New body.\n" } } as Partial<MutateDocumentOptions> },
];

for (const entry of PATHS) {
  test(`mutateDocument ${entry.name}: refused when the root changes before the write`, async () => {
    const backend = new MemoryBackend();
    const bundle: Bundle = { root: "/edition-boundary", backend };
    await backend.writeReserved("", "index.md", root(entry.from));
    const before = entry.exists ? await backend.write("notes/a", { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" }) : null;
    const options = entry.options.mode === "replace-document" ? { ...entry.options, expectedVersion: before! } : entry.options;
    await assert.rejects(() => mutateDocument(flipping(bundle, entry.to, options)), refused(entry.from, entry.actual));
    assert.equal(await versionOf(backend, "notes/a"), before);
  });
}

test("writeDocVersioned: refused when the root changes before the storage write", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-edition-boundary-"));
  try {
    const backend = new FilesystemBackend(dir);
    await backend.writeReserved("", "index.md", root("0.2"));
    const write = backend.write.bind(backend);
    backend.write = async (id, doc, options) => {
      await backend.writeReserved("", "index.md", root(null));
      return write(id, doc, options);
    };
    await assert.rejects(
      () => writeDocVersioned({ root: dir, backend }, { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "" }),
      refused("0.2", "0.1"),
    );
    assert.equal(await backend.exists("notes/a"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("import: a transfer's write is refused when the target's root changes before it, and nothing is imported", async () => {
  const source = new MemoryBackend();
  const target = new MemoryBackend();
  for (const backend of [source, target]) await backend.writeReserved("", "index.md", root("0.2"));
  await source.write("docs/bundle", { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Source", bundle_id: "source-bundle" }, body: "" });
  await source.write("memo", { id: "memo", frontmatter: { type: "Memo", title: "Memo" }, body: "Text.\n" });
  await target.write("docs/bundle", { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Target", bundle_id: "target-bundle" }, body: "" });
  await target.write("docs/dependencies", { id: "docs/dependencies", frontmatter: { type: "Bundle Dependencies", dependencies: { src: { bundle_id: "source-bundle" } } }, body: "" });
  const request = {
    target: { root: "/target", backend: target },
    from: { alias: "src", binding: { backend: source, label: "../source", identity: "source-bundle" } },
    select: { ids: ["memo"] },
    prefix: "imp",
    allowUngoverned: true,
    actor: "process:importer",
    now: () => "2026-12-04T00:00:00.000Z",
  };
  const plan = await planDocumentTransfer(request);
  const before = await target.list();
  const write = target.write.bind(target);
  target.write = async (id, doc, options) => {
    await target.writeReserved("", "index.md", root("0.3"));
    return write(id, doc, options);
  };
  await assert.rejects(() => applyDocumentTransfer(request, plan.plan_token!), (error: unknown) => {
    let cause: unknown = error;
    while (cause instanceof Error && cause.name !== "BundleEditionChanged") cause = cause.cause;
    return refused("0.2", "0.3")(cause);
  });
  assert.deepEqual(await target.list(), before);
});

/** `backend.write` rewrites the root first, once: another writer landing just before the storage write. */
function flipOnFirstWrite(backend: MemoryBackend, to: string | null): void {
  const write = backend.write.bind(backend);
  let flipped = false;
  backend.write = async (id, doc, options) => {
    if (!flipped) {
      flipped = true;
      await backend.writeReserved("", "index.md", root(to));
    }
    return write(id, doc, options);
  };
}

/** The first `BundleEditionChanged` in `error`'s cause chain, or `error`. */
function editionChange(error: unknown): unknown {
  let cause: unknown = error;
  while (cause instanceof Error && cause.name !== "BundleEditionChanged" && cause.cause !== undefined) cause = cause.cause;
  return cause;
}

test("recipe install: a recipe artifact write is refused when the root changes before it, and nothing is installed", async () => {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", root("0.2"));
  const recipe = parseRecipeFiles(
    [
      { path: "recipe.md", bytes: "---\ntype: Recipe\nid: widget-workflow\ntitle: Widget workflow\nversion: \"1\"\nsummary: Widgets.\n---\n" },
      { path: "conventions/widget.md", bytes: "---\ntype: Convention\ntitle: Widget\ngoverns: Widget\npath: widgets/\nfields:\n  required: [title]\n---\n# Widget\n" },
    ],
    "test:edition-boundary",
    { okfVersion: "0.2" },
  );
  assert.ok(recipe.ok, recipe.ok ? "" : recipe.error.message);
  flipOnFirstWrite(backend, "0.4");
  await assert.rejects(
    () => installRecipe({ root: "/recipe", backend }, recipe.recipe, { now: "2026-12-04T00:00:00.000Z" }),
    (error: unknown) => refused("0.2", "0.4")(editionChange(error)),
  );
  assert.deepEqual(await backend.list(), []);
});

test("source run: a record overlay write is refused when the root changes before it, and nothing is written", async () => {
  const provider = "https://calendar.example.org/feed.ics";
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", root("0.2"));
  const bundle = { root: "/overlay", backend };
  const conventions = [
    { id: "conventions/event", body: "", frontmatter: { type: "Convention", title: "Event", governs: "Event", fields: { required: ["title", "start"], optional: ["event_status"] } } },
    { id: "conventions/signal", body: "", frontmatter: { type: "Convention", title: "Signal", governs: "Signal", path: "signals/", links: { "from feed": "Source Feed" },
      claim: { owner_field: "assignee", state_field: "progress_status" },
      fields: { required: ["title", "superbee_progress_status", "change_kind", "observed_at"], optional: ["provider", "external_id", "diff_summary", "priority", "assignee", "about_doc"] } } },
  ];
  for (const doc of conventions) await backend.write(doc.id, doc);
  const story = await backend.write("events/story", { id: "events/story", body: "Editor text.\n", frontmatter: { type: "Event", title: "Story", start: "2026-10-10T10:00:00-04:00", event_status: "scheduled", sources: [{ resource: provider, id: "rec-1" }] } });
  const registry = buildKindRegistry(conventions, [], { okfVersion: "0.2" });
  const overlay = { bundle, registry, okfVersion: "0.2" };
  const policy = readOverlayPolicy({ id: "source-feeds/feed", frontmatter: { url: provider, target_kind: "Event", owned_fields: ["start", "event_status"], auto_apply: ["changed", "canceled"] } }, { targetKind: registry.kinds.get("Event") });
  const plan = await planRecordOverlay({ content: overlay, ops: overlay, policy, sameBundle: true, observedAt: "2026-10-03T14:00:00Z", changes: [
    { external_id: "rec-1", change_kind: "canceled", changed_fields: ["event_status"], before: { title: "Story", event_status: "scheduled" }, after: { title: "Story", event_status: "canceled" }, content_digest: "sha256:aa" },
  ] } as never);
  flipOnFirstWrite(backend, "0.3");
  await assert.rejects(
    () => applyRecordOverlay(plan, { content: overlay, ops: overlay, policy, actor: "process:source" } as never),
    (error: unknown) => refused("0.2", "0.3")(editionChange(error)),
  );
  assert.equal((await backend.read("events/story")).version, story);
  assert.deepEqual(await backend.list("signals/"), []);
});
