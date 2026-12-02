// The contracts carry copies of Core's rules so their entry imports no Core
// (`src/contract-rules.ts`). Each copy must equal Core's own: change Core, and this fails.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { isHostedBundleId } from "@superbee/core/dependencies";
import { assertSafeConceptId } from "@superbee/core/storage";
import { SEARCH_FACETS, SEARCH_LIMITS, SEARCH_MATCHES, SEARCH_MATCH_FIELDS } from "@superbee/core/search";
import { BUNDLE_SECTIONS } from "@superbee/core/system-documents";
import { TRUST_TIERS } from "@superbee/core/verification";
import * as copies from "../dist/contract-rules.js";

test("the copied constants equal Core's", () => {
  assert.deepEqual(copies.BUNDLE_SECTIONS, BUNDLE_SECTIONS);
  assert.deepEqual(copies.SEARCH_LIMITS, SEARCH_LIMITS);
  assert.deepEqual(copies.SEARCH_MATCHES, SEARCH_MATCHES);
  assert.deepEqual(copies.SEARCH_FACETS, SEARCH_FACETS);
  assert.deepEqual(copies.SEARCH_MATCH_FIELDS, SEARCH_MATCH_FIELDS);
  assert.deepEqual(copies.TRUST_TIERS, TRUST_TIERS);
});

const core = (id: unknown) => {
  try {
    assertSafeConceptId(id as string);
    return true;
  } catch {
    return false;
  }
};

test("the concept-id rule agrees with Core's on every short id over the characters it decides by", () => {
  // Every string of up to four of these: separators, dots, the `.md` ending in two cases, a drive
  // prefix, controls, whitespace and a non-ASCII letter.
  const alphabet = ["a", "Z", "/", ".", "\\", ":", "m", "D", " ", "\t", "\u0000", "\u001f", "\u007f", "\u00e9", "\u2028"];
  let checked = 0;
  const visit = (prefix: string, depth: number): void => {
    assert.equal(copies.isSafeConceptId(prefix), core(prefix), JSON.stringify(prefix));
    checked++;
    if (depth === 4) return;
    for (const character of alphabet) visit(prefix + character, depth + 1);
  };
  visit("", 0);
  assert.ok(checked > 50_000);
});

test("the concept-id rule agrees with Core's on whole ids", () => {
  const ids: unknown[] = [
    "notes/one", "notes/one.md", "notes.md/one", "Notes.MD/one", "a.md.md", "x/a.md.md/y", "c:/x", "C:x", "/abs", "a//b",
    "a/./b", "a/../b", "..", ".", "./a", "a/", " ", " a", "a ", "a/ b", "tab\there", "back\\slash", "\u202e", "emoji/\u{1F41D}",
    "x".repeat(600), `${"a/".repeat(100)}b`, 5, null, undefined, {},
  ];
  for (const id of ids) assert.equal(copies.isSafeConceptId(id), core(id), JSON.stringify(id));
});

test("Core's concept-id rule is the one the copy was made from: any edit to it fails here", () => {
  // The sweeps above see only what their characters can show; a new rule in Core (a refused
  // segment, a length cap) would pass them. So the source of Core's two functions is pinned. When
  // this fails, bring `isSafeConceptId` in `src/contract-rules.ts` in line with Core's rule, then
  // record the new hash.
  const file = new URL("../../core/src/paths.ts", import.meta.url);
  const source = ts.createSourceFile("paths.ts", readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && ["assertSafeConceptId", "assertPortablePath"].includes(node.name?.text ?? ""),
  );
  assert.equal(functions.length, 2, "Core's assertSafeConceptId and assertPortablePath, in paths.ts");
  const hash = createHash("sha256").update(functions.map((node) => node.getText(source)).join("\n")).digest("hex");
  assert.equal(hash, "766b300b8aa70a5928474aeb4c5cec27e37d443d9ac1450bc05115a48f1eb901", "Core's concept-id rule changed: update src/contract-rules.ts");
});

test("the bundle-id rule agrees with Core's", () => {
  const ids = [
    "team", "team-notes", "a.b_c-d", "a1", "a", "x".repeat(128), "x".repeat(129), "", "Team", "1team", "-team", "team-",
    "team--notes", "team.", "a..b", "a b", "\u00e9t\u00e9", "team/notes", "a-1-b",
  ];
  for (const id of ids) assert.equal(copies.isBundleId(id), isHostedBundleId(id), JSON.stringify(id));
  // Core's pattern, by its source: an edit to it fails here.
  const source = readFileSync(new URL("../../core/src/dependencies.ts", import.meta.url), "utf8");
  assert.ok(source.includes(`const BUNDLE_ID = ${copies.BUNDLE_ID_PATTERN.toString()};`), "Core's bundle-id pattern changed");
  assert.ok(source.includes("const BUNDLE_ID_MAX_LENGTH = 128;"), "Core's bundle-id length changed");
});
