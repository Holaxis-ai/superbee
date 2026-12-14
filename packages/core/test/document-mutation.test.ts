import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FilesystemBackend } from "../src/backend.js";
import { deleteDoc, readDocVersioned, writeDocVersioned } from "../src/bundle.js";
import {
  DocumentNotFoundError,
  KindConformanceError,
  mutateDocument,
  prepareDocumentMutationCandidate,
} from "../src/document-mutation.js";
import { InvalidInputError } from "../src/errors.js";
import { BundleEditionChanged } from "../src/edition-boundary.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { validateAgainstKind } from "../src/kinds.js";
import { appendVerificationEvent, trustTier } from "../src/verification.js";
import { defaultActor, VersionConflict } from "../src/versioning.js";
import type { KindConvention, KindRegistry } from "../src/kinds.js";
import type { DocumentMutationMode, MutateDocumentOptions } from "../src/document-mutation.js";
import type { Bundle, ConceptId, OkfDocument, Version, WriteOptions } from "../src/types.js";

const EMPTY_REGISTRY: KindRegistry = { kinds: new Map(), warnings: [] };

test("OKF 0.3 preparation separates stored revisions, content generation, and verification", () => {
  const at = "2026-07-16T12:00:00Z";
  const original: OkfDocument = {
    id: "notes/a",
    frontmatter: {
      type: "Note",
      timestamp: "producer-extension",
      generated: { by: "human:writer", at: "2026-07-15", tool: { name: "fixture" } },
      verified: { by: "human:reviewer", at: "2026-07-16", evidence: ["first"] },
      extension: { policy: { revision: 2 } },
    },
    body: "# Scope\n\nSee [source](../refs/source.md#facts) for the *current* value.\n",
  };
  const prepare = (existing: OkfDocument, raw: { frontmatter: OkfDocument["frontmatter"]; body: string }) =>
    prepareDocumentMutationCandidate(existing, raw, {
      okfVersion: "0.3", id: existing.id, registry: EMPTY_REGISTRY, strict: false,
      now: () => at, actor: "process:editor",
    });
  const same = prepare(original, original);
  assert.equal(same.changed, false);
  assert.deepEqual(same.candidate, { frontmatter: original.frontmatter, body: original.body });

  const body = "Scope\n=====\n\nSee  [source][r]\nfor the _current_ value.\n\n[r]: /refs/source.md#facts\n";
  const trivial = prepare(original, { ...original, body });
  assert.equal(trivial.changed, true);
  assert.equal(trivial.candidate.body, body);
  assert.deepEqual(trivial.candidate.frontmatter.generated, original.frontmatter.generated);
  assert.equal(trustTier(trivial.candidate.frontmatter, "0.3"), "human-reviewed");

  const changed = prepare(original, { ...original, body: body.replace("#facts", "#projections") });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.candidate.frontmatter.generated, {
    by: "process:editor", at, tool: { name: "fixture" },
  });
  assert.deepEqual(changed.candidate.frontmatter.verified, original.frontmatter.verified);
  assert.deepEqual(changed.candidate.frontmatter.extension, original.frontmatter.extension);
  assert.equal(changed.candidate.frontmatter.timestamp, original.frontmatter.timestamp);
  assert.equal(trustTier(changed.candidate.frontmatter, "0.3"), "unverified");

  const newDoc = { id: original.id, ...changed.candidate };
  const verified = prepare(newDoc, {
    ...newDoc,
    frontmatter: appendVerificationEvent(newDoc.frontmatter, { by: "qa:check", at }, "0.3"),
  });
  assert.equal(verified.changed, true);
  assert.deepEqual(verified.candidate.frontmatter.generated, changed.candidate.frontmatter.generated);
  assert.deepEqual(verified.candidate.frontmatter.verified, [
    original.frontmatter.verified, { by: "qa:check", at },
  ]);
  assert.equal(trustTier(verified.candidate.frontmatter, "0.3"), "machine-confirmed");
  assert.equal(prepare({ id: original.id, ...verified.candidate }, verified.candidate).changed, false);
});

test("OKF 0.3 edits must follow retained reviews even without prior generation metadata", () => {
  const verified = { by: "human:reviewer", at: "2026-07-16T14:00:00.000000001+02:00" };
  const existing = { id: "notes/a", frontmatter: { type: "Note", verified }, body: "*Current*" };
  const prepare = (at: string, body = "Revised") => prepareDocumentMutationCandidate(existing, { ...existing, body }, {
    okfVersion: "0.3", id: existing.id, registry: EMPTY_REGISTRY, strict: false,
    now: () => at, seedGenerationClock: false,
  }).candidate;
  const tied = "2026-07-16T12:00:00.000000001Z";
  assert.equal(trustTier(prepare(tied, "_Current_").frontmatter, "0.3"), "human-reviewed");
  assert.throws(() => prepare(tied), /verification/);
  const edited = prepare("2026-07-16T12:00:00.000000002Z");
  assert.deepEqual(edited.frontmatter.verified, verified);
  assert.equal(trustTier(edited.frontmatter, "0.3"), "unverified");
});

test("OKF 0.3 preparation retains the meaning of block structure, literal text and claim keys", () => {
  const cases = [
    ["A line\nanother line", "A line  \nanother line"],
    ["`a b`", "`a  b`"],
    ["<code>a b</code>", "<code>a  b</code>"],
    ["```text\na b\n```", "```text\na  b\n```"],
    ["# Scope", "## Scope"],
    ["[source](ref.md?from=1#facts)", "[source](./ref.md?from=2#facts)"],
    ["[source](ref.md)", "[source](other.md)"],
    ["Claim.[^source]\n\n[^source]: same", "Claim.[^other]\n\n[^other]: same"],
  ];
  for (const [before, after] of cases) {
    const existing = {
      id: "notes/a", frontmatter: { type: "Note", generated: { by: "human:writer", at: "2026-07-15" } },
      body: before!,
    };
    const prepared = prepareDocumentMutationCandidate(existing, { ...existing, body: after! }, {
      okfVersion: "0.3", id: existing.id, registry: EMPTY_REGISTRY, strict: false,
      now: () => "2026-07-16",
    });
    assert.deepEqual(prepared.candidate.frontmatter.generated, {
      by: "process:superbee", at: "2026-07-16",
    }, after);
  }
});

test("OKF 0.3 does not keep old trust after the first substantive edit to an imported empty generation record", () => {
  const existing = {
    id: "notes/a",
    frontmatter: {
      type: "Note",
      generated: null,
      verified: { by: "human:reviewer", at: "2026-07-15" },
    },
    body: "Original content.",
  };
  const opts = { okfVersion: "0.3" as const, id: existing.id, registry: EMPTY_REGISTRY, strict: false,
    now: () => "2026-07-16", seedGenerationClock: false };
  const unchanged = prepareDocumentMutationCandidate(existing, existing, opts);
  assert.equal(unchanged.changed, false);
  assert.equal(trustTier(unchanged.candidate.frontmatter, "0.3"), "human-reviewed");
  const changed = prepareDocumentMutationCandidate(existing, { ...existing, body: "New content." }, opts);
  assert.deepEqual(changed.candidate.frontmatter.generated, { by: "process:superbee", at: "2026-07-16" });
  assert.deepEqual(changed.candidate.frontmatter.verified, existing.frontmatter.verified);
  assert.equal(trustTier(changed.candidate.frontmatter, "0.3"), "unverified");
});

test("removing a malformed OKF 0.3 generation record cannot revive verification of the prior content", () => {
  const verified = { by: "human:reviewer", at: "2026-07-15" };
  const imported = {
    id: "notes/a", frontmatter: { type: "Note", generated: "older import", verified }, body: "Original",
  };
  assert.equal(trustTier(imported.frontmatter, "0.3"), "unverified");
  const updated = prepareDocumentMutationCandidate(imported, { frontmatter: { type: "Note", verified }, body: "Revised" }, {
    okfVersion: "0.3", id: imported.id, registry: EMPTY_REGISTRY, strict: false, now: () => "2026-07-16",
  });
  assert.deepEqual(updated.candidate.frontmatter.generated, { by: "process:superbee", at: "2026-07-16" });
  assert.deepEqual(updated.candidate.frontmatter.verified, verified);
  assert.equal(trustTier(updated.candidate.frontmatter, "0.3"), "unverified");
});

test("OKF 0.3 guarded mutation uses the root edition, protects reference links, and checks the observed head", async () => {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.3'\n---\n");
  const opts = { bundle: bundleFor(backend), id: "notes/a", registry: EMPTY_REGISTRY, strict: false };
  const initial = await mutateDocument({
    ...opts, mode: "create-only", actor: "human:me", now: () => "2026-07-15",
    buildCandidate: () => ({ frontmatter: { type: "Note", extension: { keep: 1 } },
      body: "See [source](ref.md) for details.\n" }),
  });
  const reviewed = await mutateDocument({
    ...opts, mode: "patch", expectedVersion: initial.version,
    input: { kind: "verify", event: { by: "human:reviewer", at: "2026-07-16" } },
  });
  const formatting = "See [source][r] for details.\n\n[r]: ./ref.md\n";
  const patched = await mutateDocument({
    ...opts, mode: "patch", expectedVersion: reviewed.version, now: () => "2026-07-17",
    preserveLinkText: true,
    input: { kind: "assign", assignments: {}, body: formatting },
  });
  assert.notEqual(patched.version, reviewed.version);
  assert.equal(trustTier(patched.doc.frontmatter, "0.3"), "human-reviewed");
  await assert.rejects(() => mutateDocument({
    ...opts, mode: "patch", expectedVersion: patched.version,
    preserveLinkText: true,
    input: { kind: "assign", assignments: {}, body: formatting.replace("[source]", "[different relation]") },
  }), /dropped_links/);
  assert.equal((await backend.read(opts.id)).version, patched.version);
  await assert.rejects(() => mutateDocument({
    ...opts, mode: "patch", expectedVersion: reviewed.version,
    input: { kind: "assign", assignments: { title: "Stale" } },
  }), VersionConflict);
  await assert.rejects(() => mutateDocument({
    ...opts, mode: "patch", expectedVersion: patched.version,
    input: { kind: "assign", assignments: {}, body: "No reference." },
  }), /dropped_links/);
  await assert.rejects(() => writeDocVersioned(opts.bundle, patched.doc), /Unsupported OKF mutation version '0.3'/);
  await assert.rejects(() => mutateDocument({
    ...opts, mode: "replace-document",
    buildCandidate: () => ({ frontmatter: { type: "Note" }, body: "Replacement" }),
  }), /require expectedVersion/);
  const replacement = {
    ...opts, mode: "replace-document" as const, now: () => "2026-07-17",
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "New conclusion", extension: { keep: 1 } }, body: formatting }),
  };
  await assert.rejects(() => mutateDocument({ ...replacement, expectedVersion: reviewed.version }), VersionConflict);
  const substantive = await mutateDocument({ ...replacement, expectedVersion: patched.version });
  const persisted = await backend.read(opts.id);
  assert.equal(persisted.version, substantive.version);
  assert.equal(persisted.doc.body, formatting);
  assert.deepEqual(persisted.doc.frontmatter.extension, { keep: 1 });
  assert.deepEqual(persisted.doc.frontmatter.verified, reviewed.doc.frontmatter.verified);
  assert.equal(trustTier(persisted.doc.frontmatter, "0.3"), "unverified");
});

test("a guarded OKF 0.3 mutation persists the same candidate that supplied its link and trust evidence", async () => {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.3'\n---\n");
  const id = "notes/a";
  const frontmatter = { type: "Note", generated: { by: "human:writer", at: "2026-07-15" },
    verified: { by: "human:reviewer", at: "2026-07-16" } };
  const head = await backend.write(id, { id, frontmatter, body: "Original [source](ref.md).\n" });
  const submitted = "Original [source][r].\n\n[r]: ref.md\n";
  const proposal = { frontmatter, body: submitted };
  await mutateDocument({
    bundle: bundleFor(backend), id, registry: EMPTY_REGISTRY, strict: false, mode: "patch",
    expectedVersion: head, now: () => "2026-07-17", buildCandidate: () => proposal,
    assertCandidate: async () => {
      await Promise.resolve();
      proposal.body = "Different content with the link removed.";
    },
  });
  const saved = await backend.read(id);
  assert.equal(saved.doc.body, submitted);
  assert.equal(trustTier(saved.doc.frontmatter, "0.3"), "human-reviewed");
});
const FRESH_KIND: KindConvention = {
  id: "conventions/fresh",
  title: "Fresh",
  governs: "Fresh",
  freshnessHorizon: "30d",
  fields: {
    required: ["title"],
    optional: ["timestamp"],
    values: {},
    terminal: {},
    descriptions: {},
  },
};
const FRESH_REGISTRY: KindRegistry = {
  kinds: new Map([[FRESH_KIND.governs, FRESH_KIND]]),
  warnings: [],
};

function bundleFor(backend: MemoryBackend): Bundle {
  return { root: "/unused", backend };
}

async function v02BundleFor(backend = new MemoryBackend()): Promise<Bundle> {
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  return bundleFor(backend);
}

function candidate(title: string, body: string, timestamp = "2026-07-16T00:00:00.000Z") {
  return { frontmatter: { type: "Note", title, timestamp }, body };
}

class RaceOnceBackend extends MemoryBackend {
  private race?: { id: ConceptId; doc: OkfDocument };

  raceNextWrite(id: ConceptId, doc: OkfDocument): void {
    this.race = { id, doc };
  }

  override async write(id: ConceptId, doc: OkfDocument, options: WriteOptions = {}): Promise<Version> {
    if (this.race?.id === id) {
      const race = this.race;
      this.race = undefined;
      await super.write(id, race.doc, { expectedVersion: options.expectedVersion, actor: "competitor" });
    }
    return super.write(id, doc, options);
  }
}

class RaceEveryWriteBackend extends MemoryBackend {
  private racing = false;
  writeAttempts = 0;

  startRacing(): void {
    this.racing = true;
  }

  override async write(id: ConceptId, doc: OkfDocument, options: WriteOptions = {}): Promise<Version> {
    if (this.racing && id === "notes/a") {
      this.writeAttempts++;
      const current = await this.read(id);
      await super.write(id, {
        ...current.doc,
        body: `${current.doc.body}|competitor-${this.writeAttempts}`,
      }, { expectedVersion: options.expectedVersion, actor: "competitor" });
    }
    return super.write(id, doc, options);
  }
}

class ReadFailureBackend extends MemoryBackend {
  private readonly failure: unknown;

  constructor(failure: unknown) {
    super();
    this.failure = failure;
  }

  override async read(_id: ConceptId): Promise<never> {
    throw this.failure;
  }
}

for (const mode of ["create-only", "overwrite"] as const) {
  test(`${mode} refuses unsupported expectedVersion before any backend or candidate work`, async () => {
    class UnobservedBackend extends MemoryBackend {
      override async read(): Promise<never> { assert.fail("target must not be read"); }
      override async readReserved(): Promise<never> { assert.fail("edition must not be read"); }
      override async write(): Promise<never> { assert.fail("target must not be written"); }
    }
    await assert.rejects(() => mutateDocument({
      bundle: bundleFor(new UnobservedBackend()), id: "notes/a", mode,
      registry: EMPTY_REGISTRY, strict: false, expectedVersion: "observed-head",
      buildCandidate: () => assert.fail("candidate must not be built"),
    }), (error: unknown) => error instanceof InvalidInputError
      && error.message === "expectedVersion requires patch or replace-document mode.");
  });
}

const PREPARATION_MODES: readonly DocumentMutationMode[] = ["create-only", "overwrite", "patch", "replace-document"];
for (const mode of PREPARATION_MODES) {
  test(`preparation agreement: ${mode} preserves attribution order for an explicitly supplied lifecycle registry`, async () => {
    // Mutation accepts a caller-supplied registry; it does not rediscover or reparse conventions.
    const kind: KindConvention = {
      ...FRESH_KIND, fields: { ...FRESH_KIND.fields, optional: ["actor"] },
      deprecated: { fields: [], values: { actor: ["legacy"] }, links: [] },
    };
    const registry: KindRegistry = { kinds: new Map([[kind.governs, kind]]), warnings: [] };
    const raw = { frontmatter: { type: kind.governs, title: "A", actor: "legacy" }, body: "same" };
    const at = "2026-10-22T12:00:00.000Z";
    const prepare = () => prepareDocumentMutationCandidate(undefined, raw, {
      mode, id: "notes/a", registry, strict: false, okfVersion: "0.1", actor: "current", now: () => at,
    });
    const backend = new MemoryBackend();
    const mutate = () => mutateDocument({
      bundle: bundleFor(backend), mode, id: "notes/a", registry, strict: false, onAbsent: "create",
      actor: "current", now: () => at, buildCandidate: () => raw,
    });
    if (mode === "patch" || mode === "replace-document") {
      const refusesDeprecatedActor = (error: unknown) => error instanceof KindConformanceError
        && error.violations.some(warning => warning.code === "KIND_DEPRECATED_VALUE" && warning.field === "actor");
      assert.throws(prepare, refusesDeprecatedActor);
      await assert.rejects(mutate, refusesDeprecatedActor);
      assert.equal((await backend.versions("notes/a")).length, 0);
    } else {
      assert.equal(prepare().candidate.frontmatter.actor, "current");
      const result = await mutate();
      assert.equal(result.changed, true);
      assert.deepEqual(result.doc.frontmatter, { type: kind.governs, title: "A", actor: "current", timestamp: at });
      assert.equal((await backend.versions("notes/a")).length, 1);
    }
  });
}
for (const okfVersion of ["0.1", "0.2"] as const) {
  for (const mode of PREPARATION_MODES) {
    test(`preparation agreement: ${okfVersion} ${mode} creates with one clock and edition attribution`, async () => {
      class NoTargetReadBackend extends MemoryBackend {
        override async read(id: ConceptId) {
          assert.notEqual(mode, "create-only", "create-only must keep its expect-absent basis without a target read");
          return super.read(id);
        }
      }
      const backend = new NoTargetReadBackend();
      const bundle = okfVersion === "0.2" ? await v02BundleFor(backend) : bundleFor(backend);
      const raw = { frontmatter: { type: "Note", title: "New" }, body: "new" };
      const before = structuredClone(raw);
      const at = "2026-10-22T12:00:00.000Z";
      const expectedFrontmatter = okfVersion === "0.1"
        ? { type: "Note", title: "New", actor: "human:writer", timestamp: at }
        : { type: "Note", title: "New", generated: { by: "human:writer", at }, superbee_updated_by: "human:writer" };
      let clocks = 0;
      const prepared = prepareDocumentMutationCandidate(undefined, raw, {
        mode, id: "notes/a", registry: EMPTY_REGISTRY, strict: false, okfVersion,
        actor: "human:writer", now: () => { clocks++; return at; },
      });
      assert.equal(clocks, 1);
      assert.equal(prepared.changed, true);
      assert.deepEqual(prepared.candidate.frontmatter, expectedFrontmatter);
      assert.deepEqual(prepared.warnings, []);
      assert.deepEqual(raw, before, "pure preparation must detach the caller's candidate");

      clocks = 0;
      const result = await mutateDocument({
        bundle, id: "notes/a", mode, onAbsent: "create", registry: EMPTY_REGISTRY, strict: false,
        actor: "human:writer", now: () => { clocks++; return at; }, buildCandidate: () => raw,
      });
      assert.equal(clocks, 1);
      assert.equal(result.changed, true);
      assert.deepEqual(result.doc, { id: "notes/a", frontmatter: expectedFrontmatter, body: "new\n" });
      assert.deepEqual(result.warnings, []);
      assert.equal((await backend.versions("notes/a")).length, 1);
      assert.deepEqual(raw, before, "persistence must not default metadata into caller input");
    });
  }

  for (const mode of ["overwrite", "patch", "replace-document"] as const) {
    test(`preparation agreement: ${okfVersion} ${mode} preserves its legacy actor no-op policy`, async () => {
      const backend = new MemoryBackend();
      const bundle = okfVersion === "0.2" ? await v02BundleFor(backend) : bundleFor(backend);
      const initial = await mutateDocument({
        bundle, id: "notes/a", mode: "create-only", registry: EMPTY_REGISTRY, strict: false,
        actor: "human:alice", now: () => "2026-10-21T12:00:00.000Z",
        buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "same" }),
      });
      const raw = { frontmatter: structuredClone(initial.doc.frontmatter), body: "same" };
      if (okfVersion === "0.1") delete raw.frontmatter.actor;
      else delete raw.frontmatter.superbee_updated_by;
      const snapshots = structuredClone({ raw, existing: initial.doc });
      const expectedChanged = okfVersion === "0.1" && mode !== "overwrite";
      const prepared = prepareDocumentMutationCandidate(initial.doc, raw, {
        mode, id: "notes/a", registry: EMPTY_REGISTRY, strict: false, okfVersion,
        actor: "human:bob", now: () => "2026-10-22T12:00:00.000Z",
      });
      assert.equal(prepared.changed, expectedChanged);
      assert.deepEqual({ raw, existing: initial.doc }, snapshots);
      const expectedFrontmatter = expectedChanged
        ? { ...initial.doc.frontmatter, actor: "human:bob" }
        : initial.doc.frontmatter;
      assert.deepEqual(prepared.candidate.frontmatter, expectedFrontmatter);

      const result = await mutateDocument({
        bundle, id: "notes/a", mode, registry: EMPTY_REGISTRY, strict: false,
        actor: "human:bob", now: () => "2026-10-22T12:00:00.000Z", buildCandidate: () => raw,
      });
      assert.equal(result.changed, expectedChanged);
      assert.deepEqual(result.doc.frontmatter, expectedFrontmatter);
      assert.equal((await backend.versions("notes/a")).length, expectedChanged ? 2 : 1);
      if (!expectedChanged) assert.equal(result.version, initial.version);
    });
  }
}

test("create-only is an expect-absent CAS and reports the winning head after a concurrent create", async () => {
  const backend = new RaceOnceBackend();
  const bundle = bundleFor(backend);
  backend.raceNextWrite("notes/a", { id: "notes/a", ...candidate("Competitor", "theirs") });

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/a",
      mode: "create-only",
      registry: EMPTY_REGISTRY,
      strict: false,
      buildCandidate: () => candidate("Mine", "mine"),
    }),
    VersionConflict,
  );

  assert.equal((await readDocVersioned(bundle, "notes/a")).doc.body, "theirs\n");
  assert.equal((await backend.versions("notes/a")).length, 1);
});

test("ordinary patch re-reads, re-decides, and merges after a benign CAS race", async () => {
  const backend = new RaceOnceBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "base") });
  backend.raceNextWrite("notes/a", { id: "notes/a", ...candidate("A", "base|theirs") });

  const seen: string[] = [];
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    buildCandidate: (existing) => {
      seen.push(existing!.body);
      return { frontmatter: { ...existing!.frontmatter }, body: `${existing!.body}|mine` };
    },
  });

  assert.deepEqual(seen, ["base\n", "base|theirs\n"]);
  assert.equal(result.doc.body, "base|theirs\n|mine\n");
  assert.equal(result.version, (await readDocVersioned(bundle, "notes/a")).version);
  assert.equal((await backend.versions("notes/a")).length, 3);
});

test("explicit expectedVersion is a hard single-shot CAS checked before no-op convergence", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const stale = (await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "v1") })).version;
  const current = await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "v2") });

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/a",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      expectedVersion: stale,
      buildCandidate: (existing) => ({
        frontmatter: { ...existing!.frontmatter },
        body: existing!.body,
      }),
    }),
    (error: unknown) => error instanceof VersionConflict && error.actual === current.version,
  );

  assert.equal((await backend.versions("notes/a")).length, 2);
});

test("semantic patch no-op ignores an auto-refreshed timestamp and returns the unchanged final receipt", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const initial = await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "same") });

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "mike/codex",
    persistActor: true,
    buildCandidate: (existing) => ({
      frontmatter: { ...existing!.frontmatter, timestamp: "2026-07-17T00:00:00.000Z" },
      body: existing!.body,
    }),
  });

  assert.equal(result.changed, false);
  assert.equal(result.version, initial.version);
  assert.equal(result.doc.frontmatter.actor, undefined);
  assert.equal((await backend.versions("notes/a")).length, 1);
});

test("semantic patch no-op ignores the filesystem serializer's trailing body newline", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-document-mutation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle: Bundle = { root, backend: new FilesystemBackend(root) };
  const initial = await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "same") });
  assert.equal((await readDocVersioned(bundle, "notes/a")).doc.body, "same\n");

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    buildCandidate: (existing) => ({
      frontmatter: { ...existing!.frontmatter },
      body: "same",
    }),
  });

  assert.equal(result.changed, false);
  assert.equal(result.version, initial.version);
});

test("v0.2 actor-only overwrite ignores the filesystem serializer's trailing body newline", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-v02-document-mutation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle: Bundle = { root, backend: new FilesystemBackend(root) };
  await bundle.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Bundle\n");
  const created = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:alice",
    persistActor: true,
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "same" }),
  });

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:bob",
    persistActor: true,
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "same" }),
  });

  assert.equal(result.changed, false);
  assert.equal(result.version, created.version);
  assert.equal(result.doc.frontmatter.superbee_updated_by, "human:alice");
  assert.equal((result.doc.frontmatter.generated as { by?: string }).by, "human:alice");
});

test("v0.2 mutation persists portable mutation attribution and seeds the standard clock on ungoverned creates", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "openai/codex",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "body" }),
  });

  assert.deepEqual(result.doc.frontmatter, {
    type: "Note",
    title: "A",
    superbee_updated_by: "openai/codex",
    generated: { by: "openai/codex", at: "2026-08-14T12:00:00Z" },
  });
  assert.equal(result.doc.frontmatter.timestamp, undefined);
  assert.equal((await backend.versions("notes/a"))[0]!.actor, "openai/codex");
});

test("v0.2 create with an actor and explicit usable timestamp records provenance without duplicating the clock", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "notes/stamped",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:alice",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({
      frontmatter: { type: "Note", title: "Stamped", timestamp: "2026-07-01T00:00:00.000Z" },
      body: "body",
    }),
  });

  assert.equal(result.doc.frontmatter.timestamp, "2026-07-01T00:00:00.000Z");
  assert.deepEqual(result.doc.frontmatter.generated, { by: "human:alice" });
});

test("v0.2 create with seedGenerationClock: false installs definition bytes without a clock", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "conventions/note",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    seedGenerationClock: false,
    actor: "openai/codex",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({
      frontmatter: { type: "Convention", title: "Note", governs: "Note" },
      body: "definition",
    }),
  });

  assert.equal(result.doc.frontmatter.generated, undefined);
  assert.equal(result.doc.frontmatter.timestamp, undefined);
  assert.equal(result.doc.frontmatter.superbee_updated_by, "openai/codex");
});

test("v0.2 create with seedGenerationClock: false may preserve valid source provenance", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "conventions/source-note",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    seedGenerationClock: false,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({
      frontmatter: {
        type: "Convention",
        title: "Source Note",
        governs: "Note",
        generated: { by: "process:recipe-author" },
      },
      body: "definition",
    }),
  });

  assert.deepEqual(result.doc.frontmatter.generated, { by: "process:recipe-author" });
  assert.equal(result.doc.frontmatter.superbee_updated_by, undefined);
});

test("v0.2 ungoverned clock-seeded create rewrites as a no-op instead of churning versions", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const write = () =>
    mutateDocument({
      bundle,
      id: "notes/idempotent",
      mode: "overwrite",
      registry: EMPTY_REGISTRY,
      strict: false,
      actor: "openai/codex",
      persistActor: true,
      now: () => new Date().toISOString(),
      buildCandidate: () => ({ frontmatter: { type: "Note", title: "Same" }, body: "same" }),
    });
  const first = await write();
  const second = await write();
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(second.version, first.version);
  assert.deepEqual(second.doc.frontmatter.generated, first.doc.frontmatter.generated);
});

test("v0.2 creation gives every freshness-governed kind one standard meaningful-change clock", async () => {
  const modes = ["create-only", "overwrite", "patch"] as const;

  for (const mode of modes) {
    const backend = new MemoryBackend();
    const bundle = await v02BundleFor(backend);
    const result = await mutateDocument({
      bundle,
      id: `tasks/${mode}`,
      mode,
      registry: FRESH_REGISTRY,
      strict: true,
      ...(mode === "patch" ? { onAbsent: "create" as const } : {}),
      now: () => "2026-08-20T13:15:00.000Z",
      buildCandidate: () => ({
        frontmatter: { type: "Fresh", title: mode },
        body: "",
      }),
    });

    assert.deepEqual(result.doc.frontmatter.generated, {
      by: "process:superbee",
      at: "2026-08-20T13:15:00.000Z",
    });
    assert.equal(result.doc.frontmatter.timestamp, undefined);
  }
});

test("freshness clock creation stays edition-aware and does not add v0.2 provenance to v0.1", async () => {
  const backend = new MemoryBackend();
  const result = await mutateDocument({
    bundle: bundleFor(backend),
    id: "tasks/v01",
    mode: "create-only",
    registry: FRESH_REGISTRY,
    strict: true,
    now: () => "2026-08-20T13:15:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: "Fresh", title: "V01" },
      body: "",
    }),
  });

  assert.equal(result.doc.frontmatter.timestamp, "2026-08-20T13:15:00.000Z");
  assert.equal(result.doc.frontmatter.generated, undefined);
});

test("v0.1 keeps free-form actor attribution without adding v0.2 provenance", async () => {
  const backend = new MemoryBackend();
  const result = await mutateDocument({
    bundle: bundleFor(backend),
    id: "notes/v01-actor",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "codex-root",
    persistActor: true,
    now: () => "2026-08-20T13:15:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: "Note", title: "V01 actor" },
      body: "",
    }),
  });

  assert.deepEqual(result.doc.frontmatter, {
    type: "Note",
    title: "V01 actor",
    actor: "codex-root",
    timestamp: "2026-08-20T13:15:00.000Z",
  });
  assert.equal(result.doc.frontmatter.generated, undefined);
});

test("v0.1 same-content patch persists a changed legacy actor", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const initial = await mutateDocument({
    bundle,
    id: "notes/v01-actor-patch",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "legacy-alice",
    persistActor: true,
    now: () => "2026-08-20T13:15:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: "Note", title: "V01 actor patch" },
      body: "same",
    }),
  });

  const patched = await mutateDocument({
    bundle,
    id: "notes/v01-actor-patch",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "legacy-bob",
    persistActor: true,
    now: () => "2026-08-21T13:15:00.000Z",
    buildCandidate: (existing) => {
      const { actor: _actor, ...frontmatter } = existing!.frontmatter;
      return { frontmatter, body: existing!.body };
    },
  });

  assert.equal(patched.changed, true);
  assert.notEqual(patched.version, initial.version);
  assert.equal(patched.doc.frontmatter.actor, "legacy-bob");
  assert.equal(patched.doc.frontmatter.generated, undefined);
  assert.equal((await backend.versions("notes/v01-actor-patch")).length, 2);
});

test("v0.2 freshness Kinds requiring timestamp use that one clock without invented provenance", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const kind: KindConvention = {
    ...FRESH_KIND,
    fields: {
      ...FRESH_KIND.fields,
      required: ["title", "timestamp"],
      optional: [],
    },
  };
  const registry: KindRegistry = { kinds: new Map([[kind.governs, kind]]), warnings: [] };
  const result = await mutateDocument({
    bundle,
    id: "context-notes/required-clock",
    mode: "create-only",
    registry,
    strict: true,
    now: () => "2026-08-20T13:15:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: kind.governs, title: "Required clock" },
      body: "# Summary\n",
    }),
  });

  assert.equal(result.doc.frontmatter.timestamp, "2026-08-20T13:15:00.000Z");
  assert.equal(result.doc.frontmatter.generated, undefined);
});

test("v0.2 freshness creation preserves an explicit usable legacy clock without inventing provenance", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "context-notes/parity",
    mode: "create-only",
    registry: FRESH_REGISTRY,
    strict: true,
    now: () => "2026-08-20T13:15:00.000Z",
    buildCandidate: () => ({
      frontmatter: {
        type: "Fresh",
        title: "Parity",
        timestamp: "2026-07-01T00:00:00.000Z",
      },
      body: "# Summary\n",
    }),
  });

  assert.equal(result.doc.frontmatter.timestamp, "2026-07-01T00:00:00.000Z");
  assert.equal(result.doc.frontmatter.generated, undefined);
});

test("mutation edition: the root stays authoritative; a caller's edition the root does not declare is refused at storage", async () => {
  // A caller may pass the edition it already read (`okfVersion`); one the root does not declare
  // decides nothing that is saved: the write is refused and nothing is written.
  const v01Backend = new MemoryBackend();
  await v01Backend.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n# Bundle\n");
  const options = (backend: MemoryBackend): MutateDocumentOptions => ({
    bundle: bundleFor(backend),
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    buildCandidate: () => ({ frontmatter: { type: "Note" }, body: "body" }),
    okfVersion: "0.2",
  });
  await assert.rejects(() => mutateDocument(options(v01Backend)), (error: unknown) => error instanceof BundleEditionChanged && error.actual === "0.1");
  assert.equal(await v01Backend.exists("notes/a"), false);
  const v01 = await mutateDocument({ ...options(v01Backend), okfVersion: undefined });
  assert.equal(typeof v01.doc.frontmatter.timestamp, "string");

  const futureBackend = new MemoryBackend();
  await futureBackend.writeReserved("", "index.md", "---\nokf_version: '9.9'\n---\n# Bundle\n");
  await assert.rejects(() => mutateDocument(options(futureBackend)), (error: unknown) => error instanceof BundleEditionChanged && error.actual === "9.9");
  assert.equal(await futureBackend.exists("notes/a"), false);
  await assert.rejects(
    () => mutateDocument({ ...options(futureBackend), okfVersion: undefined }),
    (error: unknown) => error instanceof Error && /declares OKF edition '9\.9', which this version of Superbee does not know/.test(error.message),
  );
});

test("an unquoted okf_version number is its edition for writes; an unknown one refuses, naming it", async () => {
  const create = (backend: MemoryBackend) => mutateDocument({
    bundle: bundleFor(backend),
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    buildCandidate: () => ({ frontmatter: { type: "Note" }, body: "body" }),
  });
  const unquoted = new MemoryBackend();
  await unquoted.writeReserved("", "index.md", "---\nokf_version: 0.2\n---\n# Bundle\n");
  const written = await create(unquoted);
  assert.equal(written.doc.frontmatter.timestamp, undefined, "no 0.1 timestamp stamped on a 0.2 bundle");

  for (const declared of ["0.4", "1", "[0.2]"]) {
    const future = new MemoryBackend();
    await future.writeReserved("", "index.md", `---\nokf_version: ${declared}\n---\n# Bundle\n`);
    await assert.rejects(() => create(future), (error: unknown) =>
      error instanceof InvalidInputError && error.message.includes(`declares OKF edition '${declared}', which this version of Superbee does not know`), declared);
    assert.deepEqual(await future.list(), [], declared);
  }
});

test("verification event data cannot select a different edition's append policy", async () => {
  const bundle = await v02BundleFor(new MemoryBackend());
  const id = "notes/a";
  const by = "human:reviewer";
  const initial = await writeDocVersioned(bundle, {
    id,
    frontmatter: { type: "Note", verified: [{ by, at: "2026-10-02T00:00:00.000Z" }] },
    body: "body",
  });
  const event = { by, at: "2026-10-02T00:00:00.000000001Z", okfVersion: "0.3" };
  const result = await mutateDocument({
    bundle, id, mode: "patch", registry: EMPTY_REGISTRY, strict: false, input: { kind: "verify", event },
  });
  assert.equal(result.changed, false);
  assert.equal(result.version, initial.version);
});

test("versioned authoring and deletion refuse unknown bundle editions while raw bytes stay readable", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-unknown-write-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = { root };
  const file = path.join(root, "notes", "a.md");
  await mkdir(path.dirname(file));
  const source = "---\ntype: Note\nx-producer: future\n---\nOriginal\n";
  await writeFile(path.join(root, "index.md"), "---\nokf_version: '9.9'\n---\n# Bundle\n");
  await writeFile(file, source);
  const initial = await readDocVersioned(bundle, "notes/a");
  await assert.rejects(
    () => writeDocVersioned(bundle, { ...initial.doc, body: "Changed\n" }, { expectedVersion: initial.version }),
    /declares OKF edition '9[.]9'/,
  );
  await assert.rejects(
    () => deleteDoc(bundle, initial.doc.id, { expectedVersion: initial.version }),
    /declares OKF edition '9[.]9'/,
  );
  assert.equal(await readFile(file, "utf8"), source);
});

test("v0.2 substantive mutation advances generated.at and replaces producer with the mutation actor", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const initial = await writeDocVersioned(bundle, {
    id: "notes/a",
    frontmatter: {
      type: "Note",
      title: "A",
      generated: { at: "2026-08-01T00:00:00Z", by: "https://legacy.example/producer" },
      verified: [{ at: "2026-08-02T00:00:00Z", by: "human:reviewer" }],
      stale_after: "2026-12-31",
      sources: [{ resource: "https://example.test/source", last_modified: "2026-07-27" }],
    },
    body: "before",
  });

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "openai/codex",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: (existing) => ({ frontmatter: { ...existing!.frontmatter }, body: "after" }),
  });

  assert.equal(result.changed, true);
  assert.notEqual(result.version, initial.version);
  assert.deepEqual(result.doc.frontmatter.generated, {
    at: "2026-08-14T12:00:00Z",
    by: "openai/codex",
  });
  assert.deepEqual(result.doc.frontmatter.verified, [
    { at: "2026-08-02T00:00:00Z", by: "human:reviewer" },
  ]);
  assert.equal(result.doc.frontmatter.stale_after, "2026-12-31");
  assert.deepEqual(result.doc.frontmatter.sources, [
    { resource: "https://example.test/source", last_modified: "2026-07-27" },
  ]);
  assert.equal(result.doc.frontmatter.timestamp, undefined);
  assert.equal(result.doc.frontmatter.actor, undefined);
});

test("v0.2 meaningful updates seed provenance on imported documents without generated metadata", async () => {
  for (const { id, actor, expectedBy } of [
    { id: "notes/imported-attributed", actor: "openai/codex", expectedBy: "openai/codex" },
    { id: "notes/imported-unattributed", actor: undefined, expectedBy: "process:superbee" },
  ]) {
    const backend = new MemoryBackend();
    const bundle = await v02BundleFor(backend);
    const initial = await writeDocVersioned(bundle, {
      id,
      frontmatter: {
        type: "Note",
        title: "Imported",
        timestamp: "2026-07-01T00:00:00.000Z",
        superbee_updated_by: "legacy-writer",
      },
      body: "before",
    });

    const result = await mutateDocument({
      bundle,
      id,
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      actor,
      persistActor: true,
      now: () => "2026-08-14T12:00:00Z",
      buildCandidate: (existing) => ({ frontmatter: { ...existing!.frontmatter }, body: "after" }),
    });

    assert.equal(result.changed, true);
    assert.notEqual(result.version, initial.version);
    assert.deepEqual(result.doc.frontmatter.generated, {
      by: expectedBy,
      at: "2026-08-14T12:00:00Z",
    });
    assert.equal(result.doc.frontmatter.timestamp, "2026-07-01T00:00:00.000Z");
    assert.equal(result.doc.frontmatter.superbee_updated_by, actor);
  }
});

test("v0.2 verification-only writes preserve generated.at and clock-only patches are no-ops", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const initial = await writeDocVersioned(bundle, {
    id: "notes/a",
    frontmatter: {
      type: "Note",
      title: "A",
      generated: { at: "2026-08-01T00:00:00Z", by: "producer/1" },
      verified: [{ at: "2026-08-02T00:00:00Z", by: "human:first" }],
    },
    body: "body",
  });

  const verified = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    now: () => "2026-08-14T12:00:00Z",
    input: { kind: "verify", event: { at: "2026-08-14T11:00:00Z", by: "human:second" } },
  });
  assert.equal(verified.changed, true);
  assert.equal((verified.doc.frontmatter.generated as { at: string }).at, "2026-08-01T00:00:00Z");

  const clockOnly = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    now: () => "2026-08-15T12:00:00Z",
    buildCandidate: (existing) => ({
      frontmatter: {
        ...existing!.frontmatter,
        generated: { ...(existing!.frontmatter.generated as object), at: "2099-01-01T00:00:00Z" },
      },
      body: existing!.body,
    }),
  });
  assert.equal(clockOnly.changed, false);
  assert.equal(clockOnly.version, verified.version);
  assert.notEqual(clockOnly.version, initial.version);
  assert.equal((clockOnly.doc.frontmatter.generated as { at: string }).at, "2026-08-01T00:00:00Z");
});

test("v0.2 verification writes preserve an existing generated block with no clock", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const kind: KindConvention = {
    ...FRESH_KIND,
    fields: {
      ...FRESH_KIND.fields,
      required: ["title", "timestamp"],
      optional: [],
    },
  };
  const registry: KindRegistry = { kinds: new Map([[kind.governs, kind]]), warnings: [] };
  const initial = await mutateDocument({
    bundle,
    id: "context-notes/actor-with-legacy-clock",
    mode: "create-only",
    registry,
    strict: true,
    actor: "human:alice",
    persistActor: true,
    now: () => "2026-08-20T13:15:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: kind.governs, title: "Actor with legacy clock" },
      body: "# Summary\n",
    }),
  });

  assert.deepEqual(initial.doc.frontmatter.generated, { by: "human:alice" });
  assert.equal(initial.doc.frontmatter.timestamp, "2026-08-20T13:15:00.000Z");

  const verified = await mutateDocument({
    bundle,
    id: "context-notes/actor-with-legacy-clock",
    mode: "replace-document",
    registry,
    strict: true,
    actor: "human:reviewer",
    persistActor: true,
    now: () => "2026-08-21T13:15:00.000Z",
    buildCandidate: (existing) => ({
      frontmatter: {
        ...existing!.frontmatter,
        generated: {
          ...(existing!.frontmatter.generated as object),
          at: "2099-01-01T00:00:00.000Z",
        },
        verified: [{ at: "2026-08-21T12:00:00.000Z", by: "human:reviewer" }],
      },
      body: existing!.body,
    }),
  });

  assert.equal(verified.changed, true);
  assert.notEqual(verified.version, initial.version);
  assert.deepEqual(verified.doc.frontmatter.generated, { by: "human:alice" });
  assert.equal(verified.doc.frontmatter.timestamp, "2026-08-20T13:15:00.000Z");
  assert.equal(verified.doc.frontmatter.superbee_updated_by, "human:reviewer");
  assert.deepEqual(verified.doc.frontmatter.verified, [
    { at: "2026-08-21T12:00:00.000Z", by: "human:reviewer" },
  ]);
  assert.equal((await backend.versions("context-notes/actor-with-legacy-clock")).length, 2);
});

test("v0.2 clock-only patch on a generated-less document remains a no-op without provenance", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const initial = await writeDocVersioned(bundle, {
    id: "notes/imported",
    frontmatter: { type: "Note", title: "Imported" },
    body: "body",
  });

  const result = await mutateDocument({
    bundle,
    id: "notes/imported",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:alice",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: (existing) => ({
      frontmatter: { ...existing!.frontmatter, generated: { at: "2099-01-01T00:00:00Z" } },
      body: existing!.body,
    }),
  });

  assert.equal(result.changed, false);
  assert.equal(result.version, initial.version);
  assert.equal(result.doc.frontmatter.generated, undefined);
  assert.equal(result.doc.frontmatter.superbee_updated_by, undefined);
  assert.equal((await backend.versions("notes/imported")).length, 1);
});

test("v0.2 verification update strips an automatic-only clock from a generated-less document", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const initial = await writeDocVersioned(bundle, {
    id: "notes/imported-verification",
    frontmatter: {
      type: "Note",
      title: "Imported",
      verified: [{ at: "2026-08-01T00:00:00Z", by: "human:first" }],
    },
    body: "body",
  });

  const result = await mutateDocument({
    bundle,
    id: "notes/imported-verification",
    mode: "replace-document",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:reviewer",
    persistActor: true,
    buildCandidate: (existing) => ({
      frontmatter: {
        ...existing!.frontmatter,
        generated: { at: "2099-01-01T00:00:00Z" },
        verified: [
          ...(existing!.frontmatter.verified as unknown[]),
          { at: "2026-08-14T11:00:00Z", by: "human:reviewer" },
        ],
      },
      body: existing!.body,
    }),
  });

  assert.equal(result.changed, true);
  assert.notEqual(result.version, initial.version);
  assert.equal(result.doc.frontmatter.generated, undefined);
  assert.equal(result.doc.frontmatter.superbee_updated_by, "human:reviewer");
  assert.deepEqual(result.doc.frontmatter.verified, [
    { at: "2026-08-01T00:00:00Z", by: "human:first" },
    { at: "2026-08-14T11:00:00Z", by: "human:reviewer" },
  ]);
  assert.equal((await backend.versions("notes/imported-verification")).length, 2);
});

test("v0.2 ignores a valid candidate producer in favor of mutation attribution and rejects invalid identity", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "notes/a",
    frontmatter: {
      type: "Note",
      generated: { at: "2026-08-01T00:00:00Z", by: "https://legacy.example/producer" },
    },
    body: "body",
  });

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/a",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      now: () => "2026-08-14T12:00:00Z",
      buildCandidate: (existing) => ({
        frontmatter: { ...existing!.frontmatter, generated: { at: "2026-08-01T00:00:00Z", by: "not-an-actor" } },
        body: "changed",
      }),
    }),
    (error: unknown) => error instanceof Error && /generated\.by/.test(error.message),
  );

  const changed = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: (existing) => ({
      frontmatter: { ...existing!.frontmatter, generated: { by: "superbee/1.0.0" } },
      body: "changed",
    }),
  });
  assert.deepEqual(changed.doc.frontmatter.generated, {
    at: "2026-08-14T12:00:00Z",
    by: "process:superbee",
  });
});

test("v0.2 unattributed creates cannot adopt a candidate-declared producer", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "notes/unattributed-create",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({
      frontmatter: {
        type: "Note",
        title: "Unattributed",
        generated: { by: "human:mallory" },
      },
      body: "body",
    }),
  });

  assert.deepEqual(result.doc.frontmatter.generated, {
    by: "process:superbee",
    at: "2026-08-14T12:00:00Z",
  });
});

test("v0.2 resolved mutation actor overrides a valid candidate-declared producer", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "notes/attributed-create",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:alice",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({
      frontmatter: {
        type: "Note",
        title: "Attributed",
        generated: { by: "human:mallory" },
      },
      body: "body",
    }),
  });

  assert.deepEqual(result.doc.frontmatter.generated, {
    by: "human:alice",
    at: "2026-08-14T12:00:00Z",
  });
  assert.equal(result.doc.frontmatter.superbee_updated_by, "human:alice");
});

test("v0.2 rejects a non-conforming mutation actor before writing", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/invalid-actor",
      mode: "create-only",
      registry: EMPTY_REGISTRY,
      strict: false,
      actor: "codex-root",
      persistActor: true,
      buildCandidate: () => ({ frontmatter: { type: "Note", title: "Invalid" }, body: "" }),
    }),
    (error: unknown) => error instanceof Error
      && /mutation actor 'codex-root'/.test(error.message)
      && /human:<id>/.test(error.message),
  );

  assert.deepEqual(await backend.list(), []);
});

test("v0.2 bundle-local Kinds may explicitly retain required timestamp and actor extensions", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const kind: KindConvention = {
    id: "conventions/note",
    title: "Note",
    governs: "Note",
    fields: {
      required: ["title", "timestamp", "actor"],
      optional: [],
      values: {},
      terminal: {},
      descriptions: {},
    },
  };
  const registry: KindRegistry = { kinds: new Map([["Note", kind]]), warnings: [] };
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry,
    strict: true,
    actor: "openai/codex",
    persistActor: true,
    now: () => "2026-08-14T12:00:00Z",
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "body" }),
  });
  assert.equal(result.doc.frontmatter.timestamp, "2026-08-14T12:00:00Z");
  assert.equal(result.doc.frontmatter.actor, "openai/codex");
  assert.equal(result.doc.frontmatter.superbee_updated_by, "openai/codex");
});

test("strict kind rejection is typed, happens after timestamp defaulting, and performs no write", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const noteKind: KindConvention = {
    id: "conventions/note",
    title: "Note",
    governs: "Note",
    fields: {
      required: ["title", "timestamp", "status"],
      optional: [],
      values: {},
      terminal: {},
      descriptions: {},
    },
  };
  const registry: KindRegistry = { kinds: new Map([["Note", noteKind]]), warnings: [] };

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/a",
      mode: "create-only",
      registry,
      strict: true,
      buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "body" }),
    }),
    (error: unknown) =>
      error instanceof KindConformanceError
      && error.violations.some((warning) => warning.field === "status")
      && !error.violations.some((warning) => warning.field === "timestamp"),
  );

  assert.deepEqual(await backend.list(), []);
});

test("writes propagate actor attribution and return the actual persisted head version", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "mike/codex",
    persistActor: true,
    buildCandidate: () => candidate("A", "body"),
  });

  const head = await readDocVersioned(bundle, "notes/a");
  const history = await backend.versions("notes/a");
  assert.equal(result.changed, true);
  assert.equal(result.version, head.version);
  assert.equal(result.doc.frontmatter.actor, "mike/codex");
  assert.equal(history[0]!.actor, "mike/codex");
});

test("overwrite re-reads after a CAS race and returns its final persisted receipt", async () => {
  const backend = new RaceOnceBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "base") });
  backend.raceNextWrite("notes/a", { id: "notes/a", ...candidate("A", "base|theirs") });

  const seen: string[] = [];
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "mike/codex",
    buildCandidate: (existing) => {
      seen.push(existing!.body);
      return candidate("A", `${existing!.body}|mine`);
    },
  });

  const head = await readDocVersioned(bundle, "notes/a");
  assert.deepEqual(seen, ["base\n", "base|theirs\n"]);
  assert.equal(result.changed, true);
  assert.equal(result.doc.body, "base|theirs\n|mine\n");
  assert.equal(result.version, head.version);
  assert.deepEqual(result.warnings, []);
  assert.equal((await backend.versions("notes/a"))[0]?.actor, "mike/codex");
});

test("overwrite returns changed:false and preserves the head when the normalized candidate is identical", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const initial = await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "same") });

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    buildCandidate: (existing) => ({
      frontmatter: structuredClone(existing!.frontmatter),
      body: existing!.body,
    }),
  });

  assert.equal(result.changed, false);
  assert.equal(result.version, initial.version);
  assert.equal((await backend.versions("notes/a")).length, 1);
  assert.deepEqual(result.warnings, []);
});

test("overwrite does not create a revision solely to change advisory actor attribution", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const initial = await writeDocVersioned(bundle, {
    id: "notes/a",
    frontmatter: { ...candidate("A", "same").frontmatter, actor: "alice" },
    body: "same",
  }, { actor: "alice" });

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "bob",
    persistActor: true,
    buildCandidate: () => candidate("A", "same"),
  });

  assert.equal(result.changed, false);
  assert.equal(result.version, initial.version);
  assert.equal(result.doc.frontmatter.actor, "alice");
  assert.equal((await backend.versions("notes/a")).length, 1);
});

test("v0.2 overwrite ignores automatic attribution and clock changes only when all authored content is unchanged", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const created = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:alice",
    persistActor: true,
    now: () => "2026-08-19T00:00:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: "Note", title: "A", generated: { by: "process:superbee" } },
      body: "same",
    }),
  });

  const noop = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:bob",
    persistActor: true,
    now: () => "2026-08-20T00:00:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: "Note", title: "A" },
      body: "same",
    }),
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.version, created.version);
  assert.equal(noop.doc.frontmatter.superbee_updated_by, "human:alice");
  assert.deepEqual(noop.doc.frontmatter.generated, {
    by: "human:alice",
    at: "2026-08-19T00:00:00.000Z",
  });

  const changed = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:bob",
    persistActor: true,
    now: () => "2026-08-20T00:00:00.000Z",
    buildCandidate: () => ({
      frontmatter: { type: "Note", title: "B", generated: { by: "human:alice" } },
      body: "same",
    }),
  });
  assert.equal(changed.changed, true);
  assert.equal(changed.doc.frontmatter.superbee_updated_by, "human:bob");
  assert.deepEqual(changed.doc.frontmatter.generated, {
    by: "human:bob",
    at: "2026-08-20T00:00:00.000Z",
  });
});

test("overwrite compares an explicitly supplied timestamp but ignores an automatic default", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const initial = await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "same") });

  const automatic = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    now: () => "2026-08-20T00:00:00.000Z",
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "same" }),
  });
  assert.equal(automatic.changed, false);
  assert.equal(automatic.version, initial.version);

  const equivalentExplicit = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    compareTimestamp: true,
    buildCandidate: () => candidate("A", "same", "2026-07-16T00:00:00Z"),
  });
  assert.equal(equivalentExplicit.changed, false);
  assert.equal(equivalentExplicit.version, initial.version);

  const explicit = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    compareTimestamp: true,
    buildCandidate: () => candidate("A", "same", "2026-08-20T00:00:00.000Z"),
  });
  assert.equal(explicit.changed, true);
  assert.notEqual(explicit.version, initial.version);
});

test("v0.2 overwrite compares equivalent explicit timestamp spellings by instant", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const initial = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    now: () => "2026-08-20T00:00:00.000Z",
    buildCandidate: () => candidate("A", "same", "2026-07-16T00:00:00.000Z"),
  });

  const equivalent = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "overwrite",
    registry: EMPTY_REGISTRY,
    strict: false,
    compareTimestamp: true,
    now: () => "2026-08-21T00:00:00.000Z",
    buildCandidate: () => candidate("A", "same", "2026-07-16T00:00:00Z"),
  });

  assert.equal(equivalent.changed, false);
  assert.equal(equivalent.version, initial.version);
  assert.equal((await backend.versions("notes/a")).length, 1);
});

test("onAbsent:create retries an expect-absent patch against a concurrent creator", async () => {
  const backend = new RaceOnceBackend();
  const bundle = bundleFor(backend);
  backend.raceNextWrite("notes/a", { id: "notes/a", ...candidate("A", "theirs") });

  const seen: Array<string | undefined> = [];
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    onAbsent: "create",
    buildCandidate: (existing) => {
      seen.push(existing?.body);
      return candidate("A", existing ? `${existing.body}|mine` : "mine");
    },
  });

  assert.deepEqual(seen, [undefined, "theirs\n"]);
  assert.equal(result.doc.body, "theirs\n|mine\n");
  assert.equal(result.version, (await readDocVersioned(bundle, "notes/a")).version);
});

test("maxAttempts bounds ordinary document retries", async () => {
  const backend = new RaceEveryWriteBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "base") });
  backend.startRacing();

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/a",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      maxAttempts: 2,
      buildCandidate: (existing) => candidate("A", `${existing!.body}|mine`),
    }),
    VersionConflict,
  );

  assert.equal(backend.writeAttempts, 2);
});

test("non-ENOENT read failures propagate unchanged", async () => {
  for (const failure of [new Error("backend unavailable"), null]) {
    const bundle = bundleFor(new ReadFailureBackend(failure));
    await assert.rejects(
      () => mutateDocument({
        bundle,
        id: "notes/a",
        mode: "patch",
        registry: EMPTY_REGISTRY,
        strict: false,
        buildCandidate: () => candidate("A", "body"),
      }),
      (error: unknown) => error === failure,
    );
  }
});

test("array-valued frontmatter participates structurally in complete-document no-op detection", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "notes/a",
    frontmatter: {
      type: "Note",
      title: "A",
      tags: ["alpha", "beta"],
      emptyArray: [],
      secondEmptyArray: [],
      thirdEmptyArray: [],
      metadata: {},
      timestamp: "2026-07-16T00:00:00.000Z",
    },
    body: "same",
  });

  const patchFrontmatter = (update: (frontmatter: Record<string, unknown>) => void) =>
    mutateDocument({
      bundle,
      id: "notes/a",
      mode: "replace-document",
      registry: EMPTY_REGISTRY,
      strict: false,
      buildCandidate: (existing) => {
        const frontmatter = structuredClone(existing!.frontmatter) as Record<string, unknown>;
        update(frontmatter);
        return { frontmatter, body: existing!.body };
      },
    });

  const equal = await patchFrontmatter(() => undefined);
  assert.equal(equal.changed, false);
  assert.deepEqual(equal.warnings, []);

  const oneElementChanged = await patchFrontmatter((frontmatter) => {
    frontmatter.tags = ["alpha", "gamma"];
  });
  assert.equal(oneElementChanged.changed, true);

  const lengthChanged = await patchFrontmatter((frontmatter) => {
    frontmatter.tags = ["alpha"];
  });
  assert.equal(lengthChanged.changed, true);

  const arrayToObject = await patchFrontmatter((frontmatter) => {
    frontmatter.tags = {};
  });
  assert.equal(arrayToObject.changed, true);

  const emptyArrayToEmptyObject = await patchFrontmatter((frontmatter) => {
    frontmatter.emptyArray = {};
  });
  assert.equal(emptyArrayToEmptyObject.changed, true);

  const emptyArrayToNonemptyArray = await patchFrontmatter((frontmatter) => {
    frontmatter.secondEmptyArray = ["new"];
  });
  assert.equal(emptyArrayToNonemptyArray.changed, true);

  const emptyArrayToArrayLikeObject = await patchFrontmatter((frontmatter) => {
    frontmatter.thirdEmptyArray = { length: 0 };
  });
  assert.equal(emptyArrayToArrayLikeObject.changed, true);

  const objectToPrimitive = await patchFrontmatter((frontmatter) => {
    frontmatter.metadata = 1;
  });
  assert.equal(objectToPrimitive.changed, true);
});

test("persistActor without an actor does not synthesize an actor field", async () => {
  const backend = new MemoryBackend();
  const result = await mutateDocument({
    bundle: bundleFor(backend),
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    persistActor: true,
    buildCandidate: () => candidate("A", "body"),
  });

  assert.equal(Object.prototype.hasOwnProperty.call(result.doc.frontmatter, "actor"), false);
});

test("v0.2 persistActor without an actor does not synthesize either attribution spelling", async () => {
  const backend = new MemoryBackend();
  const result = await mutateDocument({
    bundle: await v02BundleFor(backend),
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    persistActor: true,
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "body" }),
  });

  assert.equal(Object.prototype.hasOwnProperty.call(result.doc.frontmatter, "actor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(result.doc.frontmatter, "superbee_updated_by"), false);
});

test("a real unattributed v0.2 mutation clears stale portable attribution while a no-op preserves bytes", async () => {
  const backend = new MemoryBackend();
  const bundle = await v02BundleFor(backend);
  const created = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:alice",
    persistActor: true,
    buildCandidate: () => ({ frontmatter: { type: "Note", title: "A" }, body: "before" }),
  });

  const noop = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "human:bob",
    persistActor: true,
    buildCandidate: (existing) => ({ frontmatter: { ...existing!.frontmatter }, body: existing!.body }),
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.version, created.version);
  assert.equal(noop.doc.frontmatter.superbee_updated_by, "human:alice");
  assert.equal((noop.doc.frontmatter.generated as { by?: string }).by, "human:alice");

  const changed = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    persistActor: true,
    buildCandidate: (existing) => ({ frontmatter: { ...existing!.frontmatter }, body: "after" }),
  });
  assert.equal(changed.changed, true);
  assert.equal(changed.doc.frontmatter.superbee_updated_by, undefined);
  assert.equal((await backend.versions("notes/a"))[0]?.actor, defaultActor());
});

test("typed document mutation failures carry stable consumer-facing metadata", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/missing",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      buildCandidate: () => candidate("A", "body"),
    }),
    (error: unknown) => {
      assert.ok(error instanceof DocumentNotFoundError);
      assert.equal(error.name, "DocumentNotFoundError");
      assert.equal(error.id, "notes/missing");
      assert.equal(error.message, "no concept document at id 'notes/missing'");
      return true;
    },
  );

  const noteKind: KindConvention = {
    id: "conventions/note",
    title: "Note",
    governs: "Note",
    fields: {
      required: ["title", "timestamp", "status"],
      optional: [],
      values: {},
      terminal: {},
      descriptions: {},
    },
  };
  const registry: KindRegistry = { kinds: new Map([["Note", noteKind]]), warnings: [] };
  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "notes/invalid",
      mode: "create-only",
      registry,
      strict: true,
      buildCandidate: () => ({ frontmatter: { type: "Note" }, body: "body" }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof KindConformanceError);
      assert.equal(error.name, "KindConformanceError");
      assert.equal(error.id, "notes/invalid");
      assert.equal(error.governs, "Note");
      assert.ok(error.violations.length >= 2);
      assert.equal(
        error.message,
        `'notes/invalid' does not satisfy the 'Note' kind: ${error.violations.map((warning) => warning.message).join("; ")}`,
      );
      return true;
    },
  );
});

test("non-strict patch returns kind warnings from the winning write decision", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "base") });
  const noteKind: KindConvention = {
    id: "conventions/note",
    title: "Note",
    governs: "Note",
    fields: {
      required: ["title", "timestamp", "status"],
      optional: [],
      values: {},
      terminal: {},
      descriptions: {},
    },
  };

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: { kinds: new Map([["Note", noteKind]]), warnings: [] },
    strict: false,
    buildCandidate: (existing) => {
      const frontmatter = { ...existing!.frontmatter };
      delete frontmatter.title;
      return { frontmatter, body: "changed" };
    },
  });

  assert.equal(result.changed, true);
  assert.ok(result.warnings.some((warning) => warning.field === "title"));
  assert.ok(result.warnings.some((warning) => warning.field === "status"));
});

// ── mutation-survivor pins (core-survivor-triage unit) ────────────────────────
// Red-proven pins for Stryker survivors from the first full core mutation report.

// kills: document-mutation.ts:148:20 LogicalOperator #853
// kills: document-mutation.ts:148:37 StringLiteral #854
// kills: document-mutation.ts:199:11 ConditionalExpression #899
test("pin: a patch of a MISSING doc fails typed by default (onAbsent defaults to 'fail') and writes nothing", async () => {
  const { DocumentNotFoundError } = await import("../src/document-mutation.js");
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "missing/doc",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      buildCandidate: () => candidate("X", "x"),
    }),
    DocumentNotFoundError,
  );
  assert.deepEqual(await backend.list(), []);
});

// kills: document-mutation.ts:118:7 ConditionalExpression #830
// kills: document-mutation.ts:149:28 LogicalOperator #855
// kills: document-mutation.ts:228:34 BooleanLiteral #928
test("pin: compareTimestamp:true makes a timestamp-only refresh a REAL write", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "same") });

  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    compareTimestamp: true,
    buildCandidate: (existing) => ({
      frontmatter: { ...existing!.frontmatter, timestamp: "2026-07-17T00:00:00.000Z" },
      body: existing!.body,
    }),
  });

  assert.equal(result.changed, true);
  assert.equal(result.doc.frontmatter.timestamp, "2026-07-17T00:00:00.000Z");
  assert.equal((await backend.versions("notes/a")).length, 2);
});

// kills: document-mutation.ts:129:7 LogicalOperator #834
// kills: document-mutation.ts:150:45 BooleanLiteral #858
test("explicit persistActor:false leaves frontmatter alone while history backends record the writer", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "create-only",
    registry: EMPTY_REGISTRY,
    strict: false,
    actor: "alice",
    persistActor: false,
    buildCandidate: () => candidate("A", "body"),
  });
  assert.equal(Object.prototype.hasOwnProperty.call(result.doc.frontmatter, "actor"), false);
  assert.equal((await backend.versions("notes/a"))[0]?.actor, "alice"); // attribution still rides the WRITE, not the doc
});

// kills: document-mutation.ts:203:22 ConditionalExpression #910
test("pin: hard CAS with the CURRENT head version succeeds in one shot", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const current = (await writeDocVersioned(bundle, { id: "notes/a", ...candidate("A", "v1") })).version;
  const result = await mutateDocument({
    bundle,
    id: "notes/a",
    mode: "patch",
    registry: EMPTY_REGISTRY,
    strict: false,
    expectedVersion: current,
    buildCandidate: (existing) => ({ frontmatter: { ...existing!.frontmatter }, body: "v2" }),
  });
  assert.equal(result.changed, true);
  assert.equal(result.doc.body, "v2\n");
});

// kills: document-mutation.ts:97:7 ConditionalExpression #781
// kills: document-mutation.ts:97:7 EqualityOperator #783
// kills: document-mutation.ts:102:7 ConditionalExpression #802
// kills: document-mutation.ts:102:7 ConditionalExpression #807
// kills: document-mutation.ts:102:7 LogicalOperator #808
// kills: document-mutation.ts:102:17 ConditionalExpression #809
// kills: document-mutation.ts:107:12 ConditionalExpression #816
// kills: document-mutation.ts:107:12 ConditionalExpression #819
// kills: document-mutation.ts:107:45 MethodExpression #821
test("pin: a frontmatter-only structural change is a REAL change — added keys, one-of-two changed, null→{} and 1→{}", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  const ts = "2026-07-16T00:00:00.000Z";
  await writeDocVersioned(bundle, {
    id: "notes/a",
    frontmatter: { type: "Note", title: "A", timestamp: ts, extra: null, num: 1 },
    body: "same",
  });

  const patch = (mutate: (fm: Record<string, unknown>) => void) =>
    mutateDocument({
      bundle,
      id: "notes/a",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      buildCandidate: (existing) => {
        const fm = { ...existing!.frontmatter } as Record<string, unknown>;
        mutate(fm);
        return { frontmatter: fm, body: existing!.body };
      },
    });

  const added = await patch((fm) => { fm.added = "new"; });
  assert.equal(added.changed, true);
  assert.equal(added.doc.frontmatter.added, "new");

  const oneOfTwo = await patch((fm) => { fm.title = "B"; });
  assert.equal(oneOfTwo.changed, true);
  assert.equal(oneOfTwo.doc.frontmatter.title, "B");

  const nullToObject = await patch((fm) => { fm.extra = {}; });
  assert.equal(nullToObject.changed, true);
  assert.deepEqual(nullToObject.doc.frontmatter.extra, {});

  const numToObject = await patch((fm) => { fm.num = {}; });
  assert.equal(numToObject.changed, true);
  assert.deepEqual(numToObject.doc.frontmatter.num, {});
});

// kills: document-mutation.ts:140:7 LogicalOperator #844
// kills: document-mutation.ts:140:7 LogicalOperator #846
// kills: document-mutation.ts:140:25 ConditionalExpression #847
// kills: document-mutation.ts:140:25 EqualityOperator #848
test("pin: the strict kind gate only throws for strict AND governed AND violating — conforming strict writes and non-strict violations pass", async () => {
  const noteKind: KindConvention = {
    id: "conventions/note",
    title: "Note",
    governs: "Note",
    fields: { required: ["title", "timestamp"], optional: [], values: {}, terminal: {}, descriptions: {} },
  };
  const registry: KindRegistry = { kinds: new Map([["Note", noteKind]]), warnings: [] };

  // strict + governed + CONFORMING → succeeds.
  {
    const backend = new MemoryBackend();
    const bundle = bundleFor(backend);
    const result = await mutateDocument({
      bundle,
      id: "notes/ok",
      mode: "create-only",
      registry,
      strict: true,
      buildCandidate: () => candidate("A", "body"),
    });
    assert.equal(result.changed, true);
    assert.deepEqual(result.warnings, []);
  }

  // NON-strict + governed + VIOLATING → warns, never throws.
  {
    const backend = new MemoryBackend();
    const bundle = bundleFor(backend);
    const result = await mutateDocument({
      bundle,
      id: "notes/warned",
      mode: "create-only",
      registry,
      strict: false,
      buildCandidate: () => ({ frontmatter: { type: "Note" }, body: "no title" }),
    });
    assert.equal(result.changed, true);
    assert.ok(result.warnings.length > 0);
  }
});

// ── monotone conformance ratchet on overwrite ─────────────
//
// A survey found 1494 pass / 1 fail against main. Rule: in the
// OVERWRITE branch's `decide`, when NOT strict AND an existing doc is present AND that
// existing doc already conforms to ITS OWN governing kind (zero warnings), a candidate that
// violates ITS OWN — possibly retyped — kind throws `KindConformanceError` instead of writing
// with warnings. An existing document with conformance debt keeps lenient staging behavior.
// `promote` uses replace-document with hard CAS, so its strict flag controls Kind rejection.

const TASK_KIND: KindConvention = {
  id: "conventions/task",
  title: "Task",
  governs: "Task",
  fields: {
    required: ["title", "status"],
    optional: ["assignee"],
    values: {},
    terminal: {},
    descriptions: {},
  },
};

const NOTE_KIND: KindConvention = {
  id: "conventions/note",
  title: "Note",
  governs: "Note",
  fields: { required: ["title", "timestamp"], optional: [], values: {}, terminal: {}, descriptions: {} },
};

const TASK_NOTE_REGISTRY: KindRegistry = {
  kinds: new Map([["Task", TASK_KIND], ["Note", NOTE_KIND]]),
  warnings: [],
};

for (const mode of ["overwrite", "patch", "replace-document"] as const) {
  test(`preparation agreement: only overwrite ratchets a conforming document (${mode})`, async () => {
    const existing: OkfDocument = {
      id: "tasks/prepared", frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-16T00:00:00.000Z" }, body: "same\n",
    };
    const raw = { frontmatter: { type: "Task", title: "T", timestamp: "2026-07-16T00:00:00.000Z" }, body: "same" };
    const prepare = () => prepareDocumentMutationCandidate(existing, raw, {
      mode, id: existing.id, registry: TASK_NOTE_REGISTRY, strict: false, okfVersion: "0.1",
    });
    const backend = new MemoryBackend();
    const bundle = bundleFor(backend);
    const initial = await writeDocVersioned(bundle, existing);
    const mutate = () => mutateDocument({
      bundle, mode, id: existing.id, registry: TASK_NOTE_REGISTRY, strict: false, buildCandidate: () => raw,
    });
    if (mode === "overwrite") {
      const refusesMissingStatus = (error: unknown) => error instanceof KindConformanceError
        && error.violations.some(warning => warning.field === "status");
      assert.throws(prepare, refusesMissingStatus);
      await assert.rejects(mutate, refusesMissingStatus);
      assert.equal((await backend.read(existing.id)).version, initial.version);
    } else {
      const prepared = prepare();
      assert.equal(prepared.changed, true);
      assert.equal(prepared.candidate.frontmatter.status, undefined);
      assert.ok(prepared.warnings.some(warning => warning.field === "status"));
      const result = await mutate();
      assert.equal(result.changed, true);
      assert.equal(result.doc.frontmatter.status, undefined);
      assert.ok(result.warnings.some(warning => warning.field === "status"));
      assert.notEqual(result.version, initial.version);
    }
  });
}

// (a) conforming existing + regressing candidate → KindConformanceError.
test("overwrite ratchet: a candidate that drops a REQUIRED field off an already-conforming existing Task is REFUSED, not warned", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/a",
    frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-16T00:00:00.000Z" },
    body: "b",
  });

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "tasks/a",
      mode: "overwrite",
      registry: TASK_NOTE_REGISTRY,
      strict: false,
      buildCandidate: () => ({
        frontmatter: { type: "Task", title: "T", timestamp: "2026-07-17T00:00:00.000Z" },
        body: "b",
      }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof KindConformanceError);
      assert.equal(error.governs, "Task");
      assert.ok(error.violations.some((warning) => warning.field === "status"));
      return true;
    },
  );

  // Refused: the existing conforming doc is untouched.
  const after = await readDocVersioned(bundle, "tasks/a");
  assert.equal(after.doc.frontmatter.status, "todo");
  assert.equal((await backend.versions("tasks/a")).length, 1);
});

// (b) never-conformed existing + still-nonconforming candidate → writes with warnings (staging pin).
test("overwrite ratchet: a NEVER-conforming existing Task (missing status from the start) keeps lenient staging — still-nonconforming candidate writes with warnings", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/b",
    frontmatter: { type: "Task", title: "T1", timestamp: "2026-07-16T00:00:00.000Z" }, // status missing — never conformed
    body: "b",
  });

  const result = await mutateDocument({
    bundle,
    id: "tasks/b",
    mode: "overwrite",
    registry: TASK_NOTE_REGISTRY,
    strict: false,
    buildCandidate: () => ({
      frontmatter: { type: "Task", title: "T2", timestamp: "2026-07-17T00:00:00.000Z" }, // still no status
      body: "b2",
    }),
  });

  assert.equal(result.changed, true);
  assert.equal(result.doc.frontmatter.title, "T2");
  assert.ok(result.warnings.some((warning) => warning.field === "status"));
});

// (c) conforming existing + candidate dropping only OPTIONAL fields → writes, no throw.
// `assignee` is declared OPTIONAL on Task — validateAgainstKind never warns on a missing optional
// field, so the candidate still conforms fully (warnings stay empty) and the ratchet never fires.
test("overwrite ratchet: dropping only an OPTIONAL field off a conforming Task writes cleanly — conformance survives, the ratchet never fires", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/c",
    frontmatter: {
      type: "Task",
      title: "T",
      status: "todo",
      assignee: "alice",
      timestamp: "2026-07-16T00:00:00.000Z",
    },
    body: "b",
  });

  const result = await mutateDocument({
    bundle,
    id: "tasks/c",
    mode: "overwrite",
    registry: TASK_NOTE_REGISTRY,
    strict: false,
    buildCandidate: () => ({
      // assignee (optional) dropped; title + status (both required) still present.
      frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-17T00:00:00.000Z" },
      body: "b",
    }),
  });

  assert.equal(result.changed, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(Object.prototype.hasOwnProperty.call(result.doc.frontmatter, "assignee"), false);
});

// (d) retype conforming-governed → UNGOVERNED type → writes (the documented escape pin).
test("overwrite ratchet: retyping a conforming Task to an UNGOVERNED type is a visible escape — writes, no throw", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/d",
    frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-16T00:00:00.000Z" },
    body: "b",
  });

  const result = await mutateDocument({
    bundle,
    id: "tasks/d",
    mode: "overwrite",
    registry: TASK_NOTE_REGISTRY,
    strict: false,
    buildCandidate: () => ({
      frontmatter: { type: "Freeform", note: "no kind governs this" }, // ungoverned — no convention declares "Freeform"
      body: "b2",
    }),
  });

  assert.equal(result.changed, true);
  assert.equal(result.doc.frontmatter.type, "Freeform");
  assert.deepEqual(result.warnings, []);
});

// (e) retype conforming-A → nonconforming-B → refuses.
test("overwrite ratchet: retyping a conforming Task into a NON-conforming Note (dropping Note's own required title) is refused", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/e",
    frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-16T00:00:00.000Z" },
    body: "b",
  });

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "tasks/e",
      mode: "overwrite",
      registry: TASK_NOTE_REGISTRY,
      strict: false,
      buildCandidate: () => ({
        frontmatter: { type: "Note", timestamp: "2026-07-17T00:00:00.000Z" }, // Note requires title too — missing
        body: "b2",
      }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof KindConformanceError);
      assert.equal(error.governs, "Note");
      assert.ok(error.violations.some((warning) => warning.field === "title"));
      return true;
    },
  );

  const after = await readDocVersioned(bundle, "tasks/e");
  assert.equal(after.doc.frontmatter.type, "Task");
});

// Conventions-free byte-identity: the rule needs a non-empty registry to ever fire (`conforms`
// always returns false when no kind is declared) — a bundle with NO kind conventions gets
// byte-identical overwrite behavior to before this unit, even for a "regressing" candidate.
test("overwrite ratchet: a conventions-free registry never fires the ratchet — byte-identical lenient overwrite behavior", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/f",
    frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-16T00:00:00.000Z" },
    body: "b",
  });

  const result = await mutateDocument({
    bundle,
    id: "tasks/f",
    mode: "overwrite",
    registry: EMPTY_REGISTRY, // no Convention docs loaded — a cheap list-of-nothing
    strict: false,
    buildCandidate: () => ({
      frontmatter: { type: "Task", title: "T", timestamp: "2026-07-17T00:00:00.000Z" }, // drops "status" too
      body: "b2",
    }),
  });

  assert.equal(result.changed, true);
  assert.equal(result.doc.frontmatter.title, "T");
  assert.equal(Object.prototype.hasOwnProperty.call(result.doc.frontmatter, "status"), false);
  assert.deepEqual(result.warnings, []);
});

// `doc write --strict` behavior unchanged: strict already threw (inside validateCandidate, before
// the ratchet's own check ever runs — guarded by `!opts.strict`) — pin one strict overwrite case
// against an ALREADY-CONFORMING existing doc to prove no double-throw and no changed message
// versus the pre-existing strict contract (`strict kind rejection is typed...` test above, same
// message shape for create-only).
test("overwrite ratchet: --strict over an already-conforming existing doc still throws the ORIGINAL strict-path error — one throw, unchanged message", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  await writeDocVersioned(bundle, {
    id: "tasks/g",
    frontmatter: { type: "Task", title: "T", status: "todo", timestamp: "2026-07-16T00:00:00.000Z" },
    body: "b",
  });

  await assert.rejects(
    () => mutateDocument({
      bundle,
      id: "tasks/g",
      mode: "overwrite",
      registry: TASK_NOTE_REGISTRY,
      strict: true,
      buildCandidate: () => ({
        frontmatter: { type: "Task", title: "T", timestamp: "2026-07-17T00:00:00.000Z" }, // drops status
        body: "b2",
      }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof KindConformanceError);
      assert.equal(error.name, "KindConformanceError");
      assert.equal(error.id, "tasks/g");
      assert.equal(error.governs, "Task");
      assert.equal(
        error.message,
        `'tasks/g' does not satisfy the 'Task' kind: ${error.violations.map((warning) => warning.message).join("; ")}`,
      );
      return true;
    },
  );

  // No write happened at all (strict throws before the write attempt, exactly as pre-unit).
  assert.equal((await backend.versions("tasks/g")).length, 1);
});

// ── raw-conformance alignment ─────────────────────────────────
//
// PR #119 review finding 1 (MEDIUM, empirical): the ratchet's `conforms()` used to validate a
// write-normalized clone of `existing` (timestamp defaulted per kinds.ts's one-validator rule)
// while `status`'s `conformance_debt` validates the RAW frontmatter — so an externally-authored
// doc missing a kind-required timestamp counted as DEBT to `status` yet CONFORMING to the
// ratchet, earning an over-strict refusal where staging leniency should apply. `conforms()` now
// validates the raw existing frontmatter (no timestamp defaulting); the candidate side is
// unaffected (still write-normalized, per `validateCandidate`).

// Reviewer's exact probe: an externally-authored doc missing a kind-required timestamp, then a
// dropping overwrite → writes with warnings, NOT refused (staging leniency restored).
// RED-PROOF: restoring the ratchet's old defaulting behavior (calling
// `defaultTimestampAndValidateAgainstRegistry` on a clone of `existing` inside `conforms()`,
// instead of `validateAgainstKind` on the raw frontmatter) makes this test fail — the defaulted
// clone would look conforming (timestamp back-filled), the ratchet would fire, and the write
// would throw `KindConformanceError` instead of succeeding with warnings.
test("overwrite ratchet: an externally-authored existing doc missing a kind-required timestamp keeps lenient staging on a dropping overwrite", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  // Externally-authored: written straight to the BACKEND, bypassing `writeDocVersioned`'s
  // bundle-level timestamp guarantee (bundle.ts:131-139 defaults `timestamp` on every engine
  // write) — the same raw, never-normalized shape a hand-authored bundle doc arrives in.
  await backend.write("notes/ext", {
    id: "notes/ext",
    frontmatter: { type: "Note", title: "External" }, // timestamp MISSING — raw, never defaulted
    body: "b",
  });

  const result = await mutateDocument({
    bundle,
    id: "notes/ext",
    mode: "overwrite",
    registry: TASK_NOTE_REGISTRY,
    strict: false,
    buildCandidate: () => ({
      frontmatter: { type: "Note" }, // drops title too — still nonconforming, but a WRITE, not a throw
      body: "b2",
    }),
  });

  assert.equal(result.changed, true);
  assert.ok(result.warnings.some((warning) => warning.field === "title"));
});

// Cross-surface agreement pin: the SAME fixture that counts as debt to `status`'s
// `conformance_debt` (validateAgainstKind on the raw doc, packages/cli/src/commands/status.ts)
// also gets ratchet leniency — the two surfaces no longer disagree about this doc.
test("cross-surface agreement: a fixture that counts as status's conformance_debt also gets ratchet leniency, not an over-strict refusal", async () => {
  const backend = new MemoryBackend();
  const bundle = bundleFor(backend);
  // Written straight to the backend (see the probe test above) — bypasses `writeDocVersioned`'s
  // bundle-level timestamp guarantee so the fixture stays raw/never-normalized.
  await backend.write("notes/agree", {
    id: "notes/agree",
    frontmatter: { type: "Note", title: "External" }, // timestamp MISSING — raw external fixture
    body: "b",
  });

  // status's own mechanism: validateAgainstKind on the RAW read doc, no timestamp defaulting —
  // a doc failing this is exactly what status counts toward conformance_debt.
  const { doc: rawDoc } = await readDocVersioned(bundle, "notes/agree");
  const statusWarnings = validateAgainstKind(rawDoc, NOTE_KIND);
  assert.ok(statusWarnings.some((warning) => warning.field === "timestamp"));

  // The SAME fixture must get ratchet leniency: a dropping overwrite writes with warnings, not
  // a refusal — proving the two surfaces now agree about this exact doc.
  const result = await mutateDocument({
    bundle,
    id: "notes/agree",
    mode: "overwrite",
    registry: TASK_NOTE_REGISTRY,
    strict: false,
    buildCandidate: () => ({ frontmatter: { type: "Note" }, body: "b2" }), // drops title too
  });
  assert.equal(result.changed, true);
  assert.ok(result.warnings.some((warning) => warning.field === "title"));
});

test("identified create-only forwards the original request identity and rejects other modes before effects", async () => {
  class Capturing extends MemoryBackend {
    writes: WriteOptions[] = [];
    override async write(id: ConceptId, doc: OkfDocument, opts?: WriteOptions) {
      this.writes.push(structuredClone(opts ?? {})); return super.write(id, doc, opts);
    }
  }
  const backend = new Capturing(), bundle = await v02BundleFor(backend);
  const requestId = "08b763aa-504a-4c60-895f-02c67fd93731";
  await mutateDocument({ bundle, id: "notes/identified", registry: EMPTY_REGISTRY, strict: true,
    mode: "create-only", requestId, buildCandidate: () => candidate("Identified", "") });
  assert.equal(backend.writes.length, 1); assert.equal(backend.writes[0]!.requestId, requestId);
  assert.equal(backend.writes[0]!.expectedVersion, null);
  for (const mode of ["patch", "overwrite", "replace-document"] as const) await assert.rejects(mutateDocument({ bundle, id: "notes/identified", registry: EMPTY_REGISTRY, strict: true, mode, requestId, buildCandidate: () => candidate("Bad", "") }), /requestId requires/);
  await assert.rejects(mutateDocument({ bundle, id: "notes/bad", registry: EMPTY_REGISTRY, strict: true, mode: "create-only", requestId: "bad id", buildCandidate: () => candidate("Bad", "") }), /requestId requires/);
  assert.equal(backend.writes.length, 1);
});
