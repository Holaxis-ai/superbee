// One badly named file must not stop a team. Core's rows of names (packages/core/test/
// bundle-path-names.ts) go through a Git sync from both clones and a publish plan: each shares what a
// reader can read, and holds and names what no document can be called.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { CliError } from "../src/errors.js";
import { list } from "../src/commands/list.js";
import { search } from "../src/commands/search.js";
import { status } from "../src/commands/status.js";
import { sync } from "../src/commands/sync.js";
import { planPublish } from "../src/hosted/publish-plan.js";
import { git, makeTwoCloneTopology, type BoardRepo } from "../../board-git/test/git-harness.js";
import { BAD_NAME_ROWS, DOCUMENT_ROWS, NAME_ROWS } from "../../core/test/bundle-path-names.js";
import { withIsolatedUserEnv } from "./support/user-env.js";

type Json = Record<string, any>;
const BAD_IDS = BAD_NAME_ROWS.map((row) => row.id!).sort();
const DOC = "---\ntype: Note\ntitle: t\n---\nwords\n";
const BROKEN = "---\ntitle: a: b: c\n---\n";

async function put(root: string, file: string, text = DOC): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), text);
}

async function capture(home: string, run: (stdout: (text: string) => void) => Promise<void>): Promise<{ out: Json; exit: number; err?: CliError }> {
  const out: string[] = [];
  let err: CliError | undefined;
  try {
    await withIsolatedUserEnv(home, () => run((text) => void out.push(text)));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    err = error;
  }
  return { out: out.length > 0 ? JSON.parse(out.join("")) : {}, exit: err?.exitCode ?? 0, ...(err ? { err } : {}) };
}

async function clones(t: TestContext) {
  const topo = await makeTwoCloneTopology();
  t.after(() => topo.cleanup());
  const one = async (repo: BoardRepo) => {
    const home = await mkdtemp(path.join(tmpdir(), "sb-names-home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    return { ...repo, home, sync: () => capture(home, (stdout) => sync(["--dir", repo.root, "--json"], { stdout })) };
  };
  const [a, b] = [await one(topo.a), await one(topo.b)];
  const shared = () => git(a.root, ["--git-dir", topo.origin, "ls-tree", "-r", "-z", "--name-only", "board"]).split("\0").filter(Boolean);
  return { a, b, shared };
}
type Clone = Awaited<ReturnType<typeof clones>>["a"];

/** Every whole-bundle read works and names exactly these files. */
async function readsName(clone: Clone, bad: readonly string[]): Promise<void> {
  const noPull = async () => undefined;
  const listed = await capture(clone.home, (stdout) => list(["--dir", clone.board, "--json", "--limit", "0"], { stdout, autoPull: noPull } as never));
  const health = await capture(clone.home, (stdout) => status(["--dir", clone.board, "--json"], { stdout, home: clone.home, autoPull: noPull }));
  const found = await capture(clone.home, (stdout) => search(["words", "--dir", clone.board, "--json"], { stdout }));
  assert.deepEqual([listed.exit, health.exit, found.exit], [0, 0, 0]);
  for (const rows of [listed.out.skipped, health.out.malformed_docs?.rows, found.out.skipped] as Json[][]) {
    assert.deepEqual((rows ?? []).map((row) => row.id).sort(), [...bad].sort());
    for (const row of rows ?? []) assert.match(row.reason, /rename the file/);
  }
}

test("a Git sync holds a new bad name until it is renamed: nothing goes out, their changes come in, and a hidden folder is ignored", async (t) => {
  const { a, b, shared } = await clones(t);
  await put(b.board, "good.md");
  assert.equal((await b.sync()).exit, 0);
  const before = shared();
  for (const { file, kind } of NAME_ROWS) await put(b.board, file, kind === "hidden" ? BROKEN : DOC);
  // Renaming a document to a bad name must not take it from the others.
  await mkdir(path.join(b.board, "moved.md"));
  await rename(path.join(b.board, "good.md"), path.join(b.board, "moved.md/good.md"));

  for (const round of ["first", "again"]) {
    assert.equal((await a.sync()).exit, 0);
    await put(a.board, `theirs-${round}.md`);
    assert.equal((await a.sync()).exit, 0);
    const { out, exit, err } = await b.sync();
    assert.equal(exit, 5, `${round}: ${err?.message}`);
    assert.deepEqual(out.held_documents.map((row: Json) => [row.id, row.reason]).sort(), [...BAD_IDS, "moved.md/good"].sort().map((id) => [id, "bad_name"]), round);
    assert.deepEqual([out.sent, out.sync], [0, "held: nothing was committed or pushed"]);
    for (const row of out.held_documents) assert.match(row.detail, /rename the file/);
    assert.ok(existsSync(path.join(b.board, `theirs-${round}.md`)), "their change arrives meanwhile");
  }
  assert.deepEqual(shared().sort(), [...before, "theirs-first.md", "theirs-again.md"].sort());
  await readsName(a, []);
  await readsName(b, [...BAD_IDS, "moved.md/good"]);

  for (const [index, { file }] of BAD_NAME_ROWS.entries()) await rename(path.join(b.board, file), path.join(b.board, `renamed-${index}.md`));
  await rename(path.join(b.board, "moved.md/good.md"), path.join(b.board, "good.md"));
  const fixed = await b.sync();
  assert.equal(fixed.exit, 0, fixed.err?.message);
  for (const { file } of NAME_ROWS.filter((row) => row.kind !== "bad_name")) assert.ok(shared().includes(file), file);
});

test("a bad name staged by hand no longer holds a sync once the file is renamed", async (t) => {
  const { b, shared } = await clones(t);
  await put(b.board, "notes/spec.md/part.md");
  git(b.board, ["add", "-A"]);
  assert.equal((await b.sync()).exit, 5);
  git(b.board, ["add", "-A"]);
  await rename(path.join(b.board, "notes/spec.md/part.md"), path.join(b.board, "notes/part.md"));
  assert.equal((await b.sync()).exit, 0);
  assert.ok(shared().includes("notes/part.md"));
});

test("a staged bad name below a teammate's new document does not take that document from the others", async (t) => {
  const { a, b, shared } = await clones(t);
  await put(a.board, "notes/spec.md", DOC.replace("words", "theirs"));
  assert.equal((await a.sync()).exit, 0);
  await put(b.board, "notes/spec.md/part.md");
  git(b.board, ["add", "-A"]);
  assert.equal((await b.sync()).exit, 5);
  await rename(path.join(b.board, "notes/spec.md/part.md"), path.join(b.board, "notes/part.md"));
  assert.equal((await b.sync()).exit, 0);
  assert.equal((await a.sync()).exit, 0);
  for (const file of ["notes/spec.md", "notes/part.md"]) assert.ok(shared().includes(file), file);
  assert.match(await readFile(path.join(a.board, "notes/spec.md"), "utf8"), /theirs/);
});

test("a bad name already on the board stops nobody, and is edited, renamed and removed through sync", async (t) => {
  const { a, b, shared } = await clones(t);
  for (const { file } of BAD_NAME_ROWS) await put(b.board, file);
  git(b.board, ["add", "-A"]);
  git(b.board, ["commit", "-qm", "from an older version"]);
  git(b.board, ["push", "-q", "origin", "board"]);

  for (const clone of [a, b]) {
    assert.equal((await clone.sync()).exit, 0);
    await readsName(clone, BAD_IDS);
    await put(clone.board, `from-${clone === a ? "a" : "b"}.md`);
    const sent = await clone.sync();
    assert.deepEqual([sent.exit, sent.out.sent], [0, 1]);
  }
  const [first, ...others] = BAD_NAME_ROWS;
  await appendFile(path.join(a.board, first!.file), "more\n");
  assert.deepEqual([(await a.sync()).exit, git(a.board, ["status", "--porcelain"])], [0, ""]);
  await rename(path.join(a.board, first!.file), path.join(a.board, "good.md"));
  for (const { file } of others) await rm(path.join(a.board, file));
  assert.equal((await a.sync()).exit, 0);
  assert.equal((await b.sync()).exit, 0);
  assert.ok(shared().includes("good.md"));
  await readsName(a, []);
  await readsName(b, []);
});

test("a new bad name in a commit made by hand holds the push until it is renamed", async (t) => {
  const { b, shared } = await clones(t);
  await put(b.board, "notes/spec.md/part.md");
  git(b.board, ["add", "-A"]);
  git(b.board, ["commit", "-qm", "by hand"]);
  const held = await b.sync();
  assert.deepEqual([held.exit, held.out.held_documents[0].id, held.out.sent], [5, "notes/spec.md/part", 0]);
  assert.ok(!shared().some((file) => file.includes("spec.md")));
  await rename(path.join(b.board, "notes/spec.md/part.md"), path.join(b.board, "part.md"));
  assert.equal((await b.sync()).exit, 0);
  assert.ok(shared().includes("part.md"));
});

test("a publish plan stops on each bad name and carries the documents", async (t) => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "sb-names-publish-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, "index.md", "---\nokf_version: '0.2'\n---\n# b\n");
  for (const { file } of NAME_ROWS) await put(folder, file);
  const plan = await planPublish(folder, { history: false, documentInputBytes: null });
  assert.deepEqual(plan.blockers.filter((row) => row.reason === "unsafe_id").map((row) => row.path).sort(), BAD_NAME_ROWS.map((row) => row.file).sort());
  assert.ok(plan.documents.every((doc) => DOCUMENT_ROWS.some((row) => row.id === doc.id)));
  assert.ok(plan.documents.some((doc) => doc.id === "notes/plain"));
});
