// The contracts carry copies of Core's rules so their entry imports no Core
// (`src/contract-rules.ts`). Each copy must equal Core's own: change Core, and this fails.
import test from "node:test";
import assert from "node:assert/strict";
import { assertSafeConceptId } from "@superbee/core/storage";
import { SEARCH_FACETS, SEARCH_LIMITS, SEARCH_MATCHES, SEARCH_MATCH_FIELDS } from "@superbee/core/search";
import { BUNDLE_SECTIONS } from "@superbee/core/system-documents";
import * as copies from "../dist/contract-rules.js";

test("the copied constants equal Core's", () => {
  assert.deepEqual(copies.BUNDLE_SECTIONS, BUNDLE_SECTIONS);
  assert.deepEqual(copies.SEARCH_LIMITS, SEARCH_LIMITS);
  assert.deepEqual(copies.SEARCH_MATCHES, SEARCH_MATCHES);
  assert.deepEqual(copies.SEARCH_FACETS, SEARCH_FACETS);
  assert.deepEqual(copies.SEARCH_MATCH_FIELDS, SEARCH_MATCH_FIELDS);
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
