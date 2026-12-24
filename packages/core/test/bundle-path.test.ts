// What a file in a bundle is, by its name, and that a folder, a store in memory and the reads over
// them give one answer. A Git sync and a publish plan run the same rows in packages/cli/test/document-names.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { classifyBundlePath, planIndexProjection, query, queryHeads, type SkippedDoc } from "../src/index.js";
import { queryEdges } from "../src/engine.js";
import { filesystemDocumentStamp } from "../src/backend.js";
import { InvalidInputError } from "../src/errors.js";
import { FilesystemBackend, localInventoryFingerprint } from "../src/filesystem.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { searchSourceFromBackend } from "../src/search/index.js";
import { BAD_NAME_ROWS, DOCUMENT_ROWS, NAME_ROWS } from "./bundle-path-names.js";

const ids = (rows: readonly { id?: string }[]): string[] => rows.map((row) => row.id!).sort();

async function folder(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "okf-names-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const { file } of NAME_ROWS) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), "---\ntype: Note\ntitle: t\n---\nwords\n");
  }
  return root;
}

test("each name is one thing", () => {
  for (const { file, kind, id } of NAME_ROWS) {
    const found = classifyBundlePath(file);
    assert.deepEqual([found.kind, "id" in found ? found.id : undefined], [kind, id], JSON.stringify(file));
  }
});

test("a store in memory takes exactly the names that are documents", async () => {
  const store = new MemoryBackend();
  for (const { id } of DOCUMENT_ROWS) await store.write(id!, { id: id!, frontmatter: { type: "Note" }, body: "" });
  for (const { id } of BAD_NAME_ROWS) await assert.rejects(store.write(id!, { id: id!, frontmatter: { type: "Note" }, body: "" }), InvalidInputError);
  assert.deepEqual((await store.list()).sort(), ids(DOCUMENT_ROWS));
});

test("a folder's reads leave each bad name out and report it, and read every document", async (t) => {
  const root = await folder(t);
  const backend = new FilesystemBackend(root);
  const bundle = { root, backend };
  assert.deepEqual((await backend.list()).sort(), ids([...DOCUMENT_ROWS, ...BAD_NAME_ROWS]));
  assert.deepEqual((await backend.list("notes/spec.md/")), ["notes/spec.md/part"]);

  const readers: Record<string, (onSkip: (row: SkippedDoc) => void) => Promise<string[]>> = {
    query: async (onSkip) => (await query(bundle, {}, { onSkip })).map((doc) => doc.id),
    queryHeads: async (onSkip) => (await queryHeads(bundle, {}, { onSkip })).map((head) => head.id),
    edges: async (onSkip) => { await queryEdges(backend, {}, { onSkip }); return ids(DOCUMENT_ROWS); },
    search: async (onSkip) => {
      const found = await (await searchSourceFromBackend(backend)).evidence(["words"], {}, { maxInstances: 100 });
      for (const row of found.skipped ?? []) onSkip(row);
      return found.documents.map((document) => document.id);
    },
  };
  for (const [name, read] of Object.entries(readers)) {
    const skipped: SkippedDoc[] = [];
    assert.deepEqual((await read((row) => skipped.push(row))).sort(), ids(DOCUMENT_ROWS), name);
    assert.deepEqual(ids(skipped), ids(BAD_NAME_ROWS), name);
    assert.ok(skipped.every((row) => row.reason.startsWith("rename the file")), name);
  }
  await assert.rejects(queryHeads(bundle), (error: Error) => error instanceof InvalidInputError && error.message.includes("rename the file"));
  for (const { id } of BAD_NAME_ROWS) {
    await assert.rejects(backend.read(id!), InvalidInputError);
    assert.equal(await filesystemDocumentStamp(backend, id!), undefined);
  }
});

test("a bad name does not end the watcher's cheap check of a folder", async (t) => {
  const root = await folder(t);
  const backend = new FilesystemBackend(root);
  if (await filesystemDocumentStamp(backend, "notes/plain") === undefined) return t.skip("no stamps on this volume");
  const before = await localInventoryFingerprint(backend, []);
  assert.equal(typeof before, "string");
  await rm(path.join(root, "notes/spec.md"), { recursive: true });
  assert.notEqual(await localInventoryFingerprint(backend, []), before);
});

test("a generated index counts a bad name and writes nothing into its folder", () => {
  const skipped = BAD_NAME_ROWS.map(({ file, id }) => ({ id: id!, reason: (classifyBundlePath(file) as { reason: string }).reason }));
  const { targets } = planIndexProjection("b", [], skipped);
  assert.deepEqual(targets.map((target) => target.dir), [""]);
  assert.match(targets[0]!.body, new RegExp(`${skipped.length} unreadable document`));
});
