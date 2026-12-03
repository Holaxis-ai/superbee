// The whole document transfer suite on OKF 0.3, the edition `init` creates: source and target both 0.3.
process.env.SUPERBEE_TRANSFER_TEST_EDITION = "0.3";
await import("./document-transfer.test.js");

// ── Mixed editions ──────────────────────────────────────────────────────────
// One rule: the copy carries the source's frontmatter as written and is checked and written by the
// TARGET edition's own mutation rules. A value the target edition cannot hold is a conflict that
// names the target's refusal, and nothing is written. The only reshaping is `sources`: a bare 0.3
// mapping means a list of one, so the copy carries that list with the provenance entry appended.
const { default: test } = await import("node:test");
const { default: assert } = await import("node:assert/strict");
const { applyDocumentTransfer, planDocumentTransfer } = await import("../src/document-transfer.js");
const { MemoryBackend } = await import("../src/memory-backend.js");
const { readDocVersioned } = await import("../src/bundle-ops.js");
type Frontmatter = import("../src/types.js").Frontmatter;

async function mixed(sourceEdition: string, targetEdition: string, frontmatter: Record<string, unknown>) {
  const source = new MemoryBackend(), target = new MemoryBackend();
  await source.writeReserved("", "index.md", `---\nokf_version: '${sourceEdition}'\n---\n# Source\n`);
  await target.writeReserved("", "index.md", `---\nokf_version: '${targetEdition}'\n---\n# Target\n`);
  const put = (backend: InstanceType<typeof MemoryBackend>, id: string, fm: Record<string, unknown>, body = "") => backend.write(id, { id, frontmatter: fm as Frontmatter, body });
  await put(source, "docs/bundle", { type: "Bundle Name", title: "Wave", bundle_id: "wave-bundle" });
  await put(source, "themes/a", { type: "Theme", title: "A", ...frontmatter }, "See [b](b.md).\n");
  await put(source, "themes/b", { type: "Theme", title: "B" }, "Back.\n");
  await put(target, "docs/bundle", { type: "Bundle Name", title: "Board", bundle_id: "board-bundle" });
  await put(target, "docs/dependencies", { type: "Bundle Dependencies", dependencies: { wave: { bundle_id: "wave-bundle" } } });
  const request = {
    target: { root: "/target", backend: target },
    from: { alias: "wave", binding: { backend: source, label: "../wave", identity: "wave-bundle" } },
    select: { types: ["Theme"] },
    prefix: "imp",
    allowUngoverned: true,
    actor: "process:importer",
    now: () => "2026-10-22T12:00:00.000Z",
  };
  const plan = await planDocumentTransfer(request as never);
  const copy = async () => (await readDocVersioned({ root: "/target", backend: target }, "imp/themes/a")).doc;
  const apply = async () => { await applyDocumentTransfer(request as never, plan.plan_token!); return copy(); };
  return { plan, apply, target };
}

const GENERATED = { by: "human:author", at: "2026-10-01T09:30:00Z" };
const VERIFIED = [{ by: "human:reviewer", at: "2026-10-02T10:00:00Z" }];

test("0.2 to 0.3: the generation clock, verification events, sources and lifecycle fields are kept as written", async () => {
  const { plan, apply } = await mixed("0.2", "0.3", { generated: GENERATED, verified: VERIFIED, status: "draft", sources: [{ resource: "https://example.org/a", id: "a-1" }] });
  assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
  assert.equal(plan.target.okf_version, "0.3");
  const doc = await apply();
  assert.deepEqual([doc.frontmatter.generated, doc.frontmatter.verified, doc.frontmatter.status], [GENERATED, VERIFIED, "draft"]);
  const sources = doc.frontmatter.sources as Array<Record<string, unknown>>;
  assert.deepEqual(sources[0], { resource: "https://example.org/a", id: "a-1" });
  assert.equal(sources[1]!.id, plan.record.id, "the provenance entry names the Promotion record");
  assert.match(doc.body, /\[b\]\(b\.md\)/, "an in-selection link is remapped to the copy");
});

test("0.3 to 0.3 and 0.3 to 0.2: a bare sources mapping becomes a list of one with the provenance entry appended", async () => {
  for (const targetEdition of ["0.3", "0.2"]) {
    const { plan, apply } = await mixed("0.3", targetEdition, { generated: GENERATED, superseded_by: "themes/b", sources: { resource: "https://example.org/a", id: "a-1" } });
    assert.equal(plan.ready, true, `${targetEdition}: ${JSON.stringify(plan.conflicts)}`);
    const doc = await apply();
    const sources = doc.frontmatter.sources as Array<Record<string, unknown>>;
    assert.equal(sources.length, 2, targetEdition);
    assert.deepEqual(sources[0], { resource: "https://example.org/a", id: "a-1" }, targetEdition);
    assert.equal(sources[1]!.id, plan.record.id, targetEdition);
    assert.deepEqual(doc.frontmatter.generated, GENERATED, targetEdition);
  }
});

test("0.3 to 0.2: a value only 0.3 admits (a date-only generation clock) is a conflict naming the target's refusal; nothing is written", async () => {
  const { plan, target } = await mixed("0.3", "0.2", { generated: { by: "human:author", at: "2026-10-01" } });
  assert.equal(plan.ready, false);
  const conflict = plan.conflicts.find((c) => c.source === "themes/a");
  assert.equal(conflict?.code, "source_malformed", JSON.stringify(plan.conflicts));
  assert.match(String(conflict?.detail), /the target would refuse this document: OKF v0\.2 generated\.at requires a valid ISO-8601 date and time/);
  assert.equal((await target.list()).some((id) => id.startsWith("imp/")), false);
  const same = await mixed("0.3", "0.3", { generated: { by: "human:author", at: "2026-10-01" } });
  assert.equal(same.plan.ready, true, "0.3 to 0.3 keeps it");
});

test("a target edition this build does not write is refused by name", async () => {
  await assert.rejects(mixed("0.3", "0.4", {}), /Unsupported OKF version '0\.4' in the target bundle\. This build can write 0\.1, 0\.2 and 0\.3 bundles\./);
});
