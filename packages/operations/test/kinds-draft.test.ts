import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { KindAuthoringError } from "@superbee/core/kind-authoring";
import { loadKinds } from "@superbee/core/kinds-load";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OkfDocument, StorageBackend } from "@superbee/core/storage";
import {
  OperationRefusal,
  answerSchema,
  kindsApplyDraft,
  kindsApplyDraftContract,
  documentsCreate,
  kindsPreviewDraft,
  kindsPreviewDraftContract,
  runOperation,
  runParsed,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-12-02T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

async function bundle(plans: Record<string, Record<string, unknown>> = {}, body = "# Summary\n\nbody\n") {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  for (const [id, fields] of Object.entries(plans))
    await store.write(`plans/${id}`, { id: `plans/${id}`, frontmatter: { type: "Plan", title: id, ...fields }, body });
  return store;
}

const preview = (store: StorageBackend, input: unknown, ports: Record<string, unknown> = {}) =>
  runOperation(kindsPreviewDraft, input, { store, ...ports }, context());
const apply = (store: StorageBackend, input: unknown, ports: Record<string, unknown> = {}) =>
  runOperation(kindsApplyDraft, input, { store, actor: "human:ada", ...ports }, context());
/** A decline record, as `kind dismiss` creates it: a Convention that governs the type and declares nothing. */
const decline = (store: StorageBackend, type: string, id = `conventions/${type.toLowerCase()}`) =>
  runOperation(
    documentsCreate,
    { documentId: id, expectAbsent: true, frontmatter: { type: "Convention", title: type, governs: type, description: `Declined: '${type}' is deliberately unconstrained.` }, body: "The human declined a Kind.\n" },
    { store, actor: "human:ada", rules: ["convention_schema"] },
    context(),
  );

const data = (answer: unknown, contract: Parameters<typeof answerSchema>[0]) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  assert.ok(answerSchema(contract).safeParse(answer).success, JSON.stringify(answer));
  return (answer as { data: any }).data;
};
const error = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, false, JSON.stringify(answer));
  return (answer as { error: any }).error;
};

test("a device-name Kind gets a portable draft id while an existing declaration keeps its own id", async () => {
  for (const legacy of [false, true]) {
    const store = await bundle({ example: { type: "Con" } });
    const id = "conventions/con";
    if (legacy) await store.write(id, { id, frontmatter: { type: "Convention", title: "Con", governs: "Con", description: "Declined" }, body: "Declined" });
    const plan = data(await preview(store, { kind: "Con" }), kindsPreviewDraftContract);
    assert.equal(plan.documentId, legacy ? id : "conventions/kind-con");
    const saved = data(await apply(store, { kind: "Con", planToken: plan.planToken }), kindsApplyDraftContract);
    assert.equal(saved.documentId, plan.documentId);
  }
});

test("preview infers the draft from the documents and writes nothing; apply saves it with no findings, once", async () => {
  const store = await bundle({ a: { description: "d" }, b: { description: "d" }, c: {} });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  assert.deepEqual(
    { ...plan, planToken: undefined },
    {
      kind: "Plan",
      documentId: "conventions/plan",
      redraft: false,
      instances: 3,
      warningsAfterApply: 0,
      candidate: { required: ["title"], optional: ["description"], path: "plans/", sections: ["Summary"] },
      promotions: [{ declaration: "field description (optional -> required)", present: 2, warningsIfAdded: 1 }],
      planToken: undefined,
    },
  );
  assert.equal((await loadKinds({ root: "/", backend: store })).kinds.get("Plan"), undefined);

  const saved = data(await apply(store, { kind: "Plan", planToken: plan.planToken }), kindsApplyDraftContract);
  assert.deepEqual({ ...saved, version: undefined }, { kind: "Plan", documentId: "conventions/plan", version: undefined, changed: true, warningsAfterApply: 0 });
  const { doc, version } = await store.read("conventions/plan");
  assert.equal(version, saved.version);
  assert.deepEqual(doc.frontmatter.fields, { required: ["title"], optional: ["description"] });
  // The stored text is Core's and names no door.
  assert.equal(doc.body, "Drafted from 3 existing 'Plan' instances. It ratifies the shape those instances already share; evolve it by adding fields to this Kind.\n");

  // Saved once: the Kind now declares fields, so neither a preview nor an apply drafts it again.
  assert.equal(error(await preview(store, { kind: "Plan" })).code, "kind_governed");
  const again = error(await apply(store, { kind: "Plan", planToken: plan.planToken }));
  assert.deepEqual([again.code, again.writeState], ["kind_governed", "not_applied"]);
});

test("a token from before the documents changed is version_conflict and saves nothing; Core's refusal is its cause", async () => {
  const store = await bundle({ a: {} });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  await store.write("plans/b", { id: "plans/b", frontmatter: { type: "Plan", title: "b", owner: "ada" }, body: "" });
  const refused = error(await apply(store, { kind: "Plan", planToken: plan.planToken }));
  assert.deepEqual(refused, {
    code: "version_conflict",
    message: kindsApplyDraftContract.messages!.version_conflict,
    retryable: false,
    writeState: "not_applied",
  });
  assert.equal(await store.exists("conventions/plan"), false);
  const thrown = await runParsed(kindsApplyDraft, { store }, { kind: "Plan", planToken: plan.planToken }, context()).catch((e: unknown) => e);
  assert.ok(thrown instanceof OperationRefusal && thrown.cause instanceof KindAuthoringError && thrown.cause.reason === "plan-changed");
});

test("refusals before anything is read or saved: no documents, a governed type, a type sent with spaces", async () => {
  const store = await bundle({ a: {} });
  assert.equal(error(await preview(store, { kind: "Nothing" })).code, "no_instances");
  assert.equal(error(await apply(store, { kind: "Nothing", planToken: `sha256:${"0".repeat(64)}` })).code, "no_instances");
  assert.equal(error(await preview(store, { kind: " Plan" })).code, "invalid_input");
  assert.deepEqual(error(await apply(store, { kind: "Plan ", planToken: `sha256:${"0".repeat(64)}` })).inputIssues, [
    { path: "kind", message: "Send the type exactly as the documents spell it, without leading or trailing spaces." },
  ]);
  assert.equal(error(await apply(store, { kind: "Plan", planToken: "sha256:0" })).code, "invalid_input");
  await store.write("conventions/plan", {
    id: "conventions/plan",
    frontmatter: { type: "Convention", title: "Plan", governs: "Plan", fields: { optional: ["owner"] } },
    body: "",
  });
  assert.equal(error(await preview(store, { kind: "Plan" })).code, "kind_governed");
});

test("more documents than a draft reads is result_too_large; so is the door's own read bound", async () => {
  const store = await bundle();
  for (let n = 0; n <= 5_000; n++) await store.write(`plans/n${n}`, { id: `plans/n${n}`, frontmatter: { type: "Plan", title: "n" }, body: "" });
  assert.equal(error(await preview(store, { kind: "Plan" })).code, "result_too_large");
  const applied = error(await apply(store, { kind: "Plan", planToken: `sha256:${"0".repeat(64)}` }));
  assert.deepEqual([applied.code, applied.writeState], ["result_too_large", "not_applied"]);
  class ReadLimit extends Error {}
  const small = await bundle({ a: {} });
  const limited = new Proxy(small, {
    get(target, property) {
      if (property === "queryHeads") return async () => { throw new ReadLimit("too many"); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  assert.equal(error(await preview(limited, { kind: "Plan" }, { readLimitExceeded: (e: unknown) => e instanceof ReadLimit })).code, "result_too_large");
});

/** `store` that saves `doc` just before the first definition is written, after the plan's reads. */
function racing(store: StorageBackend, doc: OkfDocument): StorageBackend {
  let raced = false;
  return new Proxy(store, {
    get(target, property) {
      if (property === "write")
        return async (id: string, written: OkfDocument, options: unknown) => {
          if (!raced && id.startsWith("conventions/")) {
            raced = true;
            await target.write(doc.id, doc);
          }
          return target.write(id, written, options as never);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
}

test("a document saved between the plan's read and the save is checked again: saved, with a warning naming it", async () => {
  const store = await bundle({ a: { owner: "ada" }, b: { owner: "bo" } });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  assert.deepEqual(plan.candidate.required, ["owner", "title"]);
  const raced = racing(store, { id: "plans/z", frontmatter: { type: "Plan", title: "z" }, body: "" });
  const saved = data(await apply(raced, { kind: "Plan", planToken: plan.planToken }), kindsApplyDraftContract);
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.warnings, [
    {
      code: "instances_invalid_after_save",
      severity: "warning",
      definitionDetails: {
        version: 1,
        findings: [
          {
            rule: "instance_invalid",
            detail: "KIND_FIELD_MISSING",
            field: "owner",
            conventionId: "conventions/plan",
            type: "Plan",
            instances: { count: 1, ids: ["plans/z"] },
          },
        ],
        truncated: false,
      },
    },
  ]);
});

test("a built-in recipe's definition is adopted as it is; the findings the preview measured are not warned again", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  for (const id of ["a", "b"]) await store.write(`tasks/${id}`, { id: `tasks/${id}`, frontmatter: { type: "Task", title: id }, body: "" });
  const plan = data(await preview(store, { kind: "Task" }), kindsPreviewDraftContract);
  assert.ok(plan.catalog?.recipe, JSON.stringify(plan));
  assert.ok(plan.warningsAfterApply > 0);
  const saved = data(await apply(store, { kind: "Task", planToken: plan.planToken }), kindsApplyDraftContract);
  assert.equal(saved.warningsAfterApply, plan.warningsAfterApply);
  assert.equal(Object.hasOwn(saved, "warnings"), false);
});

test("a declined type is drafted over its decline in place, naming the prose it replaces and the links it drops", async () => {
  const store = await bundle({ a: {}, b: {} });
  assert.equal((await decline(store, "Plan")).ok, true);
  const { doc, version } = await store.read("conventions/plan");
  await store.write("conventions/plan", { ...doc, body: `${doc.body}\nSee [why](../docs/why.md).\n` }, { expectedVersion: version });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  assert.equal(plan.redraft, true);
  assert.deepEqual(plan.replacesProse.map((row: { field: string }) => row.field), ["description", "body"]);
  const saved = data(await apply(store, { kind: "Plan", planToken: plan.planToken }), kindsApplyDraftContract);
  assert.deepEqual(saved.droppedLinks, { count: 1, targets: ["docs/why"], truncated: false });
  assert.doesNotMatch((await store.read("conventions/plan")).doc.body, /declined/i);
});

test("an id another document holds is document_exists and is never overwritten", async () => {
  for (const [kind, id] of [["Plan", "conventions/plan"], ["Con", "conventions/kind-con"]] as const) {
    const store = await bundle({ a: { type: kind } });
    const plan = data(await preview(store, { kind }), kindsPreviewDraftContract);
    await store.write(id, { id, frontmatter: { type: "Convention", title: "Other", governs: "Other" }, body: "other\n" });
    const refused = error(await apply(store, { kind, planToken: plan.planToken }));
    assert.deepEqual([refused.code, refused.writeState], ["document_exists", "not_applied"]);
    assert.equal((await store.read(id)).doc.body, "other\n");
  }
});

test("a type a Kind governs under a near-miss spelling is kind_governed in preview and apply, as for every new Convention", async () => {
  const store = await bundle();
  await store.write("conventions/notes", {
    id: "conventions/notes",
    frontmatter: { type: "Convention", title: "Context Note", governs: "Context Note", fields: { required: ["title"] } },
    body: "",
  });
  await store.write("notes/a", { id: "notes/a", frontmatter: { type: "ContextNote", title: "a" }, body: "" });
  assert.equal(error(await preview(store, { kind: "ContextNote" })).code, "kind_governed");
  const applied = error(await apply(store, { kind: "ContextNote", planToken: `sha256:${"0".repeat(64)}` }));
  assert.deepEqual([applied.code, applied.writeState], ["kind_governed", "not_applied"]);
  const thrown = await runParsed(kindsPreviewDraft, { store }, { kind: "ContextNote" }, context()).catch((e: unknown) => e);
  assert.ok(thrown instanceof OperationRefusal && thrown.cause instanceof KindAuthoringError);
  assert.deepEqual([thrown.cause.type, thrown.cause.details.id], ["Context Note", "conventions/notes"]);
  // A declined near-miss Kind blocks it too: one Kind per type, whatever it declares.
  const declined = await bundle();
  assert.equal((await decline(declined, "context-note", "conventions/context-note")).ok, true);
  await declined.write("notes/a", { id: "notes/a", frontmatter: { type: "ContextNote", title: "a" }, body: "" });
  assert.equal(error(await preview(declined, { kind: "ContextNote" })).code, "kind_governed");
  assert.equal(await declined.exists("conventions/contextnote"), false);
});

test("the model's own types are never drafted", async () => {
  for (const type of ["View", "Site", "Convention", "Connector", "view"]) {
    const store = await bundle();
    for (const id of ["a", "b"]) await store.write(`things/${id}`, { id: `things/${id}`, frontmatter: { type, title: id }, body: "" });
    const previewed = error(await preview(store, { kind: type }));
    assert.equal(previewed.code, "invalid_input", type);
    const applied = error(await apply(store, { kind: type, planToken: `sha256:${"0".repeat(64)}` }));
    assert.deepEqual([applied.code, applied.writeState, applied.inputIssues[0].path], ["invalid_input", "not_applied", "kind"], type);
    assert.deepEqual(await store.list("conventions/"), [], type);
  }
});

test("the local adapter drafts Kinds in a plain folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "operations-kind-draft-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "notes"), { recursive: true });
  await writeFile(path.join(root, "index.md"), '---\nokf_version: "0.2"\n---\n');
  await writeFile(path.join(root, "notes/a.md"), "---\ntype: Note\ntitle: A\ntopic: bees\n---\nA.\n");
  const ports = localPorts(new FilesystemBackend(root), { actor: "human:ada" });
  const answer = (id: string, input: unknown) => localOperations.find((op) => op.contract.id === id)!.answer(input, ports, context());
  const plan = data(await answer("kinds.preview-draft.v1", { kind: "Note" }), kindsPreviewDraftContract);
  assert.equal(data(await answer("kinds.apply-draft.v1", { kind: "Note", planToken: plan.planToken }), kindsApplyDraftContract).changed, true);
  assert.match(await readFile(path.join(root, "conventions/note.md"), "utf8"), /required:\n\s+- title\n\s+- topic/);
});

test("the definitions name their ids, bounds and every refusal they can give, in wire order", () => {
  assert.equal(kindsPreviewDraft.id, "kinds.preview-draft.v1");
  assert.equal(kindsPreviewDraft.writes, undefined);
  assert.deepEqual(kindsPreviewDraft.refusals, [
    "invalid_input",
    "kind_governed",
    "no_instances",
    "version_conflict",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
  assert.equal(kindsApplyDraft.id, "kinds.apply-draft.v1");
  assert.equal(kindsApplyDraft.writes, true);
  assert.deepEqual(kindsApplyDraft.refusals, [
    "invalid_input",
    "kind_governed",
    "no_instances",
    "version_conflict",
    "document_exists",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
  ]);
});

test("apply records a producer only as every write does: a person's identity as producer is refused before anything is saved", async () => {
  const store = await bundle({ a: {} });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  const refused = error(await apply(store, { kind: "Plan", planToken: plan.planToken }, { producer: "human:bo" }));
  assert.deepEqual([refused.code, refused.writeState], ["validation_failed", "not_applied"]);
  assert.equal(await store.exists("conventions/plan"), false);
  const saved = data(await apply(store, { kind: "Plan", planToken: plan.planToken }, { producer: "openai/codex" }), kindsApplyDraftContract);
  assert.equal(saved.changed, true);
});

test("apply stores the door's producer as generated.by and the actor as the updater, on every edition that records one", async () => {
  const at = "2026-12-02T12:00:00.000Z";
  const stored = async (edition: string, ports: Record<string, unknown>) => {
    const store = new MemoryBackend();
    await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
    await store.write("plans/a", { id: "plans/a", frontmatter: { type: "Plan", title: "a" }, body: "# Summary\n\nbody\n" });
    const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
    data(await apply(store, { kind: "Plan", planToken: plan.planToken }, { actor: "human:pat", ...ports }), kindsApplyDraftContract);
    return (await store.read("conventions/plan")).doc.frontmatter;
  };
  for (const edition of ["0.2", "0.3"]) {
    const produced = await stored(edition, { producer: "claude-ai/0.1.0" });
    assert.deepEqual([produced.generated, produced.superbee_updated_by], [{ by: "claude-ai/0.1.0", at }, "human:pat"], edition);
    // Without a producer the actor is the content producer, as a plain create records it.
    const plain = await stored(edition, {});
    assert.deepEqual([plain.generated, plain.superbee_updated_by], [{ by: "human:pat", at }, "human:pat"], edition);
  }
  // OKF v0.1 has no generated block: the producer changes nothing.
  const legacy = await stored("0.1", { producer: "claude-ai/0.1.0" });
  assert.deepEqual([legacy.generated, legacy.actor], [undefined, "human:pat"]);
});
