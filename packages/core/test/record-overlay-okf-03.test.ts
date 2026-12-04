/**
 * The overlay writes OKF 0.3 bundles, the edition `init` creates, by the rules other 0.3 writes
 * follow: every write goes through `mutateDocument`, field actions write lists and the grouped
 * `sources` upsert, and a bare `sources` mapping (0.3 only) is one entry. An edition the overlay
 * does not write is refused with a typed reason before any write.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { readBundleOkfVersion } from "../src/bundle-ops.js";
import {
  applyRecordOverlay,
  buildSourceIndex,
  OverlayRefusal,
  planRecordOverlay,
  readOverlayPolicy,
  SourceIndex,
  type ApplyContext,
  type OverlayPolicy,
  type RecordChange,
} from "../src/record-overlay/index.js";
import type { Frontmatter } from "../src/types.js";
import { ACTOR, change, DIGEST, FEED, overlayWorld, PROVIDER, UID, type World } from "./record-overlay-helpers.js";

const WORK_ITEM = {
  type: "Convention", title: "Work Item", governs: "Work Item", path: "work-items/",
  fields: {
    required: ["title"],
    optional: ["state_category", "close_reason", "labels", "notes"],
    values: { state_category: ["todo", "done", "canceled"], close_reason: ["completed", "not_planned"] },
    types: { labels: "string-list" },
  },
};
const ITEM = "work-items/widgets-42";
const ID = UID("042");
const AT = "2026-10-17T14:00:00Z";

async function itemWorld(edition: "0.2" | "0.3"): Promise<{ w: World; policy: OverlayPolicy }> {
  const w = await overlayWorld({ edition, conventions: { "conventions/work-item": WORK_ITEM } });
  const kind = w.content.registry.kinds.get("Work Item")!;
  const policy = readOverlayPolicy({ id: FEED, frontmatter: { url: PROVIDER, target_kind: "Work Item", owned_fields: ["title", "state_category", "close_reason", "labels"] } as unknown as Frontmatter }, { targetKind: kind });
  return { w, policy };
}
const ctxOf = (w: World, policy: OverlayPolicy): ApplyContext => ({ content: w.content, ops: w.ops, policy, actor: ACTOR });
const relabel = (): RecordChange => ({
  external_id: ID, change_kind: "changed", changed_fields: ["close_reason", "labels", "state_category"], content_digest: DIGEST("4"),
  before: { title: "Crash on save", state_category: "done", close_reason: "completed", labels: ["bug"] },
  after: { title: "Crash on save", state_category: "todo", labels: ["bug", "regression"] },
});

test("OKF 0.3: a reopen with a relabel and a provider property lands in one write, with the 0.3 generation clock", async () => {
  const { w, policy } = await itemWorld("0.3");
  assert.equal(await readBundleOkfVersion(w.content.bundle), "0.3");
  await w.put(ITEM, { type: "Work Item", title: "Crash on save", state_category: "done", close_reason: "completed", labels: ["bug"], notes: "kept", sources: [{ resource: PROVIDER, id: ID, project: "old" }] }, "Person notes.\n");
  w.contentBackend.writes = [];
  const plan = await planRecordOverlay({ content: w.content, ops: w.ops, policy, changes: [relabel()], observedAt: AT, sameBundle: true, hooks: { sourceProperties: () => ({ project: "new" }) } });
  assert.deepEqual((plan.steps[0] as { sources?: unknown }).sources, { project: "new" });
  const r = await applyRecordOverlay(plan, ctxOf(w, policy));
  assert.equal(r.results[0]!.outcome, "applied", JSON.stringify(r.results[0]));
  const { doc } = await w.read(ITEM);
  assert.deepEqual(w.contentBackend.writes, [ITEM], "one write");
  assert.equal(Object.hasOwn(doc.frontmatter, "close_reason"), false);
  assert.deepEqual([doc.frontmatter.state_category, doc.frontmatter.labels, doc.frontmatter.sources, (doc.frontmatter as Record<string, unknown>).notes, doc.body],
    ["todo", ["bug", "regression"], [{ resource: PROVIDER, id: ID, project: "new" }], "kept", "Person notes.\n"]);
  assert.equal((doc.frontmatter.generated as { by: string }).by, ACTOR);
});

test("a bare sources mapping is an identity on OKF 0.3 only", () => {
  const head = { id: ITEM, version: "v1", frontmatter: { type: "Work Item", title: "t", sources: { resource: PROVIDER, id: ID } } as unknown as Frontmatter };
  assert.equal(SourceIndex.fromHeads([head], "0.2").size, 0, "0.2 sources are a list only");
  assert.equal(SourceIndex.fromHeads([head]).size, 0, "an unstated edition is not 0.3");
  assert.deepEqual(SourceIndex.fromHeads([head], "0.3").lookup(PROVIDER, ID).map((h) => h.id), [ITEM]);
});

test("OKF 0.3: a bare sources mapping is one entry for the index, the guard and the upsert", async () => {
  {
    const { w, policy } = await itemWorld("0.3");
    await w.put(ITEM, { type: "Work Item", title: "Crash on save", state_category: "done", close_reason: "completed", labels: ["bug"], sources: { resource: PROVIDER, id: ID, project: "old" } });
    const index = await buildSourceIndex(w.content.bundle, { type: "Work Item" });
    assert.deepEqual(index.lookup(PROVIDER, ID).map((h) => h.id), [ITEM]);
    const plan = await planRecordOverlay({ content: w.content, ops: w.ops, policy, changes: [relabel()], observedAt: AT, sameBundle: true, overlays: index, hooks: { sourceProperties: () => ({ project: "new" }) } });
    assert.deepEqual(plan.steps.map((s) => s.op), ["apply-owned-fields"]);
    const r = await applyRecordOverlay(plan, { ...ctxOf(w, policy), overlays: index });
    assert.equal(r.results[0]!.outcome, "applied", JSON.stringify(r.results[0]));
    const { doc } = await w.read(ITEM);
    assert.deepEqual([doc.frontmatter.state_category, doc.frontmatter.labels, doc.frontmatter.sources], ["todo", ["bug", "regression"], { resource: PROVIDER, id: ID, project: "new" }],
      "the upsert keeps the bare shape");
    // A scalar-only step takes the patch path and needs the identity on the fresh read.
    const scalar = await planRecordOverlay({ content: w.content, ops: w.ops, policy, observedAt: AT, sameBundle: true, overlays: await buildSourceIndex(w.content.bundle, { type: "Work Item" }),
      changes: [{ external_id: ID, change_kind: "changed", changed_fields: ["title"], content_digest: DIGEST("5"), before: { title: "Crash on save" }, after: { title: "Crash on open" } }] });
    const again = await applyRecordOverlay(scalar, ctxOf(w, policy));
    assert.equal(again.results[0]!.outcome, "applied", JSON.stringify(again.results[0]));
    assert.equal((await w.read(ITEM)).doc.frontmatter.title, "Crash on open");
  }
});

test("OKF 0.3: a new unlinked record raises a todo Signal whose feed link resolves", async () => {
  const w = await overlayWorld({ edition: "0.3" });
  const c = change(UID("006"), "new", null, { title: "Pumpkin Carving", start: "2026-10-25T14:00:00-04:00" }, DIGEST("1"));
  const p = await planRecordOverlay({ content: w.content, ops: w.ops, policy: w.policy, changes: [c], observedAt: AT, sameBundle: true });
  assert.deepEqual(p.steps.map((s) => s.op), ["create-signal"]);
  const r = await applyRecordOverlay(p, { content: w.content, ops: w.ops, policy: w.policy, actor: ACTOR });
  assert.equal(r.results[0]!.outcome, "applied", JSON.stringify(r.results[0]));
  const id = (p.steps[0] as { target: string }).target;
  const { doc } = await w.read(id, "ops");
  assert.equal(doc.frontmatter.superbee_progress_status, "todo");
  assert.equal((doc.frontmatter.generated as { by: string }).by, ACTOR);
  assert.match(doc.body, /\[from feed\]\(\.\.\/source-feeds\/synthetic-library\.md\)/);
});

test("an edition the overlay does not write is refused before any write, with a typed reason naming it", async () => {
  const { w, policy } = await itemWorld("0.3");
  const version = await w.put(ITEM, { type: "Work Item", title: "Crash on save", sources: [{ resource: PROVIDER, id: ID }] });
  await w.contentBackend.writeReserved("", "index.md", "---\nokf_version: '0.4'\n---\n# Later edition\n");
  const before = await w.snapshot();
  const plan = { feed: FEED, provider: PROVIDER, observed_at: AT, refusals: [], steps: [{ op: "apply-owned-fields", target: ITEM, expected_version: version, external_id: ID, change_kind: "changed", fields: { title: { from: "Crash on save", to: "Crash on open" } } }] } as never;
  await assert.rejects(applyRecordOverlay(plan, ctxOf(w, policy)), (e: unknown) => e instanceof OverlayRefusal && e.code === "INVALID_INPUT"
    && e.details.reason === "okf-edition-unsupported" && e.details.edition === "0.4" && /OKF 0\.1, 0\.2 and 0\.3 bundles, not 0\.4/.test(e.message));
  assert.deepEqual(await w.snapshot(), before);
});

test("superseded_by, OKF 0.3's lifecycle successor, is never feed-owned: refused by the policy reader and by the apply", async () => {
  const w = await overlayWorld({ edition: "0.3", conventions: { "conventions/work-item": { ...WORK_ITEM, fields: { ...WORK_ITEM.fields, optional: [...WORK_ITEM.fields.optional, "superseded_by"] } } } });
  const kind = w.content.registry.kinds.get("Work Item")!;
  assert.throws(() => readOverlayPolicy({ id: FEED, frontmatter: { url: PROVIDER, target_kind: "Work Item", owned_fields: ["title", "superseded_by"] } as unknown as Frontmatter }, { targetKind: kind }),
    (e: unknown) => e instanceof OverlayRefusal && e.code === "POLICY_INVALID" && JSON.stringify(e.details.fields) === JSON.stringify(["superseded_by"]));
  const version = await w.put(ITEM, { type: "Work Item", title: "Crash on save", sources: [{ resource: PROVIDER, id: ID }] });
  const before = await w.snapshot();
  const policy = { feed: FEED, provider: PROVIDER, target_kind: "Work Item", owned_fields: ["title", "superseded_by"], auto_apply: ["changed"], needs_review: [] } as unknown as OverlayPolicy;
  const plan = { feed: FEED, provider: PROVIDER, observed_at: AT, refusals: [], steps: [{ op: "apply-owned-fields", target: ITEM, expected_version: version, external_id: ID, change_kind: "changed", fields: { superseded_by: { to: "work-items/other" } } }] } as never;
  await assert.rejects(applyRecordOverlay(plan, ctxOf(w, policy)), (e: unknown) => e instanceof OverlayRefusal && e.code === "POLICY_INVALID");
  assert.deepEqual(await w.snapshot(), before);
});

test("OKF 0.3: the overlay accepts a 0.3 actor such as team:<id>, and 0.2 still refuses it, before any write", async () => {
  for (const edition of ["0.3", "0.2"] as const) {
    const { w, policy } = await itemWorld(edition);
    await w.put(ITEM, { type: "Work Item", title: "Crash on save", state_category: "done", close_reason: "completed", labels: ["bug"], sources: [{ resource: PROVIDER, id: ID }] });
    w.contentBackend.writes = [];
    const plan = await planRecordOverlay({ content: w.content, ops: w.ops, policy, changes: [relabel()], observedAt: AT, sameBundle: true });
    const run = applyRecordOverlay(plan, { ...ctxOf(w, policy), actor: "team:platform" });
    if (edition === "0.3") {
      assert.equal((await run).results[0]!.outcome, "applied");
    } else {
      await assert.rejects(run, (error: unknown) => error instanceof OverlayRefusal && /human:<id>, process:<id>, or <producer>\/<version>/.test(error.message));
      assert.deepEqual(w.contentBackend.writes, []);
    }
  }
});
