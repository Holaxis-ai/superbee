import test from "node:test";
import assert from "node:assert/strict";
import {
  documentsHistory,
  runOperation,
  type HistoryReader,
  type HistoryVersion,
  type OperationContext,
} from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "documents.history.v1",
  error: { code, message, retryable },
});
const INVALID = refusal("invalid_input", "The operation input is invalid.");

const ROWS: HistoryVersion[] = [3, 2, 1].map((seq) => ({
  seq,
  version: `sha256:${String(seq).repeat(64)}`,
  actor: "person:one",
  timestamp: `2026-11-0${seq}T00:00:00.000Z`,
  ...(seq === 2 ? { agent: "agent:helper" } : {}),
  content: `---\ntitle: v${seq}\n---\n`,
}));

/** A history reader over ROWS, newest first, that records each page it was asked for. */
function reader() {
  const asked: Array<Record<string, unknown>> = [];
  const history: HistoryReader = async (documentId, page) => {
    asked.push({ documentId, ...page, active: typeof page.active });
    if (documentId === "notes/absent") throw Object.assign(new Error("absent"), { code: "ENOENT" });
    const older = ROWS.filter((row) => page.before === undefined || row.seq < page.before);
    const rows = older.slice(0, page.limit).map(({ content, ...row }) => (page.includeContent ? { ...row, content } : row));
    return { versions: rows, more: older.length > page.limit, ...(page.before === undefined ? { total: ROWS.length } : {}) };
  };
  return { history, asked };
}

test("a first page answers versions newest first, the lineage's total, and no content unless asked", async () => {
  const { history, asked } = reader();
  const answer = await runOperation(documentsHistory, { documentId: "notes/one" }, { history }, context());
  assert.equal(
    JSON.stringify((answer as { data: unknown }).data),
    JSON.stringify({
      documentId: "notes/one",
      versions: [
        { seq: 3, version: ROWS[0]!.version, actor: "person:one", timestamp: ROWS[0]!.timestamp },
        { seq: 2, version: ROWS[1]!.version, actor: "person:one", timestamp: ROWS[1]!.timestamp, agent: "agent:helper" },
        { seq: 1, version: ROWS[2]!.version, actor: "person:one", timestamp: ROWS[2]!.timestamp },
      ],
      more: false,
      total: 3,
    }),
  );
  assert.deepEqual(asked, [{ documentId: "notes/one", limit: 20, active: "function" }]);
});

test("a later page passes before, answers more, and never carries total", async () => {
  const { history, asked } = reader();
  const answer = await runOperation(
    documentsHistory,
    { documentId: "notes/one", before: 3, limit: 1, includeContent: true },
    { history },
    context(),
  );
  assert.deepEqual((answer as { data: unknown }).data, {
    documentId: "notes/one",
    versions: [{ ...ROWS[1] }],
    more: true,
  });
  assert.deepEqual(asked, [{ documentId: "notes/one", limit: 1, before: 3, includeContent: true, active: "function" }]);
  // A reader that reports total on a later page does not reach the answer.
  const always: HistoryReader = async () => ({ versions: [], more: false, total: 9 });
  const later = await runOperation(documentsHistory, { documentId: "notes/one", before: 2 }, { history: always }, context());
  assert.equal(Object.hasOwn((later as { data: object }).data, "total"), false);
});

test("an absent document is document_not_found", async () => {
  assert.deepEqual(
    await runOperation(documentsHistory, { documentId: "notes/absent" }, reader(), context()),
    refusal("document_not_found", "The document was not found."),
  );
});

test("content asked for and missing from a row is internal_error, never an answer without it", async () => {
  const history: HistoryReader = async () => ({ versions: [{ ...ROWS[0]!, content: undefined }], more: false });
  assert.deepEqual(
    await runOperation(documentsHistory, { documentId: "notes/one", includeContent: true }, { history }, context()),
    refusal("internal_error", "The operation could not be completed."),
  );
});

test("input outside the schema is refused before the reader is asked", async () => {
  const history: HistoryReader = async () => assert.fail("the reader must not be asked");
  for (const input of [
    {},
    { documentId: "../escape" },
    { documentId: "notes/one", limit: 0 },
    { documentId: "notes/one", limit: 101 },
    { documentId: "notes/one", before: 0 },
    { documentId: "notes/one", before: Number.MAX_SAFE_INTEGER + 2 },
    { documentId: "notes/one", includeContent: false },
  ])
    assert.deepEqual(await runOperation(documentsHistory, input, { history }, context()), INVALID, JSON.stringify(input));
});

test("the reader's liveness check stops a cancelled request", async () => {
  const during = new AbortController();
  const history: HistoryReader = async (_id, page) => {
    during.abort();
    page.active!();
    return { versions: [], more: false };
  };
  assert.deepEqual(
    await runOperation(documentsHistory, { documentId: "notes/one" }, { history }, context({ signal: during.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
});

test("an answer over 1 MiB is result_too_large", async () => {
  const big = "x".repeat(20 * 1024);
  const history: HistoryReader = async () => ({
    versions: Array.from({ length: 60 }, (_, i) => ({ ...ROWS[0]!, seq: 60 - i, content: big })),
    more: true,
  });
  assert.deepEqual(
    await runOperation(documentsHistory, { documentId: "notes/one", limit: 60, includeContent: true }, { history }, context()),
    refusal("result_too_large", "The operation result exceeds its safe size limit."),
  );
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(documentsHistory.id, "documents.history.v1");
  assert.equal(documentsHistory.maximumInputBytes, 64 * 1024);
  assert.equal(documentsHistory.maximumOutputBytes, 1024 * 1024);
  assert.deepEqual(documentsHistory.refusals, [
    "invalid_input",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
});
