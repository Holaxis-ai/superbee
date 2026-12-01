/**
 * The CLI's document writes run the write operations (`documents.update.v1`, and `doc write`'s
 * create or replace). Without a caller's version a write is decided over the version it read and
 * retried when another writer changes the document in between; with one, a change is a conflict.
 * A hosted checkout's guard refusal reaches the command as the guard's own error, nothing written.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend, initBundle, loadKinds, VersionConflict, type Bundle, type StorageBackend } from "@superbee/core";
import { CliError } from "../src/errors.js";
import { runUpdate, runWholeWrite, type UpdateChange } from "../src/mutate.js";

interface Folder {
  bundle: Bundle;
  file: string;
  cleanup: () => Promise<void>;
}

/** A 0.2 folder holding `notes/a`, its store wrapped by `wrap` (as a hosted checkout's guard wraps it). */
async function folder(wrap: (store: FilesystemBackend, file: string) => StorageBackend): Promise<Folder> {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-write-operations-"));
  await initBundle(root, { okfVersion: "0.2" });
  const file = path.join(root, "notes/a.md");
  await mkdir(path.dirname(file));
  await writeFile(file, "---\ntype: Note\ntitle: First\n---\nFirst.\n");
  const backend = wrap(new FilesystemBackend(root), file);
  return { bundle: { root, backend }, file, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Another writer changes `notes/a` on every second read of it, `changes` times. */
function contended(changes: number) {
  return (store: FilesystemBackend, file: string): StorageBackend => {
    let reads = 0;
    let left = changes;
    return new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "read") return (value as (...args: unknown[]) => unknown).bind(target);
        return async (id: string) => {
          reads += 1;
          if (id === "notes/a" && reads % 2 === 0 && left > 0) {
            left -= 1;
            await writeFile(file, `---\ntype: Note\ntitle: Changed ${reads}\n---\nChanged.\n`);
          }
          return target.read(id);
        };
      },
    }) as StorageBackend;
  };
}

const retitle = async (bundle: Bundle, expectedVersion?: string) =>
  runUpdate({
    bundle,
    id: "notes/a",
    registry: await loadKinds(bundle),
    ...(expectedVersion === undefined ? {} : { expectedVersion: expectedVersion as `sha256:${string}` }),
    settings: { allowTypeChange: true },
    change: (): UpdateChange => ({ fieldAction: { action: "set", field: "title", value: "Mine" } }),
  });

test("an update without a version retries across a concurrent change and saves", async () => {
  const { bundle, file, cleanup } = await folder(contended(2));
  try {
    const { result, prior } = await retitle(bundle);
    assert.equal(result.changed, true);
    assert.match(await readFile(file, "utf8"), /title: Mine/);
    assert.match(String(prior?.frontmatter.title), /Changed/);
  } finally {
    await cleanup();
  }
});

test("an update at the caller's version is never retried: a change since is Core's conflict", async () => {
  const { bundle, file, cleanup } = await folder(contended(1));
  try {
    const { createHash } = await import("node:crypto");
    const version = `sha256:${createHash("sha256").update(await readFile(file, "utf8")).digest("hex")}`;
    await assert.rejects(retitle(bundle, version), (error: unknown) => {
      assert.ok(error instanceof VersionConflict);
      assert.equal(error.expected, version);
      return true;
    });
    assert.match(await readFile(file, "utf8"), /Changed/);
  } finally {
    await cleanup();
  }
});

test("a hosted checkout's guard refusal reaches the command as the guard's error, nothing written", async () => {
  const held = new CliError("FORBIDDEN", "held by the checkout guard");
  const { bundle, file, cleanup } = await folder((store) =>
    new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "write") return async () => { throw held; };
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    }) as StorageBackend,
  );
  try {
    await assert.rejects(retitle(bundle), (error: unknown) => error === held);
    assert.match(await readFile(file, "utf8"), /title: First/);
  } finally {
    await cleanup();
  }
});

/** `doc write`'s run step on `notes/a`: create it, or replace it whole at the version read. */
const rewrite = async (bundle: Bundle, mode: "create-only" | "overwrite" = "overwrite") =>
  runWholeWrite({
    bundle,
    id: "notes/a",
    registry: await loadKinds(bundle),
    mode,
    settings: { managed: "core", allowTypeChange: true, links: "relabel", rules: ["convention_overwrite"] },
    document: () => ({ frontmatter: { type: "Note", title: "Whole" }, body: "Whole.\n" }),
  });

test("a whole write without a version retries across a concurrent change and replaces at the version it read", async () => {
  const { bundle, file, cleanup } = await folder(contended(2));
  try {
    const { result, prior } = await rewrite(bundle);
    assert.equal(result.changed, true);
    assert.match(await readFile(file, "utf8"), /title: Whole/);
    assert.match(String(prior?.frontmatter.title), /Changed/);
  } finally {
    await cleanup();
  }
});

test("a whole write keeps changing past Core's attempts: Core's conflict, nothing written by it", async () => {
  const { bundle, file, cleanup } = await folder(contended(10));
  try {
    await assert.rejects(rewrite(bundle), (error: unknown) => error instanceof VersionConflict);
    assert.doesNotMatch(await readFile(file, "utf8"), /title: Whole/);
  } finally {
    await cleanup();
  }
});

test("a whole write creates a document another writer removed after the read, and replaces one created after it", async () => {
  // Removed between the read and the replace: the replace answers not found, the write reads again.
  const removed = await folder((store, file) => {
    let removedOnce = false;
    return new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "write") return (value as (...args: unknown[]) => unknown).bind(target);
        return async (...args: unknown[]) => {
          if (!removedOnce) {
            removedOnce = true;
            await rm(file);
          }
          return (value as (...args: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as StorageBackend;
  });
  try {
    const { result, prior } = await rewrite(removed.bundle);
    assert.equal(result.changed, true);
    assert.equal(prior, undefined, "the write that saved was a create");
    assert.match(await readFile(removed.file, "utf8"), /title: Whole/);
  } finally {
    await removed.cleanup();
  }
  // Created between the read (absent) and the create: the create answers exists, the write reads again.
  const created = await folder((store, file) => {
    let createdOnce = false;
    return new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "write") return (value as (...args: unknown[]) => unknown).bind(target);
        return async (...args: unknown[]) => {
          if (!createdOnce) {
            createdOnce = true;
            await writeFile(file, "---\ntype: Note\ntitle: Raced\n---\nRaced.\n");
          }
          return (value as (...args: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as StorageBackend;
  });
  try {
    await rm(created.file);
    const { prior } = await rewrite(created.bundle);
    assert.equal(prior?.frontmatter.title, "Raced");
    assert.match(await readFile(created.file, "utf8"), /title: Whole/);
  } finally {
    await created.cleanup();
  }
});

test("a whole write held by a hosted checkout's guard reaches the command as the guard's error, nothing written", async () => {
  const held = new CliError("FORBIDDEN", "held by the checkout guard");
  const { bundle, file, cleanup } = await folder((store) =>
    new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "write") return async () => { throw held; };
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    }) as StorageBackend,
  );
  try {
    await assert.rejects(rewrite(bundle), (error: unknown) => error === held);
    assert.match(await readFile(file, "utf8"), /title: First/);
    await rm(file);
    await assert.rejects(rewrite(bundle, "create-only"), (error: unknown) => error === held);
  } finally {
    await cleanup();
  }
});
