// Update, replace and delete name a stored document. On a case-insensitive or normalizing
// filesystem, an id spelled another way than the stored one is the store's own refusal before it
// writes: document_id_collision, nothing saved, never an unknown outcome. Run in the host-class lane
// too (`test:host-class`), since the ids differ only by case or Unicode form.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import {
  documentsDelete,
  documentsReplace,
  documentsUpdate,
  runOperation,
  type OperationContext,
} from "../dist/index.js";
import { localPorts } from "../dist/local.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

test("on a filesystem bundle, an id held under another spelling is never written and never an unknown outcome", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "document-writes-fs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "index.md"), '---\nokf_version: "0.2"\n---\n');
  await mkdir(path.join(dir, "notes"));
  await writeFile(path.join(dir, "notes", "one.md"), "---\ntype: Note\ntitle: One\n---\nBody.\n");
  const caseInsensitive = (await stat(path.join(dir, "NOTES")).catch(() => null)) !== null;
  const store = new FilesystemBackend(dir);
  const ports = localPorts(store);
  const { version } = await store.read("notes/one");

  const answers = [
    await runOperation(documentsUpdate, { documentId: "Notes/one", expectedVersion: version, setFields: { title: "x" } }, ports, context()),
    await runOperation(documentsReplace, { documentId: "notes/ONE", expectedVersion: version, frontmatter: { type: "Note" }, body: "" }, ports, context()),
    await runOperation(documentsDelete, { documentId: "NOTES/one", expectedVersion: version }, ports, context()),
  ];
  for (const [index, answer] of answers.entries()) {
    // Where spellings are distinct ids, the delete names a document that is not there: already gone
    // is a success that removed nothing.
    if (index === 2 && !caseInsensitive) {
      const { ok, data } = answer as { ok: boolean; data: { changed: boolean; deleted: boolean } };
      assert.equal(ok, true);
      assert.deepEqual({ changed: data.changed, deleted: data.deleted }, { changed: false, deleted: true });
      continue;
    }
    const { error } = answer as { ok: false; error: { code: string; writeState: string } };
    assert.equal(error.code, caseInsensitive ? "document_id_collision" : "document_not_found");
    assert.equal(error.writeState, "not_applied");
  }
  assert.equal((await store.read("notes/one")).version, version);
});

test("an id not in Unicode NFC names no stored document: an update is document_not_found, a delete removes nothing", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "document-writes-nfc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "index.md"), '---\nokf_version: "0.2"\n---\n');
  await mkdir(path.join(dir, "notes"));
  await writeFile(path.join(dir, "notes", "one.md"), "---\ntype: Note\n---\n");
  const store = new FilesystemBackend(dir);
  const ports = localPorts(store);
  const { version } = await store.read("notes/one");
  const decomposed = "notes/cafe\u0301";
  const updated = await runOperation(documentsUpdate, { documentId: decomposed, expectedVersion: version, setFields: { title: "x" } }, ports, context());
  const { error } = updated as { ok: false; error: { code: string; writeState: string } };
  assert.equal(error.code, "document_not_found");
  assert.equal(error.writeState, "not_applied");
  assert.deepEqual(await runOperation(documentsDelete, { documentId: decomposed, expectedVersion: version }, ports, context()), {
    ok: true,
    operationId: "documents.delete.v1",
    data: { documentId: decomposed, changed: false, deleted: true },
  });
  assert.deepEqual(await store.list(), ["notes/one"]);
});
