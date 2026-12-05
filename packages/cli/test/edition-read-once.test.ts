/**
 * A command reads the bundle's edition once and every layer of its write decides on that value.
 * When the root changes edition after the command read it, the write is refused at storage
 * (STALE_HEAD, exit 5) and nothing is written: `new`, `doc field`, `kind field` and `kind draft
 * --apply` once had their own edition-changed checks between two reads; the write boundary is the
 * one check now.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FilesystemBackend, initBundle, writeDocVersioned } from "@superbee/core";

import { doc } from "../src/commands/doc.js";
import { kind } from "../src/commands/kind.js";
import { newCommand } from "../src/commands/new.js";
import { CliError } from "../src/errors.js";

const MESSAGE = "The bundle edition changed. Retry against its current declaration.";
const root = (edition: string) => `---\nokf_version: '${edition}'\n---\n# Bundle\n`;
const ITEM = { type: "Convention", title: "Item", governs: "Item", fields: { required: ["title"], optional: ["owner"] } };

async function bundle(edition: string): Promise<{ dir: string; backend: FilesystemBackend; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-edition-once-cli-"));
  await initBundle(dir, { okfVersion: edition as "0.2" | "0.3" });
  await writeDocVersioned({ root: dir }, { id: "conventions/item", frontmatter: ITEM, body: "Items.\n" });
  return { dir, backend: new FilesystemBackend(dir), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Another writer rewrites the root after the command read it, just before its first write of `id`. */
async function withRootChangeBeforeWrite(id: string, to: string, body: () => Promise<unknown>): Promise<number> {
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

/** Another writer rewrites the root right after the command's own read of it (the first). */
async function withRootChangeAfterCommandRead(to: string, body: () => Promise<unknown>): Promise<number> {
  const original = FilesystemBackend.prototype.readReserved;
  let changes = 0;
  FilesystemBackend.prototype.readReserved = async function (this: FilesystemBackend, folder, name) {
    const read = await original.call(this, folder, name);
    if (folder === "" && name === "index.md" && changes === 0) {
      changes += 1;
      await this.writeReserved("", "index.md", root(to));
    }
    return read;
  };
  try {
    await body();
  } finally {
    FilesystemBackend.prototype.readReserved = original;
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
const out = () => {
  let text = "";
  return { stdout: (s: string) => void (text += s), json: () => JSON.parse(text) as Record<string, unknown> };
};

test("new: refused when the root moves 0.2 to 0.3 right after the command read it, and nothing is created", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const changed = await withRootChangeAfterCommandRead("0.3", () =>
      assert.rejects(() => newCommand(["Item", "items/a", "--title", "A", "--no-prefix", "--dir", dir, "--json"], quiet), staleHead));
    assert.equal(changed, 1);
    assert.equal(await backend.exists("items/a"), false);
  } finally {
    await cleanup();
  }
});

test("doc field --expected-version: refused when the root moves 0.3 to 0.2 right after the command read it, and nothing changes", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const { version } = await writeDocVersioned({ root: dir }, { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
    await backend.writeReserved("", "index.md", root("0.3"));
    await withRootChangeAfterCommandRead("0.2", () =>
      assert.rejects(() => doc(["field", "add", "notes/a", "tags", "x", "--expected-version", version, "--dir", dir, "--json"], quiet), staleHead));
    assert.equal((await backend.read("notes/a")).version, version);
  } finally {
    await cleanup();
  }
});

test("doc field without a version: refused at the write, the retry reads the new edition, and an unknown one is refused with nothing written", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const { version } = await writeDocVersioned({ root: dir }, { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
    await withRootChangeBeforeWrite("notes/a", "0.4", () =>
      assert.rejects(() => doc(["field", "add", "notes/a", "tags", "x", "--dir", dir, "--json"], quiet), (error: unknown) => {
        assert.ok(error instanceof CliError, String(error));
        assert.match(error.message, /declares OKF edition '0\.4', which this version of Superbee does not know/);
        return true;
      }));
    assert.equal((await backend.read("notes/a")).version, version);
  } finally {
    await cleanup();
  }
});

test("kind field add: refused when the root moves 0.2 to 0.3 right after the command read it, and the Kind is unchanged", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    const before = (await backend.read("conventions/item")).version;
    await withRootChangeAfterCommandRead("0.3", () =>
      assert.rejects(() => kind(["field", "Item", "add", "size", "--dir", dir, "--json"], { stdout: () => {} }), staleHead));
    assert.equal((await backend.read("conventions/item")).version, before);
  } finally {
    await cleanup();
  }
});

test("kind draft --apply: refused when the root moves 0.2 to 0.3 after apply made the plan again, and nothing is written", async () => {
  const { dir, backend, cleanup } = await bundle("0.2");
  try {
    await writeDocVersioned({ root: dir }, { id: "plans/a", frontmatter: { type: "Plan", title: "a" }, body: "content\n" });
    const preview = out();
    await kind(["draft", "Plan", "--dir", dir, "--json"], { stdout: preview.stdout });
    const token = preview.json().plan_token as string;
    await withRootChangeBeforeWrite("conventions/plan", "0.3", () =>
      assert.rejects(() => kind(["draft", "Plan", "--apply", token, "--dir", dir, "--json"], { stdout: () => {} }), (error: unknown) => {
        staleHead(error);
        // The same token cannot apply again (its plan names the old edition): the help drafts afresh.
        assert.match((error as CliError).help ?? "", /kind draft 'Plan' --dir /);
        return true;
      }));
    assert.equal(await backend.exists("conventions/plan"), false);
  } finally {
    await cleanup();
  }
});

test("doc write and new read the root three times: their one decision, the Kinds query's parse, the write boundary", async () => {
  const { dir, cleanup } = await bundle("0.2");
  const original = FilesystemBackend.prototype.readReserved;
  let reads = 0;
  FilesystemBackend.prototype.readReserved = async function (this: FilesystemBackend, folder, name) {
    if (folder === "" && name === "index.md") reads += 1;
    return original.call(this, folder, name);
  };
  try {
    await doc(["write", "notes/new", "--type", "Note", "--title", "New", "--body", "Text.", "--dir", dir, "--json"], quiet);
    assert.equal(reads, 3);
    reads = 0;
    await newCommand(["Item", "items/b", "--title", "B", "--no-prefix", "--dir", dir, "--json"], quiet);
    assert.equal(reads, 3);
  } finally {
    FilesystemBackend.prototype.readReserved = original;
    await cleanup();
  }
});
