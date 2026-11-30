/**
 * The admission and blob-key rules `@superbee/core/storage` hands to adapters outside this
 * repository: the same functions Core's own backends and transport apply, so an adapter that
 * imports them cannot drift from Core.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { assertStorableReservedWrite, encodeBlobKey, isSafeBlobKey } from "../src/storage.js";
import { assertStorableReservedWrite as backendAdmission } from "../src/reserved-write.js";
import { encodeBlobKey as transportEncode, isSafeBlobKey as transportIsSafe } from "../src/blob-contract.js";
import { FrontmatterRefusedError, InvalidInputError } from "../src/errors.js";
import { FRONTMATTER_LIMITS } from "../src/bounded-yaml.js";
import { MemoryBackend } from "../src/memory-backend.js";

test("storage exports the reserved-write admission Core's backends apply", async () => {
  assert.equal(assertStorableReservedWrite, backendAdmission);
  assertStorableReservedWrite("", "index.md", "---\nokf_version: '0.2'\n---\n# Root\n");
  assertStorableReservedWrite("notes", "log.md", "plain log\n");
  // Invalid YAML is not refused here: readers of reserved files fall back on it.
  assertStorableReservedWrite("", "index.md", "---\nkey: [unclosed\n---\n");
  assert.throws(() => assertStorableReservedWrite("../outside", "index.md", ""), InvalidInputError);
  assert.throws(() => assertStorableReservedWrite("", "notes.md", ""), InvalidInputError);
  const deep = `---\nroot: ${"{a: ".repeat(FRONTMATTER_LIMITS.depth + 1)}1${"}".repeat(FRONTMATTER_LIMITS.depth + 1)}\n---\n`;
  assert.throws(() => assertStorableReservedWrite("", "index.md", deep), FrontmatterRefusedError);
  // The memory backend refuses the same write with the same error class.
  await assert.rejects(new MemoryBackend().writeReserved("", "index.md", deep), FrontmatterRefusedError);
});

test("storage exports the blob key rule and its route encoding", () => {
  assert.equal(isSafeBlobKey, transportIsSafe);
  assert.equal(encodeBlobKey, transportEncode);
  for (const key of ["img/a.png", "files/é 1.bin", "a"]) assert.equal(isSafeBlobKey(key), true, key);
  for (const key of [42, "", " ", "../a", "a/.hidden", "notes/a.md", "a/B.MD/c", "\uD800", "x".repeat(513)]) {
    assert.equal(isSafeBlobKey(key), false, JSON.stringify(key));
  }
  assert.equal(isSafeBlobKey("x".repeat(512)), true);
  // URL-safe base64 of the UTF-8 bytes, without padding.
  for (const key of ["img/a.png", "files/é 1.bin", "?>?"]) {
    assert.equal(encodeBlobKey(key), Buffer.from(key, "utf8").toString("base64url"), key);
  }
  for (const key of ["../a", "notes/a.md", "\uD800"]) assert.throws(() => encodeBlobKey(key), TypeError, key);
});
