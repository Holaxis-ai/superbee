/**
 * The CLI's document delete runs `documents.delete.v1`. Without a caller's version it reads the
 * current one and retries when another writer changes the document between that read and the
 * delete, so an unconditional delete still removes whatever is there.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend, initBundle, type Bundle, type StorageBackend } from "@superbee/core";
import { CliError } from "../src/errors.js";
import { runDelete } from "../src/mutate.js";

/** A folder whose document `notes/a` another writer changes on the operation's read, `changes` times. */
async function contended(changes: number): Promise<{ bundle: Bundle; file: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-delete-contended-"));
  await initBundle(root, { okfVersion: "0.2" });
  const file = path.join(root, "notes/a.md");
  await mkdir(path.dirname(file));
  await writeFile(file, "---\ntype: Note\n---\nFirst.\n");
  let reads = 0;
  let left = changes;
  const store = new FilesystemBackend(root);
  const backend = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (property !== "read") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (id: string) => {
        // Even reads are the operation's, after the command read the version it will delete at.
        reads += 1;
        if (id === "notes/a" && reads % 2 === 0 && left > 0) {
          left -= 1;
          await writeFile(file, `---\ntype: Note\n---\nChanged ${reads}.\n`);
        }
        return target.read(id);
      };
    },
  }) as StorageBackend;
  return { bundle: { root, backend }, file, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("an unconditional delete retries across a concurrent change and removes the document", async () => {
  const { bundle, file, cleanup } = await contended(2);
  try {
    assert.equal(await runDelete({ bundle, id: "notes/a" }), true);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  } finally {
    await cleanup();
  }
});

test("an unconditional delete under constant change stops after its attempts and says nothing was deleted", async () => {
  const { bundle, file, cleanup } = await contended(Number.POSITIVE_INFINITY);
  try {
    await assert.rejects(runDelete({ bundle, id: "notes/a" }), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, "STALE_HEAD");
      assert.match(error.message, /kept changing while it was being deleted/);
      assert.match(error.message, /nothing was deleted/);
      assert.doesNotMatch(error.message, /--expected-version/);
      assert.deepEqual(error.details, { attempts: 5 });
      return true;
    });
    assert.match(await readFile(file, "utf8"), /Changed/);
  } finally {
    await cleanup();
  }
});

test("an unconditional delete removes a malformed file behind a wrapped folder (a hosted checkout's guard)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-delete-malformed-"));
  try {
    await initBundle(root, { okfVersion: "0.2" });
    const file = path.join(root, "notes/a.md");
    await mkdir(path.dirname(file));
    await writeFile(file, "---\ntype: [unclosed\n---\nBroken.\n");
    const store = new FilesystemBackend(root);
    const backend = new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as StorageBackend;
    assert.equal(await runDelete({ bundle: { root, backend }, id: "notes/a" }), true);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a delete at a version of a document already gone removes nothing and says so (false), from the operation's changed", async () => {
  const { bundle, file, cleanup } = await contended(0);
  try {
    const { version } = await bundle.backend!.read("notes/a");
    assert.equal(await runDelete({ bundle, id: "notes/a", expectedVersion: version }), true);
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.equal(await runDelete({ bundle, id: "notes/a", expectedVersion: version }), false);
  } finally {
    await cleanup();
  }
});
