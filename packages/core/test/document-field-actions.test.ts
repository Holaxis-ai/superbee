import assert from "node:assert/strict";
import { test } from "node:test";
import { FieldActionError, isStandardDocumentSetField, prepareDocumentFieldAction } from "../src/document-field-actions.js";
import { KindConformanceError, mutateDocument } from "../src/document-mutation.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { readDocVersioned, writeDocVersioned } from "../src/bundle.js";
import { VersionConflict } from "../src/versioning.js";
import type { Bundle, OkfDocument, WriteOptions, Version } from "../src/types.js";
const registry = { kinds: new Map(), warnings: [] };
const context = { registry, okfVersion: "0.2" as const };
const doc = (fm: Record<string, unknown> = {}): OkfDocument => ({ id: "a", frontmatter: { type: "Note", title: "A", ...fm }, body: "body" });
const apply = (fm: Record<string, unknown>, action: any) => prepareDocumentFieldAction(doc(fm), action, context);

test("source refusals expose bounded identities and exact corrective selectors", () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: `id ${i}`, resource: "same", title: `Title ${i}`, producer: { large: "private detail" } }));
  assert.throws(() => apply({ sources: rows }, { action: "remove", field: "sources", selector: { resource: "same" } }), error => {
    assert.ok(error instanceof FieldActionError);
    assert.equal(error.details.reason, "ambiguous-source");
    assert.equal(error.details.total, 7);
    assert.equal(error.details.candidates?.length, 5);
    assert.deepEqual(error.details.candidates?.[0], { id: "id 0", resource: "same", title: "Title 0" });
    return true;
  });
  for (const id of ["", "report ' $(literal)"]) {
    assert.throws(() => apply({ sources: [{ id, resource: "same" }] }, { action: "edit", field: "sources", selector: { resource: "same" }, patch: { title: "New" } }), error => {
      assert.ok(error instanceof FieldActionError);
      assert.equal(error.details.reason, "source-has-id");
      assert.deepEqual(error.details.recommendedSelector, { id });
      return true;
    });
  }
  assert.throws(() => apply({ sources: rows }, { action: "add", field: "sources", value: { id: "id 0", resource: "other" } }), error => {
    assert.ok(error instanceof FieldActionError);
    assert.equal(error.details.reason, "source-id-conflict");
    assert.deepEqual(error.details.recommendedSelector, { id: "id 0" });
    return true;
  });
  assert.throws(() => apply({}, { action: "edit", field: "sources", selector: { id: "missing" }, patch: {} }), error => {
    assert.ok(error instanceof FieldActionError);
    assert.equal(error.details.reason, "source-not-found");
    assert.equal(error.details.total, 0);
    return true;
  });
});

test("standard set-field classification uses the owning edition-specific inventory", () => {
  for (const edition of ["0.1", "0.2"] as const) {
    for (const field of ["type", "title", "description", "resource"]) assert.equal(isStandardDocumentSetField(field, edition), true);
    for (const field of ["status", "stale_after", "usage_window"]) assert.equal(isStandardDocumentSetField(field, edition), edition === "0.2");
    for (const field of ["tags", "sources", "verified", "progress_status", "custom"]) assert.equal(isStandardDocumentSetField(field, edition), false);
  }
});

test("unsupported set names report concrete edition and Kind fields without managed or collection targets", () => {
  const kind = { id: "conventions/task", title: "Task", governs: "Task", fields: { required: ["title"], optional: ["superbee_progress_status", "custom", "tags", "sources", "verified", "actor", "timestamp", "stale_after", "nested"], values: {}, terminal: {}, descriptions: {} } };
  const registry = { kinds: new Map([["Task", kind]]), warnings: [] };
  const existing = doc({ type: "Task", nested: { list: [1] } });
  for (const okfVersion of ["0.1", "0.2"] as const) {
    assert.throws(() => prepareDocumentFieldAction(existing, { action: "set", field: "unknown", value: "x" }, { registry, okfVersion }), error => {
      assert.ok(error instanceof FieldActionError);
      assert.equal(error.details.reason, "unsupported-set-field");
      assert.equal(error.details.field, "unknown");
      const names = error.details.supportedFields!;
      assert.ok(names.includes("custom") && names.includes("title"));
      assert.equal(names.includes("stale_after"), okfVersion === "0.2");
      assert.equal(names.includes("usage_window"), okfVersion === "0.2");
      assert.equal(names.includes("progress_status"), okfVersion === "0.2");
      for (const forbidden of ["tags", "sources", "verified", "actor", "timestamp", "nested"]) assert.ok(!names.includes(forbidden));
      return true;
    });
  }
});

test("tag membership is exact, stable, idempotent and absent-aware", () => {
  assert.deepEqual(apply({}, { action: "add", field: "tags", value: "A" }).candidate.frontmatter.tags, ["A"]);
  assert.equal(apply({ tags: ["a", "A", "a"] }, { action: "add", field: "tags", value: "a" }).scope.outcome, "unchanged");
  assert.deepEqual(apply({ tags: ["a", "A", "a"] }, { action: "remove", field: "tags", value: "a" }).candidate.frontmatter.tags, ["A"]);
  assert.throws(() => apply({ tags: "bad" }, { action: "add", field: "tags", value: "a" }), /list/);
  assert.throws(() => apply({}, { action: "add", field: "extra", value: "a" }), /tags.*sources/);
});

test("source identity, selection, equality and property preservation", () => {
  const source = { id: "s", resource: "url", extra: { list: [1, 2] }, title: "old" };
  assert.equal(apply({ sources: [source] }, { action: "add", field: "sources", value: { title: "old", ...source } }).scope.outcome, "unchanged");
  assert.throws(() => apply({ sources: [source] }, { action: "add", field: "sources", value: { ...source, title: "new" } }), /conflict/i);
  assert.throws(() => apply({ sources: [source] }, { action: "remove", field: "sources", selector: { resource: "url" } }), /--id/);
  assert.throws(() => apply({ sources: [source, source] }, { action: "remove", field: "sources", selector: { id: "s" } }), /ambiguous/i);
  const edited = apply({ sources: [source, { resource: "other" }] }, { action: "edit", field: "sources", selector: { id: "s" }, patch: { title: "new" } });
  assert.deepEqual(edited.candidate.frontmatter.sources, [{ ...source, title: "new" }, { resource: "other" }]);
  assert.throws(() => apply({ sources: [source] }, { action: "edit", field: "sources", selector: { id: "s" }, patch: { id: "new" } }), /ID/);
  assert.throws(() => apply({ sources: [source] }, { action: "edit", field: "sources", selector: { id: "s" }, patch: { extra: "gone" } }), /list/);
  assert.throws(() => apply({ sources: [source] }, { action: "edit", field: "sources", selector: { id: "s" }, patch: { extra: source.extra } }), /list/);
});

test("ID-less additions and first-ID edits retain exact resources and detect collisions", () => {
  assert.deepEqual(apply({ sources: [{ resource: "url", title: "a" }] }, { action: "add", field: "sources", value: { resource: "url", title: "b" } }).candidate.frontmatter.sources, [{ resource: "url", title: "a" }, { resource: "url", title: "b" }]);
  assert.deepEqual(apply({ sources: [{ resource: "url" }] }, { action: "edit", field: "sources", selector: { resource: "url" }, patch: { id: "new" } }).candidate.frontmatter.sources, [{ resource: "url", id: "new" }]);
  assert.throws(() => apply({ sources: [{ resource: "url" }, { resource: "other", id: "s" }] }, { action: "edit", field: "sources", selector: { resource: "url" }, patch: { id: "s" } }), /ID/);
  assert.throws(() => apply({ sources: [{ resource: "url" }, { resource: "url", id: "s" }] }, { action: "remove", field: "sources", selector: { resource: "url" } }), /ambiguous/i);
  assert.throws(() => apply({ sources: [{ resource: "url", id: "" }] }, { action: "edit", field: "sources", selector: { resource: "url" }, patch: { id: "new" } }), /--id/);
});

class RaceBackend extends MemoryBackend {
  race?: OkfDocument;
  override async write(id: string, next: OkfDocument, options: WriteOptions = {}): Promise<Version> {
    if (this.race) { const other = this.race; this.race = undefined; await super.write(id, other, options); }
    return super.write(id, next, options);
  }
}
async function setup(fm: Record<string, unknown> = {}) {
  const backend = new RaceBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  const bundle: Bundle = { root: "/unused", backend };
  const written = await writeDocVersioned(bundle, doc(fm));
  const base = { bundle, id: "a", mode: "patch" as const, registry, strict: false };
  return { backend, bundle, written, base };
}

test("membership retries on fresh state; scope comes from the winning attempt; stale noops refuse", async () => {
  const { backend, bundle, written, base } = await setup({ tags: ["base"] });
  backend.race = doc({ tags: ["base", "other"] });
  const result = await mutateDocument({ ...base, input: { kind: "field-action", action: { action: "add", field: "tags", value: "mine" } } });
  assert.deepEqual(result.doc.frontmatter.tags, ["base", "other", "mine"]);
  assert.equal(result.scope?.outcome, "added");
  await assert.rejects(() => mutateDocument({ ...base, expectedVersion: written.version, input: { kind: "field-action", action: { action: "add", field: "tags", value: "mine" } } }), VersionConflict);
  backend.race = doc({ tags: ["base", "other", "mine", "raced"] });
  const noop = await mutateDocument({ ...base, input: { kind: "field-action", action: { action: "add", field: "tags", value: "raced" } } });
  assert.equal(noop.changed, false); assert.equal(noop.scope?.outcome, "unchanged");
  assert.deepEqual((await readDocVersioned(bundle, "a")).doc.frontmatter.tags, ["base", "other", "mine", "raced"]);
});

test("semantic assignments inspect equal input and old subtrees; raw patches inspect changed subtrees only", async () => {
  const { base } = await setup({ tags: ["a"], extra: { list: [1] }, verified: { by: "human:a" } });
  for (const assignments of [{ tags: ["a"] }, { extra: "gone" }, { verified: { by: "human:a" } }]) {
    await assert.rejects(() => mutateDocument({ ...base, input: { kind: "assign", assignments } }), /collection|list|managed/i);
  }
  await assert.rejects(() => mutateDocument({ ...base, buildCandidate: e => ({ frontmatter: { ...e!.frontmatter, extra: "gone" }, body: e!.body }) }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /contains a list/);
    assert.match(error.message, /pull --doc-key <id>\.md --out <file>/);
    assert.match(error.message, /promote <file> --doc-key <id>\.md --expected-version <version-from-pull>/);
    return true;
  });
  const result = await mutateDocument({ ...base, input: { kind: "assign", assignments: { title: "new" } } });
  assert.deepEqual(result.doc.frontmatter.extra, { list: [1] });
  assert.deepEqual(result.doc.frontmatter.verified, { by: "human:a" });
  const verified = await mutateDocument({ ...base, input: { kind: "verify", event: { by: "human:b", at: "2026-09-09T00:00:00Z" } } });
  assert.deepEqual(verified.doc.frontmatter.verified, [{ by: "human:a" }, { by: "human:b", at: "2026-09-09T00:00:00Z" }]);
});

test("edit and replace-all require exact versions while complete document authoring stays explicit", async () => {
  const { base, written } = await setup({ tags: "bad" });
  const input = { kind: "field-action" as const, action: { action: "replace-all" as const, field: "tags" as const, value: [] } };
  await assert.rejects(() => mutateDocument({ ...base, input }), /expectedVersion/);
  const result = await mutateDocument({ ...base, expectedVersion: written.version, input });
  assert.deepEqual(result.doc.frontmatter.tags, []);
  const replaced = await mutateDocument({ ...base, mode: "replace-document", buildCandidate: () => ({ frontmatter: doc({ tags: ["x"] }).frontmatter, body: "full" }) });
  assert.deepEqual(replaced.doc.frontmatter.tags, ["x"]);
});

test("finite set resolves Kind progress, replaces list-free mappings and protects managed fields", () => {
  const kind = { id: "conventions/task", title: "Task", governs: "Task", fields: { required: ["title"], optional: ["status", "config", "stale_after"], values: {}, terminal: {}, descriptions: {} } };
  const registry = { kinds: new Map([["Task", kind]]), warnings: [] };
  const existing = { ...doc({ config: { a: 1, b: 2 }, status: "todo" }), frontmatter: { ...doc({ config: { a: 1, b: 2 }, status: "todo" }).frontmatter, type: "Task" } };
  const context = { registry, okfVersion: "0.1" as const, now: () => "2026-09-09T12:00:00Z" };
  const progress = prepareDocumentFieldAction(existing, { action: "set", field: "progress_status", value: "done" }, context);
  assert.equal(progress.storageField, "status"); assert.equal(progress.candidate.frontmatter.status, "done");
  assert.equal(progress.candidate.frontmatter.timestamp, "2026-09-09T12:00:00Z");
  assert.deepEqual(prepareDocumentFieldAction(existing, { action: "set", field: "config", value: { a: 3 } }, context).candidate.frontmatter.config, { a: 3 });
  assert.throws(() => prepareDocumentFieldAction(existing, { action: "set", field: "stale_after", value: "x" }, context), /v0.2/);
  assert.throws(() => apply({}, { action: "set", field: "undeclared", value: "x" }), /Unsupported/);
  for (const field of ["verified", "generated", "actor", "timestamp", "superbee_updated_by"]) assert.throws(() => apply({}, { action: "set", field, value: undefined }), /managed/);
});

test("selected edit and full replacement reject stale versions without losing the concurrent row", async () => {
  const { base, backend, bundle, written } = await setup({ sources: [{ resource: "url" }] });
  backend.race = doc({ sources: [{ resource: "url" }, { resource: "other" }] });
  await assert.rejects(() => mutateDocument({ ...base, expectedVersion: written.version, input: { kind: "field-action", action: { action: "edit", field: "sources", selector: { resource: "url" }, patch: { id: "first" } } } }), VersionConflict);
  const current = await readDocVersioned(bundle, "a");
  assert.deepEqual(current.doc.frontmatter.sources, [{ resource: "url" }, { resource: "other" }]);
  await assert.rejects(() => mutateDocument({ ...base, expectedVersion: written.version, input: { kind: "field-action", action: { action: "replace-all", field: "sources", value: [] } } }), VersionConflict);
});

test("source removal misses preserve absence and replacement permits deliberate duplicate IDs", async () => {
  const { base, written } = await setup();
  const noop = await mutateDocument({ ...base, input: { kind: "field-action", action: { action: "remove", field: "sources", selector: { id: "missing" } } } });
  assert.equal(noop.changed, false); assert.equal(noop.version, written.version); assert.equal(noop.doc.frontmatter.sources, undefined);
  const row = { id: "duplicate", resource: "url" };
  const result = await mutateDocument({ ...base, expectedVersion: written.version, input: { kind: "field-action", action: { action: "replace-all", field: "sources", value: [row, row] } } });
  assert.deepEqual(result.doc.frontmatter.sources, [row, row]);
});


test("source addition retains the standard string-ID contract, including an explicit empty ID", () => {
  const row = { id: "", resource: "url" };
  assert.deepEqual(apply({}, { action: "add", field: "sources", value: row }).candidate.frontmatter.sources, [row]);
  assert.equal(apply({ sources: [row] }, { action: "add", field: "sources", value: row }).scope.outcome, "unchanged");
  assert.throws(() => apply({ sources: [row] }, { action: "add", field: "sources", value: { ...row, resource: "other" } }), /conflict/i);
  assert.equal(apply({ sources: [row] }, { action: "remove", field: "sources", selector: { id: "" } }).scope.outcome, "removed");
  assert.throws(() => apply({ sources: [{ resource: "url" }] }, { action: "edit", field: "sources", selector: { resource: "url" }, patch: { id: "" } }), /nonempty/);
});

// ------------------------------------------------------------------ declared list fields and unset

const ITEM_KIND = {
  id: "conventions/item", title: "Item", governs: "Item",
  fields: {
    required: ["title", "state"], optional: ["labels", "links", "due_on", "note", "description"],
    values: {}, terminal: {}, descriptions: {}, types: { labels: "string-list", links: "https-url-list", due_on: "date" },
  },
};
const itemRegistry = { kinds: new Map([["Item", ITEM_KIND]]), warnings: [] } as never;
const item = (fm: Record<string, unknown> = {}): OkfDocument => ({ id: "items/a", frontmatter: { type: "Item", title: "A", state: "open", ...fm }, body: "Item body.\n" });
const onItem = (fm: Record<string, unknown>, action: any, okfVersion: "0.1" | "0.2" = "0.2") => prepareDocumentFieldAction(item(fm), action, { registry: itemRegistry, okfVersion, now: () => "2026-10-17T00:00:00Z" });

test("replace-all on a Kind-declared list field keeps the given order and is order-sensitive", () => {
  const replaced = onItem({ labels: ["a"] }, { action: "replace-all", field: "labels", value: ["zeta", "alpha", "mid"] });
  assert.deepEqual(replaced.candidate.frontmatter.labels, ["zeta", "alpha", "mid"], "core never sorts");
  assert.deepEqual([replaced.scope.outcome, replaced.storageField], ["replaced", "labels"]);
  assert.equal(onItem({ labels: ["b", "a"] }, { action: "replace-all", field: "labels", value: ["b", "a"] }).scope.outcome, "unchanged");
  assert.equal(onItem({ labels: ["b", "a"] }, { action: "replace-all", field: "labels", value: ["a", "b"] }).scope.outcome, "replaced", "a reorder is a change to core");
  assert.deepEqual(onItem({ labels: ["a"] }, { action: "replace-all", field: "labels", value: [] }).candidate.frontmatter.labels, [], "[] empties");
  assert.deepEqual(onItem({}, { action: "replace-all", field: "links", value: ["https://b.example/2", "https://a.example/1"] }).candidate.frontmatter.links, ["https://b.example/2", "https://a.example/1"]);
  const legacy = onItem({ labels: ["a"] }, { action: "replace-all", field: "labels", value: ["b"] }, "0.1");
  assert.equal(legacy.candidate.frontmatter.timestamp, "2026-10-17T00:00:00Z", "v0.1 refreshes its timestamp on a change");
  assert.equal(item().body, onItem({}, { action: "replace-all", field: "labels", value: ["x"] }).candidate.body);
});

test("replace-all refuses fields that are not Kind-declared lists, and lists that are not text", () => {
  for (const field of ["due_on", "note", "undeclared", "title", "description", "generated", "__proto__"]) {
    assert.throws(() => onItem({}, { action: "replace-all", field, value: ["x"] }), (error: unknown) => error instanceof Error && !(error instanceof FieldActionError) && /replace-all supports tags, sources|__proto__/.test(error.message), field);
  }
  assert.throws(() => apply({}, { action: "replace-all", field: "labels", value: ["x"] }), /replace-all supports/, "no Kind, no declared list");
  assert.throws(() => onItem({}, { action: "replace-all", field: "labels", value: "x" }), /complete list/);
  assert.throws(() => onItem({}, { action: "replace-all", field: "labels", value: ["x", 7] }), /list of strings/);
  assert.throws(() => onItem({}, { action: "add", field: "labels", value: "x" }), /tags.*sources.*replace-all/);
  assert.throws(() => onItem({}, { action: "remove", field: "labels", value: "x" }), /tags.*sources/);
});

test("replace-all on a declared list: repeats survive preparation and the strict write refuses them as KIND_FIELD_TYPE", async () => {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  const bundle: Bundle = { root: "/unused", backend };
  const written = await writeDocVersioned(bundle, item({ labels: ["a"] }));
  assert.deepEqual(onItem({}, { action: "replace-all", field: "labels", value: ["b", "a", "b"] }).candidate.frontmatter.labels, ["b", "a", "b"]);
  const base = { bundle, id: "items/a", mode: "patch" as const, registry: itemRegistry, strict: true };
  await assert.rejects(() => mutateDocument({ ...base, input: { kind: "field-action", action: { action: "replace-all", field: "labels", value: ["b"] } } }), /expectedVersion/);
  await assert.rejects(() => mutateDocument({ ...base, expectedVersion: written.version, input: { kind: "field-action", action: { action: "replace-all", field: "labels", value: ["b", "a", "b"] } } }), (error: unknown) => {
    assert.ok(error instanceof KindConformanceError);
    assert.deepEqual(error.violations.map((v) => [v.code, v.field]), [["KIND_FIELD_TYPE", "labels"]]);
    return true;
  });
  const result = await mutateDocument({ ...base, expectedVersion: written.version, input: { kind: "field-action", action: { action: "replace-all", field: "labels", value: ["b", "a"] } } });
  assert.deepEqual([result.doc.frontmatter.labels, result.doc.body], [["b", "a"], "Item body.\n"]);
});

test("unset removes an optional scalar, a standard field or a list field; absent is a no-op", () => {
  const scalar = onItem({ due_on: "2026-11-01" }, { action: "unset", field: "due_on" });
  assert.equal(Object.hasOwn(scalar.candidate.frontmatter, "due_on"), false);
  assert.deepEqual([scalar.scope.outcome, scalar.scope.action, scalar.storageField], ["removed", "unset", "due_on"]);
  assert.equal(Object.hasOwn(onItem({ description: "d" }, { action: "unset", field: "description" }).candidate.frontmatter, "description"), false, "a standard optional field");
  assert.equal(Object.hasOwn(onItem({ labels: ["a", "b"] }, { action: "unset", field: "labels" }).candidate.frontmatter, "labels"), false, "a list field");
  const absent = onItem({}, { action: "unset", field: "note" });
  assert.deepEqual([absent.scope.outcome, absent.candidate.frontmatter], ["unchanged", item().frontmatter]);
  assert.equal(onItem({ note: "n" }, { action: "unset", field: "note" }, "0.1").candidate.frontmatter.timestamp, "2026-10-17T00:00:00Z");
  assert.equal(Object.hasOwn(apply({ description: "d" }, { action: "unset", field: "description" }).candidate.frontmatter, "description"), false, "no Kind: the standard set fields");
});

test("unset refuses required fields with the Kind's KIND_FIELD_MISSING, and everything set refuses plus type", () => {
  for (const [fm, field] of [[{}, "state"], [{ state: undefined }, "state"], [{}, "title"]] as const) {
    assert.throws(() => onItem(fm, { action: "unset", field }), (error: unknown) => {
      assert.ok(error instanceof KindConformanceError, String(error));
      assert.equal(error.governs, "Item");
      assert.deepEqual(error.violations.map((v) => [v.code, v.field]), [["KIND_FIELD_MISSING", field]]);
      return true;
    }, field);
  }
  assert.throws(() => onItem({}, { action: "unset", field: "type" }), /type/);
  for (const field of ["generated", "verified", "actor", "timestamp", "superbee_updated_by"]) assert.throws(() => onItem({}, { action: "unset", field }), /managed/, field);
  for (const field of ["tags", "sources"]) assert.throws(() => onItem({ [field]: [] }, { action: "unset", field }), /collection/, field);
  assert.throws(() => onItem({}, { action: "unset", field: "__proto__" }), /__proto__/);
  // OKF 0.1 has no expiry, so a stored value may be removed (only setting or changing one is refused).
  assert.equal(Object.hasOwn(onItem({ stale_after: "x" }, { action: "unset", field: "stale_after" }, "0.1").candidate.frontmatter, "stale_after"), false);
  assert.throws(() => onItem({}, { action: "unset", field: "labels", value: [] }), /incompatible/);
  assert.throws(() => onItem({}, { action: "unset", field: "undeclared" }), (error: unknown) => {
    assert.ok(error instanceof FieldActionError);
    assert.equal(error.details.reason, "unsupported-set-field");
    const names = error.details.supportedFields!;
    assert.ok(names.includes("labels") && names.includes("due_on") && names.includes("description"));
    for (const forbidden of ["type", "title", "state", "tags", "sources"]) assert.ok(!names.includes(forbidden), forbidden);
    return true;
  });
  assert.throws(() => onItem({}, { action: "set", field: "labels", value: undefined }), /unset/, "a missing value names unset");
});

test("unset of a required field reports only its KIND_FIELD_MISSING, beside an unrelated type violation", () => {
  assert.throws(() => onItem({ due_on: "not a date", labels: "not a list" }, { action: "unset", field: "state" }), (error: unknown) => {
    assert.ok(error instanceof KindConformanceError, String(error));
    assert.deepEqual(error.violations.map((v) => [v.code, v.field]), [["KIND_FIELD_MISSING", "state"]]);
    return true;
  });
});

test("v0.1 unset of an absent field is a no-op that leaves timestamp as it was", () => {
  const absent = onItem({ timestamp: "2020-01-01T00:00:00Z" }, { action: "unset", field: "note" }, "0.1");
  assert.deepEqual([absent.scope.outcome, absent.candidate.frontmatter.timestamp], ["unchanged", "2020-01-01T00:00:00Z"]);
});

test("replace-all refuses a standard or managed field even when the Kind types it as a list", () => {
  const listy = { ...ITEM_KIND, fields: { ...ITEM_KIND.fields, optional: [...ITEM_KIND.fields.optional, "status", "resource", "generated"], types: { ...ITEM_KIND.fields.types, description: "string-list", status: "string-list", resource: "string-list", generated: "string-list" } } };
  const context = { registry: { kinds: new Map([["Item", listy]]), warnings: [] } as never, okfVersion: "0.2" as const };
  for (const field of ["description", "status", "resource", "generated"]) {
    assert.throws(() => prepareDocumentFieldAction(item(), { action: "replace-all", field, value: ["x"] }, context), /replace-all supports tags, sources/, field);
  }
  assert.deepEqual(prepareDocumentFieldAction(item(), { action: "replace-all", field: "labels", value: ["x"] }, context).candidate.frontmatter.labels, ["x"], "a declared non-standard list still replaces");
});
