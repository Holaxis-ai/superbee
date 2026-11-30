import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { InvalidInputError, MalformedDocumentError, type StorageBackend } from "@superbee/core/storage";
import { documentsRead, runOperation, type OperationContext } from "../dist/index.js";

// The shared sync fixtures record the bytes a hosted door answers today; the bare operation must
// answer the same bytes for the same document.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../core/test/fixtures/hosted-sync-v1/${name}.json`, import.meta.url), "utf8"),
  ) as { response: { body: string } };

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

async function storeWith(id: string, frontmatter: Record<string, unknown>, body: string): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  await store.write(id, { id, frontmatter, body });
  return store;
}

/** A store whose read fails the way an engine or adapter fails. */
function failingStore(error: unknown): StorageBackend {
  return { read: async () => Promise.reject(error) } as unknown as StorageBackend;
}

test("a bare read answers the exact envelope, bytes and key order of the shared fixture", async () => {
  const store = await storeWith("notes/one", { type: "Note" }, "one\n");
  const answer = await runOperation(documentsRead, { documentId: "notes/one" }, { store }, context());
  assert.equal(JSON.stringify(answer), fixture("run-200-read-ok").response.body);
  assert.deepEqual(Object.keys(answer), ["ok", "operationId", "data"]);
});

test("an absent document answers the fixture's refusal bytes", async () => {
  const answer = await runOperation(documentsRead, { documentId: "notes/absent" }, { store: new MemoryBackend() }, context());
  assert.equal(JSON.stringify(answer), fixture("run-200-read-document-not-found").response.body);
});

const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "documents.read.v1",
  error: { code, message, retryable },
});

test("each engine failure maps to the refusal code a hosted door gives today", async () => {
  const cases: Array<[string, unknown, ReturnType<typeof refusal>]> = [
    [
      "ENOENT",
      Object.assign(new Error("absent"), { code: "ENOENT" }),
      refusal("document_not_found", "The document was not found."),
    ],
    ["InvalidInputError", new InvalidInputError("bad"), refusal("invalid_input", "The operation input is invalid.")],
    [
      "MalformedDocumentError",
      new MalformedDocumentError("notes/one", "bad frontmatter"),
      refusal("validation_failed", "Stored bundle data failed validation."),
    ],
    ["anything else", new Error("boom"), refusal("internal_error", "The operation could not be completed.")],
  ];
  for (const [name, error, expected] of cases) {
    const answer = await runOperation(documentsRead, { documentId: "notes/one" }, { store: failingStore(error) }, context());
    assert.deepEqual(answer, expected, name);
  }
});

test("the engine's own read rule refuses a reserved file as invalid input", async () => {
  const answer = await runOperation(documentsRead, { documentId: "index" }, { store: new MemoryBackend() }, context());
  assert.deepEqual(answer, refusal("invalid_input", "The operation input is invalid."));
});

test("input outside the schema is refused before the store is touched", async () => {
  const store = failingStore(new Error("must not be read"));
  for (const input of [
    {},
    { documentId: "" },
    { documentId: "../escape" },
    { documentId: "a".repeat(513) },
    { documentId: "notes/one", bundleId: "notes.a" },
    "notes/one",
    null,
    { documentId: "notes/one", padding: "x".repeat(70_000) },
  ]) {
    const answer = await runOperation(documentsRead, input, { store }, context());
    assert.deepEqual(answer, refusal("invalid_input", "The operation input is invalid."), JSON.stringify(input)?.slice(0, 60));
  }
});

test("a cancelled or expired request answers cancelled or deadline_exceeded", async () => {
  const store = await storeWith("notes/one", { type: "Note" }, "one\n");
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(
    await runOperation(documentsRead, { documentId: "notes/one" }, { store }, context({ signal: aborted.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
  assert.deepEqual(
    await runOperation(documentsRead, { documentId: "notes/one" }, { store }, context({ deadline: new Date(0) })),
    refusal("deadline_exceeded", "The operation deadline was exceeded.", true),
  );
  // Cancelled while the store is reading: the request's state wins over the store's failure.
  const during = new AbortController();
  const slow = {
    read: async () => {
      during.abort();
      throw new Error("connection reset");
    },
  } as unknown as StorageBackend;
  assert.deepEqual(
    await runOperation(documentsRead, { documentId: "notes/one" }, { store: slow }, context({ signal: during.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
});

test("an answer over the byte bound is refused as result_too_large; one at the bound is not", async () => {
  const limit = documentsRead.maximumOutputBytes;
  assert.equal(limit, 1024 * 1024);
  const probe = await storeWith("notes/big", {}, "");
  const empty = await runOperation(documentsRead, { documentId: "notes/big" }, { store: probe }, context());
  const overhead = new TextEncoder().encode(JSON.stringify(empty)).byteLength;

  const atBound = await storeWith("notes/big", {}, "x".repeat(limit - overhead));
  const fits = await runOperation(documentsRead, { documentId: "notes/big" }, { store: atBound }, context());
  assert.equal(fits.ok, true);
  assert.equal(new TextEncoder().encode(JSON.stringify(fits)).byteLength, limit);

  const over = await storeWith("notes/big", {}, "x".repeat(limit - overhead + 1));
  assert.deepEqual(
    await runOperation(documentsRead, { documentId: "notes/big" }, { store: over }, context()),
    refusal("result_too_large", "The operation result exceeds its safe size limit."),
  );
});

test("frontmatter deeper than the canonical serializer admits is result_too_large", async () => {
  let deep: Record<string, unknown> = { leaf: true };
  for (let depth = 0; depth < 20; depth += 1) deep = { nested: deep };
  const store = {
    read: async () => ({
      doc: { id: "notes/deep", frontmatter: deep, body: "" },
      version: `sha256:${"a".repeat(64)}`,
    }),
  } as unknown as StorageBackend;
  assert.deepEqual(
    await runOperation(documentsRead, { documentId: "notes/deep" }, { store }, context()),
    refusal("result_too_large", "The operation result exceeds its safe size limit."),
  );
});

test("an answer that breaks its own schema is internal_error, never sent", async () => {
  const store = {
    read: async () => ({ doc: { id: "notes/one", frontmatter: {}, body: "" }, version: "v1" }),
  } as unknown as StorageBackend;
  assert.deepEqual(
    await runOperation(documentsRead, { documentId: "notes/one" }, { store }, context()),
    refusal("internal_error", "The operation could not be completed."),
  );
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(documentsRead.id, "documents.read.v1");
  assert.equal(documentsRead.maximumInputBytes, 64 * 1024);
  assert.deepEqual(documentsRead.refusals, [
    "invalid_input",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
});
