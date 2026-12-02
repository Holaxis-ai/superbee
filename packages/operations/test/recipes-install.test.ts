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
  type RecipeInstallApplyPorts,
  type RecipeInstallPreviewPorts,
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

/** A door's set commit over `store`: each write expected absent, in one call. */
function commitOver(store: MemoryBackend, calls: DocumentSetWrite[][]): DocumentSetCommit {
  return async (writes) => {
    calls.push([...writes]);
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

test("a door's limits are ports: editions, Views, Connectors and the size of a set block the plan", async () => {
  const blockersOf = async (store: StorageBackend, extra: Partial<RecipeInstallPreviewPorts>, offered = WIDGETS) =>
    (await preview(store, extra, offered)).data!.blockers;
  assert.deepEqual(await blockersOf(await bundle(), { editions: ["0.1"] }), ["unsupported_edition"]);
  assert.deepEqual(await blockersOf(await bundle(), { views: false }, GALLERY), ["unsupported_views"]);
  assert.deepEqual(await blockersOf(await bundle(), {}, GALLERY), []);
  assert.deepEqual(await blockersOf(await bundle(), { setLimits: { documents: 1, documentBytes: 65536, totalBytes: 262144 } }), [
    "result_too_large",
  ]);
  assert.deepEqual(await blockersOf(await bundle(), { setLimits: { documents: 8, documentBytes: 100, totalBytes: 262144 } }), [
    "result_too_large",
  ]);
  assert.deepEqual(await blockersOf(await bundle(), { setLimits: { documents: 8, documentBytes: 65536, totalBytes: 262144 } }), []);
});

test("a Kind whose links point to a Kind the bundle would not hold is blocked as missing", async () => {
  const linked = recipe("links:\n  maker: Maker\n");
  const answer = await preview(await bundle(), {}, linked);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual([answer.data!.status, answer.data!.blockers, answer.data!.missingKinds], ["blocked", ["missing_kinds"], ["Maker"]]);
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

test("where a door gives a set commit, a recipe with Views is blocked on preview and apply alike", async () => {
  const store = await bundle();
  const commitSet = commitOver(store, []);
  const blocked = await preview(store, { commitSet }, GALLERY);
  assert.deepEqual([blocked.data!.status, blocked.data!.blockers, blocked.data!.applyAllowed], ["blocked", ["unsupported_views"], false]);
  // A token from a door without a set commit does not apply through one: nothing is prepared.
  const plan = await ready(store, {}, GALLERY);
  const answer = await apply(store, plan, { commitSet }, GALLERY);
  assert.deepEqual([answer.error!.code, answer.error!.writeState], ["version_conflict", "not_applied"]);
  assert.deepEqual(await store.list(), []);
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

test("existing: keep leaves a target the bundle holds to Core, and onInstalled gets Core's whole result", async () => {
  const store = await bundle();
  // A convention a person edited by hand: blocked by default, left in place under keep.
  const edited = { id: "conventions/widget", frontmatter: { type: "Convention", title: "Widget", governs: "Widget", path: "widgets/" }, body: "# Mine\n" };
  await store.write("conventions/widget", edited);
  const before = await store.read("conventions/widget");
  assert.deepEqual((await preview(store)).data!.blockers, ["target_conflict"]);
  const keep = { existing: "keep" as const };
  const plan = await preview(store, keep);
  assert.equal(plan.data!.status, "ready", JSON.stringify(plan));
  assert.deepEqual(plan.data!.targets.map((row: { action: string }) => row.action), ["create", "already_installed"]);

  const results: any[] = [];
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, { ...keep, onInstalled: (result) => void results.push(result) });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.data!.documents.map((row: { id: string }) => row.id), ["conventions/gadget"]);
  assert.equal((await store.read("conventions/widget")).version, before.version);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].docs, [{ id: "conventions/gadget", changed: true }, { id: "conventions/widget", changed: false, source_differs: true }]);
  assert.deepEqual(results[0].counts, { created: 1, existing: 0, legacy_present: 0, migration_required: 0, source_differs: 1 });
  assert.deepEqual(results[0].restamp_ids, ["conventions/widget"]);
  assert.ok(results[0].warnings.some((warning: { code: string }) => warning.code === "RECIPE_SOURCE_DIFFERS"));

  // A token from a keep preview does not apply where the door blocks.
  const again = await preview(await bundleWith(edited), keep);
  const blocked = await apply(await bundleWith(edited), again.data as { preparedAt: string; planToken: string });
  assert.deepEqual([blocked.error!.code, blocked.error!.writeState], ["version_conflict", "not_applied"]);
  // An edit to a kept target after the preview moves the plan.
  const moving = await bundleWith(edited);
  const moved = await preview(moving, keep);
  await moving.write("conventions/widget", { ...edited, body: "# Mine, again\n" });
  const late = await apply(moving, moved.data as { preparedAt: string; planToken: string }, keep);
  assert.deepEqual([late.error!.code, late.error!.writeState], ["version_conflict", "not_applied"]);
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
  const answer = await preview(store, { existing: "keep", onInstalled: (result) => void results.push(result) });
  assert.equal(answer.data!.status, "already_installed");
  assert.equal(results.length, 1);
  assert.equal(results[0].changed, false);
  assert.deepEqual(results[0].counts, { created: 0, existing: 2, legacy_present: 0, migration_required: 0 });
  assert.deepEqual(await Promise.all((await store.list()).map(async (id) => (await store.read(id)).version)), versions);
  // Without the port, the answer is the same.
  const plain = await preview(store, { existing: "keep" });
  assert.deepEqual({ ...plain.data, preparedAt: null }, { ...answer.data, preparedAt: null });

  // A View installed, then its entry changed by hand: Core refuses, and the preview says so with Core's error.
  const views = await bundle();
  await apply(views, await ready(views, {}, GALLERY), {}, GALLERY);
  await views.writeBlob("views/gallery/index.html", new TextEncoder().encode("<p>mine</p>\n"));
  const refused = await runOperation(
    recipesPreviewInstall,
    { recipe: GALLERY.id },
    { store: views, recipeSources: offering(GALLERY), existing: "keep", onInstalled: () => assert.fail("not installed") },
    context(),
  ).catch((error: unknown) => error);
  const viaRun = await recipesPreviewInstall
    .run({ store: views, recipeSources: offering(GALLERY), existing: "keep", onInstalled: () => assert.fail("not installed") }, { recipe: GALLERY.id }, context())
    .catch((error: unknown) => error);
  assert.equal((refused as Answer).error!.code, "recipe_invalid");
  assert.ok(viaRun instanceof OperationRefusal && viaRun.cause instanceof Error && viaRun.cause.name === "RecipeAssetConflict", String(viaRun));
});

test("existing: keep skips a View whose legacy pair the bundle holds, as Core's installer does", async () => {
  const store = await bundle();
  await store.write("pages-registry/gallery", {
    id: "pages-registry/gallery",
    frontmatter: { type: "View", title: "Gallery", entry: "pages/gallery/index.html", access: "none" },
    body: "Every exhibit.\n",
  });
  await store.writeBlob("pages/gallery/index.html", new TextEncoder().encode("<p>legacy</p>\n"));
  const plan = await preview(store, { existing: "keep" }, GALLERY);
  assert.deepEqual(plan.data!.targets.map((row: { action: string }) => row.action), ["create", "already_installed"]);
  const results: any[] = [];
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, { existing: "keep", onInstalled: (result) => void results.push(result) }, GALLERY);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.data!.documents.map((row: { id: string }) => row.id), ["conventions/exhibit"]);
  assert.deepEqual(results[0].pages[0].legacy_present, { registry: "pages-registry/gallery", entry: "pages/gallery/index.html" });
  assert.equal(await store.exists("views-registry/gallery"), false);
  // By default the plan does not model the pair: it plans the View as new.
  assert.deepEqual((await preview(store, {}, GALLERY)).data!.targets.map((row: { action: string }) => row.action), ["already_installed", "create"]);
});

test("missingKinds: allow installs a Kind whose links point to a Kind the bundle lacks, as Core does", async () => {
  const linked = recipe("links:\n  maker: Maker\n");
  const store = await bundle();
  const plan = await preview(store, { missingKinds: "allow" }, linked);
  assert.equal(plan.data!.status, "ready", JSON.stringify(plan));
  const answer = await apply(store, plan.data as { preparedAt: string; planToken: string }, { missingKinds: "allow" }, linked);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  // A door that blocks does not apply a token its own preview would not give.
  const other = await bundle();
  const token = (await preview(other, { missingKinds: "allow" }, linked)).data as { preparedAt: string; planToken: string };
  const refused = await apply(other, token, {}, linked);
  assert.deepEqual([refused.error!.code, refused.error!.writeState], ["version_conflict", "not_applied"]);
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
