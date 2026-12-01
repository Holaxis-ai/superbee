// The spellings a create refuses: ids that are not canonical, and ids that would share a file or a
// folder with a stored document or blob on a case-insensitive or normalizing filesystem. Run in
// the host-class lane too (`test:host-class`), since the ids differ only by case or Unicode form.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import { documentsCreate, documentsCreateContract, runOperation, type OperationContext } from "../dist/index.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

async function bundle(): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note" }, body: "" });
  await store.writeBlob("assets/logo.png", new Uint8Array([1, 2, 3]), { contentType: "image/png" });
  return store;
}

const run = (store: StorageBackend, documentId: string) =>
  runOperation(documentsCreate, { documentId, expectAbsent: true, frontmatter: { type: "Note" }, body: "" }, { store }, context());
const refused = (code: string) => ({
  ok: false,
  operationId: "documents.create.v1",
  error: {
    code,
    message: (documentsCreateContract.messages as Record<string, string>)[code],
    retryable: false,
    writeState: "not_applied",
  },
});

test("an id not in Unicode NFC is document_id_not_canonical, and nothing is written", async () => {
  const store = await bundle();
  assert.deepEqual(await run(store, "notes/café"), refused("document_id_not_canonical"));
  assert.deepEqual(await store.list("notes/"), ["notes/one"]);
});

test("an id that differs from a stored document or folder only by case is document_id_collision", async () => {
  const store = await bundle();
  assert.deepEqual(await run(store, "Notes/One"), refused("document_id_collision"));
  // The same folder spelled another way, beside a different name.
  assert.deepEqual(await run(store, "NOTES/two"), refused("document_id_collision"));
  // A stored blob's folder counts too: the export carries blobs beside the documents.
  assert.deepEqual(await run(store, "Assets/readme"), refused("document_id_collision"));
  assert.deepEqual(await store.list(), ["notes/one"]);
});

test("the exact stored id is the create's own refusal, document_exists, not a collision", async () => {
  const store = await bundle();
  const answer = await run(store, "notes/one");
  assert.equal(answer.ok, false);
  assert.equal((answer as { error: { code: string } }).error.code, "document_exists");
});

test("on a filesystem bundle: a folder held under another spelling is document_id_collision, never an unknown outcome", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "documents-create-fs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "index.md"), '---\nokf_version: "0.2"\n---\n');
  // An empty folder: no document or blob lists it, so only the filesystem itself can see the clash.
  await mkdir(path.join(dir, "Drafts"));
  const caseInsensitive = (await stat(path.join(dir, "DRAFTS")).catch(() => null)) !== null;
  const store = new FilesystemBackend(dir);

  const reserved = await run(store, "Index");
  assert.equal((reserved as { error: { code: string } }).error.code, "invalid_input");
  assert.equal((reserved as { error: { writeState: string } }).error.writeState, "not_applied");
  assert.deepEqual(await readdir(dir), ["Drafts", "index.md"]);

  const answer = await run(store, "drafts/x");
  if (caseInsensitive) {
    assert.deepEqual(answer, refused("document_id_collision"));
    assert.deepEqual(await readdir(path.join(dir, "Drafts")), []);
  } else {
    assert.equal(answer.ok, true);
  }
});
