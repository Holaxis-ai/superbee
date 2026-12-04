/**
 * `okfVersionOfRootIndex` (`@superbee/core/engine`): the pure parse of the edition a bundle-root
 * `index.md` declares. The engine's `readBundleOkfVersion` and the inventory guard apply it, so a
 * caller that holds the root's text gets the same answer without a backend.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { MalformedDocumentError, okfVersionOfRootIndex, readBundleEdition, readBundleOkfVersion } from "../src/engine.js";
import { resolveOkfEdition, UNDECLARED_OKF_EDITION } from "../src/okf-authoring.js";
import { okfVersionOfStoredRoot } from "../src/portable-frontmatter.js";
import { FrontmatterRefusedError } from "../src/errors.js";
import { FRONTMATTER_LIMITS } from "../src/bounded-yaml.js";
import { guardEdition, InventoryGuardUnsupported } from "../src/inventory-guard.js";
import { MemoryBackend } from "../src/memory-backend.js";

const roots = [
  "---\nokf_version: '0.2'\n---\n# Root\n",
  "---\nokf_version: '0.1'\ntitle: Root\n---\n",
  "---\nokf_version: ' 0.2 '\n---\n",
  "---\nokf_version: '0.3'\n---\n",
  "---\nokf_version: ''\n---\n",
  "---\nokf_version: '  '\n---\n",
  "---\nokf_version: 0.2\n---\n",
  "---\ntitle: No edition\n---\n",
  "---\n---\n",
  "# No frontmatter\n",
  "",
  "﻿---\nokf_version: '0.2'\n---\n",
];

test("the pure parse answers what the engine's backend read answers", async () => {
  for (const content of roots) {
    const backend = new MemoryBackend();
    await backend.writeReserved("", "index.md", content);
    assert.equal(okfVersionOfRootIndex(content), await readBundleOkfVersion(backend), JSON.stringify(content));
  }
  assert.equal(okfVersionOfRootIndex(roots[0]!), "0.2");
  assert.equal(okfVersionOfRootIndex(roots[2]!), " 0.2 ", "the declared value is returned as written");
  assert.equal(await readBundleOkfVersion(new MemoryBackend()), undefined, "no root index");
});

test("an unquoted number that spells a known edition is that edition; any other value is unknown, never 0.1", () => {
  const edition = (value: string) => okfVersionOfRootIndex(`---\nokf_version: ${value}\n---\n`);
  assert.equal(edition("0.1"), "0.1");
  assert.equal(edition("0.2"), "0.2");
  assert.equal(edition("0.3"), "0.3");
  assert.equal(edition("0.4"), "0.4", "an unknown number is kept as its text");
  assert.equal(edition("1"), "1");
  assert.equal(edition("'0.4'"), "0.4");
  assert.equal(edition("true"), "true");
  assert.equal(edition("[0.2]"), "[0.2]", "a list is not an edition, even one holding a known number");
  assert.equal(edition("['0.2']"), '["0.2"]');
  assert.equal(edition("{v: 0.2}"), '{"v":0.2}');
  // Absent, empty or blank keeps its meaning: no edition declared.
  assert.equal(edition(""), undefined);
  assert.equal(edition("~"), undefined);
  assert.equal(edition("''"), undefined);
});

test("frontmatter that does not parse is a MalformedDocumentError", () => {
  for (const content of ["---\nkey: [unclosed\n---\n", "---\n- a\n- b\n---\n"]) {
    assert.throws(() => okfVersionOfRootIndex(content), MalformedDocumentError, JSON.stringify(content));
  }
});

test("frontmatter over a limit: the parse refuses it as malformed; storing it is refused first", async () => {
  const deep = `---\nokf_version: '0.2'\nroot: ${"{a: ".repeat(FRONTMATTER_LIMITS.depth + 1)}1${"}".repeat(FRONTMATTER_LIMITS.depth + 1)}\n---\n`;
  assert.throws(() => okfVersionOfRootIndex(deep), MalformedDocumentError);
  await assert.rejects(new MemoryBackend().writeReserved("", "index.md", deep), FrontmatterRefusedError);
});

test("the inventory guard reads the edition with the same parse", () => {
  assert.equal(guardEdition(roots[0]!), "0.2");
  assert.equal(guardEdition(roots[1]!), "0.1");
  for (const content of [roots[2]!, roots[3]!, roots[7]!, roots[9]!]) {
    assert.throws(() => guardEdition(content), (error: unknown) => error instanceof InventoryGuardUnsupported && error.message.includes("root_edition_unestablished"), JSON.stringify(content));
  }
  assert.throws(() => guardEdition("---\nkey: [unclosed\n---\n"), MalformedDocumentError);
});

test("one rule decides the edition: what the root declares, or 0.1 when it declares nothing", async () => {
  assert.equal(UNDECLARED_OKF_EDITION, "0.1");
  assert.equal(resolveOkfEdition(undefined), "0.1");
  assert.equal(resolveOkfEdition(null), "0.1");
  assert.equal(resolveOkfEdition("0.2"), "0.2");
  assert.equal(resolveOkfEdition("0.4"), "0.4", "an unknown edition stays itself, so writes refuse it");
  assert.equal(resolveOkfEdition(" 0.2 "), " 0.2 ", "a padded value is not trimmed");
  const cases: Array<[string | undefined, string]> = [
    [undefined, "0.1"], // no root
    ["---\ntitle: No edition\n---\n", "0.1"], // no key
    ["---\nokf_version: ''\n---\n", "0.1"], // blank
    ["# No frontmatter\n", "0.1"],
    ["---\nokf_version: 0.2\n---\n", "0.2"], // unquoted
    ["---\nokf_version: '0.3'\n---\n", "0.3"],
    ["---\nokf_version: ' 0.2 '\n---\n", " 0.2 "], // padded
    ["---\nokf_version: '0.4'\n---\n", "0.4"], // unknown
  ];
  for (const [content, expected] of cases) {
    const backend = new MemoryBackend();
    if (content !== undefined) await backend.writeReserved("", "index.md", content);
    assert.equal(await readBundleEdition(backend), expected, JSON.stringify(content));
    assert.equal(await readBundleEdition(backend), resolveOkfEdition(await readBundleOkfVersion(backend)));
  }
});

test("a root that does not parse: strict readers throw, tolerant readers see no edition", async () => {
  const malformed = "---\nkey: [unclosed\n---\n";
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", malformed);
  await assert.rejects(readBundleEdition(backend), MalformedDocumentError);
  assert.equal(await readBundleEdition(backend, { allowMalformedRoot: true }), "0.1");
  assert.equal(okfVersionOfStoredRoot({ content: malformed }), undefined);
  assert.equal(okfVersionOfStoredRoot(undefined), undefined);
  for (const content of roots) assert.equal(okfVersionOfStoredRoot({ content }), okfVersionOfRootIndex(content), JSON.stringify(content));
});
