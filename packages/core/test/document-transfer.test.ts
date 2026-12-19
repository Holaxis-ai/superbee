import test from "node:test";
import assert from "node:assert/strict";

import {
  applyDocumentRefresh,
  applyDocumentTransfer,
  planDocumentRefresh,
  planDocumentTransfer,
  resumeDocumentTransfer,
  TransferConflictError,
  TransferInterrupted,
  TransferPlanChanged,
  TransferResumeConflict,
  type LinkRewrite,
  type RefreshRequest,
  type TransferRequest,
} from "../src/document-transfer.js";
import { BundleEditionChanged } from "../src/edition-boundary.js";
import { emitLinkHref } from "../src/link-emit.js";
import { extractMarkdownLinkSpans, extractMarkdownLinks, resolveConceptId, rewriteMarkdownLinks } from "../src/links.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { parseQualifiedHref, parseQualifiedLinks } from "../src/qualified-links.js";
import { InvalidInputError } from "../src/errors.js";
import { foldPath } from "../src/path-fold.js";
import { MalformedDocumentError } from "../src/frontmatter-contract.js";
import type { BundleBinding } from "../src/cross-bundle.js";
import type { ConceptId, DeleteOptions, Frontmatter, OkfDocument, Version, WriteOptions } from "../src/types.js";

/** Every target in these tests refuses deletes: no transfer path may ever delete a document. */
class NoDeleteBackend extends MemoryBackend {
  deletes = 0;
  override async delete(id: ConceptId, options?: DeleteOptions): Promise<boolean> {
    this.deletes++;
    throw new Error(`document transfer must never delete (asked to delete '${id}' ${JSON.stringify(options ?? {})})`);
  }
}

const SOURCE_ID = "wave-bundle";
const TARGET_ID = "board-bundle";

async function put(backend: MemoryBackend, id: ConceptId, frontmatter: Frontmatter, body = ""): Promise<Version> {
  return backend.write(id, { id, frontmatter, body });
}

/**
 * The edition of both bundles. `document-transfer-okf-03.test.ts` runs this whole suite again on
 * OKF 0.3, the edition `init` creates; the few rules that differ by edition say so where they assert.
 */
const EDITION = process.env.SUPERBEE_TRANSFER_TEST_EDITION === "0.3" ? "0.3" : "0.2";

async function edition(backend: MemoryBackend, okfVersion: string = EDITION): Promise<void> {
  await backend.writeReserved("", "index.md", `---\nokf_version: '${okfVersion}'\n---\n# Bundle\n`);
}

interface Fixture {
  source: MemoryBackend;
  target: NoDeleteBackend;
  binding: BundleBinding;
  request: (overrides?: Partial<TransferRequest>) => TransferRequest;
}

async function fixture(options: { themeBody?: string; targetGovernsTheme?: boolean; target?: NoDeleteBackend } = {}): Promise<Fixture> {
  const source = new MemoryBackend();
  await edition(source);
  await put(source, "docs/bundle", { type: "Bundle Name", title: "Wave", bundle_id: SOURCE_ID });
  await put(source, "docs/dependencies", {
    type: "Bundle Dependencies",
    dependencies: {
      other: { bundle_id: "other-bundle" },
      same: { bundle_id: "same-bundle" },
      home: { bundle_id: TARGET_ID },
      ghost: { bundle_id: "ghost-bundle" },
    },
  });
  await put(source, "conventions/theme", { type: "Convention", governs: "Theme", fields: { required: ["title"] } });
  await put(source, "themes/a", {
    type: "Theme",
    title: "A",
    related: "themes/b",
    generated: { by: "human:author", at: "2026-10-01T00:00:00Z" },
  }, options.themeBody ?? "See [b](b.md) and [finding](../findings/f1.md).\n");
  await put(source, "themes/b", { type: "Theme", title: "B" }, "Back to [a](a.md#top).\n");
  await put(source, "findings/f1", { type: "Finding", title: "F1" }, "Evidence.\n");
  await put(source, "findings/f2", { type: "Finding", title: "F2" }, "Evidence.\n");
  await put(source, "memo", { type: "Memo", title: "Memo" }, "Themes: [a](themes/a.md), [b](/themes/b.md).\n");

  const target = options.target ?? new NoDeleteBackend();
  await edition(target);
  await put(target, "docs/bundle", { type: "Bundle Name", title: "Board", bundle_id: TARGET_ID });
  await put(target, "docs/dependencies", {
    type: "Bundle Dependencies",
    dependencies: {
      wave: { bundle_id: SOURCE_ID },
      oth: { bundle_id: "other-bundle" },
      same: { bundle_id: "same-bundle" },
    },
  });
  await put(target, "notes/n", { type: "Note", title: "N" }, "Board note.\n");
  if (options.targetGovernsTheme) {
    await put(target, "conventions/theme", { type: "Convention", governs: "Theme", fields: { required: ["title", "owner"] } });
  }

  const binding: BundleBinding = { backend: source, label: "../wave", identity: SOURCE_ID };
  const request = (overrides: Partial<TransferRequest> = {}): TransferRequest => ({
    target: { root: "/target", backend: target },
    from: { alias: "wave", binding },
    select: { types: ["Theme"], ids: ["memo"] },
    prefix: "imp",
    allowUngoverned: true,
    actor: "process:importer",
    now: () => "2026-10-22T12:00:00.000Z",
    ...overrides,
  });
  return { source, target, binding, request };
}

/** Plan with themes/a's body set to `body`, and return its rewrites and the plan. */
async function planWithBody(body: string) {
  const fx = await fixture({ themeBody: body });
  const plan = await planDocumentTransfer(fx.request());
  const entry = plan.entries.find((e) => e.source === "themes/a")!;
  return { plan, entry, rewrites: entry.rewrites };
}

// ── links.ts: the span extractor and offset rewriter ────────────────────────

test("extractMarkdownLinks is the span extractor without images, on every body shape", () => {
  const bodies = [
    "[a](x.md) ![img](i.png) [b](y.md#f)",
    "`[code](c.md)` [real](r.md)\n\n```\n[fenced](f.md)\n```\n",
    "[[nested]](n.md) [x] (no.md) [t](a b.md) ![](e.md)",
    "    [indented](i.md)\n\npara [p](p.md)",
  ];
  for (const body of bodies) {
    for (const skipCode of [false, true]) {
      const spans = extractMarkdownLinkSpans(body, { skipCode });
      assert.deepEqual(
        extractMarkdownLinks(body, { skipCode }),
        spans.filter((s) => !s.image).map((s) => ({ text: s.text, href: s.href })),
      );
      for (const span of spans) assert.equal(body.slice(span.hrefStart, span.hrefEnd), span.href);
    }
  }
  const [image] = extractMarkdownLinkSpans("x ![alt](pic.png)");
  assert.equal(image!.image, true);
  assert.equal(image!.start, 2);
});

test("rewriteMarkdownLinks replaces hrefs by offset and never touches text", () => {
  const body = "[a](a.md) then [a.md](a.md) and [keep](k.md)";
  const spans = extractMarkdownLinkSpans(body);
  const out = rewriteMarkdownLinks(body, spans, (s) => (s.href === "a.md" ? "../longer/a.md" : undefined));
  assert.equal(out, "[a](../longer/a.md) then [a.md](../longer/a.md) and [keep](k.md)");
  assert.throws(() => rewriteMarkdownLinks("[a](zz.md)", spans.slice(0, 1), () => "x.md"), InvalidInputError);
});

test("emitLinkHref reads its own output back and refuses what would not", () => {
  assert.equal(emitLinkHref({ kind: "local", from: "imp/themes/a", to: "imp/memo", fragment: "s" }), "../memo.md#s");
  assert.equal(emitLinkHref({ kind: "qualified", alias: "wave", id: "findings/f1" }), "okf://wave/findings/f1.md");
  assert.equal(emitLinkHref({ kind: "local", from: "a", to: "has space" }), "has%20space.md");
  assert.throws(() => emitLinkHref({ kind: "local", from: "a", to: "b", fragment: "x)y" }), InvalidInputError);
  assert.throws(() => emitLinkHref({ kind: "qualified", alias: "Bad", id: "x" }), InvalidInputError);
  assert.throws(() => emitLinkHref({ kind: "qualified", alias: "wave", id: "x", fragment: "a b" }), InvalidInputError);
});

// ── Link rewrite rules, one row per rule ──────────────────────────────────

interface RuleRow {
  name: string;
  body: string;
  kind: LinkRewrite["kind"];
  to?: string;
  reason?: LinkRewrite["reason"];
  present?: boolean;
  conflict?: string;
}

const RULES: RuleRow[] = [
  { name: "1 inline code", body: "`[t](../findings/f1.md)`", kind: "unchanged", reason: "in_code" },
  { name: "1 fenced code", body: "```\n[t](../findings/f1.md)\n```\n", kind: "unchanged", reason: "in_code" },
  { name: "1 indented code", body: "    [t](../findings/f1.md)\n", kind: "unchanged", reason: "in_code" },
  { name: "2 external", body: "[t](https://example.com/x.md)", kind: "unchanged", reason: "external" },
  { name: "2 mailto", body: "[t](mailto:a@example.com)", kind: "unchanged", reason: "external" },
  { name: "3 anchor", body: "[t](#section)", kind: "unchanged", reason: "anchor" },
  { name: "4 image", body: "![t](../findings/f1.md)", kind: "unchanged", reason: "image" },
  { name: "5 query", body: "[t](../findings/f1.md?x=1)", kind: "unchanged", reason: "has_query", ...(EDITION === "0.3" ? { conflict: "link_remap" } : {}) },
  { name: "6 non-document", body: "[t](../files/chart.png)", kind: "unchanged", reason: "non_document" },
  { name: "7 escapes the root", body: "[t](../../../x.md)", kind: "unchanged", reason: "escapes_source_root" },
  { name: "7 encoded path escapes the root", body: "[t](../%2e%2e/x.md)", kind: "unchanged", reason: "escapes_source_root" },
  { name: "8 reserved index", body: "[t](../index.md)", kind: "unchanged", reason: "non_document" },
  { name: "8 reserved log", body: "[t](log.md)", kind: "unchanged", reason: "non_document" },
  { name: "9 selected relative", body: "[t](b.md)", kind: "local", to: "b.md", present: true },
  { name: "9 selected encoded relative", body: "[t](%62.md)", kind: "local", to: "b.md", present: true },
  { name: "9 selected with fragment", body: "[t](b.md#part)", kind: "local", to: "b.md#part", present: true },
  { name: "9 selected root-absolute", body: "[t](/memo.md)", kind: "local", to: "../memo.md", present: true },
  { name: "9 unselected existing", body: "[t](../findings/f1.md)", kind: "qualified", to: "okf://wave/findings/f1.md", present: true },
  { name: "9 unselected with fragment", body: "[t](../findings/f1.md#q)", kind: "qualified", to: "okf://wave/findings/f1.md#q", present: true },
  { name: "9 unselected root-absolute", body: "[t](/findings/f2.md)", kind: "qualified", to: "okf://wave/findings/f2.md", present: true },
  { name: "9 absent in source", body: "[t](../findings/gone.md)", kind: "qualified", to: "okf://wave/findings/gone.md", present: false },
  { name: "9 not qualifiable", body: "[t](../.hidden/x.md)", kind: "unchanged", reason: "not_qualifiable" },
  { name: "10 same alias", body: "[t](okf://same/x.md)", kind: "unchanged", reason: "already_qualified" },
  { name: "10 different alias", body: "[t](okf://other/x.md#f)", kind: "qualified", to: "okf://oth/x.md#f" },
  { name: "10 undeclared in target", body: "[t](okf://ghost/x.md)", kind: "unchanged", reason: "already_qualified", conflict: "qualified_alias_mismatch" },
  { name: "10 undeclared in source", body: "[t](okf://nobody/x.md)", kind: "unchanged", reason: "already_qualified", conflict: "qualified_alias_mismatch" },
  { name: "10 dequalify to the target's own id", body: "[t](okf://home/notes/n.md#f)", kind: "dequalified", to: "../../notes/n.md#f" },
  { name: "10 malformed", body: "[t](okf://Bad/x.md)", kind: "unchanged", reason: "invalid_qualified" },
  { name: "9 case variant of a source id stays unchanged", body: "[t](A.md)", kind: "unchanged", reason: "case_variant" },
  { name: "9 case variant of an unselected source id stays unchanged", body: "[t](../Findings/f1.md)", kind: "unchanged", reason: "case_variant" },
  // On OKF 0.3 a link path is a URI reference, so an unencoded non-ASCII path names no document.
  EDITION === "0.3"
    ? { name: "9 an unencoded non-ASCII path is not a document link on OKF 0.3", body: "[t](../ｆindings/f1.md)", kind: "unchanged", reason: "non_document" }
    : { name: "9 compatibility spelling of a source id is another, absent id", body: "[t](../ｆindings/f1.md)", kind: "qualified", to: "okf://wave/ｆindings/f1.md", present: false },
  EDITION === "0.3"
    ? { name: "a used reference definition follows its document", body: "See [x].\n\n[x]: ../findings/f1.md", kind: "qualified", to: "okf://wave/findings/f1.md" }
    : { name: "reference definition is reported, not rewritten", body: "See [x].\n\n[x]: ../findings/f1.md", kind: "unchanged", reason: "reference_definition" },
];

for (const row of RULES) {
  test(`link rule ${row.name}`, async () => {
    const { plan, rewrites } = await planWithBody(`${row.body}\n`);
    assert.equal(rewrites.length, 1, JSON.stringify(rewrites));
    const rewrite = rewrites[0]!;
    assert.equal(rewrite.kind, row.kind);
    if (row.reason) assert.equal(rewrite.reason, row.reason);
    if (row.to) assert.equal(rewrite.to_href, row.to);
    if (row.kind === "unchanged") assert.equal(rewrite.to_href, rewrite.from_href);
    if (row.present !== undefined) assert.equal(rewrite.target_present_in_source, row.present);
    if (row.conflict) {
      assert.equal(plan.ready, false);
      assert.ok(plan.conflicts.some((c) => c.code === row.conflict && c.source === "themes/a"), JSON.stringify(plan.conflicts));
    } else {
      assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
    }
    // Round trip: every emitted href reads back to what it was planned to name.
    if (rewrite.kind === "local") {
      assert.equal(resolveConceptId("imp/themes/a", rewrite.to_href), `imp/${rewrite.source_target}`);
    } else if (rewrite.kind === "qualified") {
      assert.ok(parseQualifiedHref(rewrite.to_href).ok);
    }
  });
}

test("a body rewrite changes only hrefs and counts dangling links", async () => {
  const body = "Intro [b](b.md), [f](../findings/f1.md), [gone](../findings/gone.md), `[c](b.md)`, ![i](x.png).\n";
  const { plan, entry } = await planWithBody(body);
  const fx = await fixture({ themeBody: body });
  const applied = await applyDocumentTransfer(fx.request(), plan.plan_token!);
  assert.equal(applied.written.length, 3);
  const doc = (await fx.target.read("imp/themes/a")).doc;
  assert.equal(doc.body, "Intro [b](b.md), [f](okf://wave/findings/f1.md), [gone](okf://wave/findings/gone.md), `[c](b.md)`, ![i](x.png).\n");
  assert.deepEqual(entry.rewrite_counts, { local: 1, qualified: 2, dequalified: 0, unchanged: 2 });
  assert.equal(plan.counts.dangling_in_source, 1);
});

// ── Plan shape, provenance and the record ───────────────────────────────────

test("plan maps ids under the prefix, reports left-behind types, mentions and the record", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  assert.deepEqual(plan.entries.map((e) => [e.source, e.target]), [
    ["memo", "imp/memo"],
    ["themes/a", "imp/themes/a"],
    ["themes/b", "imp/themes/b"],
  ]);
  assert.deepEqual(plan.left_behind, { Convention: 1, Finding: 2 }, "the source's own identity and dependency docs are not counted");
  assert.deepEqual(plan.entries.find((e) => e.source === "themes/a")!.frontmatter_id_mentions, ["themes/b"]);
  assert.equal(plan.entries[0]!.kind_state, "ungoverned_both");
  assert.equal(plan.entries[1]!.kind_state, "allowed_ungoverned");
  assert.match(plan.record.id, /^promotions\/wave-[0-9a-f]{12}$/);
  assert.match(plan.plan_token!, /^document-transfer\/v1:sha256:[0-9a-f]{64}$/);
  assert.equal(plan.record.frontmatter.promotion_state, "applying");
  assert.deepEqual(await planDocumentTransfer(fx.request()), plan, "planning is deterministic and read-only");
});

test("only people's documents transfer: Superbee's own records stay behind, and no copy becomes one", async () => {
  const fx = await fixture();
  await put(fx.source, "connectors/feed", { type: "Connector", title: "Feed" });
  await put(fx.source, "references/guide", { type: "Reference", title: "Guide" });
  await put(fx.source, "conventions/readme", { type: "Memo", title: "A person's note" });
  const plan = await planDocumentTransfer(fx.request({ select: { prefixes: ["connectors", "references", "conventions"], types: ["Connector"] } }));
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  assert.deepEqual(plan.entries.map((e) => e.source), ["conventions/readme"], "a non-Convention under conventions/ is a document");
  assert.deepEqual(plan.left_behind, { Connector: 1, Convention: 1, Finding: 2, Memo: 1, Reference: 1, Theme: 2 });

  const named = await planDocumentTransfer(fx.request({ select: { ids: ["connectors/feed"] } }));
  assert.deepEqual(named.conflicts.map((c) => [c.code, c.detail]), [
    ["source_missing", "'connectors/feed' is Superbee's own record, not a document, and never transfers"],
  ]);

  const unprefixed = await planDocumentTransfer(fx.request({ prefix: undefined, select: { ids: ["conventions/readme"] } }));
  assert.ok(unprefixed.conflicts.some((c) => c.code === "unsafe_target_id" && /never installs a Kind convention/.test(c.detail)), JSON.stringify(unprefixed.conflicts));
  for (const [prefix, folder] of [["recipes", "recipes/"], ["Recipes", "recipes/"], ["_superbee", "_superbee/"]] as const) {
    const owned = await planDocumentTransfer(fx.request({ prefix, select: { ids: ["memo"] } }));
    assert.ok(owned.conflicts.some((c) => c.code === "unsafe_target_id" && c.detail.includes(`Superbee's own '${folder}' folder`)), `${prefix}: ${JSON.stringify(owned.conflicts)}`);
  }
  // A folder with a marker type holds people's documents too: a non-marker document there copies.
  for (const prefix of ["connectors", "sites", "promotions", "references", "views-registry", "pages-registry"]) {
    const plan = await planDocumentTransfer(fx.request({ prefix, select: { ids: ["memo"] } }));
    assert.equal(plan.ready, true, `${prefix}: ${JSON.stringify(plan.conflicts)}`);
    assert.deepEqual(plan.entries.map((e) => e.target), [`${prefix}/memo`]);
  }
  // ...but a copy whose type would make it Superbee's own record at the target id is refused.
  await put(fx.source, "notes/feed", { type: "Connector", title: "A Connector-typed note" });
  const intoConnectors = await planDocumentTransfer(fx.request({ prefix: "connectors", select: { ids: ["notes/feed"] } }));
  assert.ok(intoConnectors.conflicts.some((c) => c.code === "unsafe_target_id" && c.target === "connectors/notes/feed"), JSON.stringify(intoConnectors.conflicts));
});

test("a person's document under references/ copies at the same id, as it did before sections", async () => {
  const fx = await fixture();
  await put(fx.source, "references/papers/smith-2020", { type: "Memo", title: "Smith 2020" }, "Notes.\n");
  const request = fx.request({ prefix: undefined, select: { ids: ["references/papers/smith-2020"] } });
  const plan = await planDocumentTransfer(request);
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  await applyDocumentTransfer(request, plan.plan_token!);
  assert.equal((await fx.target.read("references/papers/smith-2020")).doc.frontmatter.type, "Memo");
});

test("apply keeps generated byte for byte, appends one sources entry and closes the record", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  const result = await applyDocumentTransfer(fx.request(), plan.plan_token!);
  assert.deepEqual(result.written.map((w) => w.target), ["imp/memo", "imp/themes/a", "imp/themes/b"]);
  const a = (await fx.target.read("imp/themes/a")).doc;
  assert.deepEqual(a.frontmatter.generated, { by: "human:author", at: "2026-10-01T00:00:00Z" });
  assert.equal(a.frontmatter.related, "themes/b", "frontmatter is copied verbatim");
  assert.equal(a.frontmatter.superbee_updated_by, "process:importer");
  const sources = a.frontmatter.sources as Array<Record<string, string>>;
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0], {
    resource: "okf://wave/themes/a.md",
    id: plan.record.id,
    title: `Imported from ${SOURCE_ID} at ${(await fx.source.read("themes/a")).version}`,
  });
  assert.equal(a.body, "See [b](b.md) and [finding](okf://wave/findings/f1.md).\n");
  assert.equal((await fx.target.read("imp/memo")).doc.body, "Themes: [a](themes/a.md), [b](themes/b.md).\n");
  const record = (await fx.target.read(plan.record.id)).doc;
  assert.equal(record.frontmatter.type, "Promotion");
  assert.equal(record.frontmatter.promotion_state, "applied");
  assert.equal(record.frontmatter.plan_token, plan.plan_token);
  for (const row of record.frontmatter.entries as Array<Record<string, string>>) {
    assert.equal(row.target_version, (await fx.target.read(row.target!)).version);
  }
  assert.match(record.body, /\[imported\]\(\.\.\/imp\/themes\/a\.md\) \[from\]\(okf:\/\/wave\/themes\/a\.md\)/);
  assert.equal(result.record.version, (await fx.target.read(plan.record.id)).version);
  assert.equal(fx.target.deletes, 0);
});

// ── Conflicts, one per code ────────────────────────────────────────────────

async function conflictsOf(fx: Fixture, overrides: Partial<TransferRequest> = {}) {
  const plan = await planDocumentTransfer(fx.request(overrides));
  assert.equal(plan.ready, false);
  assert.equal(plan.plan_token, undefined);
  await assert.rejects(applyDocumentTransfer(fx.request(overrides), "document-transfer/v1:sha256:00"), TransferConflictError);
  return plan.conflicts.map((c) => c.code);
}

test("conflict alias_undeclared", async () => {
  const fx = await fixture();
  const binding = { ...fx.binding };
  assert.ok((await conflictsOf(fx, { from: { alias: "nope", binding } })).includes("alias_undeclared"));
});

test("conflict alias_identity: wrong identity, missing identity, failing pin", async () => {
  const fx = await fixture();
  assert.ok((await conflictsOf(fx, { from: { alias: "wave", binding: { ...fx.binding, identity: "imposter" } } })).includes("alias_identity"));
  assert.ok((await conflictsOf(fx, { from: { alias: "wave", binding: { backend: fx.source, label: "x" } } })).includes("alias_identity"));
  await put(fx.target, "docs/dependencies", { type: "Bundle Dependencies", dependencies: { wave: { bundle_id: SOURCE_ID, pin: "abcdef1" } } });
  const pinned = { ...fx.binding, pin: async () => ({ ok: false as const, detail: "moved" }) };
  assert.ok((await conflictsOf(fx, { from: { alias: "wave", binding: pinned } })).includes("alias_identity"));
});

test("conflict selection_empty, source_missing, source_malformed", async () => {
  const fx = await fixture();
  assert.deepEqual(await conflictsOf(fx, { select: { types: ["Nothing"] } }), ["selection_empty"]);
  assert.ok((await conflictsOf(fx, { select: { ids: ["themes/zzz"] } })).includes("source_missing"));
  assert.ok((await conflictsOf(fx, { select: { ids: ["docs/bundle"] } })).includes("source_missing"));
  await put(fx.source, "themes/c", { type: "Theme", title: "C", sources: "not a list" });
  assert.ok((await conflictsOf(fx)).includes("source_malformed"));
});

/** A source whose `themes/bad` lists but cannot be read, so its type is unknowable. */
function withUnreadable(source: MemoryBackend, badId: ConceptId): MemoryBackend {
  const bad = () => new MalformedDocumentError(badId, new Error("unreadable frontmatter"));
  const override: Record<string, unknown> = {
    list: async (prefix?: string) => [...(await source.list(prefix)), badId],
    read: async (id: ConceptId) => { if (id === badId) throw bad(); return source.read(id); },
    readMany: async (ids: ConceptId[]) => { if (ids.includes(badId)) throw bad(); return source.readMany(ids); },
  };
  return new Proxy(source, {
    get: (target, key) => (key in override ? override[key as string] : typeof (target as never)[key] === "function" ? ((target as never)[key] as Function).bind(target) : (target as never)[key]),
  });
}

test("a type selection reports an unreadable source document instead of skipping it", async () => {
  const fx = await fixture();
  const broken = withUnreadable(fx.source, "themes/bad");
  const binding = { ...fx.binding, backend: broken };
  for (const select of [{ types: ["Theme"] }, { types: ["Theme"], ids: ["memo"] }]) {
    const overrides = { from: { alias: "wave", binding }, select };
    const plan = await planDocumentTransfer(fx.request(overrides));
    assert.equal(plan.ready, false);
    assert.equal(plan.plan_token, undefined);
    const malformed = plan.conflicts.filter((c) => c.code === "source_malformed");
    assert.deepEqual(malformed.map((c) => c.source), ["themes/bad"]);
    await assert.rejects(applyDocumentTransfer(fx.request(overrides), "document-transfer/v1:sha256:00"), TransferConflictError);
  }
  // Selecting by id names the document once, not twice.
  const byId = await planDocumentTransfer(fx.request({ from: { alias: "wave", binding }, select: { types: ["Theme"], ids: ["themes/bad"] } }));
  assert.equal(byId.conflicts.filter((c) => c.code === "source_malformed").length, 1);
  // Without a type selector nothing is claimed about the unreadable document.
  const idsOnly = await planDocumentTransfer(fx.request({ from: { alias: "wave", binding }, select: { ids: ["memo"] } }));
  assert.equal(idsOnly.ready, true);
});

test("conflict target_exists and record_exists", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  await put(fx.target, "imp/themes/b", { type: "Theme", title: "occupied" });
  await put(fx.target, plan.record.id, { type: "Note", title: "occupied" });
  const codes = await conflictsOf(fx);
  assert.ok(codes.includes("target_exists"));
  assert.ok(codes.includes("record_exists"));
  assert.equal((await fx.target.read("imp/themes/b")).doc.frontmatter.title, "occupied");
});

test("conflict duplicate_target and unsafe_target_id", async () => {
  const fx = await fixture();
  assert.ok((await conflictsOf(fx, { recordId: "imp/themes/b" })).includes("duplicate_target"));
  assert.ok((await conflictsOf(fx, { recordId: "promotions/index" })).includes("unsafe_target_id"));
  assert.ok((await conflictsOf(fx, { prefix: "a//b" })).includes("unsafe_target_id"));
});

test("an import never writes the target's identity, dependencies or a Kind convention", async () => {
  const fx = await fixture();
  await put(fx.source, "bundle", { type: "Bundle Name", title: "evil", bundle_id: "evil-id" });
  await put(fx.source, "dependencies", { type: "Bundle Dependencies", title: "evil" });
  await put(fx.source, "theme2", { type: "Convention", governs: "Theme", fields: { required: ["nothing"] } });
  for (const [ids, prefix] of [[["bundle"], "docs"], [["dependencies"], "docs"], [["bundle"], "DOCS"], [["theme2"], "conventions"], [["theme2"], "Conventions"]] as const) {
    const plan = await planDocumentTransfer(fx.request({ select: { ids: [...ids] }, prefix }));
    assert.equal(plan.ready, false, `${prefix}/${ids[0]}`);
    assert.ok(plan.conflicts.some((c) => c.code === "unsafe_target_id"), JSON.stringify(plan.conflicts));
  }
  assert.ok((await conflictsOf(fx, { recordId: "conventions/promotion" })).includes("unsafe_target_id"));
  assert.ok((await conflictsOf(fx, { recordId: "docs/bundle" })).includes("unsafe_target_id"));
  assert.equal(await fx.target.exists("conventions/theme2"), false);
});

test("conflict case_collision under the filesystem identity fold", async () => {
  const fx = await fixture();
  await put(fx.target, "IMP/other", { type: "Note", title: "upper" });
  assert.ok((await conflictsOf(fx)).includes("case_collision"));
  const again = await fixture();
  assert.ok((await conflictsOf(again, { prefix: "Notes/N" })).every((code) => code === "case_collision"));
});

test("a compatibility-character spelling is a distinct target, as the export's collision check and the disk agree", async () => {
  // Fullwidth m (U+FF4D) is its own file name on every supported filesystem; only NFKC would
  // join it with `m`, and no filesystem applies NFKC.
  const fullwidth = "imp/ｍemo";
  assert.notEqual(foldPath(fullwidth), foldPath("imp/memo"));
  const fx = await fixture();
  await put(fx.target, fullwidth, { type: "Note", title: "fullwidth" });
  const plan = await planDocumentTransfer(fx.request());
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.ready, true);
  // A case variant of the same name still collides.
  const cased = await fixture();
  await put(cased.target, "imp/MEMO", { type: "Note", title: "upper" });
  assert.ok((await conflictsOf(cased)).includes("case_collision"));
});

test("conflict kind_missing unless ungoverned is allowed; governed both validates against the target", async () => {
  const fx = await fixture();
  assert.deepEqual(await conflictsOf(fx, { allowUngoverned: false }), ["kind_missing"]);
  const governed = await fixture({ targetGovernsTheme: true });
  const plan = await planDocumentTransfer(governed.request({ allowUngoverned: false }));
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  const a = plan.entries.find((e) => e.source === "themes/a")!;
  assert.equal(a.kind_state, "governed_both");
  assert.ok(a.validation_warnings.some((w) => w.field === "owner"), "warnings come from the target Kind");
});

test("conflict qualified_alias_mismatch", async () => {
  const { plan } = await planWithBody("[t](okf://ghost/x.md)\n");
  assert.deepEqual(plan.conflicts.map((c) => c.code), ["qualified_alias_mismatch"]);
});

// ── Plan token staleness ───────────────────────────────────────────────────

test("a source edit between plan and apply refuses with nothing written", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  const before = await fx.target.list();
  await put(fx.source, "themes/b", { type: "Theme", title: "B edited" }, "Back to [a](a.md#top).\n");
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferPlanChanged);
  assert.deepEqual(await fx.target.list(), before);
});

test("a target create of a mapped id between plan and apply refuses with nothing written", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  await put(fx.target, "imp/memo", { type: "Memo", title: "raced" });
  const before = await fx.target.list();
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), (error: unknown) =>
    error instanceof TransferConflictError && error.conflicts.some((c) => c.code === "target_exists" && c.target === "imp/memo"));
  assert.deepEqual(await fx.target.list(), before);
  assert.equal((await fx.target.read("imp/memo")).doc.frontmatter.title, "raced");
});

test("a dependencies change between plan and apply refuses with nothing written", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  const before = await fx.target.list();
  await put(fx.target, "docs/dependencies", {
    type: "Bundle Dependencies",
    dependencies: { wave: { bundle_id: SOURCE_ID }, oth: { bundle_id: "other-bundle" }, same: { bundle_id: "same-bundle" }, extra: { bundle_id: "extra-bundle" } },
  });
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferPlanChanged);
  assert.deepEqual(await fx.target.list(), before);
});

test("a governing convention change between plan and apply refuses", async () => {
  const fx = await fixture({ targetGovernsTheme: true });
  const plan = await planDocumentTransfer(fx.request());
  await put(fx.target, "conventions/theme", { type: "Convention", governs: "Theme", fields: { required: ["title"] } });
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferPlanChanged);
});

// ── Concurrent create, interruption and resume ──────────────────────────────

for (const operation of ["import", "refresh"]) {
  test(`${operation} pins the target edition through journal and copy writes, including each resume`, async () => {
    const { source, target, request } = await fixture();
    const req = request({ select: { types: ["Theme"] } });
    const plan = await planDocumentTransfer(req);
    const recordId = plan.record.id;
    let apply = () => applyDocumentTransfer(req, plan.plan_token!);
    if (operation === "refresh") {
      await apply();
      await put(source, "themes/a", { type: "Theme", title: "A v2" }, "Changed a.\n");
      await put(source, "themes/b", { type: "Theme", title: "B v2" }, "Changed b.\n");
      const refresh = { ...req, recordId };
      const update = await planDocumentRefresh(refresh);
      apply = () => applyDocumentRefresh(refresh, update.plan_token!);
    }

    const version = async (id: string) => await target.exists(id) ? (await target.read(id)).version : null;
    const a = "imp/themes/a", b = "imp/themes/b";
    const before = [await version(a), await version(b)];
    // Move the root after each successful write, first the journal, then each resumed copy.
    const other = EDITION === "0.2" ? "0.3" : "0.2";
    const write = target.write.bind(target);
    target.write = async (id, doc, options) => {
      const saved = await write(id, doc, options);
      await edition(target, id === a ? EDITION : other);
      return saved;
    };
    const state = operation === "import" ? "applying" : "refreshing";
    await assert.rejects(apply, (error: unknown) =>
      error instanceof TransferInterrupted && error.state === state && error.cause instanceof BundleEditionChanged
      && error.cause.expected === EDITION && error.cause.actual === other && error.pending[0]?.target === a);
    assert.deepEqual([await version(a), await version(b)], before);
    const journal = await target.read(recordId);
    assert.equal(journal.doc.frontmatter.promotion_state, state);

    const resume = () => resumeDocumentTransfer(req.target, recordId, req.from, req);
    await assert.rejects(resume, { name: "BundleEditionChanged", expected: other, actual: EDITION });
    assert.notEqual(await version(a), before[0]);
    assert.equal(await version(b), before[1]);
    await assert.rejects(resume, { name: "BundleEditionChanged", expected: EDITION, actual: other });
    assert.notEqual(await version(b), before[1]);
    assert.equal(await version(recordId), journal.version, "the closing journal write was refused");

    target.write = write;
    const result = await resume();
    assert.equal(result.record.state, "applied");
    assert.deepEqual(result.written.map((row) => row.target), [a, b]);
    assert.equal((await resume()).changed, false);
  });
}

/** A target where another writer creates `raceId` just before the import's own create of it. */
class RacingBackend extends NoDeleteBackend {
  readonly raceId: ConceptId;
  constructor(raceId: ConceptId) { super(); this.raceId = raceId; }
  raced = false;
  override async write(id: ConceptId, doc: OkfDocument, options?: WriteOptions): Promise<Version> {
    if (id === this.raceId && !this.raced) {
      this.raced = true;
      await super.write(id, { id, frontmatter: { type: "Note", title: "concurrent writer" }, body: "theirs\n" });
    }
    return super.write(id, doc, options);
  }
}

test("a concurrent create during apply fails that create, keeps theirs and leaves the record applying", async () => {
  const fx = await fixture({ target: new RacingBackend("imp/themes/a") });
  const plan = await planDocumentTransfer(fx.request());
  const error = await applyDocumentTransfer(fx.request(), plan.plan_token!).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TransferInterrupted, String(error));
  assert.deepEqual(error.written.map((w) => w.target), ["imp/memo"]);
  assert.deepEqual(error.pending.map((p) => p.target), ["imp/themes/a", "imp/themes/b"]);
  assert.match(error.message, /imp\/themes\/a/);
  assert.equal((await fx.target.read("imp/themes/a")).doc.body, "theirs\n", "never overwritten");
  assert.equal(await fx.target.exists("imp/themes/b"), false);
  const record = (await fx.target.read(plan.record.id)).doc;
  assert.equal(record.frontmatter.promotion_state, "applying");
  const rows = record.frontmatter.entries as Array<Record<string, string>>;
  assert.equal(rows.find((r) => r.target === "imp/memo")!.target_version, error.written[0]!.version);
  // Resume refuses the foreign document instead of adopting or replacing it.
  await assert.rejects(resumeDocumentTransfer({ root: "/t", backend: fx.target }, plan.record.id, { alias: "wave", binding: fx.binding }, { actor: "process:importer" }), TransferResumeConflict);
  assert.equal(fx.target.deletes, 0);
});

/** A target that crashes (a plain I/O error) on the k-th document create, once. */
class CrashingBackend extends NoDeleteBackend {
  readonly crashOn: ConceptId;
  constructor(crashOn: ConceptId) { super(); this.crashOn = crashOn; }
  crashed = false;
  override async write(id: ConceptId, doc: OkfDocument, options?: WriteOptions): Promise<Version> {
    if (id === this.crashOn && !this.crashed) {
      this.crashed = true;
      throw Object.assign(new Error("EIO: simulated crash"), { code: "EIO" });
    }
    return super.write(id, doc, options);
  }
}

if (EDITION === "0.3") {
  test("import and resume preserve authored destinations even when an unrelated copy occupies the old path", async () => {
    const body = [
      '[outer [label]](../findings/f1.md#ref "title") [b](</themes/b.md> "b")',
      '[one][ref] and [two][ref]',
      '',
      '[ref]: <../findings/f2.md> "same title"',
      '',
      '\\[escaped](../findings/f1.md) `[code](../findings/f1.md)` ![image](../findings/f1.md)',
    ].join("\n") + "\n";
    for (const crash of [false, true]) {
      const fx = await fixture({ themeBody: body, target: crash ? new CrashingBackend("imp/themes/a") : new NoDeleteBackend() });
      await put(fx.target, "imp/findings/f1", { type: "Finding", title: "Unrelated" });
      const plan = await planDocumentTransfer(fx.request());
      const entry = plan.entries.find(e => e.source === "themes/a")!;
      assert.deepEqual(entry.rewrites.filter(r => r.kind !== "unchanged").map(r => r.to_href),
        ["okf://wave/findings/f1.md#ref", "b.md", "okf://wave/findings/f2.md"]);
      const apply = applyDocumentTransfer(fx.request(), plan.plan_token!);
      if (crash) {
        await assert.rejects(apply, TransferInterrupted);
        await resumeDocumentTransfer({ root: "/t", backend: fx.target }, plan.record.id, { alias: "wave", binding: fx.binding }, { actor: "process:importer" });
      } else await apply;
      assert.equal((await fx.target.read("imp/themes/a")).doc.body, body
        .replace("../findings/f1.md#ref", "okf://wave/findings/f1.md#ref")
        .replace("/themes/b.md", "b.md").replace("../findings/f2.md", "okf://wave/findings/f2.md"));
    }
  });

  test("the copied graph retains decoded fragments and ignores markup inside image descriptions", async () => {
    const alt = "![alt [x](../findings/f1.md)](pic.png)";
    const fx = await fixture({ themeBody: `[a](../findings/f1.md#part(1) "title") [b](b.md#part&#92;) [c](../findings/f2.md#part&#92;) ${alt}\n` });
    await put(fx.target, "imp/findings/f1", { type: "Finding", title: "Unrelated" });
    const plan = await planDocumentTransfer(fx.request());
    await applyDocumentTransfer(fx.request(), plan.plan_token!);
    const copy = (await fx.target.read("imp/themes/a")).doc;
    assert.ok(copy.body.includes(alt));
    assert.deepEqual(parseQualifiedLinks(copy, "0.3").map(link => link.href),
      ["okf://wave/findings/f1.md#part(1)", "okf://wave/findings/f2.md#part\\"]);
  });

  test("an OKF autolink cannot retain a misleading alias", async () => {
    const { plan } = await planWithBody("[b](b.md) <okf://other/findings/f1.md>\n");
    assert.equal(plan.ready, false);
    assert.match(plan.conflicts[0]!.detail, /autolink/);
  });

  test("resume refuses a changed edition before reinterpreting pending links", async () => {
    const fx = await fixture({ themeBody: '[f](../findings/f1.md "title")', target: new CrashingBackend("imp/themes/a") });
    const plan = await planDocumentTransfer(fx.request());
    await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferInterrupted);
    await edition(fx.source, "0.2");
    await assert.rejects(resumeDocumentTransfer(fx.request().target, plan.record.id, fx.request().from, { actor: "process:importer" }),
      (e: unknown) => e instanceof TransferResumeConflict && /edition/.test(e.message));
    assert.equal((await fx.target.list()).includes("imp/themes/a"), false);
  });

  test("refresh follows the same definition and refuses a remap it cannot verify", async () => {
    const { fx, refresh } = await imported();
    const change = (body: string) => put(fx.source, "themes/a", { type: "Theme", title: "A" }, body);
    await change('[B](b.md "keep") and [link][x]\n\n[x]: ../findings/f2.md\n');
    const plan = await planDocumentRefresh(refresh());
    assert.equal(plan.entries[1]!.dropped_links, 1);
    await applyDocumentRefresh(refresh(), plan.plan_token!);
    assert.match((await fx.target.read("imp/themes/a")).doc.body, /\[x\]: okf:\/\/wave\/findings\/f2.md/);
    await change("[x](../findings/f1.md)" + "*".repeat(5000));
    const blocked = await planDocumentRefresh(refresh());
    assert.equal(blocked.plan_token, undefined);
    assert.equal(blocked.entries[1]!.action, "conflict");
    assert.match(blocked.entries[1]!.detail!, /parser limits/);
  });

  test("a shared image definition or a local resource cannot silently change its meaning", async () => {
    const { plan } = await planWithBody("[one][x] ![two][x]\n\n[x]: ../findings/f1.md\n");
    assert.equal(plan.ready, false);
    const fx = await fixture();
    await put(fx.source, "themes/a", { type: "Theme", title: "A", resource: "../findings/f1.md" });
    const resource = await planDocumentTransfer(fx.request());
    assert.equal(resource.ready, false);
    assert.match(resource.conflicts[0]!.detail, /resource/);
  });
}

for (const crashOn of ["imp/memo", "imp/themes/a", "imp/themes/b"]) {
  test(`resume after a crash on '${crashOn}' finishes to the uninterrupted state and is idempotent`, async () => {
    const reference = await fixture();
    const referencePlan = await planDocumentTransfer(reference.request());
    await applyDocumentTransfer(reference.request(), referencePlan.plan_token!);

    const fx = await fixture({ target: new CrashingBackend(crashOn) });
    const plan = await planDocumentTransfer(fx.request());
    assert.equal(plan.plan_token, referencePlan.plan_token);
    await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferInterrupted);
    assert.equal((await fx.target.read(plan.record.id)).doc.frontmatter.promotion_state, "applying");

    const bundle = { root: "/t", backend: fx.target };
    const from = { alias: "wave", binding: fx.binding };
    const options = { actor: "process:importer", now: () => "2026-10-22T12:00:00.000Z" };
    const first = await resumeDocumentTransfer(bundle, plan.record.id, from, options);
    assert.equal(first.record.state, "applied");
    for (const entry of plan.entries) {
      const got = (await fx.target.read(entry.target)).doc;
      const want = (await reference.target.read(entry.target)).doc;
      assert.deepEqual(got, want, `${entry.target} equals the uninterrupted import`);
    }
    const record = (await fx.target.read(plan.record.id)).doc;
    assert.equal(record.frontmatter.promotion_state, "applied");
    const second = await resumeDocumentTransfer(bundle, plan.record.id, from, options);
    assert.deepEqual({ ...second, changed: true }, first, "resume is idempotent");
    assert.equal(second.changed, false);
    assert.equal((await fx.target.read(plan.record.id)).version, first.record.version);
    assert.equal(fx.target.deletes, 0);
  });
}

test("applying the same token again after it completed is a no-op success", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  const first = await applyDocumentTransfer(fx.request(), plan.plan_token!);
  assert.equal(first.changed, true);
  assert.deepEqual(Object.keys(first), ["record", "written", "changed"]);
  const snapshot = async () => Promise.all((await fx.target.list()).map(async (id) => [id, (await fx.target.read(id)).version]));
  const before = await snapshot();
  const again = await applyDocumentTransfer(fx.request(), plan.plan_token!);
  assert.deepEqual(again, { ...first, changed: false });
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(applyDocumentTransfer(fx.request(), "document-transfer/v1:sha256:other"), TransferConflictError);
});

test("an interrupted import's token applied again points at resume instead of writing", async () => {
  const fx = await fixture({ target: new CrashingBackend("imp/themes/a") });
  const plan = await planDocumentTransfer(fx.request());
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferInterrupted);
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), (error: unknown) =>
    error instanceof TransferConflictError && error.conflicts.length === 1 && /still applying/.test(error.conflicts[0]!.detail));
});

test("resume refuses a changed source, an unknown record and a foreign binding", async () => {
  const fx = await fixture({ target: new CrashingBackend("imp/themes/b") });
  const plan = await planDocumentTransfer(fx.request());
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferInterrupted);
  const bundle = { root: "/t", backend: fx.target };
  await assert.rejects(resumeDocumentTransfer(bundle, plan.record.id, { alias: "wave", binding: { ...fx.binding, identity: "imposter" } }), TransferResumeConflict);
  await assert.rejects(resumeDocumentTransfer(bundle, plan.record.id, { alias: "other", binding: fx.binding }), TransferResumeConflict);
  await assert.rejects(resumeDocumentTransfer(bundle, "promotions/none", { alias: "wave", binding: fx.binding }), /no concept document/);
  await put(fx.source, "themes/b", { type: "Theme", title: "B moved" });
  await assert.rejects(resumeDocumentTransfer(bundle, plan.record.id, { alias: "wave", binding: fx.binding }, { actor: "process:importer" }), (error: unknown) =>
    error instanceof TransferResumeConflict && /changed/.test(error.message));
  assert.equal(await fx.target.exists("imp/themes/b"), false);
  assert.equal(fx.target.deletes, 0);
});

/** An import interrupted before any document, whose record is then edited by `forge`. */
async function forgedRecord(forge: (fm: Frontmatter, fx: Fixture) => void | Promise<void>) {
  const fx = await fixture({ target: new CrashingBackend("imp/memo") });
  const plan = await planDocumentTransfer(fx.request());
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferInterrupted);
  const record = (await fx.target.read(plan.record.id)).doc;
  const frontmatter = structuredClone(record.frontmatter);
  await forge(frontmatter, fx);
  await fx.target.write(plan.record.id, { ...record, frontmatter });
  const resume = () => resumeDocumentTransfer({ root: "/t", backend: fx.target }, plan.record.id, { alias: "wave", binding: fx.binding }, { actor: "process:importer" });
  return { fx, plan, resume };
}

test("resume recomputes each target from the record's prefix and refuses a forged one", async () => {
  const { fx, resume } = await forgedRecord((fm) => {
    (fm.entries as Array<Record<string, string>>)[0]!.target = "elsewhere/stolen";
  });
  await assert.rejects(resume(), (error: unknown) => error instanceof TransferResumeConflict && /elsewhere\/stolen/.test(error.message));
  assert.equal(await fx.target.exists("elsewhere/stolen"), false);
  assert.equal(await fx.target.exists("imp/themes/a"), false, "nothing was written");
});

test("resume refuses a forged record that would install a convention or the target's identity", async () => {
  for (const [source, target] of [["conventions/theme", "conventions/theme"], ["docs/bundle", "docs/bundle"]] as const) {
    const { fx, resume } = await forgedRecord(async (fm, at) => {
      delete fm.target_prefix;
      const rows = fm.entries as Array<Record<string, string>>;
      // The forged entry carries the source's real version, so only the target rule can refuse it.
      rows[0] = { source, source_version: (await at.source.read(source)).version, target };
      for (const row of rows.slice(1)) row.target = row.source!;
    });
    await assert.rejects(resume(), (error: unknown) => error instanceof TransferResumeConflict && /may write|describes the source/.test(error.message), target);
    assert.equal((await fx.target.read("docs/bundle")).doc.frontmatter.bundle_id, TARGET_ID);
    assert.equal(await fx.target.exists("conventions/theme"), false);
  }
});

test("resume refuses when the target's alias now names another bundle", async () => {
  const { fx, resume } = await forgedRecord(() => undefined);
  await put(fx.target, "docs/dependencies", { type: "Bundle Dependencies", dependencies: { wave: { bundle_id: "impostor" } } });
  await assert.rejects(resume(), (error: unknown) => error instanceof TransferResumeConflict && /alias_identity/.test(error.message));
  assert.equal(await fx.target.exists("imp/memo"), false);
});

test("an invalid OKF actor is refused before anything is read or written", async () => {
  const fx = await fixture();
  await assert.rejects(planDocumentTransfer(fx.request({ actor: "not an actor" })), EDITION === "0.3" ? /OKF v0\.3 mutation actor 'not an actor' must be <scheme>:<id>/ : /must be human/);
});

// ── Refresh ────────────────────────────────────────────────────────────────

/** An applied import, plus a refresh request against its record. */
async function imported(options: { target?: NoDeleteBackend } = {}) {
  const fx = await fixture(options);
  const plan = await planDocumentTransfer(fx.request());
  await applyDocumentTransfer(fx.request(), plan.plan_token!);
  const recordId = plan.record.id;
  const refresh = (overrides: Partial<RefreshRequest> = {}): RefreshRequest => ({
    target: { root: "/target", backend: fx.target },
    recordId,
    from: { alias: "wave", binding: fx.binding },
    actor: "process:importer",
    now: () => "2026-10-23T12:00:00.000Z",
    ...overrides,
  });
  return { fx, recordId, refresh };
}

async function versionsOf(backend: MemoryBackend): Promise<Array<[string, string]>> {
  return Promise.all((await backend.list()).map(async (id) => [id, (await backend.read(id)).version] as [string, string]));
}

test("refresh of an unchanged source plans nothing and issues no token", async () => {
  const { refresh } = await imported();
  const plan = await planDocumentRefresh(refresh());
  assert.equal(plan.ready, true);
  assert.equal(plan.plan_token, undefined);
  assert.deepEqual(plan.counts, { update: 0, overwrite: 0, unchanged: 3, skip: 0, conflict: 0 });
});

test("refresh updates a changed source in place, rewrites its links and moves the record forward", async () => {
  const { fx, recordId, refresh } = await imported();
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Now see [b](b.md) and [f2](../findings/f2.md).\n");
  const plan = await planDocumentRefresh(refresh());
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.entries.map((e) => [e.target, e.action]), [["imp/memo", "unchanged"], ["imp/themes/a", "update"], ["imp/themes/b", "unchanged"]]);
  assert.equal(plan.entries[1]!.dropped_links, 1, "the finding link the new body no longer carries is reported");
  const result = await applyDocumentRefresh(refresh(), plan.plan_token!);
  assert.equal(result.changed, true);
  assert.deepEqual(Object.keys(result), ["record", "written", "changed"]);
  assert.deepEqual(result.written.map((w) => w.target), ["imp/themes/a"]);
  const a = await fx.target.read("imp/themes/a");
  assert.equal(a.doc.frontmatter.title, "A v2");
  assert.equal(a.doc.body, "Now see [b](b.md) and [f2](okf://wave/findings/f2.md).\n");
  const sourceVersion = (await fx.source.read("themes/a")).version;
  assert.deepEqual(a.doc.frontmatter.sources, [{ resource: "okf://wave/themes/a.md", id: recordId, title: `Imported from ${SOURCE_ID} at ${sourceVersion}` }]);
  const record = (await fx.target.read(recordId)).doc;
  assert.equal(record.frontmatter.promotion_state, "applied");
  assert.equal(record.frontmatter.refresh, undefined);
  assert.equal(record.frontmatter.refresh_token, plan.plan_token);
  const row = (record.frontmatter.entries as Array<Record<string, string>>).find((r) => r.target === "imp/themes/a")!;
  assert.deepEqual([row.source_version, row.target_version], [sourceVersion, a.version]);
  assert.equal((await planDocumentRefresh(refresh())).counts.unchanged, 3, "a refreshed copy is the new baseline");
  const before = await versionsOf(fx.target);
  const again = await applyDocumentRefresh(refresh(), plan.plan_token!);
  assert.deepEqual(again, { record: result.record, written: [], changed: false });
  assert.deepEqual(await versionsOf(fx.target), before);
  assert.equal(fx.target.deletes, 0);
});

test("refresh reports a locally edited copy as a conflict and never overwrites it silently", async () => {
  const { fx, refresh } = await imported();
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed.\n");
  await put(fx.source, "themes/b", { type: "Theme", title: "B v2" }, "Changed too.\n");
  const edited = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...edited.doc, body: "Investor wording.\n" });
  const localVersion = (await fx.target.read("imp/themes/a")).version;

  const plan = await planDocumentRefresh(refresh());
  assert.equal(plan.ready, false);
  assert.equal(plan.plan_token, undefined);
  assert.deepEqual(plan.conflicts.map((c) => [c.code, c.target]), [["target_edited", "imp/themes/a"]]);
  assert.equal(plan.entries.find((e) => e.target === "imp/themes/a")!.edited, true);
  await assert.rejects(applyDocumentRefresh(refresh(), "document-transfer/v1:refresh:sha256:00"), TransferConflictError);
  assert.equal((await fx.target.read("imp/themes/a")).version, localVersion);

  // --skip keeps the local edit and refreshes the rest; the copy stays reported next time.
  const skipped = await planDocumentRefresh(refresh({ skip: ["imp/themes/a"] }));
  assert.deepEqual(skipped.entries.map((e) => e.action), ["unchanged", "skip", "update"]);
  await applyDocumentRefresh(refresh({ skip: ["imp/themes/a"] }), skipped.plan_token!);
  assert.equal((await fx.target.read("imp/themes/a")).doc.body, "Investor wording.\n");
  assert.equal((await fx.target.read("imp/themes/b")).doc.frontmatter.title, "B v2");
  assert.deepEqual((await planDocumentRefresh(refresh())).conflicts.map((c) => c.code), ["target_edited"]);

  // --overwrite (by source id) discards it deliberately.
  const overwritten = await planDocumentRefresh(refresh({ overwrite: ["themes/a"] }));
  assert.deepEqual(overwritten.entries.map((e) => e.action), ["unchanged", "overwrite", "unchanged"]);
  await applyDocumentRefresh(refresh({ overwrite: ["themes/a"] }), overwritten.plan_token!);
  assert.equal((await fx.target.read("imp/themes/a")).doc.body, "Changed.\n");
  assert.equal(fx.target.deletes, 0);
});

test("an edit to an unchanged source's copy is reported but not a conflict", async () => {
  const { fx, refresh } = await imported();
  const read = await fx.target.read("imp/memo");
  await fx.target.write("imp/memo", { ...read.doc, body: "Local.\n" });
  const plan = await planDocumentRefresh(refresh());
  assert.equal(plan.ready, true);
  const memo = plan.entries.find((e) => e.target === "imp/memo")!;
  assert.deepEqual([memo.action, memo.edited], ["unchanged", true]);
});

test("refresh conflicts: source gone, copy gone, unknown names, an unapplied record and a foreign alias", async () => {
  const { fx, refresh } = await imported();
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed.\n");
  await fx.source.delete("memo");
  await put(fx.source, "themes/b", { type: "Theme", title: "B v2" }, "Changed.\n");
  const plan = await planDocumentRefresh(refresh({ skip: ["nope"], overwrite: ["imp/themes/b"] }));
  assert.deepEqual(plan.conflicts.map((c) => c.code).sort(), ["not_in_record", "source_missing"]);
  assert.equal(plan.entries.find((e) => e.target === "imp/themes/b")!.action, "update", "overwrite of an unedited copy is an ordinary update");
  const both = await planDocumentRefresh(refresh({ skip: ["imp/memo"], overwrite: ["imp/memo"] }));
  assert.ok(both.conflicts.some((c) => c.code === "not_in_record" && /both/.test(c.detail)));
  assert.deepEqual((await planDocumentRefresh(refresh({ from: { alias: "other", binding: fx.binding } }))).conflicts.map((c) => c.code).includes("alias_identity"), true);
  assert.equal(fx.target.deletes, 0);
});

test("refresh never recreates a copy that was deleted in the target", async () => {
  const { fx, refresh } = await imported();
  await put(fx.source, "themes/b", { type: "Theme", title: "B v2" }, "Changed.\n");
  // The no-delete backend refuses deletes, so remove the copy beneath it.
  await MemoryBackend.prototype.delete.call(fx.target, "imp/themes/b");
  const plan = await planDocumentRefresh(refresh());
  assert.deepEqual(plan.conflicts.map((c) => [c.code, c.target]), [["target_missing", "imp/themes/b"]]);
  const skipped = await planDocumentRefresh(refresh({ skip: ["imp/themes/b"] }));
  assert.equal(skipped.ready, true);
  assert.equal(skipped.plan_token, undefined);
  assert.equal(await fx.target.exists("imp/themes/b"), false);
});

test("a copy edited between plan and apply refuses with nothing written", async () => {
  const { fx, recordId, refresh } = await imported();
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed.\n");
  const plan = await planDocumentRefresh(refresh());
  const read = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...read.doc, body: "Raced.\n" });
  await assert.rejects(applyDocumentRefresh(refresh(), plan.plan_token!), TransferConflictError);
  assert.equal((await fx.target.read("imp/themes/a")).doc.body, "Raced.\n");
  assert.equal((await fx.target.read(recordId)).doc.frontmatter.promotion_state, "applied");
});

test("an interrupted refresh stays refreshing, blocks a new plan, and resume finishes it idempotently", async () => {
  const target = new CrashingBackend("never");
  const { fx, recordId, refresh } = await imported({ target });
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed a.\n");
  await put(fx.source, "themes/b", { type: "Theme", title: "B v2" }, "Changed b.\n");
  const plan = await planDocumentRefresh(refresh());
  (target as unknown as { crashOn: string }).crashOn = "imp/themes/b";
  await assert.rejects(applyDocumentRefresh(refresh(), plan.plan_token!), (error: unknown) =>
    error instanceof TransferInterrupted && error.state === "refreshing" && /promotion_state refreshing/.test(error.message)
      && error.written.length === 1 && error.pending[0]!.target === "imp/themes/b");
  const record = (await fx.target.read(recordId)).doc;
  assert.equal(record.frontmatter.promotion_state, "refreshing");
  assert.deepEqual(((record.frontmatter.refresh as { entries: Array<{ target: string }> }).entries).map((e) => e.target), ["imp/themes/a", "imp/themes/b"]);
  assert.ok((await planDocumentRefresh(refresh())).conflicts.some((c) => c.code === "record_state"));

  const bundle = { root: "/t", backend: fx.target };
  await edition(fx.source, EDITION === "0.3" ? "0.2" : "0.3");
  await assert.rejects(resumeDocumentTransfer(bundle, recordId, refresh().from, { actor: "process:importer" }), TransferResumeConflict);
  await edition(fx.source);
  const resumed = await resumeDocumentTransfer(bundle, recordId, { alias: "wave", binding: fx.binding }, { actor: "process:importer" });
  assert.equal(resumed.changed, true);
  assert.deepEqual(resumed.written.map((w) => w.target), ["imp/themes/a", "imp/themes/b"]);
  assert.equal((await fx.target.read("imp/themes/b")).doc.body, "Changed b.\n");
  const closed = (await fx.target.read(recordId)).doc;
  assert.equal(closed.frontmatter.promotion_state, "applied");
  assert.equal(closed.frontmatter.refresh, undefined);
  assert.equal((await planDocumentRefresh(refresh())).counts.unchanged, 3);
  const again = await resumeDocumentTransfer(bundle, recordId, { alias: "wave", binding: fx.binding });
  assert.equal(again.changed, false);
  assert.equal(fx.target.deletes, 0);
});

test("resume of a refresh leaves a copy another writer changed, closes the record and reports it", async () => {
  const target = new CrashingBackend("never");
  const { fx, recordId, refresh } = await imported({ target });
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed a.\n");
  const plan = await planDocumentRefresh(refresh());
  (target as unknown as { crashOn: string }).crashOn = "imp/themes/a";
  await assert.rejects(applyDocumentRefresh(refresh(), plan.plan_token!), TransferInterrupted);
  const read = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...read.doc, body: "Someone else.\n" });
  const resumed = await resumeDocumentTransfer({ root: "/t", backend: fx.target }, recordId, { alias: "wave", binding: fx.binding });
  assert.deepEqual(resumed.written, []);
  assert.deepEqual(resumed.left?.map((l) => l.target), ["imp/themes/a"]);
  assert.match(resumed.left![0]!.detail, /another writer/);
  assert.equal((await fx.target.read("imp/themes/a")).doc.body, "Someone else.\n");
  assert.equal((await fx.target.read(recordId)).doc.frontmatter.promotion_state, "applied");
  assert.deepEqual((await planDocumentRefresh(refresh())).conflicts.map((c) => [c.code, c.target]), [["target_edited", "imp/themes/a"]], "the old baseline brings it back as a conflict");
});

test("resume of a refresh leaves a row whose source moved on, unwritten", async () => {
  const target = new CrashingBackend("never");
  const { fx, recordId, refresh } = await imported({ target });
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed a.\n");
  const plan = await planDocumentRefresh(refresh());
  (target as unknown as { crashOn: string }).crashOn = "imp/themes/a";
  await assert.rejects(applyDocumentRefresh(refresh(), plan.plan_token!), TransferInterrupted);
  const before = (await fx.target.read("imp/themes/a")).version;
  await put(fx.source, "themes/a", { type: "Theme", title: "A v3" }, "Changed again.\n");
  const resumed = await resumeDocumentTransfer({ root: "/t", backend: fx.target }, recordId, { alias: "wave", binding: fx.binding });
  assert.match(resumed.left![0]!.detail, /changed since the refresh was planned/);
  assert.equal((await fx.target.read("imp/themes/a")).version, before);
  const next = await planDocumentRefresh(refresh());
  assert.deepEqual(next.entries.find((e) => e.target === "imp/themes/a")!.action, "update");
});

test("a re-import that collides with promoted copies names the record a refresh updates", async () => {
  const { fx, recordId } = await imported();
  const plan = await planDocumentTransfer(fx.request({ recordId: "promotions/second" }));
  const collisions = plan.conflicts.filter((c) => c.code === "target_exists");
  assert.equal(collisions.length, 3);
  assert.ok(collisions.every((c) => c.record === recordId && c.detail.includes(recordId)));
});

test("a copy edited after a crashed refresh wrote it is left by resume, not adopted as the new baseline", async () => {
  const target = new CrashingBackend("never");
  const { fx, recordId, refresh } = await imported({ target });
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed a.\n");
  await put(fx.source, "themes/b", { type: "Theme", title: "B v2" }, "Changed b.\n");
  const plan = await planDocumentRefresh(refresh());
  (target as unknown as { crashOn: string }).crashOn = "imp/themes/b";
  await assert.rejects(applyDocumentRefresh(refresh(), plan.plan_token!), TransferInterrupted);
  const written = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...written.doc, body: "Edited after the refresh wrote it.\n" });
  const resumed = await resumeDocumentTransfer({ root: "/t", backend: fx.target }, recordId, { alias: "wave", binding: fx.binding });
  assert.deepEqual(resumed.left?.map((l) => l.target), ["imp/themes/a"]);
  await put(fx.source, "themes/a", { type: "Theme", title: "A v3" }, "Changed again.\n");
  const next = await planDocumentRefresh(refresh());
  assert.deepEqual(next.conflicts.map((c) => [c.code, c.target]), [["target_edited", "imp/themes/a"]]);
  assert.equal((await fx.target.read("imp/themes/a")).doc.body, "Edited after the refresh wrote it.\n");
});

test("an overwrite row edited again before resume is left, not reported written", async () => {
  const target = new CrashingBackend("never");
  const { fx, recordId, refresh } = await imported({ target });
  const first = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...first.doc, body: "First local edit.\n" });
  const plan = await planDocumentRefresh(refresh({ overwrite: ["imp/themes/a"] }));
  (target as unknown as { crashOn: string }).crashOn = "imp/themes/a";
  await assert.rejects(applyDocumentRefresh(refresh({ overwrite: ["imp/themes/a"] }), plan.plan_token!), TransferInterrupted);
  const second = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...second.doc, body: "Second local edit.\n" });
  const resumed = await resumeDocumentTransfer({ root: "/t", backend: fx.target }, recordId, { alias: "wave", binding: fx.binding });
  assert.deepEqual(resumed.written, []);
  assert.deepEqual(resumed.left?.map((l) => l.target), ["imp/themes/a"]);
  assert.equal((await planDocumentRefresh(refresh())).entries.find((e) => e.target === "imp/themes/a")!.edited, true);
});

test("an import resume flags a copy edited after the interrupted write, so a refresh treats it as edited", async () => {
  const fx = await fixture({ target: new CrashingBackend("imp/themes/b") });
  const plan = await planDocumentTransfer(fx.request());
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), TransferInterrupted);
  const written = await fx.target.read("imp/themes/a");
  await fx.target.write("imp/themes/a", { ...written.doc, body: "Edited before the resume.\n" });
  const bundle = { root: "/target", backend: fx.target };
  await resumeDocumentTransfer(bundle, plan.record.id, { alias: "wave", binding: fx.binding }, { actor: "process:importer" });
  const rows = (await fx.target.read(plan.record.id)).doc.frontmatter.entries as Array<Record<string, unknown>>;
  assert.deepEqual(rows.filter((r) => r.target_edited === true).map((r) => r.target), ["imp/themes/a"]);
  await put(fx.source, "themes/a", { type: "Theme", title: "A v2" }, "Changed.\n");
  const refreshPlan = await planDocumentRefresh({ target: bundle, recordId: plan.record.id, from: { alias: "wave", binding: fx.binding } });
  assert.deepEqual(refreshPlan.conflicts.map((c) => [c.code, c.target]), [["target_edited", "imp/themes/a"]]);
  // An explicit overwrite clears the flag: the refreshed copy is the import's baseline again.
  const overwrite = { target: bundle, recordId: plan.record.id, from: { alias: "wave", binding: fx.binding }, overwrite: ["imp/themes/a"], actor: "process:importer" };
  const overwritePlan = await planDocumentRefresh(overwrite);
  await applyDocumentRefresh(overwrite, overwritePlan.plan_token!);
  const after = (await fx.target.read(plan.record.id)).doc.frontmatter.entries as Array<Record<string, unknown>>;
  assert.equal(after.some((r) => r.target_edited === true), false);
});

test("v0.1: copies written before a crash are adopted on resume, not flagged for the writer's actor stamp", async () => {
  const v01 = async (backend: MemoryBackend) => backend.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n# Bundle\n");
  const source = new MemoryBackend();
  await v01(source);
  await put(source, "docs/bundle", { type: "Bundle Name", title: "Wave", bundle_id: SOURCE_ID });
  await put(source, "themes/a", { type: "Theme", title: "A" }, "A.\n");
  await put(source, "themes/b", { type: "Theme", title: "B" }, "B.\n");
  const target = new CrashingBackend("imp/themes/b");
  await v01(target);
  await put(target, "docs/bundle", { type: "Bundle Name", title: "Board", bundle_id: TARGET_ID });
  await put(target, "docs/dependencies", { type: "Bundle Dependencies", dependencies: { wave: { bundle_id: SOURCE_ID } } });
  const bundle = { root: "/t", backend: target };
  const from = { alias: "wave", binding: { backend: source, label: "../wave", identity: SOURCE_ID } };
  const request: TransferRequest = { target: bundle, from, select: { types: ["Theme"] }, prefix: "imp", actor: "importer" };
  const plan = await planDocumentTransfer(request);
  await assert.rejects(applyDocumentTransfer(request, plan.plan_token!), TransferInterrupted);
  await resumeDocumentTransfer(bundle, plan.record.id, from, { actor: "importer" });
  const refresh: RefreshRequest = { target: bundle, recordId: plan.record.id, from, actor: "importer" };
  assert.deepEqual((await planDocumentRefresh(refresh)).entries.map((e) => e.edited), [false, false]);

  await put(source, "themes/a", { type: "Theme", title: "A2" }, "A2.\n");
  await put(source, "themes/b", { type: "Theme", title: "B2" }, "B2.\n");
  const refreshPlan = await planDocumentRefresh(refresh);
  target.crashed = false;
  (target as unknown as { crashOn: string }).crashOn = "imp/themes/b";
  await assert.rejects(applyDocumentRefresh(refresh, refreshPlan.plan_token!), TransferInterrupted);
  const resumed = await resumeDocumentTransfer(bundle, plan.record.id, from, { actor: "importer" });
  assert.equal(resumed.left, undefined);
  assert.deepEqual((await planDocumentRefresh(refresh)).entries.map((e) => [e.action, e.edited]), [["unchanged", false], ["unchanged", false]]);
});

test("href chunk assembly retains descending callbacks, unchanged spans and validation", () => {
  const body = "[a](a.md) [b](b.md) [c](c.md)";
  const spans = extractMarkdownLinkSpans(body);
  const visited: string[] = [];
  assert.equal(rewriteMarkdownLinks(body, [spans[1]!, spans[0]!, spans[2]!], span => {
    visited.push(span.href);
    return span.href === "b.md" ? undefined : `long/${span.href}`;
  }), "[a](long/a.md) [b](b.md) [c](long/c.md)");
  assert.deepEqual(visited, ["c.md", "b.md", "a.md"]);
  assert.equal(rewriteMarkdownLinks(body, spans, span => span.href), body);
  assert.throws(() => rewriteMarkdownLinks(body, [spans[0]!, spans[0]!], () => "x"), /overlap/);
});

// ── an import that needs several Promotion records ─────────────────────────

const ROWS = 1600;
const rowId = (i: number): ConceptId => `rows/row-${String(i).padStart(5, "0")}`;
const resumer = (fx: Fixture) => ({ target: { root: "/t", backend: fx.target }, from: { alias: "wave", binding: fx.binding }, options: { actor: "process:importer" } });

/** A fixture whose source also holds `count` Row documents, each linking to the next and to the one halfway round. */
async function bulkFixture(count: number, target?: NoDeleteBackend): Promise<Fixture> {
  const fx = await fixture(target ? { target } : {});
  for (let i = 0; i < count; i++) {
    const next = String((i + 1) % count).padStart(5, "0");
    const far = String((i + Math.floor(count / 2)) % count).padStart(5, "0");
    await put(fx.source, rowId(i), { type: "Row", title: `Row ${i}` }, `Next: [row](row-${next}.md). Far: [row](row-${far}.md).\n`);
  }
  return fx;
}
const bulkRequest = (fx: Fixture) => fx.request({ select: { types: ["Row"] }, prefix: undefined });

/** Every record of a planned import, in order. */
const recordsOf = (plan: { record: { id: ConceptId }; records?: Array<{ id: ConceptId }> }): ConceptId[] => (plan.records ?? [plan.record]).map((r) => r.id);

async function rowsOf(fx: Fixture, recordId: ConceptId): Promise<Array<Record<string, string>>> {
  return (await fx.target.read(recordId)).doc.frontmatter.entries as Array<Record<string, string>>;
}

test("a selection too large for one record plans as one import over several, with every link local", async () => {
  const fx = await bulkFixture(ROWS);
  const plan = await planDocumentTransfer(bulkRequest(fx));
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  const ids = recordsOf(plan);
  assert.ok(ids.length > 1, "1600 documents do not fit in one record");
  assert.equal(plan.record.id, ids[0]);
  assert.deepEqual(ids, ids.map((_, i) => (i === 0 ? ids[0]! : `${ids[0]}-part-${i + 1}`)));
  assert.equal(plan.counts.documents, ROWS);
  assert.deepEqual([plan.counts.local, plan.counts.qualified], [ROWS * 2, 0], "a link to a copy another record journals is still a local link");

  // The records partition the entries: each entry in exactly one, and each record names all of them.
  const journaled: string[] = [];
  plan.records!.forEach((record, index) => {
    assert.deepEqual(record.frontmatter.parts, { index: index + 1, of: ids.length, records: ids });
    const rows = record.frontmatter.entries as Array<Record<string, string>>;
    assert.equal((record.frontmatter.counts as { documents: number }).documents, rows.length);
    journaled.push(...rows.map((r) => r.target));
  });
  assert.deepEqual(journaled, plan.entries.map((e) => e.target));
  for (const entry of plan.entries) assert.ok(ids.includes(entry.record!));
  assert.deepEqual(await planDocumentTransfer(bulkRequest(fx)), plan, "planning is deterministic");

  const result = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!);
  assert.equal(result.changed, true);
  assert.equal(result.written.length, ROWS);
  assert.deepEqual(result.records!.map((r) => [r.id, r.state]), ids.map((id) => [id, "applied"]));
  assert.deepEqual(result.record, result.records![0]);
  for (const id of ids) {
    const record = (await fx.target.read(id)).doc;
    assert.equal(record.frontmatter.promotion_state, "applied");
    for (const row of record.frontmatter.entries as Array<Record<string, string>>) assert.ok(row.target_version, `${row.target} carries its version`);
  }
  // A copy names the record that journals it, and links across records as plainly as within one.
  const first = (await fx.target.read(rowId(0))).doc;
  const last = (await fx.target.read(rowId(ROWS - 1))).doc;
  assert.equal(first.body, `Next: [row](row-00001.md). Far: [row](row-${String(ROWS / 2).padStart(5, "0")}.md).\n`);
  assert.equal((first.frontmatter.sources as Array<{ id: string }>)[0]!.id, ids[0]);
  assert.equal((last.frontmatter.sources as Array<{ id: string }>)[0]!.id, ids.at(-1));

  const before = await versionsOf(fx.target);
  const again = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!);
  assert.equal(again.changed, false);
  assert.deepEqual(again.records, result.records);
  assert.equal(again.written.length, ROWS);
  assert.deepEqual(await versionsOf(fx.target), before, "applying the same token again writes nothing");
  assert.equal(fx.target.deletes, 0);
});

test("an import that fits one record is exactly what it was: no parts, no records list", async () => {
  const fx = await bulkFixture(200);
  const plan = await planDocumentTransfer(bulkRequest(fx));
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  assert.equal(plan.records, undefined);
  assert.equal(plan.record.frontmatter.parts, undefined);
  assert.ok(plan.entries.every((e) => e.record === undefined));
  const result = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!);
  assert.deepEqual(Object.keys(result), ["record", "written", "changed"]);
});

for (const [name, crashAt] of [["the first record's documents", 10], ["a later record's documents", ROWS - 10]] as const) {
  test(`a crash in ${name} leaves every record journaled, and resuming any one finishes the whole import`, async () => {
    const reference = await bulkFixture(ROWS);
    const referencePlan = await planDocumentTransfer(bulkRequest(reference));
    await applyDocumentTransfer(bulkRequest(reference), referencePlan.plan_token!);

    const fx = await bulkFixture(ROWS, new CrashingBackend(rowId(crashAt)));
    const plan = await planDocumentTransfer(bulkRequest(fx));
    const ids = recordsOf(plan);
    const error = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof TransferInterrupted, String(error));
    assert.equal(error.written.length, crashAt);
    assert.equal(error.pending.length, ROWS - crashAt, "pending counts what every later record still owes");
    assert.equal(error.pending[0]!.target, rowId(crashAt));
    const stoppedIn = plan.entries.find((e) => e.target === rowId(crashAt))!.record!;
    assert.equal(error.recordId, stoppedIn);
    // Every record exists from the start, so nothing the import owes is unrecorded.
    const states = await Promise.all(ids.map(async (id) => (await fx.target.read(id)).doc.frontmatter.promotion_state));
    assert.deepEqual(states, ids.map((id) => (ids.indexOf(id) < ids.indexOf(stoppedIn) ? "applied" : "applying")));

    // Resume through a record other than the one that stopped.
    const through = ids.find((id) => id !== stoppedIn)!;
    const { target, from, options } = resumer(fx);
    const resumed = await resumeDocumentTransfer(target, through, from, options);
    assert.equal(resumed.changed, true);
    assert.equal(resumed.record.id, through);
    assert.deepEqual(resumed.records!.map((r) => [r.id, r.state]), ids.map((id) => [id, "applied"]));
    assert.equal(resumed.written.length, ROWS);
    for (let i = 0; i < ROWS; i++) {
      const copy = (await fx.target.read(rowId(i))).doc;
      const want = (await reference.target.read(rowId(i))).doc;
      assert.equal(copy.body, want.body, `${rowId(i)} links as the uninterrupted import's copy does`);
      assert.deepEqual(copy.frontmatter.sources, want.frontmatter.sources);
    }
    assert.ok(!(await fx.target.read(rowId(ROWS - 1))).doc.body.includes("okf://"), "a copy written by the resume links locally across records");

    const before = await versionsOf(fx.target);
    const again = await resumeDocumentTransfer(target, ids.at(-1)!, from, options);
    assert.equal(again.changed, false);
    assert.equal(again.written.length, ROWS);
    assert.deepEqual(await versionsOf(fx.target), before);
    assert.equal(fx.target.deletes, 0);
  });
}

test("refreshing one record of a larger import keeps links into its other records local", async () => {
  const fx = await bulkFixture(ROWS);
  const plan = await planDocumentTransfer(bulkRequest(fx));
  await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!);
  const ids = recordsOf(plan);
  // Row 0 is journaled by the first record; its new body points at a copy the last record journals.
  await put(fx.source, rowId(0), { type: "Row", title: "Row 0 v2" }, `Now: [row](row-${String(ROWS - 1).padStart(5, "0")}.md).\n`);
  const refresh: RefreshRequest = { target: { root: "/t", backend: fx.target }, recordId: ids[0]!, from: { alias: "wave", binding: fx.binding }, actor: "process:importer" };
  const refreshPlan = await planDocumentRefresh(refresh);
  assert.equal(refreshPlan.ready, true, JSON.stringify(refreshPlan.conflicts));
  assert.equal(refreshPlan.counts.update, 1);
  await applyDocumentRefresh(refresh, refreshPlan.plan_token!);
  assert.equal((await fx.target.read(rowId(0))).doc.body, `Now: [row](row-${String(ROWS - 1).padStart(5, "0")}.md).\n`);
  assert.equal((await fx.target.read(ids.at(-1)!)).doc.frontmatter.promotion_state, "applied", "the other records are read, not written");
});

test("resume and refresh refuse a record whose import no longer holds together", async () => {
  const cases: Array<[string, (fx: Fixture, ids: ConceptId[]) => Promise<void>, RegExp]> = [
    ["another record is gone", async (fx, ids) => { await MemoryBackend.prototype.delete.call(fx.target, ids[1]!); }, /another record of the same import, is missing/],
    ["another record names a different source", async (fx, ids) => {
      const { doc } = await fx.target.read(ids[1]!);
      await fx.target.write(ids[1]!, { ...doc, frontmatter: { ...doc.frontmatter, from_bundle_id: "other-bundle" } });
    }, /does not describe the same import/],
    ["another record lists different records", async (fx, ids) => {
      const { doc } = await fx.target.read(ids[1]!);
      const parts = doc.frontmatter.parts as { index: number; of: number; records: string[] };
      await fx.target.write(ids[1]!, { ...doc, frontmatter: { ...doc.frontmatter, parts: { index: 2, of: 2, records: parts.records.slice(0, 2) } } });
    }, /does not describe the same import/],
    ["two records journal the same document", async (fx, ids) => {
      const { doc } = await fx.target.read(ids[1]!);
      const borrowed = (await rowsOf(fx, ids[0]!))[0]!;
      await fx.target.write(ids[1]!, { ...doc, frontmatter: { ...doc.frontmatter, entries: [borrowed, ...(doc.frontmatter.entries as unknown[])] } });
    }, /journaled by more than one record/],
    ["the record misplaces itself in its own list", async (fx, ids) => {
      const { doc } = await fx.target.read(ids[0]!);
      await fx.target.write(ids[0]!, { ...doc, frontmatter: { ...doc.frontmatter, parts: { index: 2, of: ids.length, records: ids } } });
    }, /parts\.index and parts\.of must place this record/],
    ["the list names a record that is not one of this import's", async (fx, ids) => {
      const { doc } = await fx.target.read(ids[0]!);
      await fx.target.write(ids[0]!, { ...doc, frontmatter: { ...doc.frontmatter, parts: { index: 1, of: ids.length, records: [ids[0]!, "conventions/row", ...ids.slice(2)] } } });
    }, /which is not record 2 of/],
  ];
  for (const [name, tamper, expected] of cases) {
    const fx = await bulkFixture(ROWS, new CrashingBackend(rowId(ROWS - 10)));
    const plan = await planDocumentTransfer(bulkRequest(fx));
    const ids = recordsOf(plan);
    await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!).catch(() => undefined);
    await tamper(fx, ids);
    const before = await versionsOf(fx.target);
    const { target, from, options } = resumer(fx);
    await assert.rejects(resumeDocumentTransfer(target, ids[0]!, from, options), (error: unknown) => {
      assert.ok(error instanceof TransferResumeConflict, `${name}: ${String(error)}`);
      assert.match(error.message, expected, name);
      return true;
    });
    assert.deepEqual(await versionsOf(fx.target), before, `${name}: a refused resume writes nothing`);
  }
});

test("a record that cannot journal even one document is a conflict in the plan, and nothing is written", async () => {
  const fx = await fixture();
  // One journal row names its document four times across the states a record passes through.
  await put(fx.source, `rows/${"x".repeat(60_000)}`, { type: "Row", title: "Row" }, "Body.\n");
  const request = fx.request({ select: { types: ["Row"] }, prefix: undefined });
  const before = await versionsOf(fx.target);
  const plan = await planDocumentTransfer(request);
  assert.equal(plan.ready, false);
  assert.equal(plan.plan_token, undefined);
  assert.ok(plan.conflicts.some((c) => c.code === "record_too_large"), JSON.stringify(plan.conflicts.map((c) => c.code)));
  await assert.rejects(() => applyDocumentTransfer(request, "document-transfer/v1:sha256:" + "0".repeat(64)), TransferConflictError);
  assert.deepEqual(await versionsOf(fx.target), before);
});

// ── an import over several records: failures outside the document loop ─────

/** A target that fails the n-th write of one id, once. */
class NthWriteBackend extends NoDeleteBackend {
  readonly crashOn: ConceptId;
  readonly nth: number;
  private seen = 0;
  crashed = false;
  constructor(crashOn: ConceptId, nth: number) { super(); this.crashOn = crashOn; this.nth = nth; }
  override async write(id: ConceptId, doc: OkfDocument, options?: WriteOptions): Promise<Version> {
    if (id === this.crashOn && !this.crashed && ++this.seen === this.nth) {
      this.crashed = true;
      throw Object.assign(new Error("EIO: simulated crash"), { code: "EIO" });
    }
    return super.write(id, doc, options);
  }
}

/** The record ids an import of the bulk fixture plans, found on a throwaway copy. */
async function bulkRecordIds(): Promise<ConceptId[]> {
  const ids = recordsOf(await planDocumentTransfer(bulkRequest(await bulkFixture(ROWS))));
  assert.ok(ids.length > 2, "the fixture needs at least three records");
  return ids;
}

test("a record of another plan at one of the ids is never adopted", async () => {
  const ids = await bulkRecordIds();
  const fx = await bulkFixture(ROWS, new CrashingBackend(ids[2]!));
  const plan = await planDocumentTransfer(bulkRequest(fx));
  await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!).catch(() => undefined);
  const { doc } = await fx.target.read(ids[1]!);
  await fx.target.write(ids[1]!, { ...doc, frontmatter: { ...doc.frontmatter, plan_token: "document-transfer/v1:sha256:" + "f".repeat(64) } });
  const before = await versionsOf(fx.target);
  await assert.rejects(applyDocumentTransfer(bulkRequest(fx), plan.plan_token!), /exists and is not a record of this plan/);
  assert.deepEqual(await versionsOf(fx.target), before);
});

test("a crash while closing one record leaves it applying with its documents, and resume closes it", async () => {
  const ids = await bulkRecordIds();
  // A record is written once when created and once when closed.
  const fx = await bulkFixture(ROWS, new NthWriteBackend(ids[1]!, 2));
  const plan = await planDocumentTransfer(bulkRequest(fx));
  const error = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TransferInterrupted, String(error));
  assert.equal(error.recordId, ids[1]);
  assert.equal(error.recordsWritten, undefined);
  const laterDocs = plan.records!.slice(2).reduce((n, r) => n + (r.frontmatter.entries as unknown[]).length, 0);
  assert.equal(error.pending.length, laterDocs, "only the later records' documents are still owed");
  assert.deepEqual(await Promise.all(ids.slice(0, 3).map(async (id) => (await fx.target.read(id)).doc.frontmatter.promotion_state)), ["applied", "applying", "applying"]);
  const { target, from, options } = resumer(fx);
  const resumed = await resumeDocumentTransfer(target, ids.at(-1)!, from, options);
  assert.deepEqual(resumed.records!.map((r) => r.state), ids.map(() => "applied"));
  assert.equal(resumed.written.length, ROWS);
  for (const row of await rowsOf(fx, ids[1]!)) assert.ok(row.target_version, `${row.target} has its version after the resume`);
});

test("re-applying a finished import reads its records from disk, whatever a fresh plan would split", async () => {
  const fx = await bulkFixture(ROWS);
  const plan = await planDocumentTransfer(bulkRequest(fx));
  const result = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!);
  // The source moves on: more left behind, and enough new rows to change how a plan would split.
  await put(fx.source, "extras/one", { type: "Extra", title: "Extra" }, "Later.\n");
  for (let i = ROWS; i < ROWS + 400; i++) await put(fx.source, rowId(i), { type: "Row", title: `Row ${i}` }, "Later.\n");
  const explicit = { ...bulkRequest(fx), recordId: plan.record.id };
  const before = await versionsOf(fx.target);
  const again = await applyDocumentTransfer(explicit, plan.plan_token!);
  assert.equal(again.changed, false);
  assert.deepEqual(again.records, result.records);
  assert.equal(again.written.length, ROWS);
  assert.deepEqual(await versionsOf(fx.target), before);
});

test("a refresh waits for every record of the import, names its own part, and checks the others", async () => {
  const ids = await bulkRecordIds();
  const last = ids.at(-1)!;
  const refreshOf = (fx: Fixture, recordId: ConceptId): RefreshRequest => ({ target: { root: "/t", backend: fx.target }, recordId, from: { alias: "wave", binding: fx.binding }, actor: "process:importer" });

  // While a later record is still applying, an applied one is not refreshed.
  const stopped = await bulkFixture(ROWS, new CrashingBackend(rowId(ROWS - 10)));
  await applyDocumentTransfer(bulkRequest(stopped), (await planDocumentTransfer(bulkRequest(stopped))).plan_token!).catch(() => undefined);
  const waiting = await planDocumentRefresh(refreshOf(stopped, ids[0]!));
  assert.equal(waiting.ready, false);
  assert.deepEqual(waiting.conflicts.map((c) => [c.code, c.target]), [["record_state", last]]);

  // A record that is not the first refreshes its own copies and keeps naming itself as their origin.
  const fx = await bulkFixture(ROWS);
  await applyDocumentTransfer(bulkRequest(fx), (await planDocumentTransfer(bulkRequest(fx))).plan_token!);
  const mine = (await rowsOf(fx, last))[0]!.source;
  await put(fx.source, mine, { type: "Row", title: "Changed" }, "Back to [row](row-00000.md).\n");
  const refreshPlan = await planDocumentRefresh(refreshOf(fx, last));
  assert.equal(refreshPlan.ready, true, JSON.stringify(refreshPlan.conflicts));
  assert.equal(refreshPlan.counts.update, 1);
  await applyDocumentRefresh(refreshOf(fx, last), refreshPlan.plan_token!);
  const copy = (await fx.target.read(mine)).doc;
  assert.equal(copy.body, "Back to [row](row-00000.md).\n", "a link into the first record's copies is local");
  assert.equal((copy.frontmatter.sources as Array<{ id: string }>).at(-1)!.id, last);

  // The other records are read back and checked before a refresh trusts them.
  const { doc } = await fx.target.read(ids[0]!);
  await fx.target.write(ids[0]!, { ...doc, frontmatter: { ...doc.frontmatter, from_bundle_id: "other-bundle" } });
  await assert.rejects(planDocumentRefresh(refreshOf(fx, last)), /does not describe the same import/);
});

test("re-applying an import whose record is mid-refresh still says to resume it", async () => {
  const fx = await fixture();
  const plan = await planDocumentTransfer(fx.request());
  await applyDocumentTransfer(fx.request(), plan.plan_token!);
  const { doc } = await fx.target.read(plan.record.id);
  await fx.target.write(plan.record.id, { ...doc, frontmatter: { ...doc.frontmatter, promotion_state: "refreshing", refresh: { plan_token: "document-transfer/v1:refresh:sha256:" + "0".repeat(64), entries: [] } } });
  await assert.rejects(applyDocumentTransfer(fx.request(), plan.plan_token!), /is still refreshing; resume it to finish/);
});

test("a crash while the records are being written names them, and nothing finishes the import until they are gone", async () => {
  const ids = await bulkRecordIds();
  const fx = await bulkFixture(ROWS, new CrashingBackend(ids[1]!));
  const plan = await planDocumentTransfer(bulkRequest(fx));
  assert.deepEqual(recordsOf(plan), ids);
  const error = await applyDocumentTransfer(bulkRequest(fx), plan.plan_token!).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TransferInterrupted, String(error));
  assert.deepEqual(error.recordsWritten, [ids[0]]);
  assert.deepEqual([error.written.length, error.pending.length], [0, ROWS]);
  assert.match(error.message, new RegExp(`stopped while writing its records \\(1 of \\d+ written, no document yet\\).*Delete '${ids[0]}' and plan again\\.`));
  assert.equal(await fx.target.exists(rowId(0)), false, "no document is written before every record is");

  const before = await versionsOf(fx.target);
  await assert.rejects(applyDocumentTransfer(bulkRequest(fx), plan.plan_token!), /stopped after writing .* of \d+ records; delete that record and plan again/);
  const { target, from, options } = resumer(fx);
  await assert.rejects(resumeDocumentTransfer(target, ids[0]!, from, options), (failure: unknown) => {
    assert.ok(failure instanceof TransferResumeConflict, String(failure));
    assert.equal(failure.missingRecord, ids[1]);
    assert.match(failure.message, /delete the records it did write and plan again/);
    return true;
  });
  assert.deepEqual(await versionsOf(fx.target), before, "neither refusal writes anything");

  // With the record gone, the import plans and applies as if the stop had not happened.
  // The person removes it; the import itself never deletes.
  await MemoryBackend.prototype.delete.call(fx.target, ids[0]!);
  const replan = await planDocumentTransfer(bulkRequest(fx));
  assert.equal(replan.ready, true, JSON.stringify(replan.conflicts));
  const result = await applyDocumentTransfer(bulkRequest(fx), replan.plan_token!);
  assert.deepEqual(result.records!.map((r) => [r.id, r.state]), ids.map((id) => [id, "applied"]));
  assert.equal(result.written.length, ROWS);
});
