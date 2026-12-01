// What a door that replaces a document whole, with only what its caller authors (the CLI's
// `doc write`), may set and read: Core decides the managed frontmatter as its overwrite does
// (`managed: "core"`), and each refusal of a new id carries Core's own error behind it.
import test from "node:test";
import assert from "node:assert/strict";
import { mutateDocument } from "@superbee/core/document-mutation";
import { FilesystemIdentityAliasError, InvalidInputError, NonCanonicalDocumentIdError } from "@superbee/core/storage";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { KindRegistry } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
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
  "notes/updated": { frontmatter: { type: "Note", title: "Updated", superbee_updated_by: "human:bo" }, body: "Updated.\n" },
};

/** Writes the replacements below twice: through Core's whole overwrite, and through the replace
 * with `managed: "core"` at the version read. */
const REPLACEMENTS: { id: keyof typeof STORED; frontmatter: Record<string, unknown>; body: string; actor?: string; authors?: true }[] = [
  { id: "notes/verified", frontmatter: { type: "Note", title: "Verified" }, body: "Verified.\n" },
  { id: "notes/verified", frontmatter: { type: "Note", title: "Verified 2", topic: "x" }, body: "Changed.\n" },
  { id: "notes/acted", frontmatter: { type: "Note", title: "Acted" }, body: "Acted.\n" },
  { id: "notes/acted", frontmatter: { type: "Note", title: "Acted" }, body: "Acted.\n", actor: "human:bo" },
  { id: "notes/acted", frontmatter: { type: "Note", title: "Acted" }, body: "Acted.\n", actor: "human:ada" },
  { id: "notes/updated", frontmatter: { type: "Note", title: "Updated" }, body: "Updated.\n", actor: "human:bo" },
  { id: "notes/updated", frontmatter: { type: "Note", title: "Updated" }, body: "Updated.\n" },
  { id: "notes/updated", frontmatter: { type: "Note", title: "Updated", timestamp: "2026-10-01T00:00:00Z" }, body: "Updated.\n" },
  // A door whose caller authors the timestamp, here sending none: Core compares it all the same.
  { id: "notes/updated", frontmatter: { type: "Note", title: "Updated" }, body: "Updated.\n", authors: true },
];

test("with managed: core, a replace saves what Core's whole overwrite saves, a no-op included, on OKF 0.1 and 0.2", async () => {
  const unchanged: string[] = [];
  for (const edition of ["0.1", "0.2"] as const)
    for (const { id, frontmatter, body, actor, authors } of REPLACEMENTS) {
      const label = `${edition} ${id} ${JSON.stringify(frontmatter)} ${actor ?? ""} ${authors ?? ""}`;
      const authored = authors === true || Object.hasOwn(frontmatter, "timestamp");
      const core = await bundle(edition, STORED);
      const registry: KindRegistry = await loadKinds({ root: "/", backend: core });
      const overwritten = await mutateDocument({
        bundle: { root: "/", backend: core },
        id,
        registry,
        mode: "overwrite",
        strict: true,
        ...(actor ? { actor } : {}),
        ...(authored ? { compareTimestamp: true } : {}),
        now: () => NOW,
        buildCandidate: () => ({ frontmatter: structuredClone(frontmatter) as OkfDocument["frontmatter"], body }),
      });
      const store = await bundle(edition, STORED);
      const answer = await runOperation(
        documentsReplace,
        { documentId: id, expectedVersion: (await store.read(id)).version, frontmatter, body },
        { store, managed: "core", allowTypeChange: true, ...(authored ? { authoredTimestamp: true } : {}), ...(actor ? { actor } : {}) },
        context(),
      );
      assert.equal(answer.ok, true, label);
      const data = (answer as { data: { version: string; changed: boolean } }).data;
      assert.equal(data.changed, overwritten.changed, label);
      assert.equal(data.version, overwritten.version, label);
      assert.deepEqual(await store.read(id), await core.read(id), label);
      if (!data.changed) unchanged.push(label);
    }
  // A resend that differs from the stored document only in what Core stamps or attributes.
  assert.ok(unchanged.length >= 2, unchanged.join("; "));
});

test("with managed: core, a stored verified (0.1) and actor (0.2) not resent are gone; kept is the default", async () => {
  for (const [edition, id, field] of [["0.1", "notes/verified", "verified"], ["0.2", "notes/acted", "actor"]] as const) {
    for (const managed of [undefined, "keep", "core"] as const) {
      const store = await bundle(edition, STORED);
      const input = { documentId: id, expectedVersion: (await store.read(id)).version, frontmatter: { type: "Note", title: "Changed" }, body: "Changed.\n" };
      const answer = await runOperation(documentsReplace, input, { store, ...(managed ? { managed } : {}) }, context());
      assert.equal(answer.ok, true);
      assert.equal(Object.hasOwn((await store.read(id)).doc.frontmatter, field), managed !== "core", `${edition} ${managed}`);
    }
  }
});

test("on OKF 0.3, managed: core keeps the stored managed fields, as keep does", async () => {
  const keep = await bundle("0.3", STORED);
  const core = await bundle("0.3", STORED);
  const input = async (store: MemoryBackend) => ({
    documentId: "notes/acted",
    expectedVersion: (await store.read("notes/acted")).version,
    frontmatter: { type: "Note", title: "Changed" },
    body: "Acted.\n",
  });
  const kept = await runOperation(documentsReplace, await input(keep), { store: keep }, context());
  const decided = await runOperation(documentsReplace, await input(core), { store: core, managed: "core" }, context());
  assert.deepEqual(decided, kept);
  assert.equal((await core.read("notes/acted")).doc.frontmatter.actor, "human:bo");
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

test("on OKF 0.3, an authored timestamp is kept as sent, as Core keeps it; 0.2 still refuses one it cannot read", async () => {
  for (const [edition, ok] of [["0.3", true], ["0.2", false]] as const) {
    const store = await bundle(edition, {});
    const answer = await runOperation(
      documentsCreate,
      { documentId: "notes/new", expectAbsent: true, frontmatter: { type: "Note", timestamp: "yesterday" }, body: "x" },
      { store, authoredTimestamp: true },
      context(),
    );
    assert.equal(answer.ok, ok, edition);
    if (ok) assert.equal((await store.read("notes/new")).doc.frontmatter.timestamp, "yesterday");
  }
});
