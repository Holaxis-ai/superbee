import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import {
  DOCUMENT_WRITE_OUTPUT_BYTES,
  OperationRefusal,
  answerSchema,
  canonicalJsonByteLength,
  documentsCreate,
  documentsCreateContract,
  jsonSchema,
  runOperation,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";
import { watchedStore } from "../dist/document-writes.js";

const NOW = "2026-11-30T12:00:00.000Z";
const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const ROOT = '---\nokf_version: "0.2"\ntitle: Example\n---\n# Example\n';
const TASK = {
  type: "Convention",
  title: "Task",
  governs: "Task",
  fields: {
    required: ["stage"],
    optional: ["owner"],
    values: { stage: ["open", "done"] },
    value_descriptions: { stage: { open: "Not started or in progress", done: "Finished" } },
  },
};

async function bundle(): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", ROOT);
  await store.write("conventions/task", { id: "conventions/task", frontmatter: TASK, body: "" });
  await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "A", stage: "open" }, body: "" });
  return store;
}

const create = (input: Record<string, unknown>) => ({ documentId: "tasks/b", expectAbsent: true, ...input });
const run = (store: StorageBackend, input: unknown, extra: Partial<OperationContext> = {}, actor = "human:ada") =>
  runOperation(documentsCreate, input, { store, actor }, context(extra));
const refused = (code: string, details: Record<string, unknown> = {}, writeState = "not_applied") => ({
  ok: false,
  operationId: "documents.create.v1",
  error: {
    code,
    message: (documentsCreateContract.messages as Record<string, string>)[code],
    retryable: false,
    writeState,
    ...details,
  },
});

test("a create saves the document, attributed and stamped by Core, and answers its receipt", async () => {
  const store = await bundle();
  const body = "Depends on [A](/tasks/a.md) and [nobody yet](/people/none.md).\n";
  const answer = await run(store, create({ frontmatter: { type: "Task", title: "B", stage: "open" }, body }));
  const { doc, version } = await store.read("tasks/b");
  assert.deepEqual(answer, {
    ok: true,
    operationId: "documents.create.v1",
    data: {
      documentId: "tasks/b",
      version,
      changed: true,
      guidance: [{ field: "stage", value: "open", description: "Not started or in progress" }],
      links: { count: 2, targets: ["tasks/a", "people/none"], truncated: false },
    },
  });
  assert.equal(doc.body, body);
  assert.equal(doc.frontmatter.superbee_updated_by, "human:ada");
  assert.deepEqual(doc.frontmatter.generated, { by: "human:ada", at: NOW });
  assert.equal(answerSchema(documentsCreate).safeParse(answer).success, true);
});

test("a create never overwrites: an existing id is document_exists with its version, and nothing changes", async () => {
  const store = await bundle();
  const before = await store.read("tasks/a");
  const answer = await run(store, create({ documentId: "tasks/a", frontmatter: { type: "Task", stage: "done" }, body: "" }));
  assert.deepEqual(answer, refused("document_exists", { currentVersion: before.version }));
  assert.deepEqual(await store.read("tasks/a"), before);
});

test("a candidate its Kind refuses is validation_failed with findings that never quote a value", async () => {
  const store = await bundle();
  const answer = await run(store, create({ frontmatter: { type: "Task", stage: "secret-value" }, body: "" }));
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
  assert.deepEqual(await store.list("tasks/"), ["tasks/a"]);
});

test("a missing required field names the field and the Kind, in Core's declarations-only words", async () => {
  const store = await bundle();
  const answer = await run(store, create({ frontmatter: { type: "Task", title: "B" }, body: "" }));
  assert.equal(answer.ok, false);
  const { diagnostics } = (answer as { error: { diagnostics: { items: Record<string, unknown>[] } } }).error;
  assert.deepEqual(diagnostics.items, [
    {
      code: "KIND_FIELD_MISSING",
      severity: "error",
      message: diagnostics.items[0]!.message,
      location: { kind: "field", name: "stage" },
      kindId: "conventions/task",
    },
  ]);
  assert.equal(answerSchema(documentsCreate).safeParse(answer).success, true);
});

test("an input refusal says nothing was saved, and names what to fix where the operation can", async () => {
  const store = await bundle();
  // Refused by the schema before the operation runs: issues projected from the schema's own, not_applied.
  assert.deepEqual(
    await run(store, create({ expectAbsent: false, frontmatter: { type: "Task" }, body: "" })),
    refused("invalid_input", { inputIssues: [{ path: "expectAbsent", message: "Expected [true]." }] }),
  );
  assert.deepEqual(
    await run(store, { documentId: "tasks/b", frontmatter: { title: "No type" }, body: "", extra: "secret-value" }),
    refused("invalid_input", {
      inputIssues: [
        { path: "expectAbsent", message: "Expected [true]." },
        { path: "frontmatter", message: "frontmatter needs a type: a non-empty string, as inspect_bundle_model lists them." },
        { path: "(input)", message: "Not accepted here: extra." },
      ],
    }),
  );
  // Refused by the operation: what to fix, by input path.
  assert.deepEqual(
    await run(store, create({ frontmatter: { type: "Task", stage: "open" } })),
    refused("invalid_input", { inputIssues: [{ path: "(input)", message: "Send frontmatter and body." }] }),
  );
  assert.deepEqual(
    await run(store, create({ frontmatter: { type: "Task", stage: "open", timestamp: NOW }, body: "" })),
    refused("invalid_input", {
      inputIssues: [
        {
          path: "frontmatter.timestamp",
          message:
            "Managed frontmatter is set by the server; remove it (timestamp, actor, generated, superbee_updated_by, verified, okf_version).",
        },
      ],
    }),
  );
  let deep: unknown = "leaf";
  for (let level = 0; level < 10; level++) deep = [deep];
  const nested = await run(store, create({ frontmatter: { type: "Task", stage: "open", deep }, body: "" }));
  assert.equal((nested as { error: { inputIssues: { message: string }[] } }).error.inputIssues[0]!.message, "Collections may nest at most 8 levels deep.");
  // A bundle's own files, in any letter case: on a case-insensitive disk `Log.md` is `log.md`.
  for (const documentId of ["tasks/index", "Index", "tasks/LOG"])
    assert.deepEqual(
      await run(store, create({ documentId, frontmatter: { type: "Task", stage: "open" }, body: "" })),
      refused("invalid_input", {
        inputIssues: [{ path: "documentId", message: "This id is kept for a bundle's own files (index, log). Choose another id." }],
      }),
    );
  assert.deepEqual(await store.list("tasks/"), ["tasks/a"]);
});

test("a request already stopped is refused before anything is written, and says so", async () => {
  const store = await bundle();
  const input = create({ frontmatter: { type: "Task", stage: "open" }, body: "" });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(store, input, { signal: aborted.signal }), refused("cancelled"));
  assert.deepEqual(await run(store, input, { deadline: new Date(0) }), refused("deadline_exceeded"));
  assert.deepEqual(await store.list("tasks/"), ["tasks/a"]);
});

test("a request stopped while the create runs is refused before the save, not_applied", async () => {
  const store = await bundle();
  const controller = new AbortController();
  // Cancelled during the Kind registry's read: the operation stops before it writes.
  const watched = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (property === "list" && args[0] === "conventions/") controller.abort();
        return value.apply(target, args);
      };
    },
  });
  const answer = await run(watched, create({ frontmatter: { type: "Task", stage: "open" }, body: "" }), { signal: controller.signal });
  assert.deepEqual(answer, refused("cancelled"));
  assert.deepEqual(await store.list("tasks/"), ["tasks/a"]);
});

test("a write that fails once it has started is an unknown outcome, never a retry", async () => {
  const store = await bundle();
  const failing = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "write") return async () => { throw new Error("connection reset after the request was sent"); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const answer = await run(failing, create({ frontmatter: { type: "Task", stage: "open" }, body: "" }));
  assert.deepEqual(answer, refused("write_outcome_unknown", {}, "unknown"));
});

test("a store that refuses at its write, saying nothing was saved, is answered as it said", async () => {
  const store = await bundle();
  const policed = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "write")
        return async () => {
          throw new OperationRefusal("result_too_large", undefined, { writeState: "not_applied" });
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const answer = await run(policed, create({ frontmatter: { type: "Task", stage: "open" }, body: "" }));
  assert.deepEqual(answer, refused("result_too_large"));
  assert.deepEqual(await store.list("tasks/"), ["tasks/a"]);
});

test("the save starts at the store's first write* or delete* call, never at a read", async () => {
  for (const call of ["write", "writeReserved", "writeBlob", "delete", "deleteBlob"] as const) {
    const store = await bundle();
    const watched = watchedStore(store, context());
    await watched.backend.list();
    await watched.backend.read("tasks/a");
    assert.equal(watched.started(), false, call);
    const method = watched.backend[call] as (...args: unknown[]) => Promise<unknown>;
    await method.call(watched.backend, "tasks/nothing").catch(() => undefined);
    assert.equal(watched.started(), true, call);
  }
});

test("a request stopped after the save has landed still answers the receipt", async () => {
  const store = await bundle();
  const controller = new AbortController();
  const landing = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "write")
        return async (...args: unknown[]) => {
          const version = await value.apply(target, args);
          controller.abort();
          return version;
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const answer = await run(landing, create({ frontmatter: { type: "Task", stage: "open" }, body: "" }), { signal: controller.signal });
  assert.equal(answer.ok, true);
  assert.equal((answer as { data: { version: string } }).data.version, (await store.read("tasks/b")).version);
});

test("a door may answer with its own longer refusal list, which keeps every code of the create's", () => {
  // The write codes a hosted door answers today, in its order; the create's ten are among them.
  const doorCodes = [
    "field_action_refused", "invalid_input", "insufficient_scope", "bundle_not_found", "backend_unavailable",
    "document_not_found", "document_exists", "version_conflict", "body_edit_mismatch", "validation_failed",
    "result_too_large", "cancelled", "deadline_exceeded", "concurrent_change", "write_outcome_unknown",
    "internal_error", "candidate_unavailable", "candidate_recovery_unavailable", "document_id_not_canonical",
    "document_id_collision", "definition_incompatible",
  ] as const;
  assert.doesNotThrow(() => answerSchema(documentsCreate, { refusals: doorCodes }));
  assert.deepEqual(
    doorCodes.filter((code) => (documentsCreateContract.refusals as readonly string[]).includes(code)),
    documentsCreateContract.refusals,
  );
});

test("a store failure before the write says nothing was saved", async () => {
  const store = await bundle();
  const failing = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "listBlobs") return async () => { throw new Error("disk unavailable"); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const answer = await run(failing, create({ frontmatter: { type: "Task", stage: "open" }, body: "" }));
  assert.deepEqual(answer, refused("internal_error"));
});

test("a receipt over the answer bound drops what it passes on before the receipt itself", async () => {
  const store = await bundle();
  // A Kind whose 16 enum values each carry a long description, so the guidance alone nears the bound.
  const names = Array.from({ length: 16 }, (_, index) => `f${String(index).padStart(2, "0")}${"n".repeat(200)}`);
  const value = "v".repeat(200);
  await store.write("conventions/big", {
    id: "conventions/big",
    frontmatter: {
      type: "Convention",
      title: "Big",
      governs: "Big",
      fields: {
        required: [],
        optional: names,
        values: Object.fromEntries(names.map((name) => [name, [value]])),
        value_descriptions: Object.fromEntries(names.map((name) => [name, { [value]: "d".repeat(500) }])),
      },
    },
    body: "",
  });
  const links = Array.from({ length: 16 }, (_, index) => `[t](/notes/${index}-${"x".repeat(200)}.md)`).join("\n");
  const frontmatter = { type: "Big", ...Object.fromEntries(names.map((name) => [name, value])) };
  const answer = await run(store, create({ documentId: "bigs/one", frontmatter, body: links }));
  assert.equal(answer.ok, true);
  const data = (answer as { data: Record<string, unknown> }).data;
  assert.deepEqual(Object.keys(data), ["documentId", "version", "changed"]);
  assert.ok(canonicalJsonByteLength(answer) <= DOCUMENT_WRITE_OUTPUT_BYTES);
  assert.equal(data.version, (await store.read("bigs/one")).version);
});

test("the contract is a write with two states, and no refusal is retryable", () => {
  assert.equal(documentsCreateContract.writes, true);
  assert.deepEqual(documentsCreateContract.writeStates, ["not_applied", "unknown"]);
  assert.equal(documentsCreateContract.retryable, undefined);
  const schema = jsonSchema(answerSchema(documentsCreate)) as { anyOf: { properties: { error?: { properties: Record<string, unknown>; } } }[] };
  const error = schema.anyOf[1]!.properties.error!.properties;
  assert.deepEqual(Object.keys(error), ["code", "message", "retryable", "writeState", "currentVersion", "diagnostics", "inputIssues"]);
  assert.deepEqual(error.retryable, { type: "boolean", const: false });
  assert.deepEqual(error.writeState, { type: "string", enum: ["not_applied", "unknown"] });
});

test("the advertised input: frontmatter and body optional, a type required inside frontmatter", () => {
  assert.deepEqual(jsonSchema(documentsCreateContract.input), {
    type: "object",
    properties: {
      documentId: { type: "string" },
      expectAbsent: { type: "boolean", const: true },
      frontmatter: {
        type: "object",
        additionalProperties: {},
        required: ["type"],
        properties: { type: { type: "string", pattern: "\\S" } },
        description: "The new document's frontmatter: type, title and the fields its Kind requires.",
      },
      body: { type: "string", description: "The new document's Markdown body." },
    },
    required: ["documentId", "expectAbsent"],
    additionalProperties: false,
  });
});

test("the local ports run the create, attributed to their actor", async () => {
  const store = await bundle();
  const local = localOperations.find(({ contract }) => contract.id === "documents.create.v1")!;
  assert.equal(local.contract.writes, true);
  const answer = await local.answer(
    create({ frontmatter: { type: "Task", stage: "open" }, body: "" }),
    localPorts(store, { actor: "process:local-door" }),
    context(),
  );
  assert.equal(answer.ok, true);
  assert.equal((await store.read("tasks/b")).doc.frontmatter.superbee_updated_by, "process:local-door");
});
