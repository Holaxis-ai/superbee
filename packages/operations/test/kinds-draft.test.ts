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
  kindsDismiss,
  kindsDismissContract,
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
const dismiss = (store: StorageBackend, input: unknown) => runOperation(kindsDismiss, input, { store, actor: "human:ada" }, context());

const data = (answer: unknown, contract: Parameters<typeof answerSchema>[0]) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  assert.ok(answerSchema(contract).safeParse(answer).success, JSON.stringify(answer));
  return (answer as { data: any }).data;
};
const error = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, false, JSON.stringify(answer));
  return (answer as { error: any }).error;
};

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
  const declined = data(await dismiss(store, { kind: "Plan", reason: "plans stay freeform" }), kindsDismissContract);
  const { doc, version } = await store.read("conventions/plan");
  assert.equal(version, declined.version);
  await store.write("conventions/plan", { ...doc, body: `${doc.body}\nSee [why](../docs/why.md).\n` }, { expectedVersion: version });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  assert.equal(plan.redraft, true);
  assert.deepEqual(plan.replacesProse.map((row: { field: string }) => row.field), ["description", "body"]);
  const saved = data(await apply(store, { kind: "Plan", planToken: plan.planToken }), kindsApplyDraftContract);
  assert.deepEqual(saved.droppedLinks, { count: 1, targets: ["docs/why"], truncated: false });
  assert.doesNotMatch((await store.read("conventions/plan")).doc.body, /declined/);
});

test("an id another document holds is document_exists and is never overwritten", async () => {
  const store = await bundle({ a: {} });
  const plan = data(await preview(store, { kind: "Plan" }), kindsPreviewDraftContract);
  await store.write("conventions/plan", { id: "conventions/plan", frontmatter: { type: "Convention", title: "Other", governs: "Other" }, body: "other\n" });
  const refused = error(await apply(store, { kind: "Plan", planToken: plan.planToken }));
  assert.deepEqual([refused.code, refused.writeState], ["document_exists", "not_applied"]);
  assert.equal((await store.read("conventions/plan")).doc.body, "other\n");
});

test("dismiss records a declaration-free decline with the bundle's text, once; a governed type or a taken id is refused", async () => {
  const store = await bundle({ a: {} });
  const declined = data(await dismiss(store, { kind: "Plan", reason: "plans stay freeform" }), kindsDismissContract);
  assert.deepEqual({ ...declined, version: undefined }, { kind: "Plan", documentId: "conventions/plan", version: undefined, changed: true });
  const { doc } = await store.read("conventions/plan");
  assert.deepEqual(
    { ...doc.frontmatter, superbee_updated_by: undefined },
    { type: "Convention", title: "Plan", governs: "Plan", description: "Declined: 'Plan' is deliberately unconstrained.", superbee_updated_by: undefined },
  );
  assert.match(doc.body, /^The human declined a Kind for 'Plan': plans stay freeform\./);
  assert.match(doc.body, /Reopen by drafting a Kind for 'Plan'/);
  const again = data(await dismiss(store, { kind: "Plan" }), kindsDismissContract);
  assert.deepEqual(again, { ...declined, changed: false });

  const builtin = data(await dismiss(store, { kind: "Task" }), kindsDismissContract);
  assert.ok(builtin.catalog?.recipe);

  await store.write("conventions/owned", { id: "conventions/owned", frontmatter: { type: "Convention", title: "Owned", governs: "Owned", fields: { required: ["title"] } }, body: "" });
  const governed = error(await dismiss(store, { kind: "Owned" }));
  assert.deepEqual([governed.code, governed.writeState], ["kind_governed", "not_applied"]);
  const taken = error(await dismiss(store, { kind: "Owned!" }));
  assert.deepEqual([taken.code, taken.writeState], ["document_exists", "not_applied"]);
  assert.equal(error(await dismiss(store, { kind: " Plan" })).code, "invalid_input");
});

test("the local adapter drafts and declines Kinds in a plain folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "operations-kind-draft-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "notes"), { recursive: true });
  await writeFile(path.join(root, "index.md"), '---\nokf_version: "0.2"\n---\n');
  await writeFile(path.join(root, "notes/a.md"), "---\ntype: Note\ntitle: A\ntopic: bees\n---\nA.\n");
  await writeFile(path.join(root, "notes/b.md"), "---\ntype: Idea\ntitle: B\n---\nB.\n");
  const ports = localPorts(new FilesystemBackend(root), { actor: "human:ada" });
  const answer = (id: string, input: unknown) => localOperations.find((op) => op.contract.id === id)!.answer(input, ports, context());
  const plan = data(await answer("kinds.preview-draft.v1", { kind: "Note" }), kindsPreviewDraftContract);
  assert.equal(data(await answer("kinds.apply-draft.v1", { kind: "Note", planToken: plan.planToken }), kindsApplyDraftContract).changed, true);
  assert.match(await readFile(path.join(root, "conventions/note.md"), "utf8"), /required:\n\s+- title\n\s+- topic/);
  assert.equal(data(await answer("kinds.dismiss.v1", { kind: "Idea" }), kindsDismissContract).changed, true);
  assert.match(await readFile(path.join(root, "conventions/idea.md"), "utf8"), /governs: Idea/);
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
  assert.equal(kindsDismiss.id, "kinds.dismiss.v1");
  assert.equal(kindsDismiss.writes, true);
  assert.deepEqual(kindsDismiss.refusals, [
    "invalid_input",
    "kind_governed",
    "document_exists",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
  ]);
});
