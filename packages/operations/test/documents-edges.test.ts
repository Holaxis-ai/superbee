import test from "node:test";
import assert from "node:assert/strict";
import type { EdgeReadV1, EdgeSelectionV1, EdgeSource } from "@superbee/core/edges";
import { documentsEdges, runOperation, type OperationContext } from "../dist/index.js";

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
  { from: "tasks/a", to: "people/bob", text: "Bob", href: "../people/bob.md" },
  { from: "tasks/b", to: "people/bob", text: "owner", href: "../people/bob.md" },
];

function source(answer: EdgeReadV1 = { status: "ready", edges: ROWS, more: false }) {
  const asked: Array<[EdgeSelectionV1, number | undefined]> = [];
  const edges: EdgeSource = {
    async edges(selection, limit) {
      asked.push([selection, limit]);
      return answer;
    },
    heads: async () => ({ status: "uninstalled" }),
    walk: async () => ({ status: "uninstalled" }),
  };
  return { edges, asked };
}

test("the source's rows are the answer without their href, and the selectors reach it as facets of ids and prefixes", async () => {
  const { edges, asked } = source();
  const answer = await runOperation(documentsEdges, { to: "people/bob" }, { edges }, context());
  assert.deepEqual(answer, {
    ok: true,
    operationId: "documents.edges.v1",
    data: { edges: ROWS.map(({ from, to, text }) => ({ from, to, text })) },
  });
  await runOperation(documentsEdges, { from: ["tasks/", "tasks/a", "tasks/a"], text: " Bob " }, { edges }, context());
  await runOperation(documentsEdges, {}, { edges }, context());
  assert.deepEqual(asked, [
    [{ to: { ids: ["people/bob"], prefixes: [] } }, 1000],
    [{ from: { ids: ["tasks/a"], prefixes: ["tasks/"] }, text: " Bob " }, 1000],
    [{}, 1000],
  ]);
});

test("a source that is not ready, or has more rows than the limit, refuses with its own code, message and retry hint", async () => {
  const cases: Array<[EdgeReadV1, ReturnType<typeof refusal>]> = [
    [{ status: "pending" }, refusal("backend_unavailable", "Links are still being indexed. Try again.", true)],
    [{ status: "uninstalled" }, refusal("links_unavailable", "Links are not indexed for this bundle.")],
    [
      { status: "ready", edges: [], more: true },
      refusal("result_too_large", "More than 1000 links match, or their text is too large. Narrow the selectors."),
    ],
  ];
  for (const [read, expected] of cases)
    assert.deepEqual(await runOperation(documentsEdges, {}, source(read), context()), expected, JSON.stringify(read));
});

test("selectors outside the schema are refused before the source is asked", async () => {
  const edges: EdgeSource = {
    edges: async () => assert.fail("the source must not be asked"),
    heads: async () => assert.fail("the source must not be asked"),
    walk: async () => assert.fail("the source must not be asked"),
  };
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
      await runOperation(documentsEdges, input, { edges }, context()),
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
