/**
 * `@superbee/core/portable-export-contract`: the export's path and archive rules without the
 * verifier's Node built-ins. They are the very functions the verifier applies, so a writer that
 * uses them produces archives `verifyExport` accepts on these rules.
 */
import assert from "node:assert/strict";
import test from "node:test";

import * as contract from "../src/portable-export-contract.js";
import * as verifier from "../src/portable-export.js";

test("the contract is the verifier's own rules", () => {
  assert.deepEqual(Object.keys(contract).sort(), ["EXPORT_FORMAT", "EXPORT_MANIFEST", "crc32", "findEntryCollision", "unportableEntryPath", "unsafeEntrySegment"]);
  for (const name of Object.keys(contract) as (keyof typeof contract)[]) assert.equal(verifier[name], contract[name], name);
  assert.equal(contract.EXPORT_MANIFEST, "superbee-export.json");
  assert.equal(contract.EXPORT_FORMAT, "superbee-export/1");
});

test("crc32 is the zip CRC-32", () => {
  assert.equal(contract.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(contract.crc32(new Uint8Array()), 0);
});

test("the per-segment rule names why a segment cannot be kept, and the verifier refuses it", () => {
  const rows: [string, string | null][] = [
    ["notes", null],
    ["a.md", null],
    ["Straße", null],
    ["con-tract", null],
    [".git", "a dot-prefixed segment"],
    [".notes", "a dot-prefixed segment"],
    ["trailing.", "a segment ending in a dot or a space"],
    ["trailing ", "a segment ending in a dot or a space"],
    ["CON", "a reserved device name"],
    ["nul.txt", "a reserved device name"],
    ["Com1.md", "a reserved device name"],
    ["lpt9", "a reserved device name"],
  ];
  for (const [segment, why] of rows) {
    assert.equal(contract.unsafeEntrySegment(segment), why, segment);
    if (why === null) continue;
    assert.throws(() => verifier.classifyEntryPath(`docs/${segment}/x.png`), (error: unknown) => {
      assert.ok(error instanceof verifier.ExportArchiveError);
      assert.equal(error.problem, "unsafe_path");
      assert.ok(error.message.includes(`(${why})`), error.message);
      return true;
    }, segment);
  }
});

test("the collision check names the first pair one folder cannot hold apart", () => {
  assert.equal(contract.findEntryCollision(["a/x.md", "b/y.md", "superbee-export.json"]), null);
  assert.deepEqual(contract.findEntryCollision(["Notes/a.md", "notes/b.md"]), ["Notes/a.md", "notes/b.md"]);
  assert.deepEqual(contract.findEntryCollision(["a.md", "A.MD"]), ["a.md", "A.MD"]);
  assert.deepEqual(contract.findEntryCollision(["d/a.md", "d"]), ["d/a.md", "d"]);
  assert.deepEqual(contract.findEntryCollision([contract.EXPORT_MANIFEST, "Superbee-Export.json"]), [contract.EXPORT_MANIFEST, "Superbee-Export.json"]);
});
