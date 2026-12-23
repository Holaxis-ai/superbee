import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareIncrementalExport, crc32, MAX_EXPORT_BYTES, MAX_EXPORT_ENTRIES, ExportArchiveError, ExportPageChain, exportProvenance, joinExportPages, materializeExport, readStoredZip, verifyExport } from "../src/portable-export.js";

const archive = (name: string) => Buffer.from(JSON.parse(readFileSync(new URL(`./fixtures/hosted-sync-v1/${name}.json`, import.meta.url), "utf8")).response.bodyBase64, "base64");
const whole = () => verifyExport(archive("export-200"), "notes.a");
const page = (name: string) => verifyExport(archive(`export-200-page-${name}`), "notes.a", { paged: true });
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

test("whole and joined page provenance bind raw manifests and one exact inventory", () => {
  const verified = whole();
  const provenance = exportProvenance(verified);
  const raw = readStoredZip(archive("export-200")).find((entry) => entry.name === "superbee-export.json")!;
  assert.deepEqual(provenance.manifests, [{ sha256: sha(raw.data), bytes: raw.data.byteLength }]);
  const chain = new ExportPageChain();
  const first = page("first"); const last = page("last");
  assert.equal(chain.add(first), "2.1"); assert.equal(chain.add(last), undefined);
  const joined = chain.joined();
  assert.deepEqual(exportProvenance(joined).manifests, [...exportProvenance(first).manifests, ...exportProvenance(last).manifests]);
  assert.equal(exportProvenance(joined).inventorySha256, provenance.inventorySha256);
  assert.deepEqual(exportProvenance(joined).source, provenance.source);
  const rows = verified.entries.map((entry) => ({ path: entry.path, kind: entry.kind, bytes: entry.bytes.byteLength, sha256: sha(entry.bytes) })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.equal(provenance.inventorySha256, sha(JSON.stringify(rows)));
  (provenance.source as { revision: number }).revision = 99;
  assert.equal(exportProvenance(verified).source.revision, 2);
});

test("the same inventory binds Buffer and plain byte views but cannot authorize a reordered handle", () => {
  const input = archive("export-200");
  const expected = exportProvenance(whole());
  class ArchiveBytes extends Uint8Array {}
  const offset = ArchiveBytes.from([0, ...input]).subarray(1);
  for (const data of [input, Uint8Array.from(input), offset]) {
    const verified = verifyExport(data, "notes.a");
    assert.deepEqual(exportProvenance(verified), expected);
    // Sorting rows for the digest must not make archive order interchangeable.
    (verified.entries as unknown[]).reverse();
    assert.throws(() => exportProvenance(verified), ExportArchiveError);
    (verified.entries as unknown[]).reverse();
    verified.entries[0]!.bytes[0] ^= 1;
    assert.throws(() => exportProvenance(verified), ExportArchiveError);
  }
});

test("only complete unmodified verifier-owned values may become a fresh directory", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "sb-materialize-"));
  try {
    const verified = whole();
    const directory = await materializeExport(verified, parent);
    assert.equal(path.dirname(directory), await realpath(parent));
    assert.deepEqual((await readdir(directory)).sort(), ["index.md", "notes"]);
    for (const entry of verified.entries) assert.deepEqual(await readFile(path.join(directory, entry.path)), Buffer.from(entry.bytes));
    const second = await materializeExport(verified, parent);
    assert.notEqual(second, directory);
    await rm(directory, { recursive: true }); await rm(second, { recursive: true });
    const hiddenPage = Object.defineProperty(whole(), "page", { value: page("first").page });
    assert.throws(() => exportProvenance(hiddenPage), ExportArchiveError);
    const invalid = [ { ...whole() }, page("first"), whole(), whole(), whole(), hiddenPage ];
    invalid[2]!.entries[0]!.bytes[0] ^= 1;
    (invalid[3]!.source as { revision: number }).revision = 100;
    (invalid[4]!.entries[0] as { path: string }).path = "../outside";
    for (const value of invalid) await assert.rejects(materializeExport(value, parent), ExportArchiveError);
    assert.deepEqual(await readdir(parent), []);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("materialization takes its own bytes before asynchronous work", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "sb-materialize-snapshot-"));
  try {
    const verified = whole();
    const expected = Buffer.from(verified.entries[0]!.bytes);
    const pending = materializeExport(verified, parent);
    verified.entries[0]!.bytes.fill(0);
    const folder = await pending;
    assert.deepEqual(await readFile(path.join(folder, "index.md")), expected);
    assert.throws(() => exportProvenance(verified), ExportArchiveError);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("page-chain refuses incomplete, repeated, reversed and changed verified pages", () => {
  assert.throws(() => joinExportPages([page("first")]), ExportArchiveError);
  assert.throws(() => joinExportPages([page("last"), page("first")]), ExportArchiveError);
  assert.throws(() => joinExportPages([page("first"), page("first"), page("last")]), ExportArchiveError);
  const first = page("first"); const last = page("last");
  (last.source as { revision: number }).revision = 3;
  assert.throws(() => joinExportPages([first, last]), ExportArchiveError);
});

test("mutating a joined result cannot alter accepted pages or subsequent joins", () => {
  const first = page("first"); const last = page("last");
  const chain = new ExportPageChain(); chain.add(first); chain.add(last);
  const joined = chain.joined();
  (joined.source as { revision: number }).revision = 900;
  joined.entries[0]!.bytes.fill(0);
  for (const repeated of [chain.joined(), joinExportPages([first, last])]) {
    assert.deepEqual(repeated.source, whole().source);
    assert.deepEqual(repeated.entries.map((entry) => Buffer.from(entry.bytes)), whole().entries.map((entry) => Buffer.from(entry.bytes)));
    assert.equal(exportProvenance(repeated).inventorySha256, exportProvenance(whole()).inventorySha256);
  }
});

/** Fixture writer: stored ZIP records let the test charge real headers and padded manifests. */
function zip(entries: readonly { name: string; bytes: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = []; const directory: Uint8Array[] = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name); const checksum = crc32(entry.bytes);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(checksum, 14); local.writeUInt32LE(entry.bytes.length, 18); local.writeUInt32LE(entry.bytes.length, 22); local.writeUInt16LE(name.length, 26); name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(checksum, 16); central.writeUInt32LE(entry.bytes.length, 20); central.writeUInt32LE(entry.bytes.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42); name.copy(central, 46);
    parts.push(local, entry.bytes); directory.push(central); offset += local.length + entry.bytes.length;
  }
  const end = Buffer.alloc(22); const size = directory.reduce((sum, record) => sum + record.length, 0);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

test("an export carries the largest bundle a staged publish creates: 256 MiB with every entry's zip records and manifest row", () => {
  const MiB = 1024 * 1024; const path = 512;
  // Per entry at the longest path: a local header and a central record, each with the name, and
  // the manifest's pretty-printed row.
  const perEntry = 30 + path + 46 + path + (path + 120);
  assert.ok(256 * MiB + (MAX_EXPORT_ENTRIES - 1) * perEntry < MAX_EXPORT_BYTES);
});

test("page-chain aggregate ZIP budget includes manifests and refuses before retaining the excess page", () => {
  // Pages of about 4 MiB each (padded manifests), enough of them to pass the bound.
  const padding = 4 * 1024 * 1024; const count = Math.ceil(MAX_EXPORT_BYTES / padding) + 1;
  const chain = new ExportPageChain(); let acceptedZipBytes = 0;
  for (let from = 0; from < count; from++) {
    const name = `notes/page-${from}.md`; const bytes = Buffer.from("a");
    const manifest = Buffer.from(JSON.stringify({ format: "superbee-export/1", source: { tenantId: "tenant:a", bundleId: "notes.a", revision: 2, okfEdition: null }, exportedAt: "2030-01-01T00:00:00.000Z",
      counts: { documents: count, reserved: 0, blobs: 0 }, entries: [{ path: name, bytes: bytes.length, sha256: sha(bytes) }],
      page: { from, count: 1, total: count, ...(from + 1 < count ? { next: String(from + 1) } : {}) }, padding: "x".repeat(padding) }));
    const raw = zip([{ name, bytes }, { name: "superbee-export.json", bytes: manifest }]);
    const next = verifyExport(raw, "notes.a", { paged: true });
    if (acceptedZipBytes + raw.byteLength <= MAX_EXPORT_BYTES) {
      chain.add(next); acceptedZipBytes += raw.byteLength;
    } else {
      assert.ok(acceptedZipBytes <= MAX_EXPORT_BYTES);
      assert.throws(() => chain.add(next), (error: unknown) => error instanceof ExportArchiveError && error.problem === "malformed");
      assert.throws(() => chain.add(next), ExportArchiveError);
      assert.throws(() => chain.joined(), ExportArchiveError);
      const compact = JSON.parse(manifest.toString()); delete compact.padding;
      assert.equal(chain.add(verifyExport(zip([{ name, bytes }, { name: "superbee-export.json", bytes: Buffer.from(JSON.stringify(compact)) }]), "notes.a", { paged: true })), String(from + 1));
      const lastName = `notes/page-${from + 1}.md`;
      compact.entries[0].path = lastName; compact.page.from += 1; delete compact.page.next;
      assert.equal(chain.add(verifyExport(zip([{ name: lastName, bytes }, { name: "superbee-export.json", bytes: Buffer.from(JSON.stringify(compact)) }]), "notes.a", { paged: true })), undefined);
      assert.equal(chain.joined().entries.length, count);
      assert.equal(chain.joined().bytes, count);
      return;
    }
  }
  assert.fail("the aggregate fixture must exceed the budget while every individual ZIP is valid");
});

/** A whole (unpaged) export of `docs` for `notes.a`, with a manifest that names every entry. */
function wholeArchive(docs: readonly string[]): Uint8Array {
  const entries = docs.map((name) => ({ name, bytes: Buffer.from(`---\ntitle: ${name}\n---\n`) }));
  const manifest = { format: "superbee-export/1", source: { tenantId: "tenant:a", bundleId: "notes.a", revision: 2, okfEdition: null }, exportedAt: "2030-01-01T00:00:00.000Z",
    counts: { documents: entries.length, reserved: 0, blobs: 0 }, entries: entries.map((entry) => ({ path: entry.name, bytes: entry.bytes.length, sha256: sha(entry.bytes) })) };
  return zip([...entries, { name: "superbee-export.json", bytes: Buffer.from(JSON.stringify(manifest)) }]);
}

test("the verifier refuses two entries that meet only under the full path fold", () => {
  // Control: entries that stay apart on every disk verify, so the refusals below are the fold's.
  assert.equal(verifyExport(wholeArchive(["notes/a-b.md", "notes/a_b.md"]), "notes.a").entries.length, 2);
  // Long s (U+017F) uppercases to S, so NTFS holds `referenceſ.md` and `references.md` as one file.
  const pairs = [["notes/references.md", "notes/reference\u017F.md"], ["notes/k.md", "notes/\u212A.md"], ["notes/i.md", "notes/\u0131.md"], ["notes/references/a.md", "notes/reference\u017F/b.md"]] as const;
  for (const [first, second] of pairs) {
    assert.throws(() => verifyExport(wholeArchive([first, second]), "notes.a"), (error: unknown) => error instanceof ExportArchiveError && error.problem === "unsafe_path" && error.message.includes("cannot keep apart"), `${first} and ${second}`);
  }
});

test("edition support: materializing an export takes an undeclared, OKF 0.1 or 0.2 source", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "sb-edition-support-"));
  try {
    const values: Record<string, string | null> = { "0.1": "0.1", "0.2": "0.2", "0.3": "0.3", undeclared: null, unknown: "0.4" };
    const expected: Record<string, string> = { "0.1": "ok", "0.2": "ok", "0.3": "the exported OKF edition is not supported", undeclared: "ok", unknown: "the exported OKF edition is not supported" };
    for (const [edition, okfEdition] of Object.entries(values)) {
      const bytes = Buffer.from("---\ntitle: A\n---\n");
      const manifest = { format: "superbee-export/1", source: { tenantId: "tenant:a", bundleId: "notes.a", revision: 2, okfEdition }, exportedAt: "2030-01-01T00:00:00.000Z",
        counts: { documents: 1, reserved: 0, blobs: 0 }, entries: [{ path: "notes/a.md", bytes: bytes.length, sha256: sha(bytes) }] };
      const verified = verifyExport(zip([{ name: "notes/a.md", bytes }, { name: "superbee-export.json", bytes: Buffer.from(JSON.stringify(manifest)) }]), "notes.a");
      let got = "ok";
      try { await rm(await materializeExport(verified, parent), { recursive: true, force: true }); } catch (error) { got = (error as Error).message; }
      assert.equal(got, expected[edition], edition);
    }
  } finally { await rm(parent, { recursive: true, force: true }); }
});

function inventoryFixture() {
  const { source, exportedAt, counts, entries } = whole();
  return {
    format: "superbee-export-inventory/1", source, exportedAt, counts,
    entries: entries.map(({ path, kind, bytes }) => ({ path, kind, sha256: sha(bytes) })),
  };
}
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const noCache = { tenantId: "tenant:a", read: async () => undefined };

test("inventory scope, counts, paths and aliases are checked before any cache read", async () => {
  const inventory = inventoryFixture();
  const [index, doc] = inventory.entries;
  let reads = 0;
  for (const change of [
    { source: { ...inventory.source, tenantId: "other" } },
    { source: { ...inventory.source, bundleId: "other" } },
    { source: { ...inventory.source, revision: -1 } },
    { counts: { reserved: 1, documents: 0, blobs: 1 } },
    { entries: [index, { ...doc, kind: "blob" }] },
    { entries: [index, { ...doc, sha256: "bad" }] },
    { entries: [index, { ...doc, path: "../outside.md" }] },
    { entries: [index, { ...doc, path: "INDEX.md/note.md" }] },
    { entries: [index, { ...doc, path: "superbee-export.json/note.md" }] },
    { entries: [doc, doc], counts: { documents: 2, reserved: 0, blobs: 0 } },
    { entries: Array(MAX_EXPORT_ENTRIES).fill(doc) },
  ]) {
    await assert.rejects(prepareIncrementalExport(json({ ...inventory, ...change }), "notes.a",
      { ...noCache, read: async () => { reads++; return undefined; } }), ExportArchiveError);
  }
  assert.equal(reads, 0);
});

test("selection pages must prove the requested hashes in order and stay private until complete", async () => {
  const inventory = inventoryFixture();
  const raw = json(inventory);
  const { entries } = whole();
  const chain = await prepareIncrementalExport(raw, "notes.a", noCache);
  const inventorySha256 = sha(json(inventory.entries.map(e => [e.path, e.kind, e.sha256])));
  assert.deepEqual(chain.selection, { revision: 2, inventorySha256, bits: "Aw" });
  const selected = (i: number, override = {}, entry = entries[i]!) => {
    const manifest = json({
      ...inventory, format: "superbee-export-selection/1", inventorySha256, selectionSha256: sha(Buffer.from([3])),
      entries: [{ path: entry.path, bytes: entry.bytes.length, sha256: sha(entry.bytes) }],
      page: { from: i, total: 2, count: 1, ...(i ? {} : { next: "2.1" }) }, ...override,
    });
    return { manifest, page: zip([{ name: entry.path, bytes: entry.bytes }, { name: "superbee-export.json", bytes: manifest }]) };
  };
  const first = selected(0), last = selected(1);
  assert.throws(() => verifyExport(first.page, "notes.a", { paged: true }), ExportArchiveError);
  assert.throws(() => chain.add(last.page), ExportArchiveError);
  assert.throws(() => chain.add(selected(0, {}, entries[1]).page), ExportArchiveError);
  assert.equal(chain.add(first.page), "2.1");
  first.page.fill(0);
  assert.throws(() => chain.joined(), ExportArchiveError);
  assert.throws(() => chain.add(selected(1, {}, { ...entries[1]!, bytes: Buffer.from("different") }).page), ExportArchiveError);
  for (const override of [
    { inventorySha256: sha("other") }, { selectionSha256: sha("other") },
    { source: { ...inventory.source, okfEdition: null } }, { source: { ...inventory.source, revision: 3 } },
    { source: { ...inventory.source, tenantId: "other" } }, { counts: { documents: 2, reserved: 0, blobs: 0 } },
    { format: "superbee-export/1" }, { page: { from: 1, count: 1, total: 3, next: "more" } },
  ]) assert.throws(() => chain.add(selected(1, override).page), ExportArchiveError);
  assert.equal(chain.add(last.page), undefined);
  assert.throws(() => chain.add(last.page), ExportArchiveError);
  const complete = chain.joined();
  assert.deepEqual(exportProvenance(complete).manifests,
    [raw, first.manifest, last.manifest].map(bytes => ({ bytes: bytes.length, sha256: sha(bytes) })));
  assert.equal(exportProvenance(complete).inventorySha256, exportProvenance(whole()).inventorySha256);
  complete.entries[0]!.bytes.fill(0);
  assert.throws(() => exportProvenance(complete), ExportArchiveError);
  assert.equal(exportProvenance(chain.joined()).inventorySha256, exportProvenance(whole()).inventorySha256);
});

test("cache-only materialization snapshots exact stored bytes and drops deleted paths", async t => {
  const inventory = inventoryFixture();
  inventory.entries.push({ path: "media/file.bin", kind: "blob", sha256: sha("media") });
  const raw = json({ ...inventory, counts: { ...inventory.counts, blobs: 1 } });
  const cache = new Map(whole().entries.map(e => [e.path, e.bytes]));
  cache.set("media/file.bin", Buffer.from("media"));
  cache.set("gone.md", Buffer.from("deleted"));
  const chain = await prepareIncrementalExport(raw, "notes.a", { ...noCache, read: async path => cache.get(path) });
  assert.equal(chain.selection, undefined);
  for (const bytes of cache.values()) bytes.fill(0);
  const verified = chain.joined();
  assert.deepEqual(exportProvenance(verified).manifests, [{ bytes: raw.length, sha256: sha(raw) }]);
  const dir = await mkdtemp(path.join(tmpdir(), "incremental-export-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = await materializeExport(verified, dir);
  assert.deepEqual((await readdir(folder)).sort(), ["index.md", "media", "notes"]);
  assert.equal(await readFile(path.join(folder, "media/file.bin"), "utf8"), "media");
});
