import test from "node:test";
import assert from "node:assert/strict";
import { readDoc } from "@superbee/core/bundle-ops";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { installRecipe, type DocumentSetCommit, type DocumentSetWrite } from "@superbee/core/recipe-lifecycle";
import type { RecipeSource } from "@superbee/core/recipe-sources";
import { parseRecipeFiles, type LoadedRecipe } from "@superbee/core/recipes";
import { VersionConflict, type OkfDocument, type StorageBackend } from "@superbee/core/storage";
import {
  OperationRefusal,
  answerSchema,
  jsonSchema,
  recipesApplyInstall,
  recipesPreviewInstall,
  refusalFor,
  runOperation,
  type OperationContext,
  type InstallSetCommit,
  type RecipeInstallApplyPorts,
  type RecipeInstallPreviewPorts,
  type ViewFile,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";
import { operationTool } from "../dist/tools.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const manifest = `---\ntype: Recipe\nid: widget-workflow\ntitle: Widget workflow\nversion: "1"\nsummary: Widget definitions.\n---\n`;
const convention = (kind: string, extra = "") =>
  `---\ntype: Convention\ntitle: ${kind}\ngoverns: ${kind}\npath: ${kind.toLowerCase()}s/\nfields:\n  required: [title]\n  optional: [size]\n${extra}---\n# ${kind}\n`;

/** Two Kinds, so an install has two documents to create in order: conventions/gadget, then conventions/widget. */
function recipe(widgetExtra = ""): LoadedRecipe {
  const loaded = parseRecipeFiles(
    [
      { path: "recipe.md", bytes: manifest },
      { path: "conventions/gadget.md", bytes: convention("Gadget") },
      { path: "conventions/widget.md", bytes: convention("Widget", widgetExtra) },
    ],
    "builtin:widget-workflow",
    { okfVersion: "0.2" },
  );
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
  return loaded.recipe;
}
const WIDGETS = recipe();

/** A hand-built recipe with one convention and one View pair (registry plus HTML). */
const GALLERY: LoadedRecipe = {
  id: "gallery",
  title: "Gallery",
  version: "1",
  summary: "A gallery Kind and its View.",
  offer: "Gallery",
  source: "test:gallery",
  docs: [{
    id: "conventions/exhibit",
    frontmatter: { type: "Convention", title: "Exhibit", governs: "Exhibit", fields: { required: ["title"], optional: [] } },
    body: "# Exhibit\n",
  }],
  pages: [{
    registry: {
      id: "views-registry/gallery",
      frontmatter: { type: "View", title: "Gallery", entry: "views/gallery/index.html", access: "none" },
      body: "Every exhibit.\n",
    },
    entry: "views/gallery/index.html",
    html: "<!doctype html><p>Gallery</p>\n",
  }],
  references: [],
  governs: ["Exhibit"],
  warnings: [],
} as LoadedRecipe;

const offering = (offered: LoadedRecipe): RecipeSource[] => [
  { kind: "builtin", resolve: async (ref) => (ref === offered.id ? { ok: true, recipe: offered } : null) },
];

async function bundle(edition = "0.2"): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: '${edition}'\n---\n# Widgets\n`);
  return store;
}

type Answer = { ok: boolean; data?: Record<string, any>; error?: Record<string, any> };
const preview = (store: StorageBackend, extra: Partial<RecipeInstallPreviewPorts> = {}, offered = WIDGETS, ctx = context()) =>
  runOperation(recipesPreviewInstall, { recipe: offered.id }, { store, recipeSources: offering(offered), ...extra }, ctx) as Promise<Answer>;
const apply = (
  store: StorageBackend,
  plan: { preparedAt: string; planToken: string },
  extra: Partial<RecipeInstallApplyPorts> = {},
  offered = WIDGETS,
  ctx = context(),
) =>
  runOperation(
    recipesApplyInstall,
    { recipe: offered.id, preparedAt: plan.preparedAt, planToken: plan.planToken },
    { store, recipeSources: offering(offered), ...extra },
    ctx,
  ) as Promise<Answer>;
const ready = async (store: StorageBackend, extra: Partial<RecipeInstallPreviewPorts> = {}, offered = WIDGETS) => {
  const answer = await preview(store, extra, offered);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.data!.status, "ready", JSON.stringify(answer));
  return answer.data as { preparedAt: string; planToken: string };
};

/** A store whose `write` runs `hook` for each document, before or after the write. */
function withWriteHook(store: MemoryBackend, hook: (id: string) => Promise<void> | void, before = false): StorageBackend {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "write" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
      return async (id: string, ...rest: unknown[]) => {
        if (before) await hook(id);
        const version = await value.call(target, id, ...rest);
        if (!before) await hook(id);
        return version;
      };
    },
  }) as StorageBackend;
}

test("a root that changes edition just before an install's write is refused with nothing saved", async () => {
  const store = await bundle();
  const plan = await ready(store);
  let flipped = false;
  const flip = async () => {
    if (flipped) return;
    flipped = true;
    // Another writer moves the root to 0.3 after Core chose 0.2's rules for this write.
    await store.writeReserved("", "index.md", "---\nokf_version: '0.3'\n---\n# Widgets\n");
  };
  const answer = await apply(withWriteHook(store, flip, true), plan);
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.deepEqual([answer.error!.code, answer.error!.writeState], ["version_conflict", "not_applied"], JSON.stringify(answer));
  assert.equal(answer.error!.message, "The bundle changed while the recipe was being installed. Preview the recipe again.");
  assert.deepEqual(await store.list(), []);
});

/** A door's set commit over `store`: each write and View file expected absent, in one call. */
function commitOver(store: MemoryBackend, calls: DocumentSetWrite[][], fileCalls: ViewFile[][] = []): InstallSetCommit {
  return async (writes, files) => {
    calls.push([...writes]);
    fileCalls.push([...files]);
    for (const file of files) await store.writeBlob(file.path, file.bytes, undefined, { expectedVersion: null });
    const versions = [];
    for (const write of writes) versions.push(await store.write(write.doc.id, write.doc, { expectedVersion: write.expectedVersion }));
    return { versions, after: store };
  };
}

test("a preview plans each document in the hosted wire's names, and writes nothing", async () => {
  const store = await bundle();
  const answer = await preview(store);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const data = answer.data!;
  assert.deepEqual(Object.keys(data), ["recipe", "title", "version", "preparedAt", "status", "planToken", "targets", "blockers", "applyAllowed"]);
  assert.deepEqual(
    { recipe: data.recipe, title: data.title, version: data.version, status: data.status, blockers: data.blockers, applyAllowed: data.applyAllowed },
    { recipe: "widget-workflow", title: "Widget workflow", version: "1", status: "ready", blockers: [], applyAllowed: true },
  );
  assert.match(data.planToken, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(data.targets, [
    { id: "conventions/gadget", type: "Convention", title: "Gadget", action: "create" },
    { id: "conventions/widget", type: "Convention", title: "Widget", action: "create" },
  ]);
  assert.deepEqual(await store.list(), []);
  // The door says whether it would admit the apply; a plan that is not ready never asks.
  assert.equal((await preview(store, { mayApply: async () => false })).data!.applyAllowed, false);
});

test("an apply creates exactly the previewed documents, as Core's installer writes them", async () => {
  const store = await bundle();
  const plan = await ready(store);
  const answer = await apply(store, plan, {}, WIDGETS, context({ requestId: "install-1" }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.data, {
    status: "committed",
    requestId: "install-1",
    documents: [
      { id: "conventions/gadget", version: (await store.read("conventions/gadget")).version },
      { id: "conventions/widget", version: (await store.read("conventions/widget")).version },
    ],
  });
  // Byte for byte what Core's installer stores at the preview's time.
  const direct = await bundle();
  await installRecipe({ root: "/direct", backend: direct }, WIDGETS, { now: plan.preparedAt });
  for (const id of ["conventions/gadget", "conventions/widget"])
    assert.deepEqual((await store.read(id)).doc, (await direct.read(id)).doc);

  // Installed: a new preview has nothing to create, and the old token no longer applies.
  const again = await preview(store);
  assert.equal(again.data!.status, "already_installed");
  assert.deepEqual(again.data!.targets.map((row: { action: string }) => row.action), ["already_installed", "already_installed"]);
  assert.equal(again.data!.planToken, undefined);
  assert.equal(again.data!.applyAllowed, false);
  const stale = await apply(store, plan);
  assert.deepEqual([stale.error!.code, stale.error!.writeState], ["version_conflict", "not_applied"]);
});

test("an apply refuses an expired or future preview, a moved bundle and an unknown recipe, with nothing written", async () => {
  const store = await bundle();
  const plan = await ready(store);
  const late = new Date(Date.parse(plan.preparedAt) + 15 * 60 * 1000);
  const early = new Date(Date.parse(plan.preparedAt) - 1000);
  for (const now of [late, early]) {
    const answer = await apply(store, plan, {}, WIDGETS, context({ now }));
    assert.deepEqual([answer.error!.code, answer.error!.writeState], ["preview_expired", "not_applied"]);
  }
  // Another writer created a target since the preview: the plan moved.
  await store.write("conventions/widget", { id: "conventions/widget", frontmatter: { type: "Note", title: "Mine" }, body: "" });
  const moved = await apply(store, plan);
  assert.deepEqual([moved.error!.code, moved.error!.writeState], ["version_conflict", "not_applied"]);
  const unknown = await runOperation(
    recipesApplyInstall,
    { recipe: "nothing-here", preparedAt: plan.preparedAt, planToken: plan.planToken },
    { store, recipeSources: offering(WIDGETS) },
    context(),
  );
  assert.deepEqual([(unknown as Answer).error!.code, (unknown as Answer).error!.writeState], ["recipe_not_found", "not_applied"]);
  assert.deepEqual(await store.list(), ["conventions/widget"]);
});

test("a target something else holds, under any spelling, or a deleted document held, blocks the plan", async () => {
  const store = await bundle();
  await store.write("conventions/widget", { id: "conventions/widget", frontmatter: { type: "Note", title: "Mine" }, body: "" });
  const conflict = await preview(store);
  assert.deepEqual(conflict.data!.blockers, ["target_conflict"]);
  assert.deepEqual(conflict.data!.targets.map((row: { action: string }) => row.action), ["create", "conflict"]);
  assert.equal(conflict.data!.planToken, undefined);

  const folded = await bundle();
  await folded.write("Conventions/Gadget", { id: "Conventions/Gadget", frontmatter: { type: "Note", title: "Mine" }, body: "" });
  assert.deepEqual((await preview(folded)).data!.targets.map((row: { action: string }) => row.action), ["conflict", "conflict"]);

  const deleted = await preview(await bundle(), {
    readTargets: async () => ({ documents: [], files: [], deleted: ["conventions/gadget"] }),
  });
  assert.deepEqual(deleted.data!.blockers, ["target_deleted"]);
  assert.deepEqual(deleted.data!.targets.map((row: { action: string }) => row.action), ["tombstoned", "create"]);
});

test("a door's limits are ports: the size of a set blocks the plan, and Views never do", async () => {
  const blockersOf = async (store: StorageBackend, extra: Partial<RecipeInstallPreviewPorts>, offered = WIDGETS) =>
    (await preview(store, extra, offered)).data!.blockers;
  assert.deepEqual(await blockersOf(await bundle(), {}, GALLERY), []);
  const store = await bundle();
  assert.deepEqual(await blockersOf(store, { commitSet: commitOver(store, []) }, GALLERY), []);
  assert.deepEqual(await blockersOf(await bundle(), { setLimits: { documents: 1, documentBytes: 65536, totalBytes: 262144 } }), [
    "result_too_large",
  ]);
  assert.deepEqual(await blockersOf(await bundle(), { setLimits: { documents: 8, documentBytes: 100, totalBytes: 262144 } }), [
    "result_too_large",
  ]);
  assert.deepEqual(await blockersOf(await bundle(), { setLimits: { documents: 8, documentBytes: 65536, totalBytes: 262144 } }), []);
});

test("a Kind whose links point to a Kind the bundle lacks installs, as Core does, and the plan lists it", async () => {
  const linked = recipe("links:\n  maker: Maker\n");
  const store = await bundle();
  const plan = await preview(store, {}, linked);
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.deepEqual([plan.data!.status, plan.data!.blockers, plan.data!.missingKinds], ["ready", [], ["Maker"]]);
  const results: any[] = [];
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, { onInstalled: (result) => void results.push(result) }, linked);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  // onInstalled gets Core's whole install result.
  assert.equal(results.length, 1);
  assert.equal(results[0].counts.created, 2);
});

test("the door's definition check refuses the plan, and what it read binds the token", async () => {
  const store = await bundle();
  const seen: OkfDocument[][] = [];
  let state = "first";
  const checkDefinitions = async (conventions: readonly OkfDocument[]) => {
    seen.push([...conventions]);
    return state;
  };
  const plan = await ready(store, { checkDefinitions });
  assert.deepEqual(seen[0]!.map((doc) => doc.id), ["conventions/gadget", "conventions/widget"]);
  state = "moved";
  const moved = await apply(store, plan, { checkDefinitions });
  assert.deepEqual([moved.error!.code, moved.error!.writeState], ["version_conflict", "not_applied"]);

  const incompatible = async () => {
    throw new OperationRefusal("definition_incompatible", "The recipe conflicts with the current bundle model.");
  };
  // The door's own code reaches the door: the preview throws its refusal as it is.
  const refused = await (recipesPreviewInstall.run as (...args: unknown[]) => Promise<unknown>)(
    { store, recipeSources: offering(WIDGETS), checkDefinitions: incompatible },
    { recipe: WIDGETS.id },
    context(),
  ).then(() => assert.fail("planned"), (error: unknown) => error);
  assert.ok(refused instanceof OperationRefusal && refused.code === "definition_incompatible");
  const refuse = (error: unknown) =>
    error instanceof OperationRefusal && error.code === "definition_incompatible"
      ? { ok: false as const, operationId: recipesPreviewInstall.id, error: { code: "definition_incompatible", message: "No.", retryable: false } }
      : undefined;
  assert.equal(refusalFor(recipesPreviewInstall, refused, context(), { refuse }).error.code, "definition_incompatible");
  state = "first";
  const refusedApply = await (recipesApplyInstall.run as (...args: unknown[]) => Promise<unknown>)(
    { store, recipeSources: offering(WIDGETS), checkDefinitions: incompatible },
    { recipe: WIDGETS.id, preparedAt: plan.preparedAt, planToken: plan.planToken },
    context(),
  ).then(() => assert.fail("applied"), (error: unknown) => error);
  assert.ok(refusedApply instanceof OperationRefusal);
  assert.deepEqual([refusedApply.code, refusedApply.details?.writeState], ["definition_incompatible", "not_applied"]);
  assert.deepEqual(await store.list(), []);
});

test("a door's set commit gets every planned document in one call, expected absent, and nothing goes through the store", async () => {
  const store = await bundle();
  const plan = await ready(store, { commitSet: commitOver(store, []) });
  const calls: DocumentSetWrite[][] = [];
  const writesThroughStore: string[] = [];
  const watched = withWriteHook(store, (id) => void writesThroughStore.push(id), true);
  const answer = await apply(watched, plan, { commitSet: commitOver(store, calls) });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.map((write) => [write.doc.id, write.expectedVersion]), [
    ["conventions/gadget", null],
    ["conventions/widget", null],
  ]);
  // Only the commit saved: the store saw its two writes and no others.
  assert.deepEqual(writesThroughStore, []);
  assert.deepEqual(
    answer.data!.documents,
    await Promise.all(["conventions/gadget", "conventions/widget"].map(async (id) => ({ id, version: (await store.read(id)).version }))),
  );
  // The same documents the per-target path stores from the same plan, byte for byte.
  const looped = await bundle();
  assert.equal((await apply(looped, plan)).ok, true);
  for (const id of ["conventions/gadget", "conventions/widget"]) assert.deepEqual(await store.read(id), await looped.read(id));
});

test("where a door gives a set commit, a View's file travels in the set with its registry, and nothing goes through the store", async () => {
  const store = await bundle();
  const plan = await ready(store, { commitSet: commitOver(store, []) }, GALLERY);
  const calls: DocumentSetWrite[][] = [];
  const fileCalls: ViewFile[][] = [];
  const answer = await apply(store, plan, { commitSet: commitOver(store, calls, fileCalls) }, GALLERY);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.map((write) => [write.doc.id, write.expectedVersion]), [
    ["conventions/exhibit", null],
    ["views-registry/gallery", null],
  ]);
  assert.deepEqual(fileCalls[0]!.map((file) => [file.path, new TextDecoder().decode(file.bytes)]), [
    ["views/gallery/index.html", GALLERY.pages[0]!.html],
  ]);
  assert.deepEqual(answer.data!.documents.map((row: { id: string }) => row.id), ["conventions/exhibit", "views-registry/gallery"]);
  // What the set saved is what a folder install saves from the same plan, byte for byte.
  const looped = await bundle();
  assert.equal((await apply(looped, plan, {}, GALLERY)).ok, true);
  for (const id of ["conventions/exhibit", "views-registry/gallery"]) assert.deepEqual(await store.read(id), await looped.read(id));
  assert.deepEqual(await store.readBlob("views/gallery/index.html"), await looped.readBlob("views/gallery/index.html"));
  assert.equal((await preview(store, { commitSet: commitOver(store, []) }, GALLERY)).data!.status, "already_installed");
});

test("a set with a View that fails saves nothing, the View file included, and says not_applied or unknown", async () => {
  const cases: [string, InstallSetCommit, string, string][] = [
    ["race", async () => { throw new VersionConflict("views/gallery/index.html", null, null); }, "version_conflict", "not_applied"],
    ["refused", async () => { throw new OperationRefusal("result_too_large", undefined, { writeState: "not_applied" }); }, "result_too_large", "not_applied"],
    ["unknown", async () => { throw new Error("connection reset"); }, "write_outcome_unknown", "unknown"],
  ];
  for (const [name, commitSet, code, writeState] of cases) {
    const store = await bundle();
    const plan = await ready(store, {}, GALLERY);
    const answer = await apply(store, plan, { commitSet }, GALLERY);
    assert.deepEqual([answer.error!.code, answer.error!.writeState], [code, writeState], name);
    assert.equal(answer.error!.completed, undefined, name);
    assert.deepEqual([await store.list(), await store.listBlobs()], [[], []], name);
    // Nothing was left behind: the same plan installs on a second try.
    const again = await apply(store, await ready(store, {}, GALLERY), { commitSet: commitOver(store, []) }, GALLERY);
    assert.equal(again.ok, true, `${name}: ${JSON.stringify(again)}`);
  }
});

test("a View file there with the recipe's bytes is kept out of the set, and other bytes there stop the install before the set", async () => {
  {
    // An install that stopped after its file, on a door that writes one by one: the set creates the rest.
    const store = await bundle();
    await store.writeBlob("views/gallery/index.html", new TextEncoder().encode(GALLERY.pages[0]!.html));
    const plan = await ready(store, {}, GALLERY);
    const calls: DocumentSetWrite[][] = [];
    const fileCalls: ViewFile[][] = [];
    const answer = await apply(store, plan, { commitSet: commitOver(store, calls, fileCalls) }, GALLERY);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(calls[0]!.map((write) => write.doc.id), ["conventions/exhibit", "views-registry/gallery"]);
    assert.deepEqual(fileCalls, [[]]);
  }
  {
    // Another writer put different bytes at the View's path after the preview.
    const store = await bundle();
    const plan = await ready(store, {}, GALLERY);
    await store.writeBlob("views/gallery/index.html", new TextEncoder().encode("<p>mine</p>\n"));
    let committed = false;
    const answer = await apply(store, plan, {
      commitSet: async () => { committed = true; return { versions: [], after: store }; },
    }, GALLERY);
    assert.deepEqual([answer.error!.code, answer.error!.writeState, committed], ["version_conflict", "not_applied", false]);
    assert.deepEqual(await store.list(), []);
  }
  {
    // The same bytes under another content type are not the recipe's file: a conflict, as Core counts it.
    const store = await bundle();
    await store.writeBlob("views/gallery/index.html", new TextEncoder().encode(GALLERY.pages[0]!.html), "text/plain");
    assert.deepEqual((await preview(store, {}, GALLERY)).data!.blockers, ["target_conflict"]);
  }
});

test("a set commit that loses its race, is refused, fails unknowably or is not reached says so", async () => {
  const cases: [string, DocumentSetCommit, string, string][] = [
    ["race", async () => { throw new VersionConflict("conventions/gadget", null, null); }, "version_conflict", "not_applied"],
    ["listed", async () => { throw new OperationRefusal("result_too_large"); }, "result_too_large", "not_applied"],
    ["unknown", async () => { throw new Error("connection reset"); }, "write_outcome_unknown", "unknown"],
  ];
  for (const [name, commitSet, code, writeState] of cases) {
    const store = await bundle();
    const plan = await ready(store);
    const answer = await apply(store, plan, { commitSet });
    assert.deepEqual([answer.error!.code, answer.error!.writeState], [code, writeState], name);
    assert.equal(answer.error!.completed, undefined, name);
    assert.deepEqual(await store.list(), [], name);
  }
  // A door's own code passes to the door's own mapping, with the state the apply knows.
  const door = new OperationRefusal("insufficient_scope", "No.");
  const store = await bundle();
  const plan = await ready(store);
  let refused: unknown;
  await (recipesApplyInstall.run as (...args: unknown[]) => Promise<unknown>)(
    { store, recipeSources: offering(WIDGETS), commitSet: async () => { throw door; } },
    { recipe: WIDGETS.id, preparedAt: plan.preparedAt, planToken: plan.planToken },
    context(),
  ).catch((error: unknown) => (refused = error));
  assert.ok(refused instanceof OperationRefusal);
  assert.deepEqual([(refused as OperationRefusal).code, (refused as OperationRefusal).details?.writeState], ["insufficient_scope", "not_applied"]);
  const refuse = (error: unknown) =>
    error instanceof OperationRefusal && error.code === "insufficient_scope"
      ? { ok: false as const, operationId: recipesApplyInstall.id, error: { code: "insufficient_scope", message: "No.", retryable: false } }
      : undefined;
  assert.equal(refusalFor(recipesApplyInstall, refused, context(), { refuse }).error.writeState, "not_applied");
  // One that names its own write state is the very same refusal.
  const own = new OperationRefusal("request_capacity", undefined, { writeState: "unknown" });
  const passed = await (recipesApplyInstall.run as (...args: unknown[]) => Promise<unknown>)(
    { store, recipeSources: offering(WIDGETS), commitSet: async () => { throw own; } },
    { recipe: WIDGETS.id, preparedAt: plan.preparedAt, planToken: plan.planToken },
    context(),
  ).then(() => assert.fail("applied"), (error: unknown) => error);
  assert.equal(passed, own);

  // A request cancelled before the commit never reaches it.
  const controller = new AbortController();
  let called = false;
  const cancelled = await apply(store, plan, {
    commitSet: async () => { called = true; return { versions: [], after: store }; },
    checkDefinitions: async () => { controller.abort(); return null; },
  }, WIDGETS, context({ signal: controller.signal }));
  assert.deepEqual([cancelled.error!.code, cancelled.error!.writeState, called], ["cancelled", "not_applied", false]);
});

test("written document by document, a failure part way says what was written and what was not", async () => {
  // The second write fails in a way that may have saved it.
  {
    const store = await bundle();
    const plan = await ready(store);
    const failing = withWriteHook(store, (id) => { if (id === "conventions/widget") throw new Error("disk went away"); }, true);
    const answer = await apply(failing, plan);
    assert.deepEqual([answer.error!.code, answer.error!.writeState], ["write_outcome_unknown", "unknown"]);
    assert.deepEqual(answer.error!.completed, [{ id: "conventions/gadget", version: (await store.read("conventions/gadget")).version }]);
    assert.deepEqual(answer.error!.pending, ["conventions/widget"]);
  }
  // The door refuses the second write before saving it.
  {
    const store = await bundle();
    const plan = await ready(store);
    const refusing = withWriteHook(store, (id) => {
      if (id === "conventions/widget") throw new OperationRefusal("result_too_large", undefined, { writeState: "not_applied" });
    }, true);
    const answer = await apply(refusing, plan);
    assert.deepEqual([answer.error!.code, answer.error!.writeState], ["result_too_large", "partial"]);
    assert.deepEqual(answer.error!.completed.map((row: { id: string }) => row.id), ["conventions/gadget"]);
  }
  // Another writer creates the second target first: Core counts it as there, and the apply says so.
  {
    const store = await bundle();
    const plan = await ready(store);
    const racing = withWriteHook(store, async (id) => {
      if (id === "conventions/gadget")
        await store.write("conventions/widget", { id: "conventions/widget", frontmatter: { type: "Note", title: "Mine" }, body: "" });
    });
    const answer = await apply(racing, plan);
    assert.deepEqual([answer.error!.code, answer.error!.writeState], ["version_conflict", "partial"]);
    assert.deepEqual(answer.error!.completed.map((row: { id: string }) => row.id), ["conventions/gadget"]);
    assert.deepEqual(answer.error!.pending, ["conventions/widget"]);
  }
  // Another writer creates the first target first, and Core's read of it then fails: the refused
  // write saved nothing, so nothing is unknown.
  {
    const store = await bundle();
    const plan = await ready(store);
    const other = { id: "conventions/gadget", frontmatter: { type: "Note", title: "Mine" }, body: "" };
    const racing = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property === "write")
          return async (id: string, ...rest: unknown[]) => {
            if (id === "conventions/gadget") await target.write(id, other);
            return value.call(target, id, ...rest);
          };
        if (property === "read")
          return async (id: string) => {
            if (id === "conventions/gadget") throw new Error("read timed out");
            return value.call(target, id);
          };
        return value.bind(target);
      },
    }) as StorageBackend;
    const answer = await apply(racing, plan);
    assert.notEqual(answer.error!.code, "write_outcome_unknown", JSON.stringify(answer));
    assert.equal(answer.error!.writeState, "not_applied", JSON.stringify(answer));
    assert.deepEqual(await store.list(), ["conventions/gadget"]);
  }
  // Cancelled during the first write: that one saved, and the request stops before the next.
  {
    const store = await bundle();
    const plan = await ready(store);
    const controller = new AbortController();
    const stopping = withWriteHook(store, () => controller.abort());
    const answer = await apply(stopping, plan, {}, WIDGETS, context({ signal: controller.signal }));
    assert.deepEqual([answer.error!.code, answer.error!.writeState], ["cancelled", "partial"]);
    assert.deepEqual(answer.error!.completed.map((row: { id: string }) => row.id), ["conventions/gadget"]);
    assert.deepEqual(answer.error!.pending, ["conventions/widget"]);
  }
});

test("a View installs with its entry where the door writes document by document", async () => {
  const store = await bundle();
  const plan = await ready(store, {}, GALLERY);
  const answer = await apply(store, plan, {}, GALLERY);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.data!.documents.map((row: { id: string }) => row.id), ["conventions/exhibit", "views-registry/gallery"]);
  assert.ok(await store.readBlob("views/gallery/index.html"));
  assert.equal((await preview(store, {}, GALLERY)).data!.status, "already_installed");
});

async function bundleWith(...docs: OkfDocument[]): Promise<MemoryBackend> {
  const store = await bundle();
  for (const doc of docs) await store.write(doc.id, doc);
  return store;
}

test("with nothing to create, the preview hands onInstalled what Core's installer answers, writing nothing", async () => {
  const store = await bundle();
  await apply(store, await ready(store));
  const versions = await Promise.all((await store.list()).map(async (id) => (await store.read(id)).version));
  const results: any[] = [];
  const answer = await preview(store, { onInstalled: (result) => void results.push(result) });
  assert.equal(answer.data!.status, "already_installed");
  assert.equal(results.length, 1);
  assert.equal(results[0].changed, false);
  assert.deepEqual(results[0].counts, { created: 0, existing: 2, legacy_present: 0, migration_required: 0 });
  assert.deepEqual(await Promise.all((await store.list()).map(async (id) => (await store.read(id)).version)), versions);
  // Without the port, the answer is the same.
  const plain = await preview(store);
  assert.deepEqual({ ...plain.data, preparedAt: null }, { ...answer.data, preparedAt: null });

  // A View installed, then its entry changed by hand: the plan is blocked, and Core is not asked.
  const views = await bundle();
  await apply(views, await ready(views, {}, GALLERY), {}, GALLERY);
  await views.writeBlob("views/gallery/index.html", new TextEncoder().encode("<p>mine</p>\n"));
  const changed = await preview(views, { onInstalled: () => assert.fail("not installed") }, GALLERY);
  assert.deepEqual([changed.data!.status, changed.data!.blockers], ["blocked", ["target_conflict"]]);
});

test("the recipe's own document without its stamp is installed already; a changed one is a conflict", async () => {
  const store = await bundle();
  await apply(store, await ready(store));
  const stored = await store.read("conventions/widget");
  const { x_recipe: _stamp, ...unstamped } = stored.doc.frontmatter as Record<string, unknown>;
  await store.write("conventions/widget", { ...stored.doc, frontmatter: unstamped as OkfDocument["frontmatter"] });
  assert.equal((await preview(store)).data!.status, "already_installed");
  await store.write("conventions/widget", { ...stored.doc, body: "# Mine\n" });
  assert.deepEqual((await preview(store)).data!.blockers, ["target_conflict"]);
});

test("a newer version keeps what this recipe wrote at an older version, unchanged since, and creates the rest", async () => {
  const store = await bundle();
  await apply(store, await ready(store));
  const files = (version: string, extra: { path: string; bytes: string }[]) =>
    parseRecipeFiles(
      [
        { path: "recipe.md", bytes: manifest.replace('version: "1"', `version: "${version}"`) },
        { path: "conventions/gadget.md", bytes: convention("Gadget") },
        { path: "conventions/widget.md", bytes: convention("Widget", "  values:\n    size: [s, m]\n") },
        ...extra,
      ],
      "builtin:widget-workflow",
      { okfVersion: "0.2" },
    );
  const loaded = files("2", [{ path: "conventions/doohickey.md", bytes: convention("Doohickey") }]);
  assert.ok(loaded.ok);
  const v2 = loaded.recipe;
  const plan = await preview(store, {}, v2);
  assert.equal(plan.data!.status, "ready", JSON.stringify(plan));
  assert.deepEqual(plan.data!.targets.map((row: { id: string; action: string }) => [row.id, row.action]), [
    ["conventions/gadget", "already_installed"],
    ["conventions/widget", "already_installed"],
    ["conventions/doohickey", "create"],
  ]);
  const widget = (await store.read("conventions/widget")).version;
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, {}, v2);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.data!.documents.map((row: { id: string }) => row.id), ["conventions/doohickey"]);
  assert.equal((await store.read("conventions/widget")).version, widget);

  // The same older document changed by hand since is a conflict.
  const edited = await bundle();
  await apply(edited, await ready(edited));
  const stored = await edited.read("conventions/widget");
  await edited.write("conventions/widget", { ...stored.doc, body: "# Mine\n" });
  assert.deepEqual((await preview(edited, {}, v2)).data!.blockers, ["target_conflict"]);
});

test("a View whose entry is there with the recipe's bytes but whose registry is missing is created again", async () => {
  const store = await bundle();
  await store.writeBlob("views/gallery/index.html", new TextEncoder().encode(GALLERY.pages[0]!.html));
  const plan = await preview(store, {}, GALLERY);
  assert.deepEqual(plan.data!.targets.map((row: { action: string }) => row.action), ["create", "create"]);
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, {}, GALLERY);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(await store.exists("views-registry/gallery"));
  // Different bytes there are a conflict.
  const other = await bundle();
  await other.writeBlob("views/gallery/index.html", new TextEncoder().encode("<p>mine</p>\n"));
  assert.deepEqual((await preview(other, {}, GALLERY)).data!.blockers, ["target_conflict"]);
});

test("a View whose legacy pair the bundle holds is installed already, as Core's installer counts it", async () => {
  const store = await bundle();
  await store.write("pages-registry/gallery", {
    id: "pages-registry/gallery",
    frontmatter: { type: "View", title: "Gallery", entry: "pages/gallery/index.html", access: "none" },
    body: "Every exhibit.\n",
  });
  await store.writeBlob("pages/gallery/index.html", new TextEncoder().encode("<p>legacy</p>\n"));
  const plan = await preview(store, {}, GALLERY);
  assert.deepEqual(plan.data!.targets.map((row: { action: string }) => row.action), ["create", "already_installed"]);
  const results: any[] = [];
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, { onInstalled: (result) => void results.push(result) }, GALLERY);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.data!.documents.map((row: { id: string }) => row.id), ["conventions/exhibit"]);
  assert.deepEqual(results[0].pages[0].legacy_present, { registry: "pages-registry/gallery", entry: "pages/gallery/index.html" });
  assert.equal(await store.exists("views-registry/gallery"), false);
});

test("a read past the door's bound answers result_too_large on preview and apply", async () => {
  class TooMuch extends Error {}
  const store = await bundle();
  const plan = await ready(store);
  const bounded = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "list") return async () => { throw new TooMuch(); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const readLimitExceeded = (error: unknown) => error instanceof TooMuch;
  assert.equal((await preview(bounded)).error!.code, "internal_error");
  assert.equal((await preview(bounded, { readLimitExceeded })).error!.code, "result_too_large");
  const applied = await apply(bounded, plan, { readLimitExceeded });
  assert.deepEqual([applied.error!.code, applied.error!.writeState], ["result_too_large", "not_applied"]);
});

test("the local adapter installs a built-in recipe through both operations", async () => {
  const store = await bundle();
  const ports = localPorts(store);
  const run = (id: string, input: unknown) => localOperations.find((op) => op.contract.id === id)!.answer(input, ports, context()) as Promise<Answer>;
  const previewed = await run("recipes.preview-install.v1", { recipe: "context-notes" });
  assert.equal(previewed.data!.status, "ready", JSON.stringify(previewed));
  const applied = await run("recipes.apply-install.v1", {
    recipe: "context-notes",
    preparedAt: previewed.data!.preparedAt,
    planToken: previewed.data!.planToken,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal((await readDoc({ root: "/b", backend: store }, applied.data!.documents[0].id)).frontmatter.type, "Convention");
});

test("both contracts advertise as JSON Schema and have tool rows; every apply refusal carries writeState first", () => {
  for (const operation of [recipesPreviewInstall, recipesApplyInstall]) {
    assert.ok(jsonSchema(operation.input));
    assert.ok(jsonSchema(answerSchema(operation)));
  }
  assert.equal(operationTool("recipes.preview-install.v1")!.toolName, "preview_recipe_install");
  assert.equal(operationTool("recipes.apply-install.v1")!.toolName, "apply_recipe_install");
  const error = answerSchema(recipesApplyInstall).parse({
    ok: false,
    operationId: recipesApplyInstall.id,
    error: { code: "version_conflict", message: "m", retryable: false, writeState: "partial", completed: [], pending: ["a"] },
  }) as { error: Record<string, unknown> };
  assert.deepEqual(Object.keys(error.error).slice(0, 4), ["code", "message", "retryable", "writeState"]);
});
