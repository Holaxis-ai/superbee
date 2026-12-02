// `documents.query.v1`'s selection options (`fieldsAnyOf`, `open`, `count`): Core's
// `applyQuerySelectionFilters` decides the matches, before the limit, and an input that uses none
// of them answers exactly as main did.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { queryHeads } from "@superbee/core/engine";
import type { QueryFilter, StorageBackend } from "@superbee/core/storage";
import {
  ResultTooLargeError,
  canonicalJson,
  documentQuerySelectionSchema,
  documentsQuery,
  documentsQueryContract,
  jsonSchema,
  parseInput,
  runOperation,
  type OperationContext,
} from "../dist/index.js";

const context = (): OperationContext => ({
  requestId: "r",
  now: new Date(0),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});
const INVALID = {
  ok: false,
  operationId: "documents.query.v1",
  error: { code: "invalid_input", message: "The operation input is invalid.", retryable: false },
};

type Seed = Array<[string, Record<string, unknown>]>;
async function storeWith(docs: Seed, edition?: string): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  if (edition !== undefined) await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  for (const [id, frontmatter] of docs) await store.write(id, { id, frontmatter, body: `${id}\n` });
  return store;
}

/** The seed main's answers were captured over (`fixtures/documents-query-main.json`). */
const MAIN_SEED: Seed = [
  ["tasks/b", { type: "Task", title: "B", tags: ["red"], superbee_progress_status: "todo", stage: "open", timestamp: "2026-11-20T00:00:00Z" }],
  ["tasks/a", { type: "Task", title: "A", tags: ["red", "blue"], superbee_progress_status: "done", stage: "done", timestamp: "2026-11-01T00:00:00Z" }],
  ["tasks/c", { type: "Task", title: "C", tags: [], superbee_progress_status: "in_progress", stage: "open", timestamp: "2026-11-25T00:00:00Z" }],
  ["notes/plain", { title: "No Kind", stage: "open" }],
  ["conventions/task", { type: "Convention", title: "Task", governs: "Task", fields: { required: [], optional: ["superbee_progress_status"], terminal: { superbee_progress_status: ["done"] } } }],
  ["views/board", { type: "View", title: "Board" }],
];

const main = JSON.parse(readFileSync(new URL("./fixtures/documents-query-main.json", import.meta.url), "utf8")) as {
  input: { properties: Record<string, unknown> };
  data: { properties: Record<string, unknown> };
  answers: Array<[unknown, string]>;
};

test("an input with none of the selection options answers byte for byte as main did", async () => {
  const store = await storeWith(MAIN_SEED, "0.2");
  assert.equal(main.answers.length, 16);
  for (const [input, answer] of main.answers) {
    const now = await runOperation(documentsQuery, input, { store }, context());
    // The one addition: a parse refusal names what to fix in `inputIssues`, so the rules on
    // `fieldsAnyOf` can be said at their path. Everything else is main's answer, byte for byte.
    if (!now.ok && Object.hasOwn(now.error, "inputIssues")) {
      const { inputIssues: _issues, ...error } = now.error;
      assert.equal(canonicalJson({ ...now, error }), answer, JSON.stringify(input));
    } else assert.equal(canonicalJson(now), answer, JSON.stringify(input));
  }
});

test("the advertised schemas change only by the new optional keys", () => {
  const without = (schema: Readonly<Record<string, unknown>>, keys: string[]) => {
    const properties = { ...(schema.properties as Record<string, unknown>) };
    for (const key of keys) {
      assert.ok(Object.hasOwn(properties, key), key);
      delete properties[key];
    }
    return { ...schema, properties };
  };
  const input = jsonSchema(documentsQueryContract.input);
  const added = Object.keys(documentQuerySelectionSchema.shape);
  assert.deepEqual(added, ["fieldsAnyOf", "open", "count"]);
  assert.deepEqual(without(input, added), main.input);
  assert.deepEqual(Object.keys(input.properties as object).slice(-3), added);
  assert.deepEqual(without(jsonSchema(documentsQueryContract.data), ["count"]), main.data);
  // Optional: neither schema requires anything it did not.
  assert.equal((input as { required?: unknown }).required, (main.input as { required?: unknown }).required);
});

const ids = (answer: Awaited<ReturnType<typeof runOperation>>) =>
  answer.ok ? (answer.data as { documents: Array<{ id: string }> }).documents.map(({ id }) => id) : answer;

const fieldKind = (field: string) => ({
  type: "Convention",
  title: "Task",
  governs: "Task",
  fields: { required: [], optional: [field, "priority"], terminal: { [field]: ["done", "canceled"] } },
});

test("fieldsAnyOf: one of several values per field, ANDed across fields and with the exact filters", async () => {
  const store = await storeWith([
    ["n/a", { stage: "open", priority: 1 }],
    ["n/b", { stage: "review", priority: 2 }],
    ["n/c", { stage: "done", priority: 1 }],
    ["n/d", { stage: ["open", "blocked"], priority: 3 }],
    ["n/e", { priority: 1 }],
  ]);
  const run = (input: object) => runOperation(documentsQuery, input, { store }, context()).then(ids);
  assert.deepEqual(await run({ fieldsAnyOf: { stage: ["open", "review"] } }), ["n/a", "n/b", "n/d"]);
  // Arrays match on membership; values compare as text, so a number matches its digits.
  assert.deepEqual(await run({ fieldsAnyOf: { stage: ["blocked"] } }), ["n/d"]);
  assert.deepEqual(await run({ fieldsAnyOf: { stage: ["open", "done"], priority: ["1"] } }), ["n/a", "n/c"]);
  assert.deepEqual(await run({ fields: { priority: "1" }, fieldsAnyOf: { stage: ["done", "review"] } }), ["n/c"]);
  assert.deepEqual(await run({ fieldsAnyOf: { missing: ["x"] } }), []);
});

test("fieldsAnyOf.progress_status reads the Kind's status field in every edition; no Kind, no match", async () => {
  for (const [edition, field] of [
    ["0.1", "status"],
    ["0.2", "superbee_progress_status"],
    ["0.3", "superbee_progress_status"],
  ] as const) {
    const store = await storeWith(
      [
        ["conventions/task", fieldKind(field)],
        ["tasks/a", { type: "Task", title: "A", [field]: "todo" }],
        ["tasks/b", { type: "Task", title: "B", [field]: "done" }],
        ["tasks/c", { type: "Task", title: "C", [field]: "in_progress" }],
        ["notes/x", { type: "Note", title: "X", [field]: "todo", progress_status: "todo" }],
      ],
      edition,
    );
    const run = (input: object, ports: object = {}) =>
      runOperation(documentsQuery, input, { store, ...ports }, context()).then(ids);
    assert.deepEqual(await run({ fieldsAnyOf: { progress_status: ["todo", "in_progress"] } }), ["tasks/a", "tasks/c"], edition);
    assert.deepEqual(await run({ fieldsAnyOf: { progress_status: ["done"] } }), ["tasks/b"], edition);
    // The edition a door already read is used, as for newest order.
    assert.deepEqual(await run({ fieldsAnyOf: { progress_status: ["todo"] } }, { okfVersion: edition }), ["tasks/a"], edition);
    // The exact filter stays literal: only the ungoverned note carries a key by that name.
    assert.deepEqual(await run({ fields: { progress_status: "todo" } }), ["notes/x"], edition);
  }
});

test("open leaves out documents whose Kind marks their values terminal; no Kind or no terminal set stays", async () => {
  const store = await storeWith(
    [
      ["conventions/task", fieldKind("superbee_progress_status")],
      ["conventions/note", { type: "Convention", title: "Note", governs: "Note", fields: { required: [] } }],
      ["tasks/a", { type: "Task", title: "A", superbee_progress_status: "todo" }],
      ["tasks/b", { type: "Task", title: "B", superbee_progress_status: "done" }],
      ["tasks/c", { type: "Task", title: "C", superbee_progress_status: "canceled" }],
      ["tasks/d", { type: "Task", title: "D" }],
      ["notes/n", { type: "Note", title: "N", superbee_progress_status: "done" }],
      ["plain/p", { title: "P", superbee_progress_status: "done" }],
    ],
    "0.3",
  );
  const run = (input: object) => runOperation(documentsQuery, input, { store }, context()).then(ids);
  assert.deepEqual(await run({ open: true, excludeConventions: true }), ["notes/n", "plain/p", "tasks/a", "tasks/d"]);
  assert.deepEqual(await run({ open: false, type: "Task" }), ["tasks/a", "tasks/b", "tasks/c", "tasks/d"]);
  // The options compose, and select before the limit.
  assert.deepEqual(await run({ open: true, type: "Task", limit: 1, after: "tasks/a" }), ["tasks/d"]);
  assert.deepEqual(await run({ open: true, fieldsAnyOf: { progress_status: ["todo", "done"] } }), ["tasks/a"]);
  assert.deepEqual(await run({ open: true, order: "newest", type: "Task" }), ["tasks/a", "tasks/d"]);
});

test("selection happens before the limit, so a walk in id order pages through only the matches", async () => {
  const docs: Seed = Array.from({ length: 250 }, (_, i) => [`n/${String(i).padStart(3, "0")}`, { stage: i % 3 === 0 ? "open" : "done" }]);
  const store = await storeWith(docs);
  const seen: string[] = [];
  let after = "";
  for (;;) {
    const page = (await runOperation(documentsQuery, { fieldsAnyOf: { stage: ["open"] }, after, limit: 30 }, { store }, context()).then(ids)) as string[];
    seen.push(...page);
    if (page.length < 30) break;
    after = page.at(-1)!;
  }
  assert.deepEqual(seen, docs.filter((_, i) => i % 3 === 0).map(([id]) => id));
});

test("a store with a native head query selects before the limit too", async () => {
  const docs: Seed = Array.from({ length: 40 }, (_, i) => [`n/${String(i).padStart(2, "0")}`, { stage: i % 4 === 0 ? "open" : "done" }]);
  const memory = await storeWith(docs);
  const store = new Proxy(memory, {
    get(target, property) {
      if (property === "queryHeads") return (filter: QueryFilter) => queryHeads(target, filter);
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const open = docs.filter((_, i) => i % 4 === 0).map(([id]) => id);
  assert.deepEqual(await runOperation(documentsQuery, { fieldsAnyOf: { stage: ["open"] }, limit: 3 }, { store }, context()).then(ids), open.slice(0, 3));
  assert.deepEqual(
    await runOperation(documentsQuery, { fieldsAnyOf: { stage: ["open"] }, after: open[2], limit: 100 }, { store }, context()).then(ids),
    open.slice(3),
  );
  const counted = await runOperation(documentsQuery, { fieldsAnyOf: { stage: ["open"] }, count: true }, { store }, context());
  assert.equal((counted as { data: { count: number } }).data.count, open.length);
});

test("count answers how many match, past the row limit, with no rows", async () => {
  const docs: Seed = Array.from({ length: 250 }, (_, i) => [`n/${String(i).padStart(3, "0")}`, { stage: i % 2 === 0 ? "open" : "done" }]);
  const store = await storeWith(docs);
  const count = async (input: object) => {
    const answer = await runOperation(documentsQuery, { ...input, count: true }, { store }, context());
    assert.equal(answer.ok, true);
    const data = (answer as { data: Record<string, unknown> }).data;
    assert.deepEqual(data.documents, []);
    return data.count;
  };
  assert.equal(await count({}), 250);
  assert.equal(await count({ limit: 1 }), 250);
  assert.equal(await count({ fields: { stage: "open" } }), 125);
  assert.equal(await count({ fieldsAnyOf: { stage: ["open", "done"] }, prefix: "n/1" }), 100);
  assert.equal(await count({ after: "n/199" }), 50);
  assert.equal(await count({ order: "newest", fieldsAnyOf: { stage: ["done"] } }), 125);
  const rows = await runOperation(documentsQuery, { count: false, limit: 2 }, { store }, context());
  assert.equal(Object.hasOwn((rows as { data: object }).data, "count"), false);
});

test("count reads under the store's own bound: a store that refuses the read refuses the count", async () => {
  const store = await storeWith(Array.from({ length: 5 }, (_, i): [string, Record<string, unknown>] => [`n/${i}`, {}]));
  const MAXIMUM_HEADS = 3;
  // A store with a native head query, bounded as a hosted store is: over the bound it throws.
  const bounded = new Proxy(store, {
    get(target, property) {
      if (property === "queryHeads")
        return async (filter: QueryFilter) => {
          const heads = await queryHeads(target, filter);
          if (heads.length > MAXIMUM_HEADS) throw new ResultTooLargeError();
          return heads;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const tooLarge = {
    ok: false,
    operationId: "documents.query.v1",
    error: { code: "result_too_large", message: "The operation result exceeds its safe size limit.", retryable: false },
  };
  assert.deepEqual(await runOperation(documentsQuery, { count: true }, { store: bounded }, context()), tooLarge);
  // The same bound already applies to rows and to newest order: count reads no more than they do.
  assert.deepEqual(await runOperation(documentsQuery, { limit: 1 }, { store: bounded }, context()), tooLarge);
});

test("the Kinds and the edition are read only when an option needs them", async () => {
  const store = await storeWith([["conventions/task", fieldKind("status")], ["tasks/a", { type: "Task", status: "todo" }]], "0.1");
  const reads: string[] = [];
  const watched = new Proxy(store, {
    get(target, property) {
      if (property === "readReserved")
        return async (dir: string, name: string) => {
          reads.push(`reserved:${name}`);
          return target.readReserved(dir, name);
        };
      if (property === "list")
        return async (prefix?: string) => {
          reads.push(`list:${prefix ?? ""}`);
          return target.list(prefix);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  await runOperation(documentsQuery, { fieldsAnyOf: { status: ["todo"] } }, { store: watched }, context());
  assert.equal(reads.some((read) => read.startsWith("reserved:") || read === "list:conventions/"), false, reads.join());
  reads.length = 0;
  assert.deepEqual(
    await runOperation(documentsQuery, { fieldsAnyOf: { progress_status: ["todo"] } }, { store: watched }, context()).then(ids),
    ["tasks/a"],
  );
  assert.ok(reads.includes("reserved:index.md"), reads.join());
});

test("progress_status over an unreadable root fails the query rather than guess an edition", async () => {
  const store = await storeWith([["conventions/task", fieldKind("status")], ["tasks/a", { type: "Task", status: "todo" }]]);
  await store.writeReserved("", "index.md", "---\nokf_version: [unclosed\n---\n");
  const answer = await runOperation(documentsQuery, { fieldsAnyOf: { progress_status: ["todo"] } }, { store }, context());
  assert.equal(answer.ok, false);
  // Without the logical field the root is not read, as before.
  assert.deepEqual(await runOperation(documentsQuery, { fieldsAnyOf: { status: ["todo"] } }, { store }, context()).then(ids), ["tasks/a"]);
});

test("a value or name outside Core's selection grammar is invalid input, naming the rule at its path", async () => {
  const store = new MemoryBackend();
  const issues = async (input: object) => {
    const answer = await runOperation(documentsQuery, input, { store }, context());
    assert.equal(answer.ok, false, JSON.stringify(input));
    const { inputIssues, ...error } = (answer as { error: Record<string, unknown> }).error;
    assert.deepEqual(error, INVALID.error, JSON.stringify(input));
    return inputIssues;
  };
  assert.deepEqual(await issues({ fieldsAnyOf: { stage: ["a,b", " c", "d "] } }), [
    { path: "fieldsAnyOf.stage.0", message: "A value may not contain a comma." },
    { path: "fieldsAnyOf.stage.1", message: "A value may not start or end with a space." },
    { path: "fieldsAnyOf.stage.2", message: "A value may not start or end with a space." },
  ]);
  assert.deepEqual(await issues({ fieldsAnyOf: { "a=b": ["x"], " stage": ["x"] } }), [
    { path: "fieldsAnyOf.a=b", message: "A field name may not contain =." },
    { path: "fieldsAnyOf. stage", message: "A field name may not start or end with a space." },
  ]);
  assert.deepEqual(await issues({ fieldsAnyOf: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, ["v"]])) }), [
    { path: "fieldsAnyOf", message: "At most 32 fields." },
  ]);
  for (const input of [
    { fieldsAnyOf: { stage: [] } },
    { fieldsAnyOf: { stage: [""] } },
    { fieldsAnyOf: { "": ["x"] } },
    { fieldsAnyOf: { stage: "open" } },
    { fieldsAnyOf: { stage: Array.from({ length: 33 }, (_, i) => `v${i}`) } },
    { open: "yes" },
    { count: 1 },
  ])
    assert.ok(((await issues(input)) as unknown[]).length > 0, JSON.stringify(input));
});

test("the fieldsAnyOf description states the rules a caller must follow", () => {
  const properties = jsonSchema(documentsQueryContract.input).properties as Record<string, { description: string }>;
  assert.ok(
    properties.fieldsAnyOf!.description.endsWith(
      "Values may not contain commas or start or end with a space; field names may not contain = or start or end with a space.",
    ),
  );
});

test("a door that cannot serve the options omits them from its input and refuses them as invalid_input", () => {
  const omitted = Object.fromEntries(Object.keys(documentQuerySelectionSchema.shape).map((key) => [key, true] as const));
  const schema = documentsQueryContract.input.omit(omitted as { fieldsAnyOf: true; open: true; count: true });
  for (const input of [{ open: true }, { count: true }, { fieldsAnyOf: { stage: ["open"] } }]) {
    const parsed = parseInput(documentsQuery, input, context(), { schema });
    assert.equal(parsed.ok, false, JSON.stringify(input));
    assert.equal((parsed as { answer: { error: { code: string } } }).answer.error.code, "invalid_input");
  }
  assert.equal(parseInput(documentsQuery, { type: "Task" }, context(), { schema }).ok, true);
});
