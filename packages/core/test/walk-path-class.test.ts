import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { filesystemDocumentStamp } from "../src/backend.js";
import { initBundle } from "../src/index.js";
import { FilesystemBackend, localInventoryFingerprint } from "../src/filesystem.js";

// The class a watcher acts on must agree with what the walk actually returns, row by row.
const ROWS = [
  { file: "docs/a.md", walkClass: "markdown", listed: "doc" },
  { file: "scratch.log", walkClass: "other", listed: "blob" },
  { file: "views/board.html", walkClass: "other", listed: "blob" },
  { file: "shouted.MD", walkClass: "markdown", listed: null },
  { file: ".git/index", walkClass: "hidden", listed: null },
  { file: ".git/refs.md", walkClass: "hidden", listed: null },
  { file: "docs/.tmp-write", walkClass: "hidden", listed: null },
  { file: ".hidden/views/deep.html", walkClass: "hidden", listed: null },
] as const;

test("classifyChangedPath agrees with what the filesystem walk lists", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-walk-class-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initBundle(root, { okfVersion: "0.2" });
  for (const { file } of ROWS) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), file.endsWith(".md") ? "---\ntype: Doc\n---\n" : "x");
  }
  const backend = new FilesystemBackend(root);
  const docs = await backend.list();
  const blobs = await backend.listBlobs();
  for (const { file, walkClass, listed } of ROWS) {
    assert.equal(backend.classifyChangedPath(file), walkClass, file);
    assert.equal(docs.includes(file.replace(/\.md$/u, "")), listed === "doc", `${file} as a document`);
    assert.equal(blobs.includes(file), listed === "blob", `${file} as a blob`);
  }
});

test("scoped listings descend only into directories that can match a lexical prefix", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-prefix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = new FilesystemBackend(root);
  for (const dir of ["docs/a", "docs/ab", "docs/z", "other/deep", ".private"]) {
    await mkdir(path.join(root, dir), { recursive: true });
    for (const name of ["x.md.md", "index.md", "photo.jpg"]) await writeFile(path.join(root, dir, name), "");
  }
  const docs = await backend.list();
  const blobs = await backend.listBlobs();
  const reads = t.mock.method(fs, "readdir");
  for (const prefix of ["docs/a", "docs/a/", "docs/ab/x.md", "docs/a/ph", "docs/absent", "../other", ".private/"]) {
    assert.deepEqual(await backend.list(prefix), docs.filter(id => id.startsWith(prefix)));
    assert.deepEqual(await backend.listBlobs(prefix), blobs.filter(key => key.startsWith(prefix)));
  }
  const visited = new Set(reads.mock.calls.map(({ arguments: [dir] }) => path.relative(root, String(dir))));
  assert.deepEqual(visited, new Set(["", "docs", path.join("docs", "a"), path.join("docs", "ab")]));
});

test("classifyChangedPath normalizes a Windows separator and leaves an empty path visible", () => {
  const backend = new FilesystemBackend("/superbee-walk-class-test");
  assert.equal(backend.classifyChangedPath(".git\\index"), "hidden");
  assert.equal(backend.classifyChangedPath("docs\\a.md"), "markdown");
  assert.equal(backend.classifyChangedPath(""), "other");
});

test("the inventory hint covers only listed documents, root metadata and selected blobs, without opening files", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = new FilesystemBackend(root);
  const fingerprint = () => localInventoryFingerprint(backend, ["pages/", "views/"]);
  const write = async (file: string, body = "x") => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  };
  const watched = ["docs/a.md.md", "index.md", "views/app/main.js", "pages/page.html"];
  for (const file of watched) await write(file);

  // Admit the fixture volume on Linux regardless of the CI runner's mount.
  if (process.platform === "linux") t.mock.method(fs, "statfs", async () => ({ type: 0xef53 }));
  const now = Date.now;
  let settled = true;
  t.mock.method(Date, "now", () => settled ? now() + 4_000 : 0);
  const open = t.mock.method(fs, "open");
  let before = await fingerprint();
  if (process.platform !== "linux" && !await filesystemDocumentStamp(backend, "docs/a.md")) {
    assert.equal(before, undefined);
    return;
  }
  assert.equal(typeof before, "string");
  for (const file of ["log.md", "docs/index.md", "views/skip.MD", "views/.tmp", "other/app.js"]) await write(file);
  assert.equal(await fingerprint(), before);
  for (const file of watched) {
    await write(file, "changed");
    const after = await fingerprint();
    assert.equal(typeof after, "string");
    assert.notEqual(after, before, file);
    before = after;
  }
  assert.equal(open.mock.callCount(), 0);

  // Hold all stamp fields still through a rename. Only the exact listed path changes.
  const original = path.join(root, "docs/a.md.md");
  const frozen = await fs.lstat(original, { bigint: true });
  const lstat = fs.lstat;
  t.mock.method(fs, "lstat", (...args: Parameters<typeof fs.lstat>) =>
    args[0] === path.join(root, "docs/a.md") ? Promise.resolve(frozen) : lstat(...args));
  await fs.rename(original, path.join(root, "docs/a.md"));
  const renamed = await fingerprint();
  assert.equal(typeof renamed, "string");
  assert.notEqual(renamed, before);
  settled = false;
  assert.equal(await fingerprint(), renamed, "the passage of time is not an edit");
});

test("the inventory hint defers to authoritative reads for custom backends and unknown stamps", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  class CustomBackend extends FilesystemBackend {}
  const backend = new FilesystemBackend(root);
  assert.equal(await localInventoryFingerprint(new CustomBackend(root), []), undefined);
  assert.equal(await localInventoryFingerprint(new Proxy(backend, {}), []), undefined);
  await writeFile(path.join(root, "a.md"), "x");
  t.mock.method(fs, "lstat", async () => { throw Object.assign(new Error(), { code: "EACCES" }); });
  assert.equal(await localInventoryFingerprint(backend, []), undefined);
});
