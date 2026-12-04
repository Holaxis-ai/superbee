import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "../src/backend.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { captureInventoryGuardRequest, InventoryGuardConflict, InventoryGuardUnsupported, INVENTORY_GUARD_DOMAIN, inventoryGuardFor, type InventoryGuardRequest } from "../src/inventory-guard.js";
import { blobVersion } from "../src/versioning.js";
import { InvalidInputError } from "../src/errors.js";
import type { StorageBackend } from "../src/types.js";

const doc = (id = "conventions/item", body = "before") => ({ id, frontmatter: { type: "Convention", governs: "Item" }, body });
async function fixture(kind: "memory" | "filesystem") {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "inventory-guard-"));
  const backend: StorageBackend = kind === "memory" ? new MemoryBackend() : new FilesystemBackend(directory);
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n");
  await backend.write("conventions/item", doc());
  return { backend, directory, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}
async function request(backend: StorageBackend): Promise<InventoryGuardRequest> {
  const target = await inventoryGuardFor(backend).observeTarget();
  const ids = await backend.list();
  const inventory = await Promise.all(ids.map(async id => ({ id, version: (await backend.read(id)).version })));
  return { target, domain: INVENTORY_GUARD_DOMAIN, inventory, id: "conventions/item", expectedVersion: inventory.find(row => row.id === "conventions/item")!.version, doc: doc("conventions/item", "after"), options: { actor: "openai/codex" } };
}
for (const kind of ["memory", "filesystem"] as const) {
  for (const row of ["unchanged", "phantom", "delete", "retype", "body", "edition", "root", "target", "aba"] as const) {
    test(`${kind}: inventory agreement ${row}`, async () => {
      const f = await fixture(kind);
      try {
        if (["delete", "retype", "body", "aba"].includes(row)) await f.backend.write("items/a", { id: "items/a", frontmatter: { type: "Item" }, body: "a" });
        const input = await request(f.backend);
        const before = (await f.backend.read(input.id)).version;
        if (row === "phantom") await f.backend.write("items/new", { id: "items/new", frontmatter: { type: "Item" }, body: "new" });
        if (row === "delete" || row === "aba") await f.backend.delete("items/a");
        if (row === "aba") await f.backend.write("items/a", { id: "items/a", frontmatter: { type: "Item" }, body: "a" });
        if (row === "retype") await f.backend.write("items/a", { id: "items/a", frontmatter: { type: "Other" }, body: "a" });
        if (row === "body") await f.backend.write("items/a", { id: "items/a", frontmatter: { type: "Item" }, body: "changed" });
        if (row === "edition") await f.backend.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n");
        if (row === "root") await f.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\nchanged\n");
        if (row === "target") await f.backend.write(input.id, doc(input.id, "other"));
        if (row === "unchanged" || row === "aba") {
          const result = await inventoryGuardFor(f.backend).compareInventoryAndWrite(input);
          assert.notEqual(result.version, before);
          assert.equal((await f.backend.read(input.id)).version, result.version);
          assert.match(result.inventory_digest, /^sha256:/);
          if (kind === "memory") assert.equal((await f.backend.versions(input.id))[0]!.actor, "openai/codex");
        } else {
          const immediate = (await f.backend.read(input.id)).version;
          await assert.rejects(inventoryGuardFor(f.backend).compareInventoryAndWrite(input), InventoryGuardConflict);
          assert.equal((await f.backend.read(input.id)).version, immediate);
        }
      } finally { await f.cleanup(); }
    });
  }
  test(`${kind}: cross-store identity, malformed data and unsupported overrides`, async () => {
    const a = await fixture(kind), b = await fixture(kind);
    try {
      const input = await request(a.backend);
      await assert.rejects(inventoryGuardFor(b.backend).compareInventoryAndWrite(input), error => error instanceof InventoryGuardConflict && error.reason === "identity");
      await assert.rejects(inventoryGuardFor(a.backend).compareInventoryAndWrite({ ...input, inventory: [...input.inventory, ...input.inventory] }), InvalidInputError);
      await assert.rejects(inventoryGuardFor(a.backend).compareInventoryAndWrite({ ...input, domain: "universal" } as never), InventoryGuardUnsupported);
      let invoked = false;
      const accessor = { ...input, get doc() { invoked = true; return input.doc; } };
      await assert.rejects(inventoryGuardFor(a.backend).compareInventoryAndWrite(accessor), InvalidInputError);
      assert.equal(invoked, false);
      const cap = inventoryGuardFor(a.backend);
      a.backend.write = async () => "sha256:override";
      await assert.rejects(cap.compareInventoryAndWrite(input), InventoryGuardUnsupported);
      assert.throws(() => inventoryGuardFor(a.backend), InventoryGuardUnsupported);
    } finally { await a.cleanup(); await b.cleanup(); }
  });
  test(`${kind}: captured request cannot be changed while queued`, async () => {
    const f = await fixture(kind);
    try {
      const input = await request(f.backend);
      const promise = inventoryGuardFor(f.backend).compareInventoryAndWrite(input);
      input.doc.body = "malicious late change";
      input.inventory.length = 0;
      const result = await promise;
      assert.equal((await f.backend.read(input.id)).doc.body.trim(), "after");
      assert.equal((await f.backend.read(input.id)).version, result.version);
    } finally { await f.cleanup(); }
  });
}
test("missing metadata, unsupported backend and subclasses refuse", async () => {
  const memory = new MemoryBackend();
  await assert.rejects(inventoryGuardFor(memory).observeTarget(), InventoryGuardUnsupported);
  assert.throws(() => inventoryGuardFor({} as StorageBackend), InventoryGuardUnsupported);
  assert.throws(() => inventoryGuardFor({ inventoryGuard: memory.inventoryGuard } as StorageBackend), InventoryGuardUnsupported);
  assert.throws(() => inventoryGuardFor(new Proxy(memory, {})), InventoryGuardUnsupported);
  class Child extends MemoryBackend {}
  assert.throws(() => inventoryGuardFor(new Child()), InventoryGuardUnsupported);
});
test("filesystem root replacement invalidates the observed physical identity", async () => {
  const f = await fixture("filesystem");
  const aside = `${f.directory}-aside`;
  try {
    const input = await request(f.backend);
    await fs.rename(f.directory, aside);
    await fs.cp(aside, f.directory, { recursive: true });
    await assert.rejects(inventoryGuardFor(f.backend).compareInventoryAndWrite(input), error => error instanceof InventoryGuardConflict && error.reason === "identity");
  } finally { await f.cleanup(); await fs.rm(aside, { recursive: true, force: true }); }
});

test("filesystem equivalent root spelling shares the target; another namespace does not", async () => {
  const f = await fixture("filesystem");
  const alias = `${f.directory}-alias`;
  const { captureFilesystemHostPolicy } = await import("../src/filesystem-host.js");
  const { filesystemMutationLockRoot } = await import("../src/filesystem-lock.js");
  const base = captureFilesystemHostPolicy();
  const otherPolicy = { ...base, runtimeOwnerKey: () => `${base.runtimeOwnerKey()}-inventory-guard-${process.pid}` };
  let otherLockRoot: string | undefined;
  try {
    await fs.symlink(f.directory, alias, "dir");
    const input = await request(f.backend);
    const aliased = new FilesystemBackend(alias);
    assert.equal((await aliased.inventoryGuard.observeTarget()).store, input.target.store);
    await aliased.inventoryGuard.compareInventoryAndWrite(input);
    const current = await request(f.backend);
    const anotherNamespace = new FilesystemBackend(f.directory, { hostPolicy: otherPolicy });
    otherLockRoot = filesystemMutationLockRoot(f.directory, otherPolicy);
    await assert.rejects(anotherNamespace.inventoryGuard.compareInventoryAndWrite(current), error => error instanceof InventoryGuardConflict && error.reason === "identity");
  } finally {
    await fs.rm(alias, { force: true });
    await f.cleanup();
    if (otherLockRoot) await fs.rm(otherLockRoot, { recursive: true, force: true });
  }
});

test("filesystem malformed document leaves the guarded definition unchanged", async () => {
  const f = await fixture("filesystem");
  try {
    const input = await request(f.backend);
    await fs.writeFile(path.join(f.directory, "malformed.md"), "---\ntype: [\n---\n");
    await assert.rejects(inventoryGuardFor(f.backend).compareInventoryAndWrite(input));
    assert.equal((await f.backend.read(input.id)).version, input.expectedVersion);
  } finally { await f.cleanup(); }
});


for (const invalidByte of [0x80, 0x81]) {
  test(`filesystem root metadata rejects malformed UTF-8 ${invalidByte} at observation and comparison`, async () => {
    const f = await fixture("filesystem");
    try {
      const input = await request(f.backend);
      const file = path.join(f.directory, "index.md");
      const valid = await fs.readFile(file);
      await fs.writeFile(file, Buffer.concat([valid, Buffer.from([invalidByte])]));
      const guard = inventoryGuardFor(f.backend);
      await assert.rejects(guard.observeTarget(), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
      await assert.rejects(guard.compareInventoryAndWrite(input), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
      assert.equal((await f.backend.read(input.id)).version, input.expectedVersion);
      // Ordinary reserved reads remain the existing repair/transport projection.
      const lossy = await f.backend.readReserved("", "index.md");
      assert.ok(lossy!.content.endsWith("\ufffd"));
    } finally { await f.cleanup(); }
  });
}

test("filesystem readable root metadata retains exact valid UTF-8 byte version", async () => {
  const f = await fixture("filesystem");
  try {
    const file = path.join(f.directory, "index.md");
    const valid = Buffer.from("---\nokf_version: '0.2'\n---\ncafé 雪\n", "utf8");
    await fs.writeFile(file, valid);
    assert.equal((await inventoryGuardFor(f.backend).observeTarget()).root_version, blobVersion(valid));
    assert.equal((await f.backend.readReserved("", "index.md"))!.version, blobVersion(valid));
    await inventoryGuardFor(f.backend).compareInventoryAndWrite(await request(f.backend));
  } finally { await f.cleanup(); }
});

test("edition support: the inventory guard establishes OKF 0.1 and 0.2 roots only", async () => {
  const roots: Record<string, string> = { "0.1": "---\nokf_version: '0.1'\n---\n", "0.2": "---\nokf_version: '0.2'\n---\n", "0.3": "---\nokf_version: '0.3'\n---\n",
    undeclared: "---\ntitle: Root\n---\n", unknown: "---\nokf_version: '0.4'\n---\n" };
  const refused = "Inventory guard unsupported: root_edition_unestablished";
  const expected: Record<string, string> = { "0.1": "ok", "0.2": "ok", "0.3": refused, undeclared: refused, unknown: refused };
  for (const [edition, root] of Object.entries(roots)) {
    const backend = new MemoryBackend();
    await backend.writeReserved("", "index.md", root);
    let got = "ok";
    try { await inventoryGuardFor(backend).observeTarget(); } catch (error) { got = (error as Error).message; }
    assert.equal(got, expected[edition], edition);
  }
  // A captured request names its target's edition, and only those two are accepted.
  const f = await fixture("memory");
  try {
    const input = await request(f.backend);
    const values: Record<string, string | undefined> = { "0.1": "0.1", "0.2": "0.2", "0.3": "0.3", undeclared: undefined, unknown: "0.4" };
    const captured: Record<string, string> = { "0.1": "ok", "0.2": "ok", "0.3": "Invalid inventory guard target.", undeclared: "Invalid inventory guard target.", unknown: "Invalid inventory guard target." };
    for (const [edition, value] of Object.entries(values)) {
      const target = { ...input.target, edition: value as "0.2" };
      if (value === undefined) delete (target as { edition?: string }).edition;
      let got = "ok";
      try { captureInventoryGuardRequest({ ...input, target }); } catch (error) { got = (error as Error).message; }
      assert.equal(got, captured[edition], edition);
    }
  } finally { await f.cleanup(); }
});
