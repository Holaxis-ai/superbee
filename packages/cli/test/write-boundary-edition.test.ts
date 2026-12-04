/**
 * What a person sees when the bundle root changes edition after a command chose its rules and
 * before the document is written: the command refuses with STALE_HEAD (exit 5) and writes nothing.
 * A command that already retries a lost race without a caller version retries this too, and the
 * retry reads the edition the root declares now.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FilesystemBackend, initBundle, writeDocVersioned } from "@superbee/core";

import { doc } from "../src/commands/doc.js";
import { link } from "../src/commands/link.js";
import { CliError } from "../src/errors.js";

const MESSAGE = "The bundle edition changed. Retry against its current declaration.";
const root = (edition: string) => `---\nokf_version: '${edition}'\n---\n# Bundle\n`;

async function bundle(edition: string): Promise<{ dir: string; backend: FilesystemBackend; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-edition-boundary-cli-"));
  await initBundle(dir, { okfVersion: edition as "0.2" | "0.3" });
  const backend = new FilesystemBackend(dir);
  return { dir, backend, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Another writer rewrites the root just before the first write of `id` (a lock wait away from it). */
async function withRootChangeBeforeWrite(id: string, to: string, body: () => Promise<void>): Promise<number> {
  const original = FilesystemBackend.prototype.write;
  let changes = 0;
  FilesystemBackend.prototype.write = async function (this: FilesystemBackend, target, d, options) {
    if (target === id && changes === 0) {
      changes += 1;
      await this.writeReserved("", "index.md", root(to));
    }
    return original.call(this, target, d, options);
  };
  try {
    await body();
  } finally {
    FilesystemBackend.prototype.write = original;
  }
  return changes;
}

const staleHead = (error: unknown) => {
  assert.ok(error instanceof CliError, String(error));
  assert.equal(error.code, "STALE_HEAD");
  assert.equal(error.exitCode, 5);
  assert.equal(error.message, MESSAGE);
  return true;
};

const quiet = { readStdin: async () => undefined, stdout: () => {} };

test("doc write: a new document is refused when the root moves 0.2 to 0.3 before the write, and nothing is created", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const changed = await withRootChangeBeforeWrite("notes/new", "0.3", () =>
      assert.rejects(() => doc(["write", "notes/new", "--type", "Note", "--title", "New", "--body", "Text.", "--dir", dir, "--json"], quiet), staleHead));
    assert.equal(changed, 1);
    assert.equal(await backend.exists("notes/new"), false);
  } finally {
    await cleanup();
  }
});

test("doc update --expected-version: refused when the root moves 0.3 to 0.2 before the write, and nothing changes", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const { version } = await writeDocVersioned({ root: dir }, { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
    await backend.writeReserved("", "index.md", root("0.3"));
    await withRootChangeBeforeWrite("notes/a", "0.2", () =>
      assert.rejects(() => doc(["update", "notes/a", "--title", "B", "--expected-version", version, "--dir", dir, "--json"], quiet), staleHead));
    assert.equal((await backend.read("notes/a")).version, version);
  } finally {
    await cleanup();
  }
});

test("doc update without a version: the retry reads the new edition, and an unknown one is refused with nothing written", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const { version } = await writeDocVersioned({ root: dir }, { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
    await withRootChangeBeforeWrite("notes/a", "0.4", () =>
      assert.rejects(() => doc(["update", "notes/a", "--title", "B", "--dir", dir, "--json"], quiet), (error: unknown) => {
        assert.ok(error instanceof CliError, String(error));
        assert.match(error.message, /declares OKF edition '0\.4', which this version of Superbee does not know/);
        return true;
      }));
    assert.equal((await backend.read("notes/a")).version, version);
  } finally {
    await cleanup();
  }
});

test("link add: refused when the root moves 0.2 to an unknown edition before the write, and nothing changes", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const { version } = await writeDocVersioned({ root: dir }, { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
    await writeDocVersioned({ root: dir }, { id: "notes/b", frontmatter: { type: "Note", title: "B" }, body: "" });
    await withRootChangeBeforeWrite("notes/a", "0.4", () =>
      assert.rejects(() => link(["add", "notes/a", "notes/b", "--dir", dir, "--json"], { stdout: () => {} }), staleHead));
    assert.equal((await backend.read("notes/a")).version, version);
  } finally {
    await cleanup();
  }
});
