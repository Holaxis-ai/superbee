import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { queryHeads } from "@superbee/core/engine";
import type { StorageBackend } from "@superbee/core/storage";
import {
  answerSchema,
  kindsChangeField,
  kindsChangeFieldContract,
  runOperation,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-12-01T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const TASK = {
  type: "Convention",
  title: "Task",
  governs: "Task",
  fields: {
    required: ["stage"],
    optional: ["owner"],
    values: { stage: ["open", "done"] },
    terminal: { stage: ["done"] },
  },
};

async function bundle(edition = "0.2", tasks: Record<string, Record<string, unknown>> = {}) {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  const version = await store.write("conventions/task", { id: "conventions/task", frontmatter: TASK, body: "Tasks.\n" });
  await store.write("conventions/view", {
    id: "conventions/view",
    frontmatter: { type: "Convention", title: "View", governs: "View" },
    body: "",
  });
  for (const [id, fields] of Object.entries(tasks))
    await store.write(`tasks/${id}`, { id: `tasks/${id}`, frontmatter: { type: "Task", title: id, ...fields }, body: "" });
  return { store, version };
}

const run = (store: StorageBackend, input: unknown, ports: Record<string, unknown> = {}, extra: Partial<OperationContext> = {}) =>
  runOperation(kindsChangeField, input, { store, actor: "human:ada", ...ports }, context(extra));
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  assert.ok(answerSchema(kindsChangeFieldContract).safeParse(answer).success, JSON.stringify(answer));
  return (answer as { data: any }).data;
};
const refused = (code: string, details: Record<string, unknown> = {}, writeState = "not_applied") => ({
  ok: false,
  operationId: "kinds.change-field.v1",
  error: {
    code,
    message: (kindsChangeFieldContract.messages as Record<string, string>)[code],
    retryable: false,
    writeState,
    ...details,
  },
});
const issue = (at: string, message: string) => refused("invalid_input", { inputIssues: [{ path: at, message }] });
const fields = async (store: StorageBackend) => (await store.read("conventions/task")).doc.frontmatter.fields as Record<string, unknown>;

test("add declares an optional field, keeps every other key and the body, and again changes nothing", async () => {
  const { store, version } = await bundle("0.2", { a: { stage: "open" } });
  const added = data(await run(store, { kind: "Task", field: "due", action: "add", type: "date", expectedVersion: version }));
  assert.deepEqual(
    { ...added, version: undefined },
    { documentId: "conventions/task", version: undefined, changed: true, kind: "Task", field: "due", instancesChecked: 1 },
  );
  const stored = await store.read("conventions/task");
  assert.equal(stored.version, added.version);
  assert.deepEqual(stored.doc.frontmatter.fields, { ...TASK.fields, optional: ["owner", "due"], types: { due: "date" } });
  assert.equal(stored.doc.body, "Tasks.\n");
  const again = data(await run(store, { kind: "Task", field: "due", action: "add", type: "date" }));
  assert.equal(again.changed, false);
  assert.equal(again.version, added.version);
});

test("an optional field without values or type narrows nothing, so no document is read", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open" } });
  const counted = new Proxy(store, {
    get(target, property) {
      if (property === "queryHeads")
        return async (filter: { type?: string }, options: unknown) => {
          if (filter?.type === "Task") throw new Error("no document read is needed");
          return target.queryHeads!(filter, options as never);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  assert.equal(data(await run(counted, { kind: "Task", field: "notes", action: "add" })).instancesChecked, 0);
  assert.deepEqual((await fields(store)).optional, ["owner", "notes"]);
});

test("a required field the documents lack is definition_incompatible, naming them; nothing is saved", async () => {
  const { store, version } = await bundle("0.2", { a: { stage: "open" }, b: { stage: "open", owner: "ada" } });
  assert.deepEqual(
    await run(store, { kind: "Task", field: "owner", action: "add", required: true }),
    refused("definition_incompatible", {
      definitionDetails: {
        version: 1,
        findings: [
          {
            rule: "instance_invalid",
            detail: "KIND_FIELD_MISSING",
            field: "owner",
            conventionId: "conventions/task",
            type: "Task",
            instances: { count: 1, ids: ["tasks/a"] },
          },
        ],
        truncated: false,
      },
    }),
  );
  assert.equal((await store.read("conventions/task")).version, version);
  // Once every document carries it, the same change is saved and checked against both.
  await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "a", stage: "open", owner: "bo" }, body: "" });
  const saved = data(await run(store, { kind: "Task", field: "owner", action: "add", required: true }));
  assert.equal(saved.instancesChecked, 2);
  assert.deepEqual((await fields(store)).required, ["stage", "owner"]);
  assert.equal(Object.hasOwn(await fields(store), "optional"), false);
});

test("only findings the change introduces count: a document out of step on another field does not block it", async () => {
  // tasks/debt already lacks the required stage; every task carries owner.
  const { store } = await bundle("0.2", { a: { stage: "open", owner: "ada" }, debt: { owner: "bo" }, c: { stage: "done", owner: "cy" } });
  data(await run(store, { kind: "Task", field: "effort", action: "add" }));
  data(await run(store, { kind: "Task", field: "size", action: "add", values: ["s", "m"] }));
  data(await run(store, { kind: "Task", field: "points", action: "add", type: "integer" }));
  assert.equal(data(await run(store, { kind: "Task", field: "owner", action: "add", required: true })).instancesChecked, 3);
  assert.deepEqual((await fields(store)).required, ["stage", "owner"]);
  // A required field a document lacks is still refused, naming only what the change introduces.
  await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "a", stage: "open", owner: "ada", effort: "x" }, body: "" });
  const answer = (await run(store, { kind: "Task", field: "effort", action: "add", required: true })) as { error: any };
  assert.equal(answer.error.code, "definition_incompatible");
  assert.deepEqual(
    answer.error.definitionDetails.findings.map((finding: any) => [finding.detail, finding.field, finding.instances.ids]),
    [["KIND_FIELD_MISSING", "effort", ["tasks/c", "tasks/debt"]]],
  );
});

test("a second bad value on a field already flagged is introduced by the change; the same bad value alone is not", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open" } });
  data(await run(store, { kind: "Task", field: "labels", action: "add", type: "string-list", values: ["x", "y", "z"] }));
  // Out of step already: bad is not among the values.
  await store.write("tasks/b", { id: "tasks/b", frontmatter: { type: "Task", title: "b", stage: "open", labels: ["bad", "y"] }, body: "" });
  // Narrowing to y, z: [bad, y] gains nothing new and is accepted.
  data(await run(store, { kind: "Task", field: "labels", action: "add", type: "string-list", values: ["y", "z"] }));
  // [bad, x] gains x as a second bad value: refused, naming it.
  data(await run(store, { kind: "Task", field: "labels", action: "add", type: "string-list", values: ["x", "y", "z"] }));
  await store.write("tasks/b", { id: "tasks/b", frontmatter: { type: "Task", title: "b", stage: "open", labels: ["bad", "x"] }, body: "" });
  const answer = (await run(store, { kind: "Task", field: "labels", action: "add", type: "string-list", values: ["y", "z"] })) as { error: any };
  assert.equal(answer.error?.code, "definition_incompatible", JSON.stringify(answer));
  assert.deepEqual(
    answer.error.definitionDetails.findings.map((finding: any) => [finding.detail, finding.field, finding.instances.ids]),
    [["KIND_FIELD_VALUE", "labels", ["tasks/b"]]],
  );
});

test("the check after the save names only what the change introduced", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open", priority: "hi" }, debt: { priority: "lo" } });
  // A document saved between the check and the save: out of step on stage (already a finding) and
  // on the newly required field.
  const raced = racing(store, (target) =>
    target.write("tasks/z", { id: "tasks/z", frontmatter: { type: "Task", title: "z", owner: "cy" }, body: "" }).then(() => {}),
  );
  const saved = data(await run(raced, { kind: "Task", field: "priority", action: "add", required: true }));
  assert.equal(saved.changed, true);
  assert.deepEqual(
    saved.warnings[0].definitionDetails.findings.map((finding: any) => [finding.detail, finding.field, finding.instances.ids]),
    [["KIND_FIELD_MISSING", "priority", ["tasks/z"]]],
  );
});

test("values that a document's value is not among are restriction_violated", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open", owner: "ada" } });
  const answer = (await run(store, { kind: "Task", field: "owner", action: "add", values: ["bo"] })) as { error: any };
  assert.equal(answer.error.code, "definition_incompatible");
  assert.deepEqual(answer.error.definitionDetails.findings.map((finding: { rule: string }) => finding.rule), ["restriction_violated"]);
  assert.equal(data(await run(store, { kind: "Task", field: "owner", action: "add", values: ["ada", "bo"] })).instancesChecked, 1);
});

test("remove takes the field out with its values, and never reads documents", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open" } });
  const removed = data(await run(store, { kind: "Task", field: "stage", action: "remove" }));
  assert.deepEqual({ changed: removed.changed, instancesChecked: removed.instancesChecked }, { changed: true, instancesChecked: 0 });
  // Only the keys the change owns; terminal passes through as written.
  assert.deepEqual(await fields(store), { optional: ["owner"], terminal: { stage: ["done"] } });
  assert.equal(data(await run(store, { kind: "Task", field: "stage", action: "remove" })).changed, false);
});

test("progress_status is stored where the edition keeps it", async () => {
  const { store } = await bundle("0.2");
  assert.equal(data(await run(store, { kind: "Task", field: "progress_status", action: "add" })).field, "superbee_progress_status");
  const legacy = await bundle("0.1");
  assert.equal(data(await run(legacy.store, { kind: "Task", field: "progress_status", action: "add" })).field, "status");
});

test("input rules, an unknown Kind and a reserved name are invalid_input before anything is saved", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(
    await run(store, { kind: "Task", field: "owner", action: "remove", required: true }),
    issue("(input)", "required, values and type go with add, not remove."),
  );
  assert.deepEqual(await run(store, { kind: "Task", field: "type", action: "add" }), issue("field", "This name is reserved and cannot be a Kind field."));
  assert.deepEqual(
    await run(store, { kind: "Task", field: "links", action: "add", type: "https-url-list", values: ["a"] }),
    issue("values", "An https-url-list field takes no values."),
  );
  assert.deepEqual(await run(store, { kind: "Task", field: "x", action: "add", values: [" "] }), issue("values", "Each value needs a non-space character."));
  assert.deepEqual(await run(store, { kind: " Task", field: "x", action: "add" }), issue("kind", "Send the type the Kind governs, exactly as the model lists it."));
  assert.deepEqual(
    await run(store, { kind: "Story", field: "x", action: "add" }),
    issue("kind", "No Kind governs this type. inspect_bundle_model lists the Kinds this bundle declares."),
  );
  assert.equal((await store.read("conventions/task")).version, version);
});

test("a stale version is version_conflict; the model's own Kinds and OKF 0.3 are definition_incompatible", async () => {
  const { store, version } = await bundle();
  data(await run(store, { kind: "Task", field: "a", action: "add" }));
  const current = (await store.read("conventions/task")).version;
  assert.deepEqual(
    await run(store, { kind: "Task", field: "b", action: "add", expectedVersion: version }),
    refused("version_conflict", { currentVersion: current }),
  );
  const view = (await run(store, { kind: "View", field: "x", action: "add" })) as { error: any };
  assert.equal(view.error.code, "definition_incompatible");
  assert.deepEqual(view.error.definitionDetails.findings, [
    { rule: "definition_invalid", conventionId: "conventions/view", type: "View", field: "governs" },
  ]);
  const okf03 = await bundle("0.3");
  const answer = (await run(okf03.store, { kind: "Task", field: "x", action: "add" })) as { error: any };
  assert.equal(answer.error.code, "definition_incompatible");
  assert.equal((await okf03.store.read("conventions/task")).version, okf03.version);
});

test("a door may change Kinds on other editions and the model's own Kinds", async () => {
  const okf03 = await bundle("0.3", { a: { stage: "open" } });
  const changed = data(await run(okf03.store, { kind: "Task", field: "note", action: "add" }, { editions: ["0.1", "0.2", "0.3"] }));
  assert.equal(changed.changed, true);
  assert.deepEqual(((await okf03.store.read("conventions/task")).doc.frontmatter.fields as { optional: string[] }).optional, ["owner", "note"]);
  const { store } = await bundle();
  data(await run(store, { kind: "View", field: "x", action: "add" }, { allowReservedKinds: true }));
  assert.deepEqual(((await store.read("conventions/view")).doc.frontmatter.fields as { optional: string[] }).optional, ["x"]);
});

test("more documents than the check reads is instance_bound; a door's read bound says the same", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open" } });
  class ReadLimit extends Error {}
  const limited = new Proxy(store, {
    get(target, property) {
      if (property === "queryHeads") return async () => { throw new ReadLimit("too many"); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const answer = (await run(limited, { kind: "Task", field: "owner", action: "add", required: true }, {
    readLimitExceeded: (error: unknown) => error instanceof ReadLimit,
  })) as { error: any };
  assert.equal(answer.error.code, "definition_incompatible");
  assert.equal(answer.error.definitionDetails.findings[0].rule, "instance_bound");
});

/** `store` whose first read of the Task heads runs `during` after it, before the save. */
function racing(store: StorageBackend, during: (target: StorageBackend) => Promise<void>) {
  let calls = 0;
  return new Proxy(store, {
    get(target, property) {
      if (property === "queryHeads")
        return async (filter: { type?: string }, options: unknown) => {
          const heads = await queryHeads(target, filter as never, options as never);
          if (filter?.type === "Task" && calls++ === 0) await during(target);
          return heads;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
}

test("a document written between the check and the save is checked again: saved, with a warning naming it", async () => {
  const { store } = await bundle("0.2", { a: { stage: "open", owner: "ada" } });
  const raced = racing(store, (target) =>
    target.write("tasks/z", { id: "tasks/z", frontmatter: { type: "Task", title: "z", stage: "open" }, body: "" }).then(() => {}),
  );
  const saved = data(await run(raced, { kind: "Task", field: "owner", action: "add", required: true }));
  assert.equal(saved.changed, true);
  assert.equal(saved.instancesChecked, 1);
  assert.deepEqual((await fields(store)).required, ["stage", "owner"]);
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
            conventionId: "conventions/task",
            type: "Task",
            instances: { count: 1, ids: ["tasks/z"] },
          },
        ],
        truncated: false,
      },
    },
  ]);
  // Nothing written meanwhile: no warning.
  const calm = await bundle("0.2", { a: { stage: "open", owner: "ada" } });
  assert.equal(Object.hasOwn(data(await run(calm.store, { kind: "Task", field: "owner", action: "add", required: true })), "warnings"), false);
});

test("when the check after the save cannot complete, the change is still saved and says it was not checked again", async () => {
  class ReadLimit extends Error {}
  const readLimitExceeded = (error: unknown) => error instanceof ReadLimit;
  // The door's read bound on the second read.
  const first = await bundle("0.2", { a: { stage: "open", owner: "ada" } });
  let reads = 0;
  const limited = new Proxy(first.store, {
    get(target, property) {
      if (property === "queryHeads")
        return async (filter: { type?: string }, options: unknown) => {
          if (filter?.type === "Task" && reads++ > 0) throw new ReadLimit("too many");
          return queryHeads(target, filter as never, options as never);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const bounded = data(await run(limited, { kind: "Task", field: "owner", action: "add", required: true }, { readLimitExceeded }));
  assert.deepEqual((await fields(first.store)).required, ["stage", "owner"]);
  assert.deepEqual(bounded.warnings, [
    {
      code: "instances_not_rechecked",
      severity: "warning",
      definitionDetails: {
        version: 1,
        findings: [{ rule: "instance_bound", detail: "the documents this check must read exceed its read limits" }],
        truncated: false,
      },
    },
  ]);
  // More documents than the check reads, written meanwhile.
  const second = await bundle("0.2", { a: { stage: "open", owner: "ada" } });
  const crowded = racing(second.store, async (target) => {
    for (let n = 0; n < 5_000; n++)
      await target.write(`tasks/n${n}`, { id: `tasks/n${n}`, frontmatter: { type: "Task", title: "n", stage: "open", owner: "ada" }, body: "" });
  });
  const over = data(await run(crowded, { kind: "Task", field: "owner", action: "add", required: true }));
  assert.deepEqual((await fields(second.store)).required, ["stage", "owner"]);
  assert.equal(over.warnings[0].code, "instances_not_rechecked");
  assert.equal(over.warnings[0].definitionDetails.findings[0].rule, "instance_bound");
});

test("onSaved gets Core's result for the definition", async () => {
  const { store } = await bundle();
  let saved: any;
  data(await run(store, { kind: "Task", field: "notes", action: "add" }, { onSaved: (value: unknown) => void (saved = value) }));
  assert.deepEqual(saved.doc.frontmatter.fields.optional, ["owner", "notes"]);
  assert.equal(saved.edition, "0.2");
});

test("the local adapter changes a Kind in a plain folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "operations-kinds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "conventions"), { recursive: true });
  await writeFile(path.join(root, "index.md"), '---\nokf_version: "0.2"\n---\n');
  await writeFile(path.join(root, "conventions/note.md"), "---\ntype: Convention\ntitle: Note\ngoverns: Note\n---\nNotes.\n");
  const operation = localOperations.find((op) => op.contract.id === "kinds.change-field.v1")!;
  const answer = await operation.answer(
    { kind: "Note", field: "topic", action: "add", values: ["a", "b"] },
    localPorts(new FilesystemBackend(root), { actor: "human:ada" }),
    context(),
  );
  assert.equal(data(answer).changed, true);
  assert.match(await readFile(path.join(root, "conventions/note.md"), "utf8"), /optional:\n\s+- topic/);
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(kindsChangeField.id, "kinds.change-field.v1");
  assert.equal(kindsChangeField.writes, true);
  assert.deepEqual(kindsChangeField.refusals, [
    "invalid_input",
    "document_not_found",
    "version_conflict",
    "definition_incompatible",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
  ]);
});
