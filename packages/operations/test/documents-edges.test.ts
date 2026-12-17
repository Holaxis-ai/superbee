import test from "node:test";
import assert from "node:assert/strict";
import { memoryEdgeSource, type EdgePositionV1, type EdgeReadV1, type EdgeSelectionV1, type EdgeSource } from "@superbee/core/edges";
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
  const asked: Array<[EdgeSelectionV1, number | undefined, EdgePositionV1 | undefined]> = [];
  const edges: EdgeSource = {
    async edges(selection, limit, after) {
      asked.push([selection, limit, after]);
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
    [{ to: { ids: ["people/bob"], prefixes: [] } }, 1000, undefined],
    [{ from: { ids: ["tasks/a"], prefixes: ["tasks/"] }, text: " Bob " }, 1000, undefined],
    [{}, 1000, undefined],
  ]);
});

test("more rows than a page answers next, and next as after reads the rest, each row once", async () => {
  const links = Array.from({ length: 2_345 }, (_, i) => ({
    from: `tasks/${String(Math.floor(i / 700)).padStart(2, "0")}`,
    to: `people/${i % 3}`,
    text: `t${i}`,
    href: "x.md",
  }));
  const ids = [...new Set(links.map(({ from }) => from))];
  const edges = memoryEdgeSource(ids.map((id) => ({ id, title: null, links: links.filter(({ from }) => from === id) })));
  const pages: unknown[][] = [];
  let after: string | undefined;
  for (;;) {
    const answer = await runOperation(documentsEdges, { from: "tasks/", ...(after === undefined ? {} : { after }) }, { edges }, context());
    assert.equal(answer.ok, true);
    if (!answer.ok) return;
    pages.push(answer.data.edges);
    if (answer.data.next === undefined) break;
    after = answer.data.next;
  }
  assert.deepEqual(pages.map((page) => page.length), [1000, 1000, 345]);
  assert.deepEqual(pages.flat(), links.map(({ from, to, text }) => ({ from, to, text })));
});

test("a page whose text would not fit the answer is cut short, its next the source's own", async () => {
  const links = Array.from({ length: 30 }, (_, i) => ({ from: "tasks/a", to: "tasks/b", text: `${i}`.padEnd(100_000, "x"), href: "b.md" }));
  const edges = memoryEdgeSource([{ id: "tasks/a", title: null, links }]);
  const seen: string[] = [];
  let after: string | undefined;
  for (let pages = 1; ; pages++) {
    const answer = await runOperation(documentsEdges, after === undefined ? {} : { after }, { edges }, context());
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 200));
    if (!answer.ok) return;
    assert.ok(answer.data.edges.length <= 10);
    seen.push(...answer.data.edges.map(({ text }) => text));
    if (answer.data.next === undefined) break;
    after = answer.data.next;
    assert.ok(pages < 10);
  }
  assert.deepEqual(seen, links.map(({ text }) => text));
  const huge = memoryEdgeSource([{ id: "tasks/a", title: null, links: [{ ...links[0]!, text: "x".repeat(1024 * 1024) }] }]);
  assert.deepEqual(
    await runOperation(documentsEdges, {}, { edges: huge }, context()),
    refusal("result_too_large", "One link's text is too large to answer."),
  );
});

test("after reaches the source as the position it named", async () => {
  const { edges, asked } = source();
  await runOperation(documentsEdges, { to: "people/bob", after: "12:tasks/a b" }, { edges }, context());
  assert.deepEqual(asked, [[{ to: { ids: ["people/bob"], prefixes: [] } }, 1000, { from: "tasks/a b", ordinal: 12 }]]);
});

test("a source that is not ready, or answers more without next, refuses with its own code, message and retry hint", async () => {
  const cases: Array<[EdgeReadV1, ReturnType<typeof refusal>]> = [
    [{ status: "pending" }, refusal("backend_unavailable", "Links are still being indexed. Try again.", true)],
    [{ status: "uninstalled" }, refusal("links_unavailable", "Links are not indexed for this bundle.")],
    [{ status: "ready", edges: ROWS, more: true }, refusal("internal_error", "The operation could not be completed.")],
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
    { titles: "both" },
    { from: "" },
    { from: "   " },
    { to: "../up" },
    { to: "a//" },
    { from: [] },
    { from: Array.from({ length: 33 }, (_, i) => `a/${i}`) },
    { text: "\uD800" },
    { text: "x".repeat(1025) },
    { bundleId: "a.b" },
    { after: "" },
    { after: "tasks/a" },
    { after: "-1:tasks/a" },
    { after: "01:tasks/a" },
    { after: "1:../up" },
    { after: "99999999999999999:tasks/a" },
    { after: `1:${"a".repeat(1100)}` },
    { after: 1 },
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

test("titles use one distinct endpoint batch, omit missing and untitled documents, and preserve duplicate links", async () => {
  const ids = ["__proto__", "__proto__", "untitled", "missing", "constructor"];
  const links = ids.map((to) => ({ ...ROWS[0]!, to }));
  const { edges } = source({ status: "ready", edges: links, more: false });
  const batches: string[][] = [];
  const titled: EdgeSource = {
    ...edges,
    async heads(request) {
      batches.push([...request]);
      const heads = ["__proto__", "untitled", "constructor", "tasks/a", "unrelated"].map((id) => ({
        id, title: id === "untitled" ? null : "Title " + id, type: "Note",
      }));
      return { status: "ready", heads: new Map(heads.map((head) => [head.id, head])) };
    },
  };
  for (const titles of ["from", "to"] as const) {
    const answer = await runOperation(documentsEdges, { titles }, { edges: titled }, context());
    assert.equal(answer.ok, true);
    if (!answer.ok) return;
    assert.deepEqual(answer.data.edges, links.map(({ from, to, text }) => ({ from, to, text })));
    assert.deepEqual(answer.data.titles, titles === "from"
      ? { "tasks/a": "Title tasks/a" }
      : { ["__proto__"]: "Title __proto__", constructor: "Title constructor" });
  }
  assert.deepEqual(batches, [["tasks/a"], ["__proto__", "untitled", "missing", "constructor"]]);
  const empty = await runOperation(documentsEdges, { titles: "to" }, source({ status: "ready", edges: [], more: false }), context());
  assert.deepEqual(empty, { ok: true, operationId: "documents.edges.v1", data: { edges: [], titles: {} } });
});

test("title bytes cut pages at a link boundary and never return titles beyond that page", async () => {
  const links = ["a", "a", "b", "c"].map((to) => ({ ...ROWS[0]!, to }));
  const title = "界".repeat(200_000);
  const edges = memoryEdgeSource([
    { id: "tasks/a", title: null, links },
    { id: "a", title, links: [] },
    { id: "b", title, links: [] },
    { id: "c", title: title.repeat(2), links: [] },
  ]);
  let after: string | undefined;
  for (const expected of [["a", "a"], ["b"]]) {
    const reply = await runOperation(documentsEdges, { titles: "to", after }, { edges }, context());
    assert.equal(reply.ok, true);
    if (!reply.ok) return;
    assert.deepEqual(reply.data.edges.map(({ to }) => to), expected);
    assert.deepEqual(Object.keys(reply.data.titles!), [expected[0]]);
    assert.ok(reply.data.next);
    after = reply.data.next;
  }
  const huge = await runOperation(documentsEdges, { titles: "to", after }, { edges }, context());
  assert.ok(!huge.ok && huge.error.code === "result_too_large");
});

test("title lookup cannot return partial results when the source is unavailable", async () => {
  const { edges } = source();
  for (const status of ["pending", "uninstalled"] as const) {
    const reply = await runOperation(documentsEdges, { titles: "from" }, {
      edges: { ...edges, heads: async () => ({ status }) },
    }, context());
    assert.ok(!reply.ok && reply.error.code === (status === "pending" ? "backend_unavailable" : "links_unavailable"));
  }
});
