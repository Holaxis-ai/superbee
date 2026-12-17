/**
 * `readTextsAt` answers many `<rev>:<path>` names from a few git processes. Every route through
 * it must return exactly what one `git show` per name returns, which is what it replaced.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readTextsAt, runGit } from "../src/porcelain.js";
import { git } from "./git-harness.js";

function repo(): { dir: string; paths: string[]; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "superbee-read-texts-"));
  git(dir, ["init", "-q", "-b", "board"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "T"]);
  const paths: string[] = [];
  const put = (rel: string, text: string): void => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
    paths.push(rel);
  };
  for (let i = 0; i < 150; i++) put(`cards/v${i % 7}/card-${i}.md`, `---\ntitle: Card ${i}\n---\nBody ${"x".repeat(i)}\n`);
  put("notes/empty.md", "");
  put("notes/no-newline.md", "---\ntitle: T\n---\nends here");
  put("notes/héllo wörld & 日本.md", "---\ntitle: Ünï\n---\n✓ body\n");
  put("notes/a b/c'd\"e.md", "quoted\n");
  put("notes/line\nbreak.md", "a name git cannot take on one line\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "first"]);
  return { dir, paths, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const shown = (dir: string, name: string): string | null => {
  const r = runGit(dir, ["show", name]);
  return r.status === 0 ? r.stdout : null;
};

test("many paths at one commit read as one git show each would", () => {
  const { dir, paths, cleanup } = repo();
  try {
    const names = [...paths.map((p) => `HEAD:${p}`), "HEAD:notes/absent.md", "HEAD:cards", "nosuchrev:notes/empty.md"];
    const texts = readTextsAt(dir, names);
    assert.equal(texts.length, names.length);
    names.forEach((name, index) => assert.equal(texts[index], name === "HEAD:cards" ? null : shown(dir, name), name));
    assert.equal(texts[names.indexOf("HEAD:notes/empty.md")], "");
    assert.equal(texts[names.indexOf("HEAD:notes/absent.md")], null);
    assert.equal(texts[names.indexOf("HEAD:notes/line\nbreak.md")], "a name git cannot take on one line\n");
  } finally {
    cleanup();
  }
});

test("the stage, a few paths, two commits at once and a subdirectory all read the same way", () => {
  const { dir, paths, cleanup } = repo();
  try {
    writeFileSync(path.join(dir, paths[0]!), "staged only\n");
    writeFileSync(path.join(dir, "notes/new.md"), "added\n");
    git(dir, ["add", "-A"]);
    const staged = [...paths, "notes/new.md"].map((p) => `:0:${p}`);
    assert.deepEqual(readTextsAt(dir, staged), staged.map((name) => shown(dir, name)));
    assert.equal(readTextsAt(dir, staged)[0], "staged only\n");

    git(dir, ["commit", "-q", "-m", "second"]);
    const mixed = paths.flatMap((p) => [`HEAD:${p}`, `HEAD~1:${p}`]);
    assert.deepEqual(readTextsAt(dir, mixed), mixed.map((name) => shown(dir, name)));
    assert.equal(readTextsAt(dir, mixed)[1], "---\ntitle: Card 0\n---\nBody \n");

    const few = [`HEAD:${paths[3]}`, "HEAD:notes/absent.md", `HEAD~1:${paths[0]}`];
    assert.deepEqual(readTextsAt(dir, few), few.map((name) => shown(dir, name)));
    assert.deepEqual(readTextsAt(dir, []), []);

    // Paths in a name are from the repository root, wherever git runs.
    const inside = path.join(dir, "cards");
    const rooted = paths.slice(0, 100).map((p) => `HEAD:${p}`);
    assert.deepEqual(readTextsAt(inside, rooted), rooted.map((name) => shown(dir, name)));
  } finally {
    cleanup();
  }
});

test("a blob too large to share a batch is still read", () => {
  const { dir, paths, cleanup } = repo();
  try {
    const large = "y".repeat(17 * 1024 * 1024);
    writeFileSync(path.join(dir, "notes/large.md"), large);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "large"]);
    const names = [...paths.slice(0, 80).map((p) => `HEAD:${p}`), "HEAD:notes/large.md", `HEAD:${paths[90]}`];
    const texts = readTextsAt(dir, names);
    assert.equal(texts[80]!.length, large.length);
    assert.equal(texts[81], shown(dir, names[81]!));
    assert.equal(texts[0], shown(dir, names[0]!));
  } finally {
    cleanup();
  }
});

test("a commit that cannot be listed leaves every name to be resolved on its own", () => {
  const { dir, paths, cleanup } = repo();
  try {
    const names = paths.slice(0, 80).map((p) => `nosuchrev:${p}`);
    assert.deepEqual(readTextsAt(dir, names), names.map(() => null));
  } finally {
    cleanup();
  }
});

test("two paths that differ only in bytes that are not UTF-8 never read as each other", () => {
  const { dir, paths, cleanup } = repo();
  try {
    const blob = (text: string): string => `blob\nmark :${text.length}\ndata ${text.length}\n${text}\n`;
    const stream = Buffer.concat([
      Buffer.from(`${blob("acute")}${blob("grave!")}commit refs/heads/latin\ncommitter T <t@example.com> 0 +0000\ndata 1\nx\nfrom refs/heads/board\nM 100644 :5 notes/caf`),
      Buffer.from([0xe9]),
      Buffer.from(".md\nM 100644 :6 notes/caf"),
      Buffer.from([0xe8]),
      Buffer.from(".md\n\n"),
    ]);
    execFileSync("git", ["-C", dir, "fast-import", "--quiet"], { input: stream });
    const names = [...paths.slice(0, 70).map((p) => `latin:${p}`), "latin:notes/caf�.md"];
    const texts = readTextsAt(dir, names);
    assert.equal(texts.at(-1), shown(dir, names.at(-1)!));
    assert.equal(texts.at(-1), null);
    assert.equal(texts[0], shown(dir, names[0]!));
  } finally {
    cleanup();
  }
});
