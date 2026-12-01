import test from "node:test";
import assert from "node:assert/strict";
import { readDoc, writeDoc } from "@superbee/core/bundle-ops";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { installRecipe, planRecipeEvolution, type DocumentSetCommit, type DocumentSetWrite } from "@superbee/core/recipe-lifecycle";
import type { RecipeSource } from "@superbee/core/recipe-sources";
import { parseRecipeFiles, type LoadedRecipe } from "@superbee/core/recipes";
import { InvalidInputError, MalformedDocumentError, VersionConflict, type StorageBackend } from "@superbee/core/storage";
import { DocumentNotFoundError } from "@superbee/core/document-mutation";
import {
  OperationRefusal,
  OperationStopped,
  answerSchema,
  jsonSchema,
  recipesApplyEvolution,
  refusal,
  refusalFor,
  recipesPreviewEvolution,
  runOperation,
  type OperationContext,
} from "../dist/index.js";

const NOW = "2026-11-30T12:00:00.000Z";
const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const manifest = (version: string) =>
  `---\ntype: Recipe\nid: widget-workflow\ntitle: Widget workflow\nversion: "${version}"\nsummary: Widget definitions.\n---\n`;
const convention = (kind: string, optional: string[], extra = "") =>
  `---\ntype: Convention\ntitle: ${kind}\ngoverns: ${kind}\npath: ${kind.toLowerCase()}s/\nfields:\n  required: [title]\n  optional: [${optional.join(", ")}]\n${extra}---\n# ${kind}\n`;

/** Two Kinds, so an apply has two targets to write in order: conventions/gadget, then conventions/widget. */
function recipe(version: string, optional: string[], source = "builtin:widget-workflow", required = ""): LoadedRecipe {
  const loaded = parseRecipeFiles(
    [
      { path: "recipe.md", bytes: manifest(version) },
      { path: "conventions/gadget.md", bytes: convention("Gadget", optional) },
      { path: "conventions/widget.md", bytes: convention("Widget", optional).replace("required: [title]", `required: [title${required}]`) },
    ],
    source,
    { okfVersion: "0.2" },
  );
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
  return loaded.recipe;
}

const V1 = recipe("1", ["size"]);
const V2 = recipe("2", ["size", "colour"]);

/** A source that offers one recipe under its id, as a door with a catalog would. */
const offering = (offered: LoadedRecipe): RecipeSource[] => [
  { kind: "builtin", resolve: async (ref) => (ref === offered.id ? { ok: true, recipe: offered } : null) },
];

async function installed(instances = 1): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Widgets\n");
  const bundle = { root: "/test", backend: store };
  await installRecipe(bundle, V1, { now: NOW });
  for (let n = 0; n < instances; n += 1) {
    await writeDoc(bundle, { id: `widgets/w${n}`, frontmatter: { type: "Widget", title: `W${n}`, size: "large" }, body: "In use.\n" });
  }
  return store;
}

const preview = (store: StorageBackend, offered = V2, ctx = context()) =>
  runOperation(recipesPreviewEvolution, { recipe: offered.id }, { store, recipeSources: offering(offered) }, ctx);
const apply = (store: StorageBackend, planToken: string, offered = V2, ctx = context(), actor?: string) =>
  runOperation(
    recipesApplyEvolution,
    { recipe: offered.id, planToken },
    { store, recipeSources: offering(offered), ...(actor ? { actor } : {}) },
    ctx,
  );

const tokenOf = async (store: StorageBackend) => {
  const answer = await preview(store);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as { data: { planToken: string } }).data.planToken;
};
const errorOf = (answer: unknown) => (answer as { ok: false; error: Record<string, unknown> }).error;
const optionalOf = async (store: StorageBackend, id: string) =>
  ((await readDoc({ root: "/test", backend: store }, id)).frontmatter.fields as { optional: string[] }).optional;

/** The store with a hook after each write of a target; the hook may act as another writer. */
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
/** Another writer edits a convention: it gains a key the recipe does not declare. */
async function editElsewhere(store: MemoryBackend, id: string): Promise<void> {
  const { doc } = await store.read(id);
  await store.write(id, { ...doc, frontmatter: { ...doc.frontmatter, x_local_note: "edited by hand" } });
}

test("a preview answers Core's plan in the wire's names, with the token Core binds", async () => {
  const store = await installed();
  const answer = await preview(store);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const data = (answer as { data: Record<string, any> }).data;
  assert.deepEqual(Object.keys(data), [
    "id", "version", "source", "okfVersion", "ready", "changed", "writes", "planToken", "definitions", "counts", "blockers",
  ]);
  const core = await planRecipeEvolution({ root: "/test", backend: store }, V2);
  assert.equal(data.planToken, core.plan_token);
  assert.deepEqual(
    { id: data.id, version: data.version, source: data.source, okfVersion: data.okfVersion, ready: data.ready, changed: data.changed, writes: data.writes },
    { id: "widget-workflow", version: "2", source: "builtin:widget-workflow", okfVersion: "0.2", ready: true, changed: true, writes: 2 },
  );
  assert.deepEqual(Object.keys(data.definitions[0]), ["id", "governs", "action", "stamp", "expectedVersion", "desiredVersion", "addedPaths"]);
  assert.deepEqual(
    data.definitions.map((row: any) => [row.id, row.action, row.stamp, row.addedPaths]),
    [
      ["conventions/gadget", "update", "stale", ["/frontmatter/fields/optional/colour"]],
      ["conventions/widget", "update", "stale", ["/frontmatter/fields/optional/colour"]],
    ],
  );
  assert.deepEqual(data.counts, { definitions: 2, updates: 2, stampWrites: 0, unchanged: 0, missing: 0, instancesChecked: 1, blockers: 0 });
  assert.deepEqual(data.blockers, []);
  // A preview writes nothing.
  assert.deepEqual(await optionalOf(store, "conventions/widget"), ["size"]);
});

test("a preview refuses a recipe no source offers, one that does not load, and bad input", async () => {
  const store = await installed();
  const ports = (recipeSources: RecipeSource[]) => ({ store, recipeSources });
  const notFound = await runOperation(recipesPreviewEvolution, { recipe: "nope" }, ports(offering(V2)), context());
  assert.deepEqual(errorOf(notFound), { code: "recipe_not_found", message: "unknown recipe 'nope'", retryable: false });
  const malformed: RecipeSource = { kind: "files", resolve: async () => ({ ok: false, error: { code: "RECIPE_MALFORMED", message: "recipe.md is missing" } }) };
  assert.deepEqual(errorOf(await runOperation(recipesPreviewEvolution, { recipe: "x" }, ports([malformed]), context())), {
    code: "recipe_invalid",
    message: "recipe.md is missing",
    retryable: false,
  });
  const unparsable: RecipeSource = { kind: "files", resolve: async () => Promise.reject(new MalformedDocumentError("recipe.md: bad frontmatter")) };
  assert.equal(errorOf(await runOperation(recipesPreviewEvolution, { recipe: "x" }, ports([unparsable]), context())).code, "recipe_invalid");
  for (const input of [{}, { recipe: "" }, { recipe: "x".repeat(1025) }, { recipe: "x", planToken: "sha256:" }]) {
    assert.equal(errorOf(await runOperation(recipesPreviewEvolution, input, ports(offering(V2)), context())).code, "invalid_input");
  }
});

test("a preview lists at most 100 blockers and counts them all", async () => {
  // A newly required field: one blocker for the Kind, and one for each instance without it.
  const store = await installed(120);
  const answer = await preview(store, recipe("2", ["size"], "builtin:widget-workflow", ", priority"));
  const data = (answer as { data: { ready: boolean; blockers: unknown[]; counts: { blockers: number } } }).data;
  assert.equal(data.ready, false);
  assert.equal(data.counts.blockers, 121);
  assert.equal(data.blockers.length, 100);
});

test("a preview over its output bound refuses as too large", async () => {
  // Recipe-owned field descriptions replaced: the plan carries both texts, for each of five Kinds.
  // Each text is within Core's frontmatter bound; all of them together pass the answer's.
  const kinds = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"];
  const described = (version: string, text: (kind: string) => string) => {
    const loaded = parseRecipeFiles(
      [
        { path: "recipe.md", bytes: manifest(version) },
        ...kinds.map((kind) => ({
          path: `conventions/${kind.toLowerCase()}.md`,
          bytes: convention(kind, ["size"], `  descriptions:\n    size: "${text(kind)}"\n`),
        })),
      ],
      "builtin:widget-workflow",
      { okfVersion: "0.2" },
    );
    assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
    return loaded.recipe;
  };
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Widgets\n");
  await installRecipe({ root: "/test", backend: store }, described("1", () => "o".repeat(120 * 1024)), { now: NOW });
  const small = (await preview(store, described("2", (kind) => `How big a ${kind} is.`))) as { ok: boolean; data: { definitions: any[] } };
  assert.equal(small.ok, true);
  assert.equal(small.data.definitions[0].descriptionReplacements[0].new, "How big a Alpha is.");
  assert.equal(errorOf(await preview(store, described("2", () => "n".repeat(120 * 1024)))).code, "result_too_large");
});

test("a preview stops at the request's deadline or cancellation, even inside the full read", async () => {
  const store = await installed();
  assert.equal(errorOf(await preview(store, V2, context({ deadline: new Date(0) }))).code, "deadline_exceeded");
  const controller = new AbortController();
  const cancelling = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "list") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        const listed = await (value as (...a: unknown[]) => Promise<string[]>).apply(target, args);
        controller.abort();
        return listed;
      };
    },
  }) as StorageBackend;
  assert.equal(errorOf(await preview(cancelling, V2, context({ signal: controller.signal }))).code, "cancelled");
});

test("an apply writes exactly the previewed plan and says so", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const answer = await apply(store, token, V2, context(), "process:recipe-test");
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const data = (answer as { data: Record<string, any> }).data;
  assert.deepEqual(Object.keys(data), ["status", "id", "version", "source", "changed", "planToken", "definitions", "counts"]);
  assert.equal(data.status, "evolved");
  assert.equal(data.changed, true);
  assert.equal(data.planToken, token);
  assert.deepEqual(data.definitions.map((row: any) => [row.id, row.changed, row.stamped]), [
    ["conventions/gadget", true, true],
    ["conventions/widget", true, true],
  ]);
  assert.deepEqual(data.counts, { updated: 2, stamped: 0, unchanged: 0 });
  assert.deepEqual(await optionalOf(store, "conventions/widget"), ["size", "colour"]);
  assert.equal((await store.versions("conventions/widget"))[0]!.actor, "process:recipe-test");
  // The bundle moved, so the same token is now a stale preview: nothing more is written.
  assert.deepEqual(errorOf(await apply(store, token)), {
    code: "version_conflict",
    message: "The preview no longer matches this bundle. Preview the recipe again.",
    retryable: false,
    writeState: "not_applied",
  });
  // A fresh preview of the evolved bundle has nothing to write, and applying it writes nothing.
  const settled = (await preview(store)) as { data: { writes: number; planToken: string } };
  assert.equal(settled.data.writes, 0);
  const again = (await apply(store, settled.data.planToken)) as { data: { status: string; changed: boolean } };
  assert.deepEqual([again.data.status, again.data.changed], ["already_current", false]);
});

test("a token previewed through one source applies through another that offers the same recipe", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const elsewhere = recipe("2", ["size", "colour"], "/home/someone/recipes/widget-workflow");
  const answer = await apply(store, token, elsewhere);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal((answer as { data: { source: string } }).data.source, "/home/someone/recipes/widget-workflow");
});

test("an apply refuses a stale preview without writing", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  await editElsewhere(store, "conventions/gadget");
  const before = (await store.read("conventions/widget")).version;
  assert.deepEqual(errorOf(await apply(store, token)), {
    code: "version_conflict",
    message: "The preview no longer matches this bundle. Preview the recipe again.",
    retryable: false,
    writeState: "not_applied",
  });
  assert.equal((await store.read("conventions/widget")).version, before);
});

test("an apply refuses a blocked plan, bad input and an unknown recipe, each with nothing written", async () => {
  const store = await installed();
  const blocked = recipe("2", ["size"], "builtin:widget-workflow", ", priority");
  const answer = await preview(store, blocked);
  const token = (answer as { data: { ready: boolean; planToken: string } }).data;
  assert.equal(token.ready, false);
  assert.deepEqual(errorOf(await apply(store, token.planToken, blocked)), {
    code: "plan_blocked",
    message: "That plan has blockers, so nothing was written.",
    retryable: false,
    writeState: "not_applied",
  });
  assert.deepEqual(errorOf(await apply(store, "not-a-token")), {
    code: "invalid_input",
    message: "The operation input is invalid.",
    retryable: false,
    writeState: "not_applied",
  });
  const unknown = await runOperation(
    recipesApplyEvolution,
    { recipe: "nope", planToken: token.planToken },
    { store, recipeSources: offering(V2) },
    context(),
  );
  assert.deepEqual(errorOf(unknown), { code: "recipe_not_found", message: "unknown recipe 'nope'", retryable: false, writeState: "not_applied" });
});

test("a lost race part way through says which targets were written and which were not", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  // Another writer changes the second target just before the apply writes it.
  const racing = withWriteHook(store, (id) => (id === "conventions/widget" ? editElsewhere(store, id) : undefined), true);
  const error = errorOf(await apply(racing, token));
  assert.deepEqual(Object.keys(error), ["code", "message", "retryable", "writeState", "completed", "pending"]);
  assert.equal(error.code, "version_conflict");
  assert.equal(error.writeState, "partial");
  assert.deepEqual((error.completed as Array<{ id: string; changed: boolean }>).map((row) => [row.id, row.changed]), [["conventions/gadget", true]]);
  assert.deepEqual(error.pending, ["conventions/widget"]);
  assert.deepEqual(await optionalOf(store, "conventions/gadget"), ["size", "colour"]);
  assert.deepEqual(await optionalOf(store, "conventions/widget"), ["size"]);
});

test("a lost race at the first target says nothing was written", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const racing = withWriteHook(store, (id) => (id === "conventions/gadget" ? editElsewhere(store, id) : undefined), true);
  const error = errorOf(await apply(racing, token));
  assert.deepEqual([error.code, error.writeState, error.completed, error.pending], [
    "version_conflict",
    "not_applied",
    [],
    ["conventions/gadget", "conventions/widget"],
  ]);
});

test("a write that fails in an unknown way says the outcome is unknown, after what was written", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  // The store saves the second target, then reports a failure.
  const flaky = withWriteHook(store, (id) => {
    if (id === "conventions/widget") throw new Error("connection reset");
  });
  const error = errorOf(await apply(flaky, token));
  assert.equal(error.code, "write_outcome_unknown");
  assert.equal(error.message, "A write may or may not have been saved. Preview again to see the bundle as it is.");
  assert.equal(error.writeState, "unknown");
  assert.deepEqual((error.completed as Array<{ id: string }>).map((row) => row.id), ["conventions/gadget"]);
  assert.deepEqual(error.pending, ["conventions/widget"]);
});

test("a door's refusal at a later target says what earlier targets wrote, whatever state it names", async () => {
  for (const writeState of ["not_applied", undefined, "unknown"]) {
    const store = await installed();
    const token = await tokenOf(store);
    const refusing = withWriteHook(
      store,
      (id) => {
        if (id === "conventions/widget")
          throw new OperationRefusal("result_too_large", undefined, writeState === undefined ? undefined : { writeState });
      },
      true,
    );
    const error = errorOf(await apply(refusing, token));
    assert.equal(error.code, "result_too_large");
    assert.equal(error.writeState, writeState === "unknown" ? "unknown" : "partial", String(writeState));
    assert.deepEqual((error.completed as Array<{ id: string }>).map((row) => row.id), ["conventions/gadget"]);
    assert.deepEqual(error.pending, ["conventions/widget"]);
    assert.deepEqual(await optionalOf(store, "conventions/gadget"), ["size", "colour"]);
  }
});

test("a request cancelled between writes answers what it wrote, not as if nothing were saved", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const controller = new AbortController();
  const cancelling = withWriteHook(store, (id) => {
    if (id === "conventions/gadget") controller.abort();
  });
  const error = errorOf(await apply(cancelling, token, V2, context({ signal: controller.signal })));
  assert.deepEqual([error.code, error.writeState, error.pending], ["cancelled", "partial", ["conventions/widget"]]);
  assert.deepEqual((error.completed as Array<{ id: string }>).map((row) => row.id), ["conventions/gadget"]);
  assert.deepEqual(await optionalOf(store, "conventions/widget"), ["size"]);
});

test("a deadline between writes is not retryable: the same apply would no longer match", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  let expired = false;
  const expiring = withWriteHook(store, (id) => void (id === "conventions/gadget" && (expired = true)));
  const deadline = new Date(Date.now() + 60_000);
  const ctx = context({ deadline });
  const realNow = Date.now;
  Date.now = () => (expired ? deadline.getTime() : realNow());
  try {
    const error = errorOf(await apply(expiring, token, V2, ctx));
    assert.deepEqual([error.code, error.retryable, error.writeState], ["deadline_exceeded", false, "partial"]);
  } finally {
    Date.now = realNow;
  }
  assert.equal(errorOf(await apply(store, token)).code, "version_conflict");
});

test("a rerun after a partial apply that writes nothing says not_applied, and lists only what it wrote", async () => {
  const store = await installed();
  const controller = new AbortController();
  const cancelling = withWriteHook(store, (id) => {
    if (id === "conventions/gadget") controller.abort();
  });
  const first = errorOf(await apply(cancelling, await tokenOf(store), V2, context({ signal: controller.signal })));
  assert.equal(first.writeState, "partial");
  // The fresh plan leaves gadget alone and updates widget; the rerun loses its race at widget.
  const fresh = (await preview(store)) as { data: { planToken: string; definitions: Array<{ id: string; action: string }> } };
  assert.deepEqual(fresh.data.definitions.map((row) => [row.id, row.action]), [
    ["conventions/gadget", "unchanged"],
    ["conventions/widget", "update"],
  ]);
  const gadget = (await store.read("conventions/gadget")).version;
  const racing = withWriteHook(store, (id) => (id === "conventions/widget" ? editElsewhere(store, id) : undefined), true);
  const error = errorOf(await apply(racing, fresh.data.planToken));
  assert.deepEqual([error.code, error.writeState, error.completed, error.pending], ["version_conflict", "not_applied", [], ["conventions/widget"]]);
  assert.equal((await store.read("conventions/gadget")).version, gadget);
});

test("a bundle changed after the writes says every write was made, and the check failed", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const meddling = withWriteHook(store, (id) => (id === "conventions/widget" ? editElsewhere(store, "conventions/gadget") : undefined));
  const error = errorOf(await apply(meddling, token));
  assert.deepEqual(Object.keys(error), ["code", "message", "retryable", "writeState", "completed", "pending", "reason"]);
  assert.deepEqual([error.code, error.writeState, error.pending, error.reason], ["postcondition_failed", "applied", [], "changed"]);
  assert.deepEqual((error.completed as Array<{ id: string }>).map((row) => row.id), ["conventions/gadget", "conventions/widget"]);
});

test("an actor the bundle cannot record is a refused write, with nothing written", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const error = errorOf(await apply(store, token, V2, context(), "not an actor"));
  assert.deepEqual([error.code, error.writeState, error.completed], ["write_rejected", "not_applied", []]);
  assert.deepEqual(await optionalOf(store, "conventions/gadget"), ["size"]);
});

/** A second store holding the same documents at the same versions: the door's bundle after a commit
 * the first one, a pinned snapshot, never sees. */
async function copyOf(store: MemoryBackend): Promise<MemoryBackend> {
  const copy = new MemoryBackend();
  const index = await store.readReserved("", "index.md");
  await copy.writeReserved("", "index.md", index!.content);
  for (const id of await store.list()) await copy.write(id, (await store.read(id)).doc);
  for (const id of await store.list()) assert.equal((await copy.read(id)).version, (await store.read(id)).version);
  return copy;
}

/** A door's set commit into `live`: every expected version is checked before anything is saved. */
function commitInto(live: MemoryBackend, calls: DocumentSetWrite[][] = []): DocumentSetCommit {
  return async (writes) => {
    calls.push([...writes]);
    for (const { doc, expectedVersion } of writes) {
      const current = (await live.read(doc.id)).version;
      if (current !== expectedVersion) throw new VersionConflict(doc.id, expectedVersion, current);
    }
    const versions = [];
    for (const { doc, expectedVersion } of writes) versions.push(await live.write(doc.id, doc, { expectedVersion }));
    return { versions, after: live };
  };
}

/** The store as a door's pinned snapshot: it reads, and refuses any write of its own. */
const readOnly = (store: MemoryBackend): StorageBackend =>
  new Proxy(store, {
    get(target, property) {
      if (property === "write") return () => Promise.reject(new Error("written through the snapshot"));
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;

const applySet = (store: StorageBackend, planToken: string, commitSet: DocumentSetCommit, ctx = context()) =>
  runOperation(recipesApplyEvolution, { recipe: V2.id, planToken }, { store, recipeSources: offering(V2), commitSet }, ctx);

test("a door's set commit gets the whole plan in one call, and the answer reads the bundle after it", async () => {
  const snapshot = await installed();
  const live = await copyOf(snapshot);
  const token = await tokenOf(snapshot);
  const versions = await Promise.all(["conventions/gadget", "conventions/widget"].map(async (id) => (await snapshot.read(id)).version));
  const calls: DocumentSetWrite[][] = [];
  const answer = await applySet(readOnly(snapshot), token, commitInto(live, calls));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.map((write) => [write.doc.id, write.expectedVersion]), [
    ["conventions/gadget", versions[0]],
    ["conventions/widget", versions[1]],
  ]);
  const data = (answer as { data: Record<string, any> }).data;
  assert.equal(data.status, "evolved");
  assert.deepEqual(
    data.definitions.map((row: any) => [row.id, row.version]),
    [
      ["conventions/gadget", (await live.read("conventions/gadget")).version],
      ["conventions/widget", (await live.read("conventions/widget")).version],
    ],
  );
  // Only the commit wrote; the snapshot, which still reads as before, was not what the check read.
  assert.deepEqual(await optionalOf(live, "conventions/widget"), ["size", "colour"]);
  assert.deepEqual(await optionalOf(snapshot, "conventions/widget"), ["size"]);
});

test("a door's refusal at the set commit passes through unchanged, with nothing written", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const before = (await store.read("conventions/widget")).version;
  const run = (commitSet: DocumentSetCommit) =>
    (recipesApplyEvolution.run as (...args: unknown[]) => Promise<unknown>)(
      { store, recipeSources: offering(V2), commitSet },
      { recipe: V2.id, planToken: token },
      context(),
    ).then(
      () => assert.fail("saved"),
      (error: unknown) => error,
    );
  // The door's own code, not one the contract lists: it says nothing was saved, never unknown.
  const refused = await run(async () => {
    throw new OperationRefusal("insufficient_scope", "Current bundle access does not allow this.");
  });
  assert.ok(refused instanceof OperationRefusal);
  assert.deepEqual([refused.code, refused.answerMessage, refused.details?.writeState], [
    "insufficient_scope",
    "Current bundle access does not allow this.",
    "not_applied",
  ]);
  const refuse = (error: unknown) =>
    error instanceof OperationRefusal && error.code === "insufficient_scope"
      ? { ok: false as const, operationId: recipesApplyEvolution.id, error: { code: "insufficient_scope", message: "No.", retryable: false } }
      : undefined;
  assert.deepEqual(refusalFor(recipesApplyEvolution, refused, context(), { refuse }).error, {
    code: "insufficient_scope",
    message: "No.",
    retryable: false,
    writeState: "not_applied",
  });
  // A refusal that names its own write state is the very same refusal.
  const own = new OperationRefusal("request_capacity", undefined, { writeState: "not_applied" });
  assert.equal(await run(async () => Promise.reject(own)), own);
  // A listed code answers as the operation's own refusal.
  const tooLarge = errorOf(await applySet(store, token, async () => Promise.reject(new OperationRefusal("result_too_large"))));
  assert.deepEqual([tooLarge.code, tooLarge.writeState, tooLarge.completed, tooLarge.pending], [
    "result_too_large",
    "not_applied",
    [],
    ["conventions/gadget", "conventions/widget"],
  ]);
  assert.equal((await store.read("conventions/widget")).version, before);
});

test("a set commit that loses its race, fails unknowably or is not reached says so", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  const before = (await store.read("conventions/widget")).version;
  // Another writer moved a target after the preview read it.
  const live = await copyOf(store);
  await editElsewhere(live, "conventions/widget");
  const raced = errorOf(await applySet(store, token, commitInto(live)));
  assert.deepEqual([raced.code, raced.writeState, raced.completed], ["version_conflict", "not_applied", []]);
  // The commit may have saved the set.
  const unknown = errorOf(await applySet(store, token, async () => Promise.reject(new Error("connection reset"))));
  assert.deepEqual([unknown.code, unknown.writeState], ["write_outcome_unknown", "unknown"]);
  // A typed error, bare or as a cause, from a commit that saved the set does not say it was not saved.
  for (const failure of [
    () => new Error("wrapped", { cause: new InvalidInputError("late") }),
    () => new DocumentNotFoundError("conventions/widget"),
    () => new Error("stopped", { cause: new OperationStopped("cancelled") }),
  ]) {
    const saved = await installed();
    const savedToken = await tokenOf(saved);
    const saving = commitInto(saved);
    const late = errorOf(await applySet(saved, savedToken, async (writes) => {
      await saving(writes);
      throw failure();
    }));
    assert.deepEqual([late.code, late.writeState, late.completed, late.pending], [
      "write_outcome_unknown",
      "unknown",
      [],
      ["conventions/gadget", "conventions/widget"],
    ]);
    assert.deepEqual(await optionalOf(saved, "conventions/widget"), ["size", "colour"]);
  }
  // A request cancelled before the commit never reaches it.
  const controller = new AbortController();
  const calls: DocumentSetWrite[][] = [];
  const cancelling = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "read" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
      return async (id: string) => {
        const read = await value.call(target, id);
        if (id === "conventions/widget") controller.abort();
        return read;
      };
    },
  }) as StorageBackend;
  const cancelled = errorOf(await applySet(cancelling, token, commitInto(store, calls), context({ signal: controller.signal })));
  assert.deepEqual([cancelled.code, cancelled.writeState], ["cancelled", "not_applied"]);
  assert.equal(calls.length, 0);
  assert.equal((await store.read("conventions/widget")).version, before);
});

test("a read past the door's bound answers result_too_large on preview and apply", async () => {
  const store = await installed();
  const token = await tokenOf(store);
  class ReadLimit extends Error {}
  const bounded = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "readMany") return () => Promise.reject(new ReadLimit("read limit"));
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const readLimitExceeded = (error: unknown) => error instanceof ReadLimit;
  const ports = { store: bounded, recipeSources: offering(V2) };
  const unclassified = await runOperation(recipesPreviewEvolution, { recipe: V2.id }, ports, context());
  assert.equal(errorOf(unclassified).code, "internal_error");
  const previewed = await runOperation(recipesPreviewEvolution, { recipe: V2.id }, { ...ports, readLimitExceeded }, context());
  assert.deepEqual(errorOf(previewed), refusal(recipesPreviewEvolution, "result_too_large").error);
  const applied = await runOperation(recipesApplyEvolution, { recipe: V2.id, planToken: token }, { ...ports, readLimitExceeded }, context());
  assert.deepEqual([errorOf(applied).code, errorOf(applied).writeState], ["result_too_large", "not_applied"]);
});

test("both contracts advertise as JSON Schema, and every apply refusal carries writeState first", () => {
  for (const operation of [recipesPreviewEvolution, recipesApplyEvolution]) {
    assert.doesNotThrow(() => jsonSchema(operation.input));
    assert.doesNotThrow(() => jsonSchema(answerSchema(operation)));
  }
  const schema = jsonSchema(answerSchema(recipesApplyEvolution)) as { anyOf: Array<{ properties: Record<string, any> }> };
  const error = schema.anyOf[1]!.properties.error;
  assert.deepEqual(Object.keys(error.properties), ["code", "message", "retryable", "writeState", "completed", "pending", "reason"]);
  assert.deepEqual(error.properties.writeState.enum, ["not_applied", "partial", "applied", "unknown"]);
  assert.deepEqual(error.required, ["code", "message", "retryable", "writeState"]);
  // A write retries nothing by default.
  for (const code of recipesApplyEvolution.refusals) assert.equal(refusal(recipesApplyEvolution, code).error.retryable, false, code);
  const previewError = (jsonSchema(answerSchema(recipesPreviewEvolution)) as { anyOf: Array<{ properties: Record<string, any> }> }).anyOf[1]!
    .properties.error;
  assert.deepEqual(Object.keys(previewError.properties), ["code", "message", "retryable"]);
});
