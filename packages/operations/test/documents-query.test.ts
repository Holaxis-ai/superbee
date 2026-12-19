import { selectLocalInventory, selectLocalDocuments } from "../dist/local.js";
import { queryHeads } from "@superbee/core/engine";
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { MalformedDocumentError, type StorageBackend } from "@superbee/core/storage";
import { QUERY_OVERSIZED_HEAD_REASON, QUERY_UNENCODABLE_HEAD_REASON, documentsQuery, runOperation, runParsed, type OperationContext } from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "documents.query.v1",
  error: { code, message, retryable },
});
const INVALID = refusal("invalid_input", "The operation input is invalid.");
/** A parse refusal also names what to fix (`inputIssues`, since the selection options); compared
 * here without it, which is the answer main gave. */
const withoutIssues = (answer: Awaited<ReturnType<typeof runOperation>>) => {
  if (answer.ok) return answer;
  const { inputIssues, ...error } = answer.error as Record<string, unknown>;
  assert.ok(Array.isArray(inputIssues) && inputIssues.length > 0);
  return { ...answer, error };
};

type Seed = Array<[string, Record<string, unknown>]>;
async function storeWith(docs: Seed, root?: string): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  if (root !== undefined) await store.writeReserved("", "index.md", root);
  for (const [id, frontmatter] of docs) await store.write(id, { id, frontmatter, body: `${id}\n` });
  return store;
}

const BUNDLE: Seed = [
  ["tasks/b", { type: "Task", title: "B", tags: ["red"], stage: "open", timestamp: "2026-11-20T00:00:00Z" }],
  ["tasks/a", { type: "Task", title: "A", tags: ["red", "blue"], stage: "done", timestamp: "2026-11-01T00:00:00Z" }],
  ["tasks/c", { type: "Task", title: "C", tags: [], stage: "open", timestamp: "2026-11-25T00:00:00Z" }],
  ["notes/plain", { title: "No Kind" }],
  ["conventions/task", { type: "Convention", title: "Task", governs: "Task", fields: { required: [] } }],
  ["views/board", { type: "View", title: "Board" }],
];

const ids = (answer: Awaited<ReturnType<typeof runOperation>>) =>
  answer.ok ? (answer.data as { documents: Array<{ id: string }> }).documents.map(({ id }) => id) : answer;

test("a local selection agrees with the ordered query across page boundaries", async () => {
  const store = await storeWith([...BUNDLE, ...Array.from({ length: 100 }, (_, i): Seed[number] =>
    [`tasks/item-${i}`, { type: "Task", title: "Café", stage: "open" }])]);
  for (const filter of [{}, { fieldsAnyOf: { stage: ["open"] } }]) {
    const expected = [];
    let after = "";
    for (;;) {
      const page = await runOperation(documentsQuery, { ...filter, after, limit: 100 }, { store }, context());
      assert.ok(page.ok);
      expected.push(...page.data.documents);
      if (page.data.documents.length < 100) break;
      after = page.data.documents.at(-1)!.id;
    }
    const result = await selectLocalDocuments(store, filter, context());
    assert.deepEqual(result.heads, expected);
  }
});

test("requested heads read only listed matches and enforce the same row checks as a snapshot", async t => {
  const store = await storeWith([...BUNDLE, ["tasks/large", { type: "Task", text: "x".repeat(20_000) }]]);
  const reads = t.mock.method(store, "readMany");
  const ids = ["tasks/large", "tasks/b", "tasks/b", "tasks/absent", "tasks/index"];
  const result = await selectLocalInventory(store, { ids }, context());
  assert.ok(result.ok);
  assert.deepEqual(result.data.heads.map(row => row.id), ["tasks/b"]);
  assert.deepEqual(result.data.skipped, [{ id: "tasks/large", reason: QUERY_OVERSIZED_HEAD_REASON }]);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [["tasks/b", "tasks/large"]]);
  const cancelled = await selectLocalInventory(store, { ids }, context({ signal: AbortSignal.abort() }));
  assert.equal(cancelled.ok, false);
  assert.equal(reads.mock.callCount(), 1);
});

test("selecting a snapshot fails closed on a malformed row or a cancelled request", async () => {
  const store = await storeWith(BUNDLE);
  const heads = await queryHeads(store);
  const cancelled = await selectLocalInventory(store, { heads, skipped: [] }, context({ signal: AbortSignal.abort() }));
  assert.equal(cancelled.ok, false);
  const invalid = { ...heads[0]!, version: "invalid" };
  const result = await selectLocalInventory(store, { heads: [...heads, invalid], skipped: [] }, context());
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "internal_error");
});

test("an inventory pages a completed scan, while filtered queries still use the live store", async () => {
  const store = await storeWith(BUNDLE);
  const heads = await queryHeads(store);
  const inventory = { heads, skipped: [{ id: "tasks/aa", reason: "invalid YAML" }] };
  await store.write("tasks/ab", { id: "tasks/ab", frontmatter: { type: "Task" }, body: "" });
  const page = (after: string, filter = {}) =>
    runOperation(documentsQuery, { after, limit: 2, ...filter }, { store, inventory }, context());
  const first = await page("tasks/a");
  assert.deepEqual(ids(first), ["tasks/b", "tasks/c"]);
  assert.ok(first.ok);
  assert.deepEqual(first.data.skipped, inventory.skipped);
  assert.deepEqual(ids(await page("tasks/c")), ["views/board"]);
  assert.deepEqual(ids(await page("tasks/a", { prefix: "tasks/" })), ["tasks/ab", "tasks/b"]);
  assert.deepEqual(ids(await page("tasks/a", { match: "s/ab" })), ["tasks/ab"]);
});

test("a query answers heads in code-unit id order, each as id, frontmatter and version", async () => {
  const store = await storeWith(BUNDLE);
  const answer = await runOperation(documentsQuery, {}, { store }, context());
  assert.equal(answer.ok, true);
  assert.deepEqual(Object.keys(answer), ["ok", "operationId", "data"]);
  assert.deepEqual(ids(answer), ["conventions/task", "notes/plain", "tasks/a", "tasks/b", "tasks/c", "views/board"]);
  const { documents } = (answer as { data: { documents: Array<Record<string, unknown>> } }).data;
  assert.deepEqual(Object.keys(documents[0]!), ["id", "frontmatter", "version"]);
  // A plain Markdown document with no Kind is a head like any other.
  assert.deepEqual(documents[1]!.frontmatter, { title: "No Kind" });
  assert.match(documents[1]!.version as string, /^sha256:[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn((answer as { data: object }).data, "skipped"), false);
});

test("the exact filters narrow the heads before the limit", async () => {
  const store = await storeWith(BUNDLE);
  const run = (input: object) => runOperation(documentsQuery, input, { store }, context()).then(ids);
  assert.deepEqual(await run({ type: "Task" }), ["tasks/a", "tasks/b", "tasks/c"]);
  assert.deepEqual(await run({ tags: ["red", "blue"] }), ["tasks/a"]);
  assert.deepEqual(await run({ prefix: "tasks/", fields: { stage: "open" } }), ["tasks/b", "tasks/c"]);
  assert.deepEqual(await run({ excludeConventions: true, type: "Convention" }), []);
  assert.deepEqual(await run({ section: "conventions" }), ["conventions/task"]);
  assert.deepEqual(await run({ section: "views" }), ["views/board"]);
  assert.deepEqual(await run({ type: "Task", limit: 2 }), ["tasks/a", "tasks/b"]);
});

test("match finds late heads before selection, counting and code-unit paging", async () => {
  const docs: Seed = Array.from({ length: 501 }, (_, i) => ["notes/0-" + i, { type: "Decision", stage: "open" }]);
  const hit = { type: "Decision", title: "Pilot report", stage: "open" };
  docs.push(["notes/alpha", hit], ["notes/Zulu", hit], ["notes/closed", { ...hit, stage: "done" }], ["notes/draft", { ...hit, title: "Draft" }]);
  const store = await storeWith(docs);
  const query = { match: "  LOT  tes/ cisI", fieldsAnyOf: { stage: ["open"] }, limit: 1 };
  const run = (after: string) => runOperation(documentsQuery, { ...query, after }, { store }, context()).then(ids);
  assert.deepEqual(await run(""), ["notes/Zulu"]);
  assert.deepEqual(await run("notes/Zulu"), ["notes/alpha"]);
  const counted = await runOperation(documentsQuery, { ...query, count: true }, { store }, context());
  assert.ok(counted.ok);
  assert.equal(counted.data.count, 2);
});

test("newest order sorts by the meaningful change before the limit", async () => {
  const store = await storeWith(BUNDLE.filter(([id]) => id.startsWith("tasks/")), '---\nokf_version: "0.2"\n---\n');
  assert.deepEqual(await runOperation(documentsQuery, { order: "newest", limit: 2 }, { store }, context()).then(ids), [
    "tasks/c",
    "tasks/b",
  ]);
});

test("keyset paging walks id order from after: '' without gaps or repeats", async () => {
  const store = await storeWith(BUNDLE);
  const seen: string[] = [];
  let after = "";
  for (;;) {
    const page = (await runOperation(documentsQuery, { after, limit: 4 }, { store }, context()).then(ids)) as string[];
    seen.push(...page);
    if (page.length < 4) break;
    after = page.at(-1)!;
  }
  assert.deepEqual(seen, ["conventions/task", "notes/plain", "tasks/a", "tasks/b", "tasks/c", "views/board"]);
});

test("after beside newest order is invalid input, refused before the store is read", async () => {
  const store = { list: async () => assert.fail("the store must not be read") } as unknown as StorageBackend;
  assert.deepEqual(await runOperation(documentsQuery, { after: "a", order: "newest" }, { store }, context()), INVALID);
});

test("the limit defaults to 25 and is bounded at 100", async () => {
  const many: Seed = Array.from({ length: 120 }, (_, i) => [`notes/n${String(i).padStart(3, "0")}`, {}]);
  const store = await storeWith(many);
  assert.equal(((await runOperation(documentsQuery, {}, { store }, context()).then(ids)) as string[]).length, 25);
  assert.equal(((await runOperation(documentsQuery, { limit: 100 }, { store }, context()).then(ids)) as string[]).length, 100);
  for (const limit of [0, 101, 2.5, "10"])
    assert.deepEqual(withoutIssues(await runOperation(documentsQuery, { limit }, { store }, context())), INVALID, String(limit));
});

test("input outside the schema is refused", async () => {
  const store = new MemoryBackend();
  for (const input of [
    { prefix: "../escape" },
    { match: "" },
    { match: " \n\t" },
    { match: "x".repeat(199) + "😀" },
    { match: ["word"] },
    { type: "" },
    { type: "x".repeat(257) },
    { tags: ["a", "a"] },
    { tags: Array.from({ length: 33 }, (_, i) => `t${i}`) },
    { fields: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, "v"])) },
    { section: "elsewhere" },
    { order: "oldest" },
    { bundleId: "a.b" },
  ])
    assert.deepEqual(withoutIssues(await runOperation(documentsQuery, input, { store }, context())), INVALID, JSON.stringify(input));
});

/** A store whose stored bytes for `bad` do not parse, on every read path. */
function withUnparsable(store: MemoryBackend, bad: Set<string>): StorageBackend {
  const fail = (id: string) => new MalformedDocumentError(id, new Error(`unparsable ${"x".repeat(400)}`));
  return new Proxy(store, {
    get(target, property) {
      if (property === "read")
        return async (id: string) => {
          if (bad.has(id)) throw fail(id);
          return target.read(id);
        };
      if (property === "readMany")
        return async (requested: string[]) => {
          const hit = requested.find((id) => bad.has(id));
          if (hit) throw fail(hit);
          return target.readMany(requested);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
}

test("an unparsable document is named in skipped, never a failed query; at most 20, reasons cut to 300", async () => {
  const docs: Seed = Array.from({ length: 25 }, (_, i) => [`bad/b${String(i).padStart(2, "0")}`, {}]);
  const store = await storeWith([...docs, ["good/one", {}]]);
  const answer = await runOperation(
    documentsQuery,
    { limit: 100 },
    { store: withUnparsable(store, new Set(docs.map(([id]) => id))) },
    context(),
  );
  assert.equal(answer.ok, true);
  const data = (answer as { data: { documents: Array<{ id: string }>; skipped: Array<{ id: string; reason: string }> } })
    .data;
  assert.deepEqual(data.documents.map(({ id }) => id), ["good/one"]);
  assert.equal(data.skipped.length, 20);
  assert.deepEqual(data.skipped.map(({ id }) => id), docs.slice(0, 20).map(([id]) => id));
  assert.ok(data.skipped.every(({ reason }) => reason.length <= 300));
});

test("a reserved id answered by the store is the store's failure: internal_error", async () => {
  const store = {
    queryHeads: async () => [{ id: "index", frontmatter: {}, version: `sha256:${"a".repeat(64)}` }],
  } as unknown as StorageBackend;
  assert.deepEqual(
    await runOperation(documentsQuery, {}, { store }, context()),
    refusal("internal_error", "The operation could not be completed."),
  );
});

test("a head whose frontmatter is over 16 KiB is skipped and named; one at the bound is answered", async () => {
  const at = { note: "x".repeat(16 * 1024 - '{"note":""}'.length) };
  const fits = await runOperation(documentsQuery, {}, { store: await storeWith([["notes/at", at]]) }, context());
  assert.equal(fits.ok, true);
  assert.deepEqual(fits.ok && fits.data.documents.map(({ id }) => id), ["notes/at"]);
  const over = await storeWith([["notes/over", { note: `${at.note}x` }]]);
  assert.deepEqual(await runOperation(documentsQuery, {}, { store: over }, context()), {
    ok: true,
    operationId: "documents.query.v1",
    data: { documents: [], skipped: [{ id: "notes/over", reason: QUERY_OVERSIZED_HEAD_REASON }] },
  });
});

test("an uncarried head is left out before the limit: a full page stays full, and a count leaves it out", async () => {
  const big = { note: "x".repeat(16 * 1024) };
  const store = await storeWith([["notes/a", { title: "A" }], ["notes/b", big], ["notes/c", { title: "C" }], ["notes/d", { title: "D" }]]);
  const page = await runParsed(documentsQuery, { store }, { limit: 2, order: "id" }, context());
  assert.deepEqual(page.documents.map(({ id }) => id), ["notes/a", "notes/c"]);
  assert.deepEqual(page.skipped, [{ id: "notes/b", reason: QUERY_OVERSIZED_HEAD_REASON }]);
  const next = await runParsed(documentsQuery, { store }, { limit: 2, order: "id", after: "notes/c" }, context());
  assert.deepEqual(next.documents.map(({ id }) => id), ["notes/d"]);
  const counted = await runParsed(documentsQuery, { store }, { limit: 2, count: true }, context());
  assert.equal(counted.count, 3);
  assert.deepEqual(counted.skipped, [{ id: "notes/b", reason: QUERY_OVERSIZED_HEAD_REASON }]);
  const deep: Record<string, unknown> = {};
  let level = deep;
  for (let i = 0; i < 20; i++) level = (level.next = {}) as Record<string, unknown>;
  for (const [id, frontmatter] of [["notes/deep", { nest: deep }], ["notes/inf", { score: Infinity }]] as const) {
    const answer = await runParsed(documentsQuery, { store: await storeWith([[id, frontmatter]]) }, { limit: 1 }, context());
    assert.deepEqual(answer, { documents: [], skipped: [{ id, reason: QUERY_UNENCODABLE_HEAD_REASON }] }, id);
  }
  const withBad = withUnparsable(await storeWith([["notes/a", { title: "A" }], ["notes/b", big]]), new Set(["notes/a"]));
  const both = await runParsed(documentsQuery, { store: withBad }, { limit: 1, order: "id" }, context());
  assert.deepEqual(both.documents, []);
  assert.deepEqual(both.skipped?.map(({ id }) => id), ["notes/a", "notes/b"]);
});

test("a cancelled or expired request answers cancelled or deadline_exceeded", async () => {
  const store = await storeWith(BUNDLE);
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(
    await runOperation(documentsQuery, {}, { store }, context({ signal: aborted.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
  assert.deepEqual(
    await runOperation(documentsQuery, {}, { store }, context({ deadline: new Date(0) })),
    refusal("deadline_exceeded", "The operation deadline was exceeded.", true),
  );
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(documentsQuery.id, "documents.query.v1");
  assert.equal(documentsQuery.maximumInputBytes, 64 * 1024);
  assert.equal(documentsQuery.maximumOutputBytes, 512 * 1024);
  assert.deepEqual(documentsQuery.refusals, [
    "invalid_input",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
});
