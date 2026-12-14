import test from "node:test";
import assert from "node:assert/strict";
import Ajv from "ajv";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import {
  answerSchema,
  documentsUpdate,
  documentsUpdateContract,
  jsonSchema,
  runOperation,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const NOW = "2026-11-30T12:00:00.000Z";
const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const TASK = {
  type: "Convention",
  title: "Task",
  governs: "Task",
  fields: { required: ["stage"], optional: ["owner"], values: { stage: ["open", "done"] } },
};
const BODY = "Depends on [A](/tasks/a.md).\n\nFirst step.\n";

async function bundle(): Promise<{ store: MemoryBackend; version: string }> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  await store.write("conventions/task", { id: "conventions/task", frontmatter: TASK, body: "" });
  await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "A", stage: "open" }, body: "" });
  const version = await store.write("tasks/b", {
    id: "tasks/b",
    frontmatter: { type: "Task", title: "B", stage: "open", tags: ["home"] },
    body: BODY,
  });
  return { store, version };
}

const run = (store: StorageBackend, input: unknown, extra: Partial<OperationContext> = {}) =>
  runOperation(documentsUpdate, input, { store, actor: "human:ada" }, context(extra));
const refused = (code: string, details: Record<string, unknown> = {}, writeState = "not_applied") => ({
  ok: false,
  operationId: "documents.update.v1",
  error: {
    code,
    message: (documentsUpdateContract.messages as Record<string, string>)[code],
    retryable: false,
    writeState,
    ...details,
  },
});
const issue = (path: string, message: string) => refused("invalid_input", { inputIssues: [{ path, message }] });

test("an update sets fields at the read version and answers its receipt", async () => {
  const { store, version } = await bundle();
  const answer = await run(store, { documentId: "tasks/b", expectedVersion: version, setFields: { stage: "done", owner: "ada" } });
  const stored = await store.read("tasks/b");
  assert.deepEqual(answer, {
    ok: true,
    operationId: "documents.update.v1",
    data: { documentId: "tasks/b", version: stored.version, changed: true, links: { count: 1, targets: ["tasks/a"], truncated: false } },
  });
  assert.equal(stored.doc.frontmatter.stage, "done");
  assert.equal(stored.doc.frontmatter.owner, "ada");
  assert.equal(stored.doc.frontmatter.superbee_updated_by, "human:ada");
  assert.equal(stored.doc.body, BODY);
  assert.equal(answerSchema(documentsUpdate).safeParse(answer).success, true);
});

test("an update removes fields, edits one passage, or replaces the body, keeping every link", async () => {
  const { store, version } = await bundle();
  const removed = await run(store, { documentId: "tasks/b", expectedVersion: version, setFields: { owner: "ada" }, removeFields: ["title"] });
  assert.equal(removed.ok, true);
  let current = await store.read("tasks/b");
  assert.equal(Object.hasOwn(current.doc.frontmatter, "title"), false);

  const edited = await run(store, {
    documentId: "tasks/b",
    expectedVersion: current.version,
    bodyEdit: { oldText: "First step.", newText: "First step, then the second." },
  });
  assert.equal(edited.ok, true);
  current = await store.read("tasks/b");
  assert.equal(current.doc.body, "Depends on [A](/tasks/a.md).\n\nFirst step, then the second.\n");

  const body = `${current.doc.body}\nA new closing line.\n`;
  assert.equal((await run(store, { documentId: "tasks/b", expectedVersion: current.version, body })).ok, true);
  assert.match((await store.read("tasks/b")).doc.body, /A new closing line\./);
});

test("a field action changes tags alone and reports its scope", async () => {
  const { store, version } = await bundle();
  const answer = await run(store, { documentId: "tasks/b", expectedVersion: version, fieldAction: { action: "add", field: "tags", value: "garden" } });
  assert.equal(answer.ok, true);
  assert.deepEqual((answer as { data: { scope: unknown } }).data.scope, {
    field: "tags",
    action: "add",
    outcome: "added",
    truncated: false,
  });
  assert.deepEqual((await store.read("tasks/b")).doc.frontmatter.tags, ["home", "garden"]);
});

test("replace-all advertises the entry shapes the operation accepts for tags, sources and Kind lists", async () => {
  const { store } = await bundle();
  const types = { labels: "string-list", sources_extra: "https-url-list" };
  const labelled = { ...TASK, fields: { ...TASK.fields, optional: ["owner", ...Object.keys(types)], types } };
  await store.write("conventions/task", { id: "conventions/task", frontmatter: labelled, body: "" });
  const schema = jsonSchema(documentsUpdateContract.input);
  assert.doesNotMatch(JSON.stringify(schema), /"pattern":"[^"]*\(\?[=!<]/, "RE2 clients cannot compile lookaround");
  const advertised = new Ajv().compile(schema);
  for (const field of ["tag", "tags_extra", "source", "sources_extra", "sourced", "stage"]) {
    assert.ok(advertised({ documentId: "tasks/b", fieldAction: { action: "replace-all", field, value: ["x"] } }), field);
  }
  for (const [change, expected] of [
    [{ field: "tags", value: ["x"] }, "ok"],
    [{ field: "sources", value: [{ resource: "https://example.com", title: "Example" }] }, "ok"],
    [{ field: "labels", value: ["b", "c"] }, "ok"],
    [{ field: "sources_extra", value: ["https://example.com"] }, "ok"],
    [{ field: "labels", value: [] }, "ok"],
    [{ field: "tags", value: [5] }, "invalid_input"],
    [{ field: "sources", value: [5] }, "invalid_input"],
    [{ field: "sources", value: ["text"] }, "invalid_input"],
    [{ field: "sources", value: [{}] }, "invalid_input"],
    [{ field: "labels", value: "b" }, "invalid_input"],
    [{ field: "labels", value: ["b"], extra: 1 }, "invalid_input"],
    [{ field: "labels", value: ["a", 5] }, "field_action_refused"],
  ] as const) {
    const before = await store.read("tasks/b");
    const input = { documentId: "tasks/b", expectedVersion: before.version, fieldAction: { action: "replace-all", ...change } };
    assert.equal(advertised(input), expected === "ok", JSON.stringify(change));
    const answer = await run(store, input);
    assert.equal(answer.ok ? "ok" : answer.error.code, expected, JSON.stringify(change));
    if (!answer.ok && (change.field === "tags" || change.field === "sources"))
      assert.match(answer.error.inputIssues[0].message, /strings for tags.*objects.*sources/i);
    const after = await store.read("tasks/b");
    if (answer.ok) assert.deepEqual(after.doc.frontmatter[change.field], change.value);
    else assert.equal(after.version, before.version);
  }
});

test("a stale version is version_conflict with the current one, and nothing changes", async () => {
  const { store, version } = await bundle();
  await run(store, { documentId: "tasks/b", expectedVersion: version, setFields: { owner: "ada" } });
  const before = await store.read("tasks/b");
  const answer = await run(store, { documentId: "tasks/b", expectedVersion: version, setFields: { owner: "bob" } });
  assert.deepEqual(answer, refused("version_conflict", { currentVersion: before.version }));
  assert.deepEqual(await store.read("tasks/b"), before);
});

test("an update never creates: a missing document is document_not_found", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(await run(store, { documentId: "tasks/none", expectedVersion: version, setFields: { owner: "ada" } }), refused("document_not_found"));
  assert.deepEqual(await store.list("tasks/"), ["tasks/a", "tasks/b"]);
});

test("a passage that is absent or occurs twice is body_edit_mismatch", async () => {
  const { store, version } = await bundle();
  for (const oldText of ["Not in the body", "st"])
    assert.deepEqual(
      await run(store, { documentId: "tasks/b", expectedVersion: version, bodyEdit: { oldText, newText: "x" } }),
      refused("body_edit_mismatch"),
    );
  assert.equal((await store.read("tasks/b")).version, version);
});

test("a body that drops a link or is a truncated preview is refused with a body finding", async () => {
  const { store, version } = await bundle();
  const finding = (code: string, message: string) =>
    refused("validation_failed", { diagnostics: { version: 2, items: [{ code, severity: "error", message }], truncated: false } });
  assert.deepEqual(
    await run(store, { documentId: "tasks/b", expectedVersion: version, body: "First step.\n" }),
    finding(
      "BODY_LINK_REMOVAL",
      "The edit removes an existing link. Keep each link\'s target (its text may change); removing a link needs the person\'s approval.",
    ),
  );
  assert.deepEqual(
    await run(store, {
      documentId: "tasks/b",
      expectedVersion: version,
      body: `${BODY}\n[superbee:body-preview-truncated] 120 more characters are NOT shown\n`,
    }),
    finding(
      "BODY_PREVIEW_TRUNCATED",
      "The body is a truncated preview or only the start of the stored body. Read the whole document first; use bodyEdit for one passage, or omit body to change fields only.",
    ),
  );
  assert.equal((await store.read("tasks/b")).version, version);
});

test("a change its Kind refuses is validation_failed with findings that never quote a value", async () => {
  const { store, version } = await bundle();
  const answer = await run(store, { documentId: "tasks/b", expectedVersion: version, setFields: { stage: "secret-value" } });
  assert.deepEqual(
    answer,
    refused("validation_failed", {
      diagnostics: {
        version: 2,
        items: [
          {
            code: "KIND_FIELD_VALUE",
            severity: "error",
            message: "This field's value is not one of the allowed values.",
            location: { kind: "field", name: "stage" },
            kindId: "conventions/task",
            allowedValues: ["open", "done"],
          },
        ],
        truncated: false,
      },
    }),
  );
  assert.doesNotMatch(JSON.stringify(answer), /secret-value/);
});

test("a field change Core refuses is field_action_refused with what to correct", async () => {
  const { store, version } = await bundle();
  const answer = await run(store, { documentId: "tasks/b", expectedVersion: version, fieldAction: { action: "set", field: "zzz", value: [1] } });
  assert.equal(answer.ok, false);
  const { error } = answer as { error: { code: string; writeState: string; fieldActionDetails: Record<string, unknown> } };
  assert.equal(error.code, "field_action_refused");
  assert.equal(error.writeState, "not_applied");
  assert.equal(error.fieldActionDetails.reason, "unsupported-set-field");
  assert.equal(error.fieldActionDetails.field, "zzz");
  assert.equal(answerSchema(documentsUpdate).safeParse(answer).success, true);
  assert.equal((await store.read("tasks/b")).version, version);
});

test("an update changes the type when the result is valid under the new Kind, and never removes it", async () => {
  const { store, version } = await bundle();
  const retype = (input: Record<string, unknown>) => runOperation(documentsUpdate, { documentId: "tasks/b", ...input }, { store }, context());
  await store.write("conventions/note", { id: "conventions/note", frontmatter: { type: "Convention", title: "Note", governs: "Note", fields: { required: [], optional: [] } }, body: "" });
  const removed = {
    ok: false,
    operationId: "documents.update.v1",
    error: {
      code: "invalid_input",
      message: "Document type cannot be removed by an update. To change it, send the new type in setFields.",
      retryable: false,
      writeState: "not_applied",
    },
  };
  assert.deepEqual(await retype({ expectedVersion: version, removeFields: ["type"] }), removed);
  // A type that is not a string is Core's to refuse, in its own words: the type is still never removed.
  for (const change of [{ setFields: { type: null } }, { fieldAction: { action: "set", field: "type", value: 7 } }]) {
    const refused = (await retype({ expectedVersion: version, ...change })) as { ok: boolean; error?: { code: string; writeState: string } };
    assert.deepEqual([refused.ok, refused.error?.code, refused.error?.writeState], [false, "field_action_refused", "not_applied"]);
  }
  // Checked strictly against the new Kind, as every write: Strict requires an owner.
  await store.write("conventions/strict", { id: "conventions/strict", frontmatter: { type: "Convention", title: "Strict", governs: "Strict", fields: { required: ["owner"], optional: [] } }, body: "" });
  const invalid = await retype({ expectedVersion: version, setFields: { type: "Strict" } });
  assert.equal((invalid as { error?: { code: string } }).error?.code, "validation_failed");
  assert.equal((await store.read("tasks/b")).version, version);
  assert.equal((await retype({ expectedVersion: version, setFields: { type: "Note" }, removeFields: ["stage"] })).ok, true);
  const note = await store.read("tasks/b");
  assert.equal(note.doc.frontmatter.type, "Note");
  const back = await retype({ expectedVersion: note.version, fieldAction: { action: "set", field: "type", value: "Strict" } });
  assert.equal((back as { error?: { code: string } }).error?.code, "validation_failed");
  await retype({ expectedVersion: note.version, setFields: { owner: "ada" } });
  const owned = await store.read("tasks/b");
  assert.equal((await retype({ expectedVersion: owned.version, fieldAction: { action: "set", field: "type", value: "Strict" } })).ok, true);
  assert.equal((await store.read("tasks/b")).doc.frontmatter.type, "Strict");
});

test("an input refusal says nothing was saved and names what to fix", async () => {
  const { store, version } = await bundle();
  const at = (change: Record<string, unknown>) => run(store, { documentId: "tasks/b", expectedVersion: version, ...change });
  const MANAGED =
    "Managed frontmatter is set by the server; remove it (timestamp, actor, generated, superbee_updated_by, verified, okf_version).";
  // The data itself.
  assert.deepEqual(await at({ setFields: { timestamp: NOW } }), issue("setFields.timestamp", MANAGED));
  assert.deepEqual(
    await at({ setFields: { tags: "x" } }),
    issue("setFields.tags", "Change tags with fieldAction (add, remove or replace-all), alone in its call."),
  );
  assert.deepEqual(
    await at({ setFields: { owner: ["ada"] } }),
    issue(
      "setFields.owner",
      "setFields takes no lists. Put links in the Markdown body. Send fieldAction replace-all with the full list for tags, sources or a Kind field typed string-list or https-url-list. Include expectedVersion. For other lists, use replace_document.",
    ),
  );
  assert.deepEqual(await at({ fieldAction: { action: "set", field: "actor", value: "x" } }), issue("fieldAction.field", MANAGED));
  assert.deepEqual(await at({ fieldAction: { action: "set", field: "owner" } }), issue("fieldAction.value", "A set action needs a value."));
  // Rules across fields.
  assert.deepEqual(
    await at({}),
    issue("(input)", "Send a change: setFields, removeFields, bodyEdit or body (not both body and bodyEdit), or fieldAction."),
  );
  assert.deepEqual(
    await at({ fieldAction: { action: "add", field: "tags", value: "x" }, body: "x", bodyEdit: { oldText: "First", newText: "x" } }),
    refused("invalid_input", {
      inputIssues: [
        { path: "(input)", message: "Send a change: setFields, removeFields, bodyEdit or body (not both body and bodyEdit), or fieldAction." },
        { path: "(input)", message: "Supply fieldAction alone, without legacy changes or body changes." },
      ],
    }),
  );
  assert.deepEqual(
    await at({ setFields: { owner: "ada" }, removeFields: ["owner"] }),
    issue(
      "(input)",
      "removeFields: at most 32 names with setFields, each once, and never type, a managed field or a field in setFields.",
    ),
  );
  // A bundle's own files, in any letter case.
  assert.deepEqual(
    await run(store, { documentId: "Index", expectedVersion: version, setFields: { owner: "ada" } }),
    issue("documentId", "This id is kept for a bundle's own files (index, log). Choose another id."),
  );
  assert.equal((await store.read("tasks/b")).version, version);
});

test("a request stopped before the save is not_applied; a write that fails once started is unknown", async () => {
  const { store, version } = await bundle();
  const input = { documentId: "tasks/b", expectedVersion: version, setFields: { owner: "ada" } };
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(store, input, { signal: aborted.signal }), refused("cancelled"));
  const failing = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "write") return async () => { throw new Error("connection reset after the request was sent"); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.deepEqual(await run(failing, input), refused("write_outcome_unknown", {}, "unknown"));
});

test("the contract: a write with two states, hosted's codes in hosted's order, and the corrective details", () => {
  const doorCodes = [
    "field_action_refused", "invalid_input", "insufficient_scope", "bundle_not_found", "backend_unavailable",
    "document_not_found", "document_exists", "version_conflict", "body_edit_mismatch", "validation_failed",
    "result_too_large", "cancelled", "deadline_exceeded", "concurrent_change", "write_outcome_unknown",
    "internal_error", "candidate_unavailable", "candidate_recovery_unavailable", "document_id_not_canonical",
    "document_id_collision", "definition_incompatible",
  ] as const;
  assert.doesNotThrow(() => answerSchema(documentsUpdate, { refusals: doorCodes }));
  assert.deepEqual(
    doorCodes.filter((code) => (documentsUpdateContract.refusals as readonly string[]).includes(code)),
    documentsUpdateContract.refusals,
  );
  assert.deepEqual(documentsUpdateContract.writeStates, ["not_applied", "unknown"]);
  const schema = jsonSchema(answerSchema(documentsUpdate)) as { anyOf: { properties: { error?: { properties: Record<string, unknown> } } }[] };
  assert.deepEqual(Object.keys(schema.anyOf[1]!.properties.error!.properties), [
    "code", "message", "retryable", "writeState", "currentVersion", "diagnostics", "inputIssues", "fieldActionDetails",
  ]);
});

test("the advertised input: the expected version and each kind of change optional", () => {
  const schema = jsonSchema(documentsUpdateContract.input) as { properties: Record<string, Record<string, unknown>>; required: string[] };
  assert.deepEqual(Object.keys(schema.properties), ["documentId", "expectedVersion", "fieldAction", "setFields", "removeFields", "bodyEdit", "body"]);
  assert.deepEqual(schema.required, ["documentId"]);
  assert.equal(schema.properties.fieldAction!.description, "One explicit core field action. Do not mix with setFields, removeFields, body or bodyEdit.");
  assert.deepEqual(schema.properties.removeFields, { type: "array", maxItems: 32, items: { type: "string" } });
  assert.deepEqual(schema.properties.bodyEdit, {
    type: "object",
    properties: { oldText: { type: "string", minLength: 1 }, newText: { type: "string" } },
    required: ["oldText", "newText"],
    additionalProperties: false,
  });
});

test("the local ports run the update, attributed to their actor", async () => {
  const { store, version } = await bundle();
  const local = localOperations.find(({ contract }) => contract.id === "documents.update.v1")!;
  const answer = await local.answer(
    { documentId: "tasks/b", expectedVersion: version, setFields: { owner: "ada" } },
    localPorts(store, { actor: "process:local-door" }),
    context(),
  );
  assert.equal(answer.ok, true);
  assert.equal((await store.read("tasks/b")).doc.frontmatter.superbee_updated_by, "process:local-door");
});

test("on an OKF 0.3 bundle, a dropped link is refused and the finding says so; a link's text may change", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.3"\n---\n');
  const version = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note", title: "One" }, body: "See [Two](/notes/two.md).\n" });
  const finding = {
    code: "BODY_LINK_REMOVAL",
    severity: "error",
    message: "The edit removes an existing link. Keep each link\'s target (its text may change); removing a link needs the person\'s approval.",
  };
  assert.deepEqual(
    await run(store, { documentId: "notes/one", expectedVersion: version, body: "No link.\n" }),
    refused("validation_failed", { diagnostics: { version: 2, items: [finding], truncated: false } }),
  );
  const relabeled = await run(store, { documentId: "notes/one", expectedVersion: version, body: "See [Another label](/notes/two.md).\n" });
  assert.equal(relabeled.ok, true);
});
