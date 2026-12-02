// A whole-document replace keeps the stored managed frontmatter, and each refusal of a new id
// carries Core's own error behind it.
import test from "node:test";
import assert from "node:assert/strict";
import { FilesystemIdentityAliasError, InvalidInputError, NonCanonicalDocumentIdError } from "@superbee/core/storage";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OkfDocument } from "@superbee/core/storage";
import { OperationRefusal, documentsCreate, documentsReplace, runOperation, runParsed, type OperationContext } from "../dist/index.js";

const NOW = "2026-11-30T12:00:00.000Z";
const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});
type Edition = "0.1" | "0.2" | "0.3";

/** A bundle on `edition` holding `stored` (each with that edition's clock). */
async function bundle(edition: Edition, stored: Record<string, { frontmatter: OkfDocument["frontmatter"]; body: string }>) {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  await store.write("conventions/note", {
    id: "conventions/note",
    frontmatter: { type: "Convention", title: "Note", governs: "Note", fields: { required: [], optional: ["topic"] } },
    body: "",
  });
  const clock = edition === "0.1" ? { timestamp: "2026-11-01T00:00:00.000Z" } : { generated: { by: "process:superbee", at: "2026-11-01T00:00:00.000Z" } };
  for (const [id, doc] of Object.entries(stored)) await store.write(id, { id, frontmatter: { ...doc.frontmatter, ...clock }, body: doc.body });
  return store;
}

const STORED = {
  "notes/verified": { frontmatter: { type: "Note", title: "Verified", topic: "x", verified: true }, body: "Verified.\n" },
  "notes/acted": { frontmatter: { type: "Note", title: "Acted", actor: "human:bo" }, body: "Acted.\n" },
};

test("a replace keeps the managed fields the stored document carries, as stored, on every edition", async () => {
  for (const [edition, id, field] of [["0.1", "notes/verified", "verified"], ["0.2", "notes/acted", "actor"], ["0.3", "notes/acted", "actor"]] as const) {
    const store = await bundle(edition, STORED);
    const before = (await store.read(id)).doc.frontmatter[field];
    const input = { documentId: id, expectedVersion: (await store.read(id)).version, frontmatter: { type: "Note", title: "Changed" }, body: "Changed.\n" };
    const answer = await runOperation(documentsReplace, input, { store }, context());
    assert.equal(answer.ok, true, edition);
    assert.deepEqual((await store.read(id)).doc.frontmatter[field], before, edition);
  }
});

/** What a create of `documentId` throws, run as a door in the same process runs it. */
async function refusedCreate(store: MemoryBackend, documentId: string): Promise<OperationRefusal> {
  try {
    await runParsed(documentsCreate, { store }, { documentId, expectAbsent: true, frontmatter: { type: "Note" }, body: "x" }, context());
  } catch (error) {
    assert.ok(error instanceof OperationRefusal);
    return error;
  }
  assert.fail(`created ${documentId}`);
}

test("a create's refusal of a reserved id carries Core's error: its reserved-file refusal, or the file it spells another way", async () => {
  const store = await bundle("0.2", {});
  const exact = await refusedCreate(store, "index");
  assert.equal(exact.code, "invalid_input");
  assert.ok(exact.cause instanceof InvalidInputError);
  assert.equal((exact.cause as Error).message, "'index' maps to a reserved file (index.md); use the index/log accessors, not writeDoc.");
  const variant = await refusedCreate(store, "Index");
  assert.ok(variant.cause instanceof FilesystemIdentityAliasError);
  assert.equal(variant.cause.existing, "index.md");
  assert.equal(variant.cause.suggestedPath, "index.md");
  // No log.md is stored, so no stored file is named: the operation's own words stand.
  const log = await refusedCreate(store, "Log");
  assert.equal(log.code, "invalid_input");
  assert.equal(log.cause, undefined);
});

test("a create's refusal of a non-canonical id carries Core's error with the spelling to use, or the document it names", async () => {
  const store = await bundle("0.2", { "notes/café": { frontmatter: { type: "Note" }, body: "" } });
  const fresh = await refusedCreate(store, "notes/résumé");
  assert.equal(fresh.code, "document_id_not_canonical");
  assert.ok(fresh.cause instanceof NonCanonicalDocumentIdError);
  assert.equal(fresh.cause.suggestedId, "notes/résumé");
  const taken = await refusedCreate(store, "notes/café");
  assert.ok(taken.cause instanceof NonCanonicalDocumentIdError);
  assert.equal(taken.cause.existingId, "notes/café");
  assert.equal(taken.cause.suggestedId, undefined);
});

test("a create's case collision carries Core's error naming the stored path to use instead", async () => {
  const store = await bundle("0.2", { "notes/one": { frontmatter: { type: "Note" }, body: "" } });
  const file = await refusedCreate(store, "notes/One");
  assert.equal(file.code, "document_id_collision");
  assert.ok(file.cause instanceof FilesystemIdentityAliasError);
  assert.equal(file.cause.suggestedPath, "notes/one.md");
  assert.match(file.cause.message, /file 'one\.md' already exists/);
  const folder = await refusedCreate(store, "Notes/two");
  assert.ok(folder.cause instanceof FilesystemIdentityAliasError);
  assert.equal(folder.cause.suggestedPath, "notes/two.md");
  assert.match(folder.cause.message, /folder 'notes' already exists/);
});
