// `documents.edges.v1` over Core's edge source and over a door's own index: Core's rows lose their
// href; a door's rows are answered as they are, so an extra field fails the answer's schema.
import test from "node:test";
import assert from "node:assert/strict";
import { memoryEdgeSource } from "@superbee/core/edges";
import { documentsEdges, runOperation, type OperationContext } from "../dist/index.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

test("Core's rows are answered with from, to and text, in code point order", async () => {
  const edges = memoryEdgeSource([
    { id: "b", title: null, links: [{ from: "b", to: "a", text: "x", href: "a.md" }] },
    { id: "a", title: null, links: [{ from: "a", to: "b", text: "y", href: "b.md" }] },
  ]);
  assert.deepEqual(await runOperation(documentsEdges, {}, { edges }, context()), {
    ok: true,
    operationId: "documents.edges.v1",
    data: { edges: [{ from: "a", to: "b", text: "y" }, { from: "b", to: "a", text: "x" }] },
  });
});

test("a door's row with a field the answer does not admit fails the seal, href included", async () => {
  const readEdges = async () => ({ status: "ready" as const, edges: [{ from: "a", to: "b", text: "y", href: "b.md" }] });
  const answer = await runOperation(documentsEdges, {}, { readEdges }, context());
  assert.equal(answer.ok, false);
  assert.equal(!answer.ok && answer.error.code, "internal_error");
});
