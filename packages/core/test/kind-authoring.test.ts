import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { InvalidInputError } from "../src/errors.js";
import { parseBundleSkill } from "../src/bundle-skill.js";
import { VersionConflict } from "../src/versioning.js";
import { BundleEditionChanged } from "../src/edition-boundary.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { mutateDocument } from "../src/document-mutation.js";
import { builtinNames, builtinRecipeFiles, loadBuiltinRecipe } from "../src/builtin-recipes.js";
import { installRecipe } from "../src/recipe-lifecycle/index.js";
import { loadKinds } from "../src/kinds-load.js";
import { warningsAfterApply, KindAuthoringError, prepareKindDraft, prepareKindDraftMutation, prepareKindDismissal, kindInstanceCandidate, kindDeclaresAnything, draftPlanToken, conventionSlugForType, type KindAuthoringText, type KindAuthoringWriteOptions, type KindDismissalOptions } from "../src/kind-authoring.js";
import type { OkfDocument, WriteOptions, Bundle } from "../src/types.js";

// Core keeps the rules (plan, token check, guarded mutation spec, decline record); the doors compose
// them. These two helpers compose them as the doors do: `kinds.apply-draft.v1` plans again, prepares
// the mutation against the token and runs it; a decline prepares the record and creates it.
async function applyDraft(bundle: Bundle, type: string, token: string, options: KindAuthoringWriteOptions & KindAuthoringText = {}) {
  const plan = await prepareKindDraft(bundle, type, options);
  const prepared = prepareKindDraftMutation(bundle, plan, token, options);
  const result = await mutateDocument(prepared.options);
  const applied = (await loadKinds(bundle)).kinds.get(plan.type);
  return { ...result, droppedLinks: prepared.droppedLinks, warningsAfterApply: applied ? warningsAfterApply(applied, plan.instances) : plan.warnings };
}
async function decline(bundle: Bundle, type: string, options: KindDismissalOptions = {}) {
  const prepared = await prepareKindDismissal(bundle, type, options);
  if (!prepared.options) return { id: prepared.id, changed: false };
  return { id: prepared.id, changed: (await mutateDocument(prepared.options)).changed };
}

async function fixture(backend = new MemoryBackend(), edition = "0.2") {
  await backend.writeReserved("", "index.md", `---\nokf_version: '${edition}'\n---\n# Bundle\n`);
  const bundle = { root: "/unused", backend };
  await backend.write("notes/a", { id: "notes/a", frontmatter: { type: "Research", title: "A", state: "active" }, body: "# Summary\nA" });
  return { bundle, backend };
}
const refusal = (reason: string) => (error: unknown) => error instanceof KindAuthoringError && error.reason === reason;

test("builtins are opt-in, own-name only and freshly detached", async () => {
  assert.deepEqual(builtinNames(), ["context-notes", "work-tracking", "roadmap", "site", "skills"]);
  for (const name of ["unknown", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(loadBuiltinRecipe(name), null); assert.equal(builtinRecipeFiles(name), undefined);
  }
  const files = builtinRecipeFiles("work-tracking")!;
  files[0]!.bytes = "poison";
  const loaded = loadBuiltinRecipe("work-tracking"); assert.ok(loaded?.ok);
  loaded.recipe.docs[0]!.frontmatter.governs = "Poison";
  loaded.recipe.governs.length = 0;
  const fresh = loadBuiltinRecipe("work-tracking"); assert.ok(fresh?.ok);
  assert.deepEqual(fresh.recipe.governs, ["Task"]);
  assert.equal(fresh.recipe.docs[0]!.frontmatter.governs, "Task");
  const { bundle } = await fixture();
  assert.equal((await loadKinds(bundle)).kinds.size, 0, "generic bundle has no ambient recipes");
});

test("backend-independent built-in install, Kind draft/apply and typed strict instance create", async () => {
  for (const edition of ["0.1", "0.2"]) {
    const { bundle, backend } = await fixture(undefined, edition);
    const builtin = loadBuiltinRecipe("work-tracking"); assert.ok(builtin?.ok);
    await installRecipe(bundle, builtin.recipe);
    const plan = await prepareKindDraft(bundle, "Research", { inferredBody: () => "Accepted shape.\n" });
    assert.equal(plan.warnings, 0);
    assert.deepEqual(plan.candidateKind.sections, ["Summary"]);
    const applied = await applyDraft(bundle, "Research", plan.token, { inferredBody: () => "Accepted shape.\n", actor: "process:author" });
    assert.equal(applied.warningsAfterApply, 0);
    const registry = await loadKinds(bundle), kind = registry.kinds.get("Research")!;
    const instance = kindInstanceCandidate(kind, { title: "B", state: "active" });
    await mutateDocument({ bundle, id: "notes/b", mode: "create-only", registry, strict: true, buildCandidate: () => instance });
    assert.equal((await backend.read("notes/b")).doc.body, "# Summary\n");
    assert.equal(((await backend.read(plan.candidateDoc.id)).doc.frontmatter.generated as { by?: string } | undefined)?.by, edition === "0.1" ? undefined : "process:author");
  }
});

test("a drafted Kind records the door's producer as generated.by; an adopted builtin definition is written as recipe install writes it", async () => {
  const now = () => "2026-12-02T12:00:00.000Z";
  for (const edition of ["0.2", "0.3"]) {
    const { bundle, backend } = await fixture(undefined, edition);
    const plan = await prepareKindDraft(bundle, "Research");
    await applyDraft(bundle, "Research", plan.token, { actor: "human:pat", producer: "claude-ai/0.1.0", now });
    const drafted = (await backend.read(plan.candidateDoc.id)).doc.frontmatter;
    assert.deepEqual(drafted.generated, { by: "claude-ai/0.1.0", at: now() }, edition);
    assert.equal(drafted.superbee_updated_by, "human:pat", edition);

    await backend.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "A" }, body: "" });
    const adopted = await prepareKindDraft(bundle, "Task");
    assert.ok(adopted.catalog, edition);
    await applyDraft(bundle, "Task", adopted.token, { actor: "human:pat", producer: "claude-ai/0.1.0", now });
    const installed = new MemoryBackend();
    const builtin = loadBuiltinRecipe("work-tracking"); assert.ok(builtin?.ok);
    await installRecipe((await fixture(installed, edition)).bundle, builtin.recipe, { actor: "human:pat" });
    const viaDraft = (await backend.read(adopted.candidateDoc.id)).doc.frontmatter;
    const viaInstall = (await installed.read(adopted.candidateDoc.id)).doc.frontmatter;
    assert.deepEqual(viaDraft.generated, viaInstall.generated, edition);
    assert.equal(viaDraft.superbee_updated_by, "human:pat", edition);
  }
  const { bundle, backend } = await fixture(undefined, "0.1");
  const plan = await prepareKindDraft(bundle, "Research");
  await applyDraft(bundle, "Research", plan.token, { actor: "human:pat", producer: "claude-ai/0.1.0", now });
  const legacy = (await backend.read(plan.candidateDoc.id)).doc.frontmatter;
  assert.equal(legacy.generated, undefined, "v0.1 records no content producer");
  assert.equal(legacy.actor, "human:pat");
});

test("plan token remains exact sha256 of the inspected bytes and forecast", async () => {
  const { bundle, backend } = await fixture();
  const prose = { inferredBody: () => "First.\n" };
  const plan = await prepareKindDraft(bundle, "Research", prose);
  const input = { target: plan.candidateDoc.id, candidate: plan.candidateDoc, okfVersion: plan.okfVersion, stats: plan.stats, warnings: plan.warnings };
  assert.equal(draftPlanToken(input), `sha256:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`);
  await assert.rejects(() => applyDraft(bundle, "Research", plan.token, { inferredBody: () => "Changed.\n" }), refusal("plan-changed"));
  await backend.write("notes/b", { id: "notes/b", frontmatter: { type: "Research", title: "B" }, body: "" });
  await assert.rejects(() => applyDraft(bundle, "Research", plan.token, prose), refusal("plan-changed"));
  await assert.rejects(() => prepareKindDraft(bundle, "Unknown"), refusal("no-instances"));
});

test("default draft and decline prose is Core's, names no door, and carries the decline reason", async () => {
  const { bundle, backend } = await fixture();
  const plan = await prepareKindDraft(bundle, "Research");
  assert.equal(plan.candidateDoc.body, "Drafted from 1 existing 'Research' instance. It ratifies the shape those instances already share; evolve it by adding fields to this Kind.\n");
  assert.equal(plan.candidateDoc.frontmatter.description, "Drafted from 1 existing instance.");
  const declined = await decline(bundle, "Memo", { reason: "  memos stay freeform  " });
  const doc = (await backend.read(declined.id)).doc;
  assert.equal(doc.frontmatter.description, "Declined: 'Memo' is deliberately unconstrained.");
  assert.match(doc.body, /^The human declined a Kind for 'Memo': memos stay freeform\. /);
  assert.match(doc.body, /Reopen by drafting a Kind for 'Memo'\./);
  const task = await decline(bundle, "Task");
  const taskBody = (await backend.read(task.id)).doc.body;
  assert.match(taskBody, /^The human declined a Kind for 'Task'\. /);
  assert.match(taskBody, /The builtin recipe 'work-tracking' defines a full 'Task' schema; drafting a Kind/);
  for (const text of [plan.candidateDoc.body, doc.body, taskBody]) assert.doesNotMatch(text, /superbee|kind draft|kind dismiss|kind field/);
});

test("dismiss is declaration-free/idempotent, redraft retains target and reports replaced prose links", async () => {
  const { bundle, backend } = await fixture();
  const first = await decline(bundle, "Research", { body: () => "Declined [why](notes/a.md).\n" });
  assert.equal(first.changed, true);
  assert.equal(kindDeclaresAnything((await loadKinds(bundle)).kinds.get("Research")!), false);
  assert.equal((await decline(bundle, "Research")).changed, false);
  const moved = (await backend.read(first.id)).doc;
  await backend.write("conventions/custom", { ...moved, id: "conventions/custom" });
  await backend.delete(first.id);
  const plan = await prepareKindDraft(bundle, "Research");
  assert.equal(plan.candidateDoc.id, "conventions/custom");
  const applied = await applyDraft(bundle, "Research", plan.token);
  assert.deepEqual(applied.droppedLinks.map(link => link.text), ["why"]);
  await assert.rejects(() => decline(bundle, "Research"), refusal("dismiss-governed"));
  await assert.rejects(() => prepareKindDraft(bundle, "Research"), refusal("already-governed"));
});

test("redraft over hand-authored prose keeps the title and names every prose overwrite in the bound plan", async () => {
  const { bundle, backend } = await fixture();
  const authored = { type: "Convention", title: "Research findings", governs: "Research", description: "One finding per note." };
  await backend.write("conventions/research", { id: "conventions/research", frontmatter: authored, body: "Cite the source.\n" });
  const plan = await prepareKindDraft(bundle, "Research", { inferredBody: () => "Inferred.\n" });
  assert.equal(plan.candidateDoc.frontmatter.title, "Research findings");
  assert.equal(plan.candidateKind.title, "Research findings");
  assert.deepEqual(plan.replacesProse, [
    { field: "description", current: "One finding per note.", proposed: "Drafted from 1 existing instance." },
    { field: "body", current: "Cite the source.\n", proposed: "Inferred.\n" },
  ]);
  // Editing the prose the reviewer saw invalidates the token even though the candidate is unchanged.
  await backend.write("conventions/research", { id: "conventions/research", frontmatter: authored, body: "Cite two sources.\n" });
  await assert.rejects(() => applyDraft(bundle, "Research", plan.token, { inferredBody: () => "Inferred.\n" }), refusal("plan-changed"));
  const fresh = await prepareKindDraft(bundle, "Research", { inferredBody: () => "Inferred.\n" });
  await applyDraft(bundle, "Research", fresh.token, { inferredBody: () => "Inferred.\n" });
  assert.equal((await backend.read("conventions/research")).doc.frontmatter.title, "Research findings");
});

test("redraft previews and applies declarations while keeping unknown nested field metadata", async () => {
  const { bundle, backend } = await fixture();
  const id = "conventions/research";
  const extensions = { "x-research": { enabled: false, sources: ["lab"] } };
  const originalFields = { ...extensions, terminal: {} };
  await backend.write(id, {
    id, frontmatter: { type: "Convention", title: "Research", governs: "Research", fields: originalFields }, body: "",
  });
  const plan = await prepareKindDraft(bundle, "Research");
  const plannedFields = plan.candidateDoc.frontmatter.fields as Record<string, unknown>;
  assert.deepEqual(plannedFields["x-research"], extensions["x-research"]);
  assert.equal(Object.hasOwn(plannedFields, "terminal"), false, "an obsolete declaration is removed");
  assert.ok(plan.candidateKind.fields.required.includes("state"));
  assert.deepEqual(plan.replacesFields.find(field => field.field === "fields")?.proposed, plannedFields);
  const applied = await applyDraft(bundle, "Research", plan.token);
  assert.deepEqual(applied.doc.frontmatter.fields, plannedFields);
  assert.deepEqual((await backend.read(id)).doc.frontmatter.fields, plannedFields);
});

test("shared mutation spec refuses a changed edition and preserves racing Kind edits", async () => {
  class RacingBackend extends MemoryBackend {
    competing?: OkfDocument;
    override async write(id: string, doc: OkfDocument, options: WriteOptions = {}) {
      if (this.competing?.id === id && options.expectedVersion) {
        const competing = this.competing;
        this.competing = undefined;
        await super.write(id, competing, options);
      }
      return super.write(id, doc, options);
    }
  }
  const { bundle, backend } = await fixture(new RacingBackend());
  await decline(bundle, "Research");
  const plan = await prepareKindDraft(bundle, "Research");
  const { redraftVersion: _version, ...unboundPlan } = plan;
  assert.throws(() => prepareKindDraftMutation(bundle, unboundPlan, plan.token), InvalidInputError);
  const prepared = prepareKindDraftMutation(bundle, plan, plan.token);
  // The apply writes on its plan's edition; the root moved after the plan was made, so storage refuses.
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n");
  const before = (await backend.read(plan.candidateDoc.id)).version;
  await assert.rejects(() => mutateDocument(prepared.options), BundleEditionChanged);
  assert.equal((await backend.read(plan.candidateDoc.id)).version, before);
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n");
  const id = plan.candidateDoc.id;
  const current = (await backend.read(id)).doc;
  for (const fields of [{ "x-racing-note": { keep: true } }, { required: ["title"] }]) {
    await backend.write(id, current);
    const approved = await prepareKindDraft(bundle, "Research");
    backend.competing = { ...current, frontmatter: { ...current.frontmatter, fields } };
    await assert.rejects(() => applyDraft(bundle, "Research", approved.token), VersionConflict);
    assert.deepEqual((await backend.read(id)).doc.frontmatter.fields, fields);
  }
});

test("catalog drafts preserve shipped schema; dismissal uses the same catalog", async () => {
  const { bundle, backend } = await fixture();
  await backend.write("tasks/old", { id: "tasks/old", frontmatter: { type: "Task", title: "Old" }, body: "" });
  const plan = await prepareKindDraft(bundle, "Task");
  assert.equal(plan.catalog?.recipeId, "work-tracking");
  assert.ok(plan.warnings > 0);
  const dismissed = await prepareKindDismissal(bundle, "Task");
  assert.equal(dismissed.catalog?.recipeId, "work-tracking");
});

test("instance templates preserve own prototype-shaped fields and authoritative type; empty is explicit", () => {
  const fields = JSON.parse('{"__proto__":"own","constructor":"ctor","prototype":"proto","type":"Wrong"}');
  const kind = { id: "conventions/x", governs: "Right", sections: ["Summary"], fields: { required: [], optional: [], values: {}, terminal: {}, descriptions: {} } };
  const candidate = kindInstanceCandidate(kind, fields);
  assert.equal(candidate.frontmatter.type, "Right");
  assert.equal(Object.getPrototypeOf(candidate.frontmatter), Object.prototype);
  assert.equal(Object.hasOwn(candidate.frontmatter, "__proto__"), true);
  assert.equal(candidate.frontmatter.__proto__, "own");
  assert.equal(candidate.body, "# Summary\n");
  assert.equal(kindInstanceCandidate(kind, {}, "").body, "");
});

test("generic parser and bundle initialization do not import the optional catalog or authoring operations", async () => {
  const { build } = await import("esbuild");
  const result = await build({ stdin: { contents: 'export { initBundle } from "./bundle.js"; export { parseRecipeFiles } from "./recipes.js";', resolveDir: new URL("../src/", import.meta.url).pathname }, bundle: true, platform: "node", write: false, metafile: true, logLevel: "silent" });
  assert.ok(Object.keys(result.metafile!.inputs).every(file => !/builtin-recipes|kind-authoring/.test(file)), "generic entrypoints must not pull in opt-in content");
});


const typeInputRows: readonly { label: string; value: unknown }[] = [
  { label: "empty", value: "" },
  { label: "whitespace", value: " \t\n " },
  { label: "null", value: null },
  { label: "undefined", value: undefined },
  { label: "number", value: 0 },
  { label: "boolean", value: false },
  { label: "object", value: {} },
  { label: "array", value: ["Research"] },
];
const typeAuthoringRoutes = [
  { name: "prepare draft", run: (bundle: Bundle, type: string) => prepareKindDraft(bundle, type) },
  { name: "prepare dismissal", run: (bundle: Bundle, type: string) => prepareKindDismissal(bundle, type) },
];
for (const row of typeInputRows) test(`public type input agreement: ${row.label} refuses before storage access`, async () => {
  for (const route of typeAuthoringRoutes) {
    const storageCalls: PropertyKey[] = [];
    const backend = new Proxy(new MemoryBackend(), {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        return typeof value !== "function" ? value : () => {
          storageCalls.push(key);
          throw new Error("Invalid type reached storage");
        };
      },
    });
    await assert.rejects(() => route.run({ root: "/unused", backend }, row.value as string), InvalidInputError, route.name);
    assert.deepEqual(storageCalls, [], `${route.name} must not read or write for invalid type input`);
  }
});

for (const type of ["Research", "研究 – Résumé / α?"]) test(`canonical public authoring type: ${type}`, async () => {
  const { bundle, backend } = await fixture();
  if (type !== "Research") await backend.write("observations/unicode", { id: "observations/unicode", frontmatter: { type, title: "Observed" }, body: "# Summary\n" });
  const padded = ` \t${type}\n `;
  const body = (normalized: string) => { assert.equal(normalized, type); return `Accepted ${normalized}.\n`; };
  const canonicalPlan = await prepareKindDraft(bundle, type, { inferredBody: body });
  const paddedPlan = await prepareKindDraft(bundle, padded, { inferredBody: body });
  assert.equal(paddedPlan.type, type);
  assert.equal(paddedPlan.candidateDoc.frontmatter.governs, type);
  assert.deepEqual(paddedPlan.candidateDoc, canonicalPlan.candidateDoc);
  assert.equal(paddedPlan.token, canonicalPlan.token);
  const prepared = await prepareKindDismissal(bundle, padded, { body });
  assert.equal(prepared.id, canonicalPlan.candidateDoc.id);
  const first = await decline(bundle, padded, { body });
  assert.equal(first.changed, true);
  assert.equal((await backend.read(first.id)).doc.frontmatter.governs, type);
  assert.equal((await decline(bundle, padded)).changed, false);
  assert.equal((await decline(bundle, type)).changed, false);
  const redraft = await prepareKindDraft(bundle, padded, { inferredBody: body });
  await applyDraft(bundle, padded, redraft.token, { inferredBody: body });
  await assert.rejects(() => prepareKindDraft(bundle, padded), refusal("already-governed"));
  await assert.rejects(() => prepareKindDismissal(bundle, padded), refusal("dismiss-governed"));
  await assert.rejects(() => decline(bundle, padded), refusal("dismiss-governed"));
});


test("convention slugs preserve legacy cleanup behavior after punctuation runs collapse", () => {
  const punctuation = "!?_-".repeat(50_000);
  const cases = [
    { input: "Context Note", expected: "context-note" },
    { input: "  Mixed CASE  ", expected: "mixed-case" },
    { input: "--Already---Hyphenated--", expected: "already-hyphenated" },
    { input: "foo.bar/baz", expected: "foo-bar-baz" },
    { input: "A0_9Z", expected: "a0-9z" },
    { input: "研究 – Résumé / α?", expected: "r-sum" },
    { input: "", expected: "kind" },
    { input: " \t\n ", expected: "kind" },
    { input: "-", expected: "kind" },
    { input: "研究", expected: "kind" },
    { input: punctuation, expected: "kind" },
    { input: punctuation + "Context Note" + punctuation, expected: "context-note" },
    { input: "A" + punctuation + "Z", expected: "a-z" },
  ];
  const legacy = (type: string) => type.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "kind";
  for (const { input, expected } of cases) {
    assert.equal(conventionSlugForType(input), expected);
    assert.equal(conventionSlugForType(input), legacy(input));
  }
});

test("Skill instructions resolve 0.3 references without turning code examples or web links into reads", () => {
  const parse = (body: string, name = "check-plan") => parseBundleSkill({
    id: "skills/check-plan",
    frontmatter: { type: "Skill", title: "Review", name, description: "Check a plan" }, body,
  }, "0.3");
  const example = "`[sample](other.md)` [website](https://example.org)\n";
  const { parts } = parse(example + "See [plan][p].\n\n[p]: ../docs/today.md#scope");
  assert.equal(parts[0], example + "See ");
  assert.deepEqual(parts[1], { text: "plan", documentId: "docs/today" });
  assert.equal(parts.length, 3);
  for (const url of ["../../outside.md", "okf://team/docs/plan.md"]) {
    assert.throws(() => parse("[rules](" + url + ")"), /same-bundle/);
  }
  assert.throws(() => parse("Check", "other-name"), /name matching/);
});
