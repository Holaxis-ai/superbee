/**
 * Which OKF editions each feature supports, through each feature's own entry point: every
 * edition (0.1, 0.2, 0.3), an undeclared one (a root without `okf_version`, which means 0.1) and
 * an unknown one ('0.4'). Each row asserts the feature works or the exact refusal it gives, so a
 * change to any feature's list of editions, or to a refusal's wording, fails here. Features whose
 * fixtures live elsewhere have their rows beside those fixtures, named "edition support: …".
 */
import test from "node:test";
import assert from "node:assert/strict";

import { applyDocumentTransfer, planDocumentTransfer } from "../src/document-transfer.js";
import { mutateDocument, type DocumentMutationInput } from "../src/document-mutation.js";
import { validatePreparedBodyDelivery } from "../src/governed-body-write.js";
import { buildKindRegistry, progressStatusStorageField } from "../src/kinds.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { assertExpiryFields, EditionUnsupportedFieldError, OKF_EDITION_SUPPORT, supportedEditionsText } from "../src/okf-authoring.js";
import { InvalidInputError } from "../src/errors.js";
import { bundleTrustTierCounts } from "../src/verification.js";
import { versionOfBytes } from "../src/versioning.js";
import type { Frontmatter } from "../src/types.js";

const EDITIONS = {
  "0.1": "---\nokf_version: '0.1'\n---\n# Root\n",
  "0.2": "---\nokf_version: '0.2'\n---\n# Root\n",
  "0.3": "---\nokf_version: '0.3'\n---\n# Root\n",
  undeclared: "---\ntitle: Root\n---\n# Root\n",
  unknown: "---\nokf_version: '0.4'\n---\n# Root\n",
} as const;
type Edition = keyof typeof EDITIONS;
const NAMES = Object.keys(EDITIONS) as Edition[];
const UNKNOWN_WRITE = "This bundle declares OKF edition '0.4', which this version of Superbee does not know. It can still read the bundle but will not write to it; it writes OKF 0.1, 0.2 and 0.3.";

/** Run `body` synchronously, answering "ok" or the message it refused with. */
function outcomeSync(body: () => unknown): string {
  try { body(); return "ok"; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

/** Run `body`, answering "ok" or the message it refused with. */
async function outcome(body: () => unknown): Promise<string> {
  try { await body(); return "ok"; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

async function bundleAt(edition: Edition) {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", EDITIONS[edition]);
  await backend.write("notes/a", { id: "notes/a", frontmatter: { type: "Note", title: "A" } as Frontmatter, body: "Body.\n" });
  return { root: "/edition-support", backend };
}

async function patch(edition: Edition, input: DocumentMutationInput): Promise<string> {
  const bundle = await bundleAt(edition);
  return outcome(() => mutateDocument({ bundle, id: "notes/a", registry: buildKindRegistry([], []), mode: "patch", strict: false, input,
    actor: "human:alice", now: () => "2026-10-01T00:00:00.000Z" }));
}

test("edition support: writing a document", async () => {
  const expected: Record<Edition, string> = { "0.1": "ok", "0.2": "ok", "0.3": "ok", undeclared: "ok", unknown: UNKNOWN_WRITE };
  for (const edition of NAMES) {
    const bundle = await bundleAt(edition);
    const got = await outcome(() => mutateDocument({ bundle, id: "notes/b", registry: buildKindRegistry([], []), mode: "create-only", strict: false,
      buildCandidate: () => ({ frontmatter: { type: "Note", title: "B" }, body: "" }), actor: "human:alice" }));
    assert.equal(got, expected[edition], edition);
  }
});

test("edition support: verification events", async () => {
  const refused = "Verification events require OKF v0.2 or v0.3.";
  const expected: Record<Edition, string> = { "0.1": refused, "0.2": "ok", "0.3": "ok", undeclared: refused, unknown: UNKNOWN_WRITE };
  for (const edition of NAMES) {
    assert.equal(await patch(edition, { kind: "verify", event: { by: "human:alice", at: "2026-10-01T00:00:00Z" } }), expected[edition], edition);
  }
});

test("edition support: the trust summary", () => {
  const docs = [{ frontmatter: { type: "Note", verified: [{ by: "human:alice", at: "2026-10-01T00:00:00Z" }] } }];
  const values: Record<Edition, string | undefined> = { "0.1": "0.1", "0.2": "0.2", "0.3": "0.3", undeclared: undefined, unknown: "0.4" };
  const expected: Record<Edition, boolean> = { "0.1": false, "0.2": true, "0.3": true, undeclared: false, unknown: false };
  for (const edition of NAMES) assert.equal(bundleTrustTierCounts(values[edition], docs) !== null, expected[edition], edition);
});

test("edition support: the expiry fields stale_after and usage_window", async () => {
  for (const field of ["stale_after", "usage_window"]) {
    const refused = `'${field}' requires OKF v0.2 or v0.3.`;
    const value = field === "stale_after" ? "2030-01-01T00:00:00Z" : { start: "2030-01-01T00:00:00Z" };
    const expected: Record<Edition, string> = { "0.1": refused, "0.2": "ok", "0.3": "ok", undeclared: refused, unknown: UNKNOWN_WRITE };
    for (const edition of NAMES) {
      assert.equal(await patch(edition, { kind: "field-action", action: { action: "set", field, value } }), expected[edition], `${field} ${edition}`);
    }
  }
  // An unsupported set names what the action accepts: the expiry fields only where they are supported.
  const unsupported = (edition: Edition) => patch(edition, { kind: "field-action", action: { action: "set", field: "nonsense", value: "x" } });
  assert.equal(await unsupported("0.1"), "Unsupported set field 'nonsense'; supported fields: description, resource, title, type.");
  for (const edition of ["0.2", "0.3"] as const) {
    assert.equal(await unsupported(edition), "Unsupported set field 'nonsense'; supported fields: description, resource, stale_after, status, title, type, usage_window.", edition);
  }
});

test("edition support: field actions answer the expiry rule as the write operations do", async () => {
  const run = async (action: DocumentMutationInput) => {
    const bundle = await bundleAt("0.1");
    await bundle.backend.write("notes/a", { id: "notes/a", frontmatter: { type: "Note", title: "A", stale_after: "kept" } as Frontmatter, body: "" });
    const got = await outcome(() => mutateDocument({ bundle, id: "notes/a", registry: buildKindRegistry([], []), mode: "patch", strict: false, input: action, actor: "human:alice" }));
    return [got, (await bundle.backend.read("notes/a")).doc.frontmatter.stale_after];
  };
  assert.deepEqual(await run({ kind: "field-action", action: { action: "set", field: "stale_after", value: "kept" } }), ["ok", "kept"]);
  assert.deepEqual(await run({ kind: "field-action", action: { action: "set", field: "stale_after", value: "other" } }), ["'stale_after' requires OKF v0.2 or v0.3.", "kept"]);
  assert.deepEqual(await run({ kind: "field-action", action: { action: "unset", field: "stale_after" } }), ["ok", undefined]);
});

test("edition support: the expiry rule the document write operations and field actions run", () => {
  const refuses = (edition: string, candidate: Record<string, unknown>, stored?: Record<string, unknown>) => outcomeSync(() => assertExpiryFields(edition, candidate, stored));
  for (const field of ["stale_after", "usage_window"]) {
    const refused = `'${field}' requires OKF v0.2 or v0.3.`;
    const expected: Record<string, string> = { "0.1": refused, "0.2": "ok", "0.3": "ok", "0.4": "ok" };
    for (const [edition, want] of Object.entries(expected)) assert.equal(refuses(edition, { type: "Note", [field]: "x" }), want, `${field} ${edition}`);
    // A value the document already stores is kept unchanged; changing it is refused; removing it is not.
    assert.equal(refuses("0.1", { type: "Note", title: "B", [field]: "x" }, { type: "Note", [field]: "x" }), "ok");
    assert.equal(refuses("0.1", { type: "Note", [field]: "y" }, { type: "Note", [field]: "x" }), refused);
    assert.equal(refuses("0.1", { type: "Note" }, { type: "Note", [field]: "x" }), "ok");
  }
  assert.throws(() => assertExpiryFields("0.1", { usage_window: {} }), (error: unknown) =>
    error instanceof EditionUnsupportedFieldError && error instanceof InvalidInputError && error.field === "usage_window" && error.edition === "0.1");
});

test("edition support: sources field actions", async () => {
  const refused = "sources actions require OKF v0.2 or v0.3.";
  const expected: Record<Edition, string> = { "0.1": refused, "0.2": "ok", "0.3": "ok", undeclared: refused, unknown: UNKNOWN_WRITE };
  for (const edition of NAMES) {
    assert.equal(await patch(edition, { kind: "field-action", action: { action: "add", field: "sources", value: { resource: "https://example.org/a", id: "a-1" } } }), expected[edition], edition);
  }
});

test("edition support: importing documents into a target bundle", async () => {
  const expected: Record<Edition, string> = { "0.1": "ok", "0.2": "ok", "0.3": "ok", undeclared: "ok",
    unknown: "Unsupported OKF version '0.4' in the target bundle. This build can write 0.1, 0.2 and 0.3 bundles." };
  for (const edition of NAMES) {
    const source = new MemoryBackend(), target = new MemoryBackend();
    await source.writeReserved("", "index.md", EDITIONS["0.2"]);
    await target.writeReserved("", "index.md", EDITIONS[edition]);
    await source.write("docs/bundle", { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Wave", bundle_id: "wave-bundle" } as Frontmatter, body: "" });
    await source.write("themes/a", { id: "themes/a", frontmatter: { type: "Theme", title: "A" } as Frontmatter, body: "A.\n" });
    await target.write("docs/bundle", { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Board", bundle_id: "board-bundle" } as Frontmatter, body: "" });
    await target.write("docs/dependencies", { id: "docs/dependencies", frontmatter: { type: "Bundle Dependencies", dependencies: { wave: { bundle_id: "wave-bundle" } } } as Frontmatter, body: "" });
    const request = { target: { root: "/target", backend: target }, from: { alias: "wave", binding: { backend: source, label: "../wave", identity: "wave-bundle" } },
      select: { types: ["Theme"] }, prefix: "imp", allowUngoverned: true, actor: "process:importer", now: () => "2026-10-22T12:00:00.000Z" };
    const got = await outcome(async () => {
      const plan = await planDocumentTransfer(request as never);
      assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
      await applyDocumentTransfer(request as never, plan.plan_token!);
    });
    assert.equal(got, expected[edition], edition);
  }
});

test("edition support: governed body delivery", () => {
  const content = "---\ntype: Note\n---\nBody.\n";
  const envelope = (okfVersion: unknown) => ({ schema: 1, scope: "scope", requestId: "4a2f9c1e-8b3d-4e6f-9a1b-2c3d4e5f6a7b", target: "notes/a", okfVersion,
    operation: { kind: "document.body.update", body: "Body.\n" }, expectedVersion: versionOfBytes("before"), local: versionOfBytes(content), content, createdAt: "2026-10-01T00:00:00Z" });
  const refused = "Invalid body delivery: unsupported schema or edition";
  const values: Record<Edition, unknown> = { "0.1": "0.1", "0.2": "0.2", "0.3": "0.3", undeclared: undefined, unknown: "0.4" };
  const expected: Record<Edition, string> = { "0.1": "ok", "0.2": "ok", "0.3": refused, undeclared: refused, unknown: refused };
  for (const edition of NAMES) {
    let got = "ok";
    try { validatePreparedBodyDelivery(envelope(values[edition])); } catch (error) { got = (error as Error).message; }
    assert.equal(got, expected[edition], edition);
  }
});

test("a padded root value is an unknown edition everywhere, as for writes", async () => {
  // The root reader returns a padded value as written; writes refuse it as an unknown edition.
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: ' 0.2 '\n---\n# Root\n");
  const got = await outcome(() => mutateDocument({ bundle: { root: "/padded", backend }, id: "notes/b", registry: buildKindRegistry([], []), mode: "create-only", strict: false,
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "B" }, body: "" }) }));
  assert.equal(got, "This bundle declares OKF edition ' 0.2 ', which this version of Superbee does not know. It can still read the bundle but will not write to it; it writes OKF 0.1, 0.2 and 0.3.");
  // So the workflow-progress field has no storage coordinate, as for '0.4'; a blank value declares nothing.
  assert.deepEqual([" 0.2 ", "0.2 ", "0.4", "0.2", "0.3", "0.1", "  ", "", undefined].map(progressStatusStorageField),
    [undefined, undefined, undefined, "superbee_progress_status", "superbee_progress_status", "status", "status", "status", "status"]);
});

test("every feature names at least one edition, and the wording reads for one, two or three", () => {
  for (const [feature, editions] of Object.entries(OKF_EDITION_SUPPORT)) assert.ok(editions.length > 0, feature);
  assert.equal(supportedEditionsText("source-target", "or", "v"), "v0.2 or v0.3");
  assert.equal(supportedEditionsText("verification", "or", "v"), "v0.2 or v0.3");
  assert.equal(supportedEditionsText("write", "and"), "0.1, 0.2 and 0.3");
});
