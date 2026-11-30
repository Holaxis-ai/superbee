import test from "node:test";
import assert from "node:assert/strict";
import { bundlesFolder, refusalFor, runOperation, type FolderLister, type OperationContext } from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "bundles.folder.v1",
  error: { code, message, retryable },
});
const INVALID = refusal("invalid_input", "The operation input is invalid.");

/** A folder listing that records what it was asked. */
function lister(pages: Record<string, { entries: string[]; next?: string }>) {
  const calls: unknown[][] = [];
  const listFolder: FolderLister = async (...args) => {
    calls.push(args);
    return pages[`${args[0]}|${args[1]}`] ?? { entries: [] };
  };
  return { listFolder, calls };
}

test("a folder page answers its entries and next, and passes the folder, after and section through", async () => {
  const { listFolder, calls } = lister({
    "|": { entries: ["notes/", "tasks/", "readme"] },
    "tasks|": { entries: ["a", "b"], next: "b" },
    "tasks|b": { entries: ["c"] },
  });
  const root = await runOperation(bundlesFolder, {}, { listFolder }, context());
  assert.equal(JSON.stringify(root), '{"ok":true,"operationId":"bundles.folder.v1","data":{"entries":["notes/","tasks/","readme"]}}');
  const first = await runOperation(bundlesFolder, { folder: "tasks" }, { listFolder }, context());
  assert.deepEqual((first as { data: unknown }).data, { entries: ["a", "b"], next: "b" });
  assert.deepEqual(Object.keys((first as { data: object }).data), ["entries", "next"]);
  const last = await runOperation(bundlesFolder, { folder: "tasks", after: "b", section: "documents" }, { listFolder }, context());
  assert.deepEqual((last as { data: unknown }).data, { entries: ["c"] });
  assert.deepEqual(calls, [
    ["", "", {}],
    ["tasks", "", {}],
    ["tasks", "b", { section: "documents" }],
  ]);
});

test("input outside the schema is refused before the listing is asked", async () => {
  const listFolder: FolderLister = async () => assert.fail("the listing must not be asked");
  for (const input of [
    { folder: "../up" },
    { folder: "a/" },
    { after: "a/b" },
    { after: "x".repeat(514) },
    { section: "elsewhere" },
    { bundleId: "a.b" },
  ])
    assert.deepEqual(await runOperation(bundlesFolder, input, { listFolder }, context()), INVALID, JSON.stringify(input));
});

test("a page that breaks the answer's schema (over 25 entries, an unsafe entry) is internal_error", async () => {
  const internal = refusal("internal_error", "The operation could not be completed.");
  for (const page of [
    { entries: Array.from({ length: 26 }, (_, i) => `n${i}`) },
    { entries: ["a/b"] },
    { entries: ["ok"], next: "../x" },
  ])
    assert.deepEqual(await runOperation(bundlesFolder, {}, { listFolder: async () => page }, context()), internal);
});

test("a listing failure is the door's to map; unmapped it is internal_error", async () => {
  const failure = new Error("index offline");
  const listFolder: FolderLister = async () => Promise.reject(failure);
  assert.deepEqual(
    await runOperation(bundlesFolder, {}, { listFolder }, context()),
    refusal("internal_error", "The operation could not be completed."),
  );
  const doorAnswer = { ok: false as const, operationId: "bundles.folder.v1", error: { code: "door_code", message: "m", retryable: true } };
  assert.deepEqual(
    refusalFor(bundlesFolder, failure, context(), { refuse: (error) => (error === failure ? doorAnswer : undefined) }),
    doorAnswer,
  );
});

test("a request cancelled while the listing runs answers cancelled", async () => {
  const during = new AbortController();
  const listFolder: FolderLister = async () => {
    during.abort();
    return { entries: [] };
  };
  assert.deepEqual(
    await runOperation(bundlesFolder, {}, { listFolder }, context({ signal: during.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(bundlesFolder.id, "bundles.folder.v1");
  assert.equal(bundlesFolder.maximumInputBytes, 64 * 1024);
  assert.equal(bundlesFolder.maximumOutputBytes, 32 * 1024);
  assert.deepEqual(bundlesFolder.refusals, ["invalid_input", "result_too_large", "cancelled", "deadline_exceeded", "internal_error"]);
});

test("a page with a key the schema does not name is internal_error, not a page with the key dropped", async () => {
  const listFolder: FolderLister = async () => ({ entries: ["a"], cursor: "x" }) as never;
  assert.deepEqual(
    await runOperation(bundlesFolder, {}, { listFolder }, context()),
    refusal("internal_error", "The operation could not be completed."),
  );
});
