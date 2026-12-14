// The bundle rules for doc write, link add, bundle id and deps refuse in Core's own types: a stable
// reason, the facts a caller needs, and InvalidInputError as the base, so any door can map them.
import assert from "node:assert/strict";
import test from "node:test";

import { InvalidInputError } from "../src/errors.js";
import {
  BUNDLE_NAME_DOC_ID,
  BUNDLE_NAME_DOC_TYPE,
  BundleIdRefusedError,
  DEPENDENCIES_DOC_ID,
  DEPENDENCIES_DOC_TYPE,
  DependencyDeclarationRefusedError,
  addDependencyDeclaration,
  assertDependencyEntry,
  bundleIdDeclaration,
  removeDependencyDeclaration,
} from "../src/dependencies.js";
import { DocumentReplaceRefusedError, assertWholeDocumentReplace } from "../src/document-replace-rules.js";
import { LinkAddRefusedError, assertLinkTextWritable, planLocalLinkAdd, planQualifiedLinkAdd } from "../src/link-add.js";
import type { Frontmatter, OkfDocument } from "../src/types.js";

function doc(id: string, frontmatter: Frontmatter, body = ""): OkfDocument {
  return { id, frontmatter, body };
}

function refused<E extends Error>(fn: () => unknown, type: new (...args: never[]) => E): E {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof type, `expected ${type.name}, got ${String(err)}`);
    assert.ok(err instanceof InvalidInputError);
    return err;
  }
  assert.fail("expected a refusal");
}

test("whole replace: a Convention under conventions/ is refused with its governs", () => {
  const stored = doc("conventions/task", { type: "Convention", governs: "Task" }, "schema");
  const err = refused(() => assertWholeDocumentReplace("conventions/task", stored, { bodySupplied: true }), DocumentReplaceRefusedError);
  assert.deepEqual(err.refusal, { reason: "convention_overwrite", id: "conventions/task", governs: "Task" });
  const blank = refused(() => assertWholeDocumentReplace("conventions/x", doc("conventions/x", { type: "Convention", governs: " " }), { bodySupplied: true }), DocumentReplaceRefusedError);
  assert.equal(blank.refusal.reason === "convention_overwrite" && blank.refusal.governs, undefined);
});

test("whole replace: a non-empty body is not blanked without a body or an explicit request", () => {
  const stored = doc("notes/a", { type: "Note" }, "kept\n");
  const err = refused(() => assertWholeDocumentReplace("notes/a", stored, { bodySupplied: false }), DocumentReplaceRefusedError);
  assert.deepEqual(err.refusal, { reason: "body_would_blank", id: "notes/a", existingBodyChars: 5 });
  assertWholeDocumentReplace("notes/a", stored, { bodySupplied: true });
  assertWholeDocumentReplace("notes/a", stored, { bodySupplied: false, allowBlankBody: true });
  assertWholeDocumentReplace("notes/a", undefined, { bodySupplied: false });
  assertWholeDocumentReplace("notes/a", doc("notes/a", { type: "Note" }, "  \n"), { bodySupplied: false });
  // A Convention outside conventions/ is an ordinary document for this rule.
  assertWholeDocumentReplace("notes/c", doc("notes/c", { type: "Convention" }, ""), { bodySupplied: true });
});

test("link add: reserved targets, unwritable text and unreadable hrefs are refused", () => {
  assert.deepEqual(planLocalLinkAdd("a/b", "a/c", "part of"), { href: "c.md", normalizedTo: "a/c" });
  assert.equal(refused(() => planLocalLinkAdd("a/b", "index", "x"), LinkAddRefusedError).reason, "reserved_target");
  assert.deepEqual(refused(() => planLocalLinkAdd("a/b", "a/c", "x]y"), LinkAddRefusedError).refusal, { reason: "text_not_writable", text: "x]y" });
  const unreadable = refused(() => planLocalLinkAdd("a/b", "mailto:x", "x"), LinkAddRefusedError);
  assert.equal(unreadable.reason, "href_not_readable");
  for (const text of ["[", "\\", "a\nb", "a\rb"]) assert.throws(() => assertLinkTextWritable(text), LinkAddRefusedError);
});

test("link add: cross-bundle targets", () => {
  assert.deepEqual(planQualifiedLinkAdd("specs/a.md", "beers"), { alias: "beers", id: "specs/a", href: "okf://beers/specs/a.md" });
  assert.deepEqual(planQualifiedLinkAdd("okf://beers/specs/a.md", undefined), { alias: "beers", id: "specs/a", href: "okf://beers/specs/a.md" });
  assert.equal(refused(() => planQualifiedLinkAdd("okf://", undefined), LinkAddRefusedError).reason, "qualified_href_invalid");
  assert.deepEqual(refused(() => planQualifiedLinkAdd("okf://beers/a.md", "wine"), LinkAddRefusedError).refusal,
    { reason: "alias_mismatch", target: "okf://beers/a.md", alias: "wine", hrefAlias: "beers" });
  assert.equal(refused(() => planQualifiedLinkAdd("a", undefined), LinkAddRefusedError).reason, "alias_missing");
  assert.equal(refused(() => planQualifiedLinkAdd("a", ""), LinkAddRefusedError).reason, "alias_missing");
  assert.equal(refused(() => planQualifiedLinkAdd("a b", "beers"), LinkAddRefusedError).reason, "qualified_target_invalid");
});

test("bundle id: create, preserve existing fields and refuse invalid or conflicting declarations", () => {
  assert.deepEqual(bundleIdDeclaration(undefined, "acme"), { frontmatter: { type: BUNDLE_NAME_DOC_TYPE, bundle_id: "acme" }, body: "" });
  assert.equal(refused(() => bundleIdDeclaration(undefined, "Not valid"), BundleIdRefusedError).reason, "invalid_bundle_id");
  const stored = doc(BUNDLE_NAME_DOC_ID, { type: BUNDLE_NAME_DOC_TYPE, title: "T", bundle_id: "old" }, "b");
  assert.deepEqual(refused(() => bundleIdDeclaration(stored, "acme"), BundleIdRefusedError).refusal,
    { reason: "bundle_id_differs", current: "old", requested: "acme" });
  assert.deepEqual(bundleIdDeclaration(stored, "old"), { frontmatter: { type: BUNDLE_NAME_DOC_TYPE, title: "T", bundle_id: "old" }, body: "b" });
  assert.deepEqual(refused(() => bundleIdDeclaration(doc(BUNDLE_NAME_DOC_ID, { type: "Note" }), "acme"), BundleIdRefusedError).refusal,
    { reason: "not_bundle_name_doc", type: "Note" });
});

test("deps: entry defects, document defects, alias conflicts and introduced problems", () => {
  assert.deepEqual(refused(() => assertDependencyEntry("Bad", { bundle_id: "x" }), DependencyDeclarationRefusedError).refusal,
    { reason: "entry_invalid", alias: "Bad", code: "DEP_ALIAS", detail: "alias must match ^[a-z][a-z0-9-]{0,62}$" });
  assertDependencyEntry("beers", { bundle_id: "hm-beer" });

  assert.deepEqual(refused(() => addDependencyDeclaration(doc(DEPENDENCIES_DOC_ID, { type: "Note" }), "a", { bundle_id: "x" }), DependencyDeclarationRefusedError).refusal,
    { reason: "document_type", type: "Note" });
  assert.equal(refused(() => addDependencyDeclaration(doc(DEPENDENCIES_DOC_ID, { type: DEPENDENCIES_DOC_TYPE, dependencies: [] }), "a", { bundle_id: "x" }), DependencyDeclarationRefusedError).reason,
    "document_shape");

  const created = addDependencyDeclaration(undefined, "beers", { bundle_id: "hm-beer" });
  assert.equal(created.outcome, "added");
  assert.deepEqual(created.frontmatter, { type: DEPENDENCIES_DOC_TYPE, title: "Dependencies", dependencies: { beers: { bundle_id: "hm-beer" } } });

  const stored = doc(DEPENDENCIES_DOC_ID, { type: DEPENDENCIES_DOC_TYPE, dependencies: { beers: { bundle_id: "hm-beer", note: "kept" } } }, "body");
  assert.equal(addDependencyDeclaration(stored, "beers", { bundle_id: "hm-beer" }).outcome, "unchanged");
  assert.deepEqual(refused(() => addDependencyDeclaration(stored, "beers", { bundle_id: "hm-wine" }), DependencyDeclarationRefusedError).refusal,
    { reason: "alias_exists", alias: "beers", current: { bundle_id: "hm-beer", note: "kept" } });
  const replaced = addDependencyDeclaration(stored, "beers", { bundle_id: "hm-wine" }, { replace: true });
  assert.equal(replaced.outcome, "replaced");
  assert.deepEqual(replaced.frontmatter.dependencies, { beers: { bundle_id: "hm-wine", note: "kept" } });
  assert.deepEqual(replaced.warnings, []);

  assert.deepEqual(refused(() => addDependencyDeclaration(stored, "wine", { bundle_id: "hm-beer" }), DependencyDeclarationRefusedError).refusal,
    { reason: "problem_introduced", alias: "wine", problemAlias: "wine", code: "DEP_DUPLICATE_BUNDLE", detail: "bundle_id 'hm-beer' is already declared as 'beers'" });
  assert.equal(refused(() => addDependencyDeclaration(undefined, "me", { bundle_id: "self" }, { selfBundleId: "self" }), DependencyDeclarationRefusedError).refusal.reason,
    "problem_introduced");

  assert.deepEqual(removeDependencyDeclaration(stored, "beers"), { frontmatter: { type: DEPENDENCIES_DOC_TYPE, dependencies: {} }, body: "body", removed: true });
  assert.equal(removeDependencyDeclaration(stored, "wine").removed, false);
  assert.throws(() => removeDependencyDeclaration(doc(DEPENDENCIES_DOC_ID, { type: "Note" }), "a"), DependencyDeclarationRefusedError);
});
