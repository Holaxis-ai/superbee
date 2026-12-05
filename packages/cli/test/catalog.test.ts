import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

import { filesystemMutationLockPath, initBundle } from "@superbee/core";

import {
  addCatalogEntry,
  catalogLockPath,
  catalogPath,
  listCatalogEntries,
  loadCatalog,
  parseCatalog,
  removeCatalogEntry,
  relocateCatalogEntry,
  resolveCatalogEntry,
} from "../src/catalog.js";
import { CliError, toExit } from "../src/errors.js";
import { canonicalUserStateDir, ensureUserStateRoot, USER_STATE_MARKER_FILE_NAME } from "../src/user-state.js";

async function fixture(): Promise<{ root: string; home: string; first: string; second: string }> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "agentstate-lite-catalog-test-")));
  const home = path.join(root, "home");
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await mkdir(home);
  await initBundle(first, { okfVersion: "0.2" });
  await initBundle(second, { okfVersion: "0.2" });
  return { root, home, first, second };
}

const id = (digit: string): string => `bnd_${digit.repeat(32)}`;

test("catalog add is durable, private, sorted, and idempotent for the same label/path", async () => {
  const f = await fixture();
  try {
    const first = await addCatalogEntry("zeta", f.first, { home: f.home, createId: () => id("1") });
    const repeated = await addCatalogEntry("zeta", f.first, { home: f.home, createId: () => id("9") });
    const second = await addCatalogEntry("alpha", f.second, { home: f.home, createId: () => id("2") });

    assert.equal(first.changed, true);
    assert.equal(repeated.changed, false);
    assert.equal(repeated.entry.id, first.entry.id);
    assert.equal(second.changed, true);
    assert.deepEqual((await loadCatalog(f.home)).entries.map((entry) => entry.label), ["alpha", "zeta"]);
    assert.equal((await stat(path.dirname(catalogPath(f.home)))).mode & 0o777, 0o700);
    assert.equal((await stat(catalogPath(f.home))).mode & 0o777, 0o600);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("catalog uniqueness conflicts do not alter the prior registry", async () => {
  const f = await fixture();
  try {
    await addCatalogEntry("one", f.first, { home: f.home, createId: () => id("1") });
    const before = await readFile(catalogPath(f.home), "utf8");
    await assert.rejects(
      () => addCatalogEntry("one", f.second, { home: f.home }),
      (err: unknown) => err instanceof CliError && err.code === "ALREADY_EXISTS",
    );
    await assert.rejects(
      () => addCatalogEntry("two", f.first, { home: f.home }),
      (err: unknown) => err instanceof CliError && err.code === "ALREADY_EXISTS",
    );
    assert.equal(await readFile(catalogPath(f.home), "utf8"), before);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("catalog parser rejects drift-prone or ambiguous persisted state", () => {
  const file = "/tmp/catalog.json";
  assert.throws(() => parseCatalog("{", file), (err: unknown) => err instanceof CliError && err.code === "USAGE");
  assert.throws(
    () => parseCatalog(JSON.stringify({ schema_version: 1, entries: [], extra: true }), file),
    (err: unknown) => err instanceof CliError && err.code === "USAGE",
  );
  assert.throws(
    () =>
      parseCatalog(
        JSON.stringify({
          schema_version: 1,
          entries: [
            { id: id("1"), label: "one", locator: { kind: "local-path", path: "/tmp/one" } },
            { id: id("2"), label: "one", locator: { kind: "local-path", path: "/tmp/two" } },
          ],
        }),
        file,
      ),
    (err: unknown) => err instanceof CliError && err.code === "USAGE",
  );
  assert.throws(
    () =>
      parseCatalog(
        JSON.stringify({
          schema_version: 1,
          entries: [{ id: id("1"), label: "one", locator: { kind: "local-path", path: "/tmp/a/../one" } }],
        }),
        file,
      ),
    (err: unknown) => err instanceof CliError && err.code === "USAGE",
  );
  assert.throws(
    () => parseCatalog(JSON.stringify({ schema_version: 2, entries: [] }), file),
    (err: unknown) => err instanceof CliError && err.code === "NOT_IMPLEMENTED",
  );
});

test("a newer catalog schema refuses mutation without rewriting bytes", async () => {
  const f = await fixture();
  try {
    await ensureUserStateRoot(f.home);
    const future = JSON.stringify({ schema_version: 2, entries: [], future: true }) + "\n";
    await writeFile(catalogPath(f.home), future);
    await assert.rejects(
      () => addCatalogEntry("one", f.first, { home: f.home }),
      (err: unknown) => err instanceof CliError && err.code === "NOT_IMPLEMENTED",
    );
    assert.equal(await readFile(catalogPath(f.home), "utf8"), future);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("list derives availability while resolve revalidates by label and stable id", async () => {
  const f = await fixture();
  try {
    const added = await addCatalogEntry("one", f.first, { home: f.home, createId: () => id("1") });
    assert.equal((await resolveCatalogEntry("one", f.home)).locator.path, f.first);
    assert.equal((await resolveCatalogEntry(added.entry.id, f.home)).label, "one");

    await rm(f.first, { recursive: true, force: true });
    assert.equal((await listCatalogEntries(f.home))[0]?.available, false);
    await assert.rejects(
      () => resolveCatalogEntry("one", f.home),
      (err: unknown) => err instanceof CliError && err.code === "NOT_FOUND",
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("concurrent in-process additions serialize without a lost update", async () => {
  const f = await fixture();
  try {
    await Promise.all([
      addCatalogEntry("one", f.first, { home: f.home, createId: () => id("1") }),
      addCatalogEntry("two", f.second, { home: f.home, createId: () => id("2") }),
    ]);
    assert.deepEqual((await loadCatalog(f.home)).entries.map((entry) => entry.label), ["one", "two"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("catalog mutation cannot acquire the initialization lease under catalog.lock", async () => {
  const f = await fixture();
  const stateRoot = await ensureUserStateRoot(f.home);
  assert.equal(stateRoot, canonicalUserStateDir(f.home));
  const initializationLock = filesystemMutationLockPath(stateRoot, stateRoot);
  let planted = false;
  try {
    const added = await addCatalogEntry("one", f.first, {
      home: f.home,
      createId: () => {
        assert.equal(statSync(catalogLockPath(f.home)).isFile(), true, "catalog.lock must already be held");
        mkdirSync(path.dirname(initializationLock), { recursive: true, mode: 0o700 });
        mkdirSync(initializationLock, { mode: 0o700 });
        planted = true;
        writeFileSync(
          path.join(initializationLock, "owner.json"),
          `${JSON.stringify({
            pid: process.pid,
            hostname: hostname(),
            created_at_ms: Date.now(),
            token: "catalog-order-sentinel",
            target: stateRoot,
          })}\n`,
          { mode: 0o600 },
        );
        return id("1");
      },
    });
    assert.equal(added.changed, true);
    assert.equal((await loadCatalog(f.home)).entries[0]?.label, "one");
  } finally {
    if (planted) await rm(initializationLock, { recursive: true, force: true });
    await rm(f.root, { recursive: true, force: true });
  }
});

test("catalog mutation refuses a root replaced after catalog.lock acquisition", async () => {
  const f = await fixture();
  const stateRoot = await ensureUserStateRoot(f.home);
  const displacedRoot = `${stateRoot}.displaced`;
  const sentinelPath = path.join(stateRoot, "foreign-sentinel");
  const sentinel = Buffer.from([0x00, 0xff, 0x53, 0x42, 0x7f]);
  try {
    await assert.rejects(
      () => addCatalogEntry("one", f.first, {
        home: f.home,
        createId: () => {
          assert.equal(statSync(catalogLockPath(f.home)).isFile(), true, "catalog.lock must already be held");
          renameSync(stateRoot, displacedRoot);
          mkdirSync(stateRoot, { mode: 0o700 });
          writeFileSync(sentinelPath, sentinel, { mode: 0o600 });
          return id("1");
        },
      }),
      /is not recognized as Superbee state/,
    );
    assert.deepEqual(await readFile(sentinelPath), sentinel);
    assert.deepEqual(await readdir(stateRoot), ["foreign-sentinel"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("active and stale locks fail deterministically without unsafe lock stealing", async () => {
  const f = await fixture();
  try {
    const lock = catalogLockPath(f.home);
    await ensureUserStateRoot(f.home);
    await writeFile(lock, JSON.stringify({ pid: 4242, created_at_ms: 1_000, token: "owner" }) + "\n");
    await chmod(lock, 0o600);

    let now = 1_000;
    await assert.rejects(
      () =>
        addCatalogEntry("one", f.first, {
          home: f.home,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          processExists: () => true,
          lockWaitMs: 50,
          lockPollMs: 25,
        }),
      (err: unknown) => err instanceof CliError && err.code === "TRANSIENT" && err.details?.retryable === true,
    );

    await writeFile(lock, JSON.stringify({ pid: 4242, created_at_ms: 1_000, token: "owner" }) + "\n");
    await assert.rejects(
      () =>
        addCatalogEntry("one", f.first, {
          home: f.home,
          now: () => 31_001,
          processExists: () => false,
        }),
      (err: unknown) => err instanceof CliError && err.code === "TRANSIENT" && err.details?.stale === true,
    );
    assert.equal(JSON.parse(await readFile(lock, "utf8")).token, "owner");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an old empty lock from a crash is diagnosed as malformed and never silently stolen", async () => {
  const f = await fixture();
  try {
    const lock = catalogLockPath(f.home);
    await ensureUserStateRoot(f.home);
    await writeFile(lock, "");
    await utimes(lock, new Date(1_000), new Date(1_000));

    await assert.rejects(
      () => addCatalogEntry("one", f.first, { home: f.home, now: () => 31_001 }),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === "TRANSIENT" &&
        err.details?.stale === true &&
        err.details?.malformed === true &&
        err.help?.includes("inspect and remove") === true,
    );
    assert.equal(await readFile(lock, "utf8"), "");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed decision releases its lock for the next writer", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      () => addCatalogEntry("one", path.join(f.root, "missing"), { home: f.home }),
      (err: unknown) => err instanceof CliError && err.code === "NOT_FOUND",
    );
    await addCatalogEntry("one", f.first, { home: f.home, createId: () => id("1") });
    await assert.rejects(() => stat(catalogLockPath(f.home)), (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("remove forgets only the entry it inspected, is idempotent, and never touches the folder", async () => {
  const f = await fixture();
  try {
    const { entry } = await addCatalogEntry("one", f.first, { home: f.home, createId: () => id("1") });
    await addCatalogEntry("two", f.second, { home: f.home, createId: () => id("2") });
    const before = await readdir(f.first, { recursive: true });
    assert.deepEqual(await removeCatalogEntry(entry, { home: f.home }), { changed: true });
    assert.deepEqual(await removeCatalogEntry(entry, { home: f.home }), { changed: false, reason: "not_registered" });
    assert.deepEqual((await loadCatalog(f.home)).entries.map((item) => item.label), ["two"]);
    assert.deepEqual(await readdir(f.first, { recursive: true }), before);

    // An entry that changed since it was inspected (same id, other label) is kept.
    const raw = await readFile(catalogPath(f.home), "utf8");
    const stale = { ...(await loadCatalog(f.home)).entries[0]!, label: "renamed" };
    assert.deepEqual(await removeCatalogEntry(stale, { home: f.home }), { changed: false, reason: "entry_changed" });
    assert.equal(await readFile(catalogPath(f.home), "utf8"), raw, "an unchanged decision writes nothing");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("concurrent in-process removals and additions serialize without a lost update", async () => {
  const f = await fixture();
  try {
    const entries = [];
    for (let index = 0; index < 6; index += 1) {
      const bundle = path.join(f.root, `b-${index}`);
      await initBundle(bundle, { okfVersion: "0.2" });
      entries.push((await addCatalogEntry(`keep-${index}`, bundle, { home: f.home, createId: () => id(String(index + 1)) })).entry);
    }
    const drop = entries.slice(0, 3);
    const results = await Promise.all([
      ...drop.map((entry) => removeCatalogEntry(entry, { home: f.home })),
      ...drop.map((entry) => removeCatalogEntry(entry, { home: f.home })),
      addCatalogEntry("new-one", f.first, { home: f.home, createId: () => id("a") }),
      addCatalogEntry("new-two", f.second, { home: f.home, createId: () => id("b") }),
    ]);
    // Each removed entry is removed exactly once; the second attempt finds it gone.
    assert.equal(results.slice(0, 6).filter((result) => (result as { changed: boolean }).changed).length, 3);
    assert.deepEqual((await loadCatalog(f.home)).entries.map((entry) => entry.label), ["keep-3", "keep-4", "keep-5", "new-one", "new-two"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});


test("explicit relocation refusal agreement leaves catalog bytes unchanged", async (t) => {
  const rows = [
    { name: "old target available", code: "CONFLICT", setup: async (f: Awaited<ReturnType<typeof fixture>>) => f.second },
    { name: "competing target registration", code: "CONFLICT", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await addCatalogEntry("two", f.second, { home: f.home }); await rm(f.first, { recursive: true }); return f.second; } },
    { name: "unavailable replacement", code: "NOT_FOUND", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await rm(f.first, { recursive: true }); return path.join(f.root, "missing"); } },
    { name: "malformed catalog", code: "USAGE", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await writeFile(catalogPath(f.home), "{broken"); return f.second; } },
    { name: "markerless private root", code: "RUNTIME", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await rm(path.join(canonicalUserStateDir(f.home), USER_STATE_MARKER_FILE_NAME)); return f.second; } },
    { name: "malformed checkout marker", code: "CONFLICT", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await rm(f.first, { recursive: true }); await mkdir(path.join(f.second, ".superbee")); await writeFile(path.join(f.second, ".superbee", "checkout.json"), "{malformed"); return f.second; } },
    { name: "newer catalog", code: "NOT_IMPLEMENTED", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await writeFile(catalogPath(f.home), '{"schema_version":2,"entries":[]}'); return f.second; } },
    { name: "changed selected entry", code: "CONFLICT", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { const state = await loadCatalog(f.home); state.entries[0]!.label = "changed"; await writeFile(catalogPath(f.home), JSON.stringify(state)); await rm(f.first, { recursive: true }); return f.second; } },
    { name: "old path retargeted through a link", code: "CONFLICT", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await rm(f.first, { recursive: true }); await symlink(f.second, f.first, "dir"); return f.second; } },
    { name: "unbound hosted copy", code: "CONFLICT", setup: async (f: Awaited<ReturnType<typeof fixture>>) => { await rm(f.first, { recursive: true }); await mkdir(path.join(f.second, ".superbee")); await writeFile(path.join(f.second, ".superbee", "checkout.json"), JSON.stringify({ superbee_checkout: 1, home: "hosted", host: "https://example.test", bundle_id: "test", workspace: null })); return f.second; } },
  ];
  for (const row of rows) await t.test(row.name, async () => {
    const f = await fixture();
    try {
      const { entry } = await addCatalogEntry("one", f.first, { home: f.home });
      const target = await row.setup(f);
      const before = await readFile(catalogPath(f.home));
      await assert.rejects(relocateCatalogEntry(entry, target, { home: f.home }), (error: unknown) => toExit(error).envelope.error.code === row.code);
      assert.deepEqual(await readFile(catalogPath(f.home)), before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});

test("explicit relocation revalidates target and entry after waiting for the catalog lock", async (t) => {
  for (const change of ["target-link", "target-folder", "selected-entry", "old-restored"]) await t.test(change, async () => {
    const f = await fixture();
    try {
      const { entry } = await addCatalogEntry("one", f.first, { home: f.home });
      await rm(f.first, { recursive: true });
      const linked = path.join(f.root, "linked");
      await symlink(f.second, linked, "dir");
      const lock = catalogLockPath(f.home);
      await writeFile(lock, JSON.stringify({ pid: process.pid, created_at_ms: Date.now(), token: "waiting" }), { mode: 0o600 });
      let before = await readFile(catalogPath(f.home));
      let changed = false;
      await assert.rejects(relocateCatalogEntry(entry, change === "target-link" ? linked : f.second, {
        home: f.home,
        sleep: async () => {
          assert.equal(changed, false); changed = true;
          if (change === "target-link") { await rm(linked); await initBundle(f.first, { okfVersion: "0.2" }); await symlink(f.first, linked, "dir"); }
          if (change === "target-folder") { await rename(f.second, `${f.second}-away`); await initBundle(f.second, { okfVersion: "0.2" }); }
          if (change === "selected-entry") { const state = await loadCatalog(f.home); state.entries[0]!.label = "changed"; await writeFile(catalogPath(f.home), JSON.stringify(state)); before = await readFile(catalogPath(f.home)); }
          if (change === "old-restored") await initBundle(f.first, { okfVersion: "0.2" });
          await rm(lock);
        },
      }), (error: unknown) => error instanceof CliError && error.code === "CONFLICT");
      assert.equal(changed, true);
      assert.deepEqual(await readFile(catalogPath(f.home)), before);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});
