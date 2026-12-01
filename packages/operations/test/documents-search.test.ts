import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { MalformedDocumentError, type StorageBackend } from "@superbee/core/storage";
import { SearchLimitError, searchDocuments, searchSourceFromBackend, type SearchSource } from "@superbee/core/search";
import { OperationRefusal, documentsSearch, runOperation, runParsed, type OperationContext } from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "documents.search.v1",
  error: { code, message, retryable },
});
const INVALID = refusal("invalid_input", "The operation input is invalid.");
const TOO_LARGE = refusal(
  "result_too_large",
  "This bundle is too large to search here. Use query_documents and read_document instead.",
);

async function source(docs: Array<[string, Record<string, unknown>, string]>): Promise<SearchSource> {
  const store = new MemoryBackend();
  for (const [id, frontmatter, body] of docs) await store.write(id, { id, frontmatter, body });
  return searchSourceFromBackend(store);
}
const DOCS: Array<[string, Record<string, unknown>, string]> = [
  ["tasks/a", { type: "Task", title: "Hive inspection", tags: ["bees"] }, "Check the bees and the honey.\n"],
  ["tasks/b", { type: "Task", title: "Order jars", tags: ["honey"] }, "Jars for the honey harvest.\n"],
  ["notes/c", { title: "Bees" }, "Bees forage within three miles.\n"],
  ["conventions/task", { type: "Convention", title: "Task", governs: "Task", fields: {} }, "Bees are not here.\n"],
];

test("a search answers Core's ranked page over the door's source, bound to the door's scope", async () => {
  const search = await source(DOCS);
  const input = { query: "bees honey", facets: ["type", "tags"] as Array<"type" | "tags"> };
  const answer = await runOperation(documentsSearch, input, { search, searchScope: "example" }, context());
  assert.equal(answer.ok, true);
  const core = await searchDocuments(
    search,
    { query: "bees honey", match: "auto", limit: 10, facets: ["type", "tags"] },
    { scope: "example" },
    undefined,
    { maxResultBytes: 64 * 1024 - 256 },
  );
  assert.equal(JSON.stringify((answer as { data: unknown }).data), JSON.stringify(core));
  assert.deepEqual(Object.keys(answer), ["ok", "operationId", "data"]);
});

test("the exact filters reach Core, and an empty result carries Core's guidance", async () => {
  const search = await source(DOCS);
  const ids = async (input: object) => {
    const answer = await runOperation(documentsSearch, input, { search }, context());
    return (answer as { data: { hits: Array<{ id: string }> } }).data.hits.map(({ id }) => id).sort();
  };
  assert.deepEqual(await ids({ query: "bees", type: "Task" }), ["tasks/a"]);
  assert.deepEqual(await ids({ query: "honey", tag: "honey" }), ["tasks/b"]);
  assert.deepEqual(await ids({ query: "bees", prefix: "notes/" }), ["notes/c"]);
  assert.equal((await ids({ query: "bees", excludeConventions: true })).includes("conventions/task"), false);
  const none = await runOperation(documentsSearch, { query: "quokka" }, { search }, context());
  assert.equal(typeof (none as { data: { guidance?: string } }).data.guidance, "string");
});

test("a cursor continues the same search in the same scope, and is invalid input in another", async () => {
  const search = await source(DOCS);
  const first = await runOperation(documentsSearch, { query: "bees", limit: 1 }, { search, searchScope: "one" }, context());
  const cursor = (first as { data: { nextCursor: string } }).data.nextCursor;
  assert.equal(typeof cursor, "string");
  const next = await runOperation(documentsSearch, { query: "bees", limit: 1, cursor }, { search, searchScope: "one" }, context());
  assert.equal(next.ok, true);
  assert.notDeepEqual((next as any).data.hits[0].id, (first as any).data.hits[0].id);
  assert.deepEqual(
    await runOperation(documentsSearch, { query: "bees", limit: 1, cursor }, { search, searchScope: "two" }, context()),
    INVALID,
  );
});

test("a corpus over its source's bound, or a query too broad to rank, is result_too_large with the search wording", async () => {
  const over: SearchSource = {
    evidence: async () => Promise.reject(new SearchLimitError("maxIndexDocuments", 1, 2)),
    text: async () => new Map(),
  };
  assert.deepEqual(await runOperation(documentsSearch, { query: "bees" }, { search: over }, context()), TOO_LARGE);
  const broad: SearchSource = {
    evidence: async () => ({
      key: "k",
      size: { documents: 1, indexed: 1, skipped: 0, reindexPending: 0 },
      volume: Number.MAX_SAFE_INTEGER,
      documents: [],
    }),
    text: async () => new Map(),
  };
  assert.deepEqual(await runOperation(documentsSearch, { query: "bees" }, { search: broad }, context()), TOO_LARGE);
});

test("a refusal run in the same process keeps Core's error as its cause, never in the answer", async () => {
  const limit = new SearchLimitError("maxIndexDocuments", 1, 2);
  const over: SearchSource = { evidence: async () => Promise.reject(limit), text: async () => new Map() };
  const input = { query: "bees", match: "auto" as const, limit: 10 };
  await assert.rejects(runParsed(documentsSearch, { search: over }, input, context()), (error: unknown) => {
    assert.ok(error instanceof OperationRefusal);
    assert.equal(error.code, "result_too_large");
    assert.equal(error.cause, limit);
    return true;
  });
  await assert.rejects(
    runParsed(documentsSearch, { search: await source(DOCS) }, { ...input, cursor: "not-a-cursor" }, context()),
    (error: unknown) => error instanceof OperationRefusal && error.code === "invalid_input" && (error.cause as Error).name === "SearchInputError",
  );
  assert.deepEqual(await runOperation(documentsSearch, { query: "bees" }, { search: over }, context()), TOO_LARGE);
});

test("input outside the schema, or a request Core refuses, is invalid input", async () => {
  const search = await source(DOCS);
  for (const input of [
    {},
    { query: "" },
    { query: "x".repeat(1025) },
    { query: "   " },
    { query: "bees", match: "some" },
    { query: "bees", limit: 51 },
    { query: "bees", cursor: "not-a-cursor" },
    { query: "bees", facets: ["owner"] },
    { query: "bees", section: "documents" },
    { query: "bees", bundleId: "a.b" },
  ])
    assert.deepEqual(await runOperation(documentsSearch, input, { search }, context()), INVALID, JSON.stringify(input));
});

test("a page too large for the bound ends early with a cursor at the cut", async () => {
  const long = Array.from({ length: 50 }, (_, i): [string, Record<string, unknown>, string] => [
    `notes/n${String(i).padStart(2, "0")}`,
    { title: `Bees ${"and honey ".repeat(150)}${i}` },
    `${"bees honey ".repeat(200)}\n`,
  ]);
  const search = await source(long);
  const answer = await runOperation(documentsSearch, { query: "bees honey", limit: 50 }, { search }, context());
  assert.equal(answer.ok, true);
  const data = (answer as { data: { hits: unknown[]; nextCursor?: string; total: number } }).data;
  assert.equal(data.total, 50);
  assert.ok(data.hits.length < 50);
  assert.equal(typeof data.nextCursor, "string");
  assert.ok(new TextEncoder().encode(JSON.stringify(answer)).byteLength <= 64 * 1024);
});

/** The store with the documents in `bad` unparsable on every read path, each failing with `reason`. */
function withUnparsable(store: MemoryBackend, bad: Set<string>, reason = (id: string) => `bad frontmatter in ${id}`) {
  const fail = (id: string) => new MalformedDocumentError(id, new Error(reason(id)));
  return new Proxy(store, {
    get(target, property) {
      if (property === "read") return async (id: string) => (bad.has(id) ? Promise.reject(fail(id)) : target.read(id));
      if (property === "readMany")
        return async (ids: string[]) => {
          const hit = ids.find((id) => bad.has(id));
          return hit ? Promise.reject(fail(hit)) : target.readMany(ids);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
}

test("a search names the documents its source could not read, and still answers the readable hits", async () => {
  const store = new MemoryBackend();
  for (const id of ["notes/good", "notes/broken"])
    await store.write(id, { id, frontmatter: { title: id }, body: "Bees everywhere.\n" });
  const search = await searchSourceFromBackend(withUnparsable(store, new Set(["notes/broken"])));
  const answer = await runOperation(documentsSearch, { query: "bees" }, { search }, context());
  assert.equal(answer.ok, true);
  const data = (answer as { data: Record<string, any> }).data;
  assert.deepEqual(data.hits.map(({ id }: { id: string }) => id), ["notes/good"]);
  assert.equal(data.skipped.length, 1);
  assert.equal(data.skipped[0].id, "notes/broken");
  assert.match(data.skipped[0].reason, /bad frontmatter/);
  assert.equal(data.corpus.skipped, 1);
  // Core's key order: `skipped` after `total`.
  assert.deepEqual(Object.keys(data).slice(0, 4), ["hits", "query", "total", "skipped"]);
  // A source that reads everything answers no `skipped` key at all.
  const clean = await runOperation(documentsSearch, { query: "bees" }, { search: await source(DOCS) }, context());
  assert.equal(Object.hasOwn((clean as { data: object }).data, "skipped"), false);
});

test("many unreadable documents: the first 20 in id order, reasons cut to 300, and the answer fits", async () => {
  const store = new MemoryBackend();
  const bad = new Set<string>();
  // Long ids and reasons that escape to six bytes a character: the largest list the bound admits.
  const segment = "x".repeat(240);
  for (let i = 0; i < 500; i += 1) {
    const id = `broken/${segment}/${String(i).padStart(3, "0")}/${segment}`;
    bad.add(id);
    await store.write(id, { id, frontmatter: {}, body: "" });
  }
  for (let i = 0; i < 50; i += 1) {
    const id = `notes/n${String(i).padStart(2, "0")}`;
    await store.write(id, { id, frontmatter: { title: `Bees ${"and honey ".repeat(150)}` }, body: `${"bees ".repeat(300)}\n` });
  }
  const search = await searchSourceFromBackend(withUnparsable(store, bad, () => "\u0001".repeat(1000)));
  const answer = await runOperation(documentsSearch, { query: "bees", limit: 50 }, { search }, context());
  assert.equal(answer.ok, true);
  const data = (answer as { data: Record<string, any> }).data;
  assert.deepEqual(
    data.skipped.map(({ id }: { id: string }) => id),
    [...bad].sort().slice(0, 20),
  );
  assert.ok(data.skipped.every(({ reason }: { reason: string }) => reason.length === 300));
  assert.equal(data.corpus.skipped, 500);
  assert.ok(data.hits.length >= 1);
  assert.equal(typeof data.nextCursor, "string");
  assert.ok(new TextEncoder().encode(JSON.stringify(answer)).byteLength <= 64 * 1024);
  // The cursor continues past the cut.
  const next = await runOperation(documentsSearch, { query: "bees", limit: 50, cursor: data.nextCursor }, { search }, context());
  assert.equal(next.ok, true);
});

test("a cancelled request answers cancelled", async () => {
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(
    await runOperation(documentsSearch, { query: "bees" }, { search: await source(DOCS) }, context({ signal: aborted.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(documentsSearch.id, "documents.search.v1");
  assert.equal(documentsSearch.maximumInputBytes, 64 * 1024);
  assert.equal(documentsSearch.maximumOutputBytes, 64 * 1024);
  assert.deepEqual(documentsSearch.refusals, ["invalid_input", "result_too_large", "cancelled", "deadline_exceeded", "internal_error"]);
});
