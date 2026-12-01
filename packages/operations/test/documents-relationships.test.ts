import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { RelationshipPageReader } from "@superbee/core/relationships";
import {
  documentsRelationships,
  documentsRelationshipsContract,
  runOperation,
  type OperationContext,
  type RelationshipsPorts,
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
  operationId: "documents.relationships.v1",
  error: { code, message, retryable },
});
const INVALID = refusal("invalid_input", "The operation input is invalid.");
const NOT_FOUND = refusal("document_not_found", "The document was not found.");
const VERSION = `sha256:${"a".repeat(64)}`;

async function bundle(extra: Record<string, { title?: string; body: string }> = {}) {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  const docs: Record<string, { title?: string; body: string }> = {
    "people/bob": { title: "Bob", body: "Sees [Ann](ann.md), [Ann](ann.md) twice, [again](ann.md), [me](bob.md) and [gone](gone.md).\n" },
    "people/ann": { title: "  ", body: "Knows [Bob](bob.md).\n" },
    ...extra,
  };
  for (const [id, { title, body }] of Object.entries(docs))
    await store.write(id, { id, frontmatter: { type: "Person", ...(title === undefined ? {} : { title }) }, body });
  return store;
}
const ports = (store: MemoryBackend, more: Partial<RelationshipsPorts> = {}): RelationshipsPorts => ({
  store,
  listDocumentIds: () => store.list(),
  ...more,
});
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  return (answer as { data: any }).data;
};

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(documentsRelationshipsContract.id, "documents.relationships.v1");
  assert.deepEqual(documentsRelationshipsContract.refusals, [
    "invalid_input",
    "backend_unavailable",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
  assert.equal(documentsRelationshipsContract.maximumOutputBytes, 128 * 1024);
});

test("from the graph: each neighbor, direction and label once, no self-links or missing documents, titles trimmed or the id", async () => {
  const store = await bundle();
  const page = data(await runOperation(documentsRelationships, { documentId: "people/bob" }, ports(store), context()));
  assert.deepEqual(page, {
    // In the graph's order: links by their source's id.
    links: [
      { documentId: "people/ann", title: "people/ann", label: "Bob", direction: "incoming" },
      { documentId: "people/ann", title: "people/ann", label: "Ann", direction: "outgoing" },
      { documentId: "people/ann", title: "people/ann", label: "again", direction: "outgoing" },
    ],
  });
  const ann = data(await runOperation(documentsRelationships, { documentId: "people/ann" }, ports(store), context()));
  assert.deepEqual(ann.links.map((link: { title: string; label: string; direction: string }) => [link.title, link.label, link.direction]), [
    ["Bob", "Bob", "outgoing"],
    ["Bob", "Ann", "incoming"],
    ["Bob", "again", "incoming"],
  ]);
});

test("from the graph: pages of 30 continue with a cursor bound to the graph and the document", async () => {
  const many = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`notes/n${String(i).padStart(2, "0")}`, { title: `N${i}`, body: "[Bob](../people/bob.md)\n" }]));
  const store = await bundle(many);
  const first = data(await runOperation(documentsRelationships, { documentId: "people/bob" }, ports(store), context()));
  assert.equal(first.links.length, 30);
  assert.deepEqual(Object.keys(first.next), ["readIdentity", "documentId", "offset"]);
  assert.deepEqual({ documentId: first.next.documentId, offset: first.next.offset }, { documentId: "people/bob", offset: 30 });
  const second = data(await runOperation(documentsRelationships, { documentId: "people/bob", cursor: first.next }, ports(store), context()));
  assert.equal(second.links.length, 8);
  assert.equal(second.next, undefined);
  assert.deepEqual(await runOperation(documentsRelationships, { documentId: "people/ann", cursor: first.next }, ports(store), context()), INVALID);
  // A changed bundle is another graph: its cursor no longer reads.
  await store.write("notes/new", { id: "notes/new", frontmatter: { title: "New" }, body: "" });
  assert.deepEqual(await runOperation(documentsRelationships, { documentId: "people/bob", cursor: first.next }, ports(store), context()), INVALID);
  // An index cursor means nothing to the graph.
  const indexCursor = { bundleId: "team", documentId: "people/bob", after: { direction: "incoming", documentId: "people/ann", labelKey: VERSION } };
  assert.deepEqual(await runOperation(documentsRelationships, { documentId: "people/bob", cursor: indexCursor }, ports(store), context()), INVALID);
});

test("from the graph: an absent document is document_not_found; the graph's own refusals keep its words", async () => {
  const store = await bundle();
  assert.deepEqual(await runOperation(documentsRelationships, { documentId: "people/zed" }, ports(store), context()), NOT_FOUND);
  assert.deepEqual(
    await runOperation(documentsRelationships, { documentId: "people/bob" }, { store }, context()),
    refusal("backend_unavailable", "The bundle backend is unavailable.", true),
  );
});

test("from an index: its rows as a page, a cursor that names the bundle, and only the index answers", async () => {
  const store = await bundle();
  const calls: unknown[][] = [];
  const read: RelationshipPageReader = async (...args) => {
    calls.push(args);
    if (args[0] === "people/zed") return { status: "not_found" };
    if (args[0] === "people/new") return { status: "pending" };
    return {
      status: "ready",
      rows: [
        { direction: "outgoing", documentId: "people/ann", labelKey: VERSION, label: "Ann", title: null },
        { direction: "outgoing", documentId: "people/cy", labelKey: VERSION, label: "x".repeat(300), title: " Cy " },
      ],
      more: args[2] === undefined,
    };
  };
  let validated = 0;
  const indexed = ports(store, { readRelationshipPage: read, bundleId: "team", validateSnapshot: async () => void validated++ });
  const first = data(await runOperation(documentsRelationships, { documentId: "people/bob" }, indexed, context()));
  assert.deepEqual(first, {
    links: [
      { documentId: "people/ann", title: "people/ann", label: "Ann", direction: "outgoing" },
      { documentId: "people/cy", title: "Cy", label: "x".repeat(256), direction: "outgoing" },
    ],
    next: { bundleId: "team", documentId: "people/bob", after: { documentId: "people/cy", labelKey: VERSION, direction: "outgoing" } },
  });
  const second = data(await runOperation(documentsRelationships, { documentId: "people/bob", cursor: first.next }, indexed, context()));
  assert.equal(second.next, undefined);
  assert.deepEqual(calls, [
    ["people/bob", 30, undefined],
    ["people/bob", 30, first.next.after],
  ]);
  assert.equal(validated, 2);
  for (const cursor of [
    { ...first.next, bundleId: "other" },
    { ...first.next, documentId: "people/ann" },
    { readIdentity: VERSION, documentId: "people/bob", offset: 30 },
  ])
    assert.deepEqual(await runOperation(documentsRelationships, { documentId: "people/bob", cursor }, indexed, context()), INVALID);
  assert.deepEqual(await runOperation(documentsRelationships, { documentId: "people/zed" }, indexed, context()), NOT_FOUND);
  assert.deepEqual(
    await runOperation(documentsRelationships, { documentId: "people/new" }, indexed, context()),
    refusal("backend_unavailable", "Relationships are still being indexed. Try again.", true),
  );
});

test("input outside the schema is refused", async () => {
  const store = await bundle();
  for (const input of [{}, { documentId: "../up" }, { documentId: "a", cursor: { offset: 1 } }, { documentId: "a", cursor: { readIdentity: VERSION, documentId: "a", offset: 0 } }, { documentId: "a", cursor: { bundleId: "-x", documentId: "a", after: { direction: "incoming", documentId: "b", labelKey: VERSION } } }, { documentId: "a", extra: 1 }])
    assert.deepEqual(await runOperation(documentsRelationships, input, ports(store), context()), INVALID, JSON.stringify(input));
});
