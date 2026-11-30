import test from "node:test";
import assert from "node:assert/strict";
import {
  documentsEdges,
  runOperation,
  type EdgeRead,
  type EdgeReader,
  type EdgeSelection,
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
  operationId: "documents.edges.v1",
  error: { code, message, retryable },
});

const ROWS = [
  { from: "tasks/a", to: "people/bob", text: "Bob" },
  { from: "tasks/b", to: "people/bob", text: "owner" },
];

function reader(answer: EdgeRead = { status: "ready", edges: ROWS }) {
  const asked: Array<[EdgeSelection, number]> = [];
  const readEdges: EdgeReader = async (selection, limit) => {
    asked.push([selection, limit]);
    return answer;
  };
  return { readEdges, asked };
}

test("the index's rows are the answer, and the selectors reach it as facets of ids and prefixes", async () => {
  const { readEdges, asked } = reader();
  const answer = await runOperation(documentsEdges, { to: "people/bob" }, { readEdges }, context());
  assert.equal(JSON.stringify(answer), JSON.stringify({ ok: true, operationId: "documents.edges.v1", data: { edges: ROWS } }));
  await runOperation(
    documentsEdges,
    { from: ["tasks/", "tasks/a", "tasks/a"], text: " Bob " },
    { readEdges },
    context(),
  );
  await runOperation(documentsEdges, {}, { readEdges }, context());
  assert.deepEqual(asked, [
    [{ to: { ids: ["people/bob"], prefixes: [] } }, 1000],
    [{ from: { ids: ["tasks/a"], prefixes: ["tasks/"] }, text: " Bob " }, 1000],
    [{}, 1000],
  ]);
});

test("an index that is not ready refuses with its own code, message and retry hint", async () => {
  const cases: Array<[EdgeRead["status"], ReturnType<typeof refusal>]> = [
    ["pending", refusal("backend_unavailable", "Links are still being indexed. Try again.", true)],
    ["uninstalled", refusal("links_unavailable", "Links are not indexed for this bundle.")],
    [
      "too_large",
      refusal("result_too_large", "More than 1000 links match, or their text is too large. Narrow the selectors."),
    ],
  ];
  for (const [status, expected] of cases)
    assert.deepEqual(
      await runOperation(documentsEdges, {}, reader({ status } as EdgeRead), context()),
      expected,
      status,
    );
});

test("more than 1000 rows from an index breaks the answer's schema: internal_error, never a cut", async () => {
  const edges = Array.from({ length: 1001 }, (_, i) => ({ from: `a/${i}`, to: "b", text: "t" }));
  assert.deepEqual(
    await runOperation(documentsEdges, {}, reader({ status: "ready", edges }), context()),
    refusal("internal_error", "The operation could not be completed."),
  );
});

test("selectors outside the schema are refused before the index is asked", async () => {
  const readEdges: EdgeReader = async () => assert.fail("the index must not be asked");
  for (const input of [
    { from: "" },
    { from: "   " },
    { to: "../up" },
    { to: "a//" },
    { from: [] },
    { from: Array.from({ length: 33 }, (_, i) => `a/${i}`) },
    { text: "\uD800" },
    { text: "x".repeat(1025) },
    { bundleId: "a.b" },
  ])
    assert.deepEqual(
      await runOperation(documentsEdges, input, { readEdges }, context()),
      refusal("invalid_input", "The operation input is invalid."),
      JSON.stringify(input),
    );
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(documentsEdges.id, "documents.edges.v1");
  assert.equal(documentsEdges.maximumInputBytes, 64 * 1024);
  assert.equal(documentsEdges.maximumOutputBytes, 1024 * 1024);
  assert.deepEqual(documentsEdges.refusals, [
    "invalid_input",
    "backend_unavailable",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
    "links_unavailable",
  ]);
});
