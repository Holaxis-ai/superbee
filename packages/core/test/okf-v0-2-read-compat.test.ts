/**
 * A hand-authored, producer-conforming OKF v0.2 bundle pins the read contract
 * independently from Superbee's authoring path. Read the fixture without mutation and
 * compare the filesystem with a memory import. A separate test pins preservation
 * of unusual legacy actor spellings.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  backendFor,
  query,
  queryEdges,
  queryHeads,
  readDocVersioned,
} from "../src/bundle.js";
import { mutateDocument } from "../src/document-mutation.js";
import { MemoryBackend } from "../src/memory-backend.js";
import type { KindRegistry } from "../src/kinds.js";
import type { Bundle } from "../src/types.js";
import { contentVersion, versionOfBytes } from "../src/versioning.js";

const fixtureRoot = fileURLToPath(new URL("./fixtures/okf-v0.2", import.meta.url));
const localBundle: Bundle = { root: fixtureRoot };
const EMPTY_REGISTRY: KindRegistry = { kinds: new Map(), warnings: [] };

async function memoryBundle(): Promise<Bundle> {
  const backend = new MemoryBackend();
  const root = await backendFor(localBundle).readReserved("", "index.md");
  await backend.writeReserved("", "index.md", root!.content);
  for (const doc of await query(localBundle)) await backend.write(doc.id, doc);
  return { root: "mem://okf-v0.2-fixture", backend };
}

test("OKF v0.2 fixture: root version and ordinary documents read identically through filesystem and memory paths", async () => {
  const memory = await memoryBundle();
  const localIndex = await backendFor(localBundle).readReserved("", "index.md");
  const memoryIndex = await backendFor(memory).readReserved("", "index.md");

  assert.ok(localIndex);
  assert.deepEqual(memoryIndex, localIndex);
  assert.match(localIndex.content, /okf_version: '0\.2'/);

  const local = await readDocVersioned(localBundle, "concepts/revenue");
  const imported = await readDocVersioned(memory, "concepts/revenue");
  assert.deepEqual(imported.doc, local.doc);
  // Filesystem versions describe the producer's bytes. Memory stores the canonical serialization.
  assert.equal(local.version, versionOfBytes(await readFile(path.join(fixtureRoot, "concepts/revenue.md"), "utf8")));
  assert.equal(imported.version, contentVersion(local.doc));

  const shaped = local.doc as {
    frontmatter: Record<string, unknown>;
    body: string;
  };
  assert.equal(shaped.frontmatter.status, "stable");
  const generated = shaped.frontmatter.generated as { at: string; by: string };
  assert.equal(Date.parse(generated.at), Date.parse("2026-07-28T12:34:56Z"));
  assert.equal(generated.by, "finance_agent/1.0");
  const verified = shaped.frontmatter.verified as Array<{ at: string; by: string; method: string }>;
  assert.equal(Date.parse(verified[0]!.at), Date.parse("2026-07-29T09:15:00Z"));
  assert.equal(verified[0]!.by, "human:reviewer");
  assert.equal(verified[0]!.method, "human-review");
  const sources = shaped.frontmatter.sources as Array<{ resource: string; last_modified: string }>;
  assert.equal(sources[0]!.resource, "https://warehouse.example/revenue");
  assert.equal(sources[0]!.last_modified, "2026-07-27");
  assert.equal(shaped.frontmatter.stale_after, "2026-12-31");
  assert.deepEqual(shaped.frontmatter.x_producer, {
    confidence: 0.94,
    labels: ["finance", "monthly"],
  });
  assert.match(shaped.body, /\[source dataset\]\(source-data\.md\)/);

  const sourceData = await readDocVersioned(localBundle, "concepts/source-data");
  assert.deepEqual(sourceData.doc.frontmatter.generated, {
    at: "2026-07-27T23:00:00Z",
    by: "process:finance-nightly",
  });
});

test("OKF v0.2 fixture: document, head, filter, and graph projections agree across filesystem and memory paths", async () => {
  const memory = await memoryBundle();

  const [localDocs, memoryDocs, localHeads, memoryHeads, localStable, memoryStable, localEdges, memoryEdges] =
    await Promise.all([
      query(localBundle),
      query(memory),
      queryHeads(localBundle),
      queryHeads(memory),
      queryHeads(localBundle, { fields: { status: "stable" } }),
      queryHeads(memory, { fields: { status: "stable" } }),
      queryEdges(localBundle),
      queryEdges(memory),
    ]);

  assert.deepEqual(memoryDocs, localDocs);
  for (const [bundle, heads] of [[localBundle, localHeads], [memory, memoryHeads]] as const) {
    for (const head of heads) assert.equal(head.version, (await readDocVersioned(bundle, head.id)).version);
  }
  const project = ({ id, frontmatter }: { id: string; frontmatter: unknown }) => ({ id, frontmatter });
  assert.deepEqual(memoryHeads.map(project), localHeads.map(project));
  assert.deepEqual(localStable, localHeads.filter(head => head.frontmatter.status === "stable"));
  assert.deepEqual(memoryStable, memoryHeads.filter(head => head.frontmatter.status === "stable"));
  assert.deepEqual(memoryEdges, localEdges);
  assert.deepEqual(localDocs.map((doc) => doc.id), ["concepts/revenue", "concepts/source-data"]);
  assert.deepEqual(localStable.map((head) => head.id), ["concepts/revenue"]);
  assert.deepEqual(
    localEdges.map(({ from, to, text }) => ({ from, to, text })),
    [
      { from: "concepts/revenue", to: "concepts/source-data", text: "source dataset" },
      { from: "concepts/source-data", to: "concepts/revenue", text: "revenue metric" },
    ],
  );
});

test("OKF v0.2 fixture: compatibility probes leave the external bundle byte-untouched", async () => {
  const revenuePath = fileURLToPath(new URL("./fixtures/okf-v0.2/concepts/revenue.md", import.meta.url));
  const before = await readFile(revenuePath);

  await query(localBundle);
  await queryHeads(localBundle);
  await queryEdges(localBundle);

  assert.deepEqual(await readFile(revenuePath), before);
});

test("OKF v0.2 fixture: a trusted mutation replaces content provenance while preserving verification and date-only values", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "superbee-okf-v02-fixture-"));
  const root = path.join(parent, "bundle");
  await cp(fixtureRoot, root, { recursive: true });
  try {
    const result = await mutateDocument({
      bundle: { root },
      id: "concepts/revenue",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      actor: "openai/codex",
      persistActor: true,
      now: () => "2026-08-14T12:00:00Z",
      buildCandidate: (existing) => ({
        frontmatter: { ...existing!.frontmatter, description: "Updated revenue definition." },
        body: existing!.body,
      }),
    });

    assert.deepEqual(result.doc.frontmatter.generated, {
      at: "2026-08-14T12:00:00Z",
      by: "openai/codex",
    });
    assert.deepEqual(result.doc.frontmatter.verified, [{
      at: "2026-07-29T09:15:00Z",
      by: "human:reviewer",
      method: "human-review",
    }]);
    assert.deepEqual(result.doc.frontmatter.sources, [{
      resource: "https://warehouse.example/revenue",
      last_modified: "2026-07-27",
    }]);
    assert.equal(result.doc.frontmatter.stale_after, "2026-12-31");
    assert.equal(result.doc.frontmatter.timestamp, undefined);
    assert.equal(result.doc.frontmatter.actor, undefined);
    assert.equal(result.doc.frontmatter.superbee_updated_by, "openai/codex");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("OKF v0.2 permissive consumer: mutation repairs unusual legacy actor spellings", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "superbee-okf-v02-legacy-actor-"));
  const root = path.join(parent, "bundle");
  await cp(fixtureRoot, root, { recursive: true });
  const legacyPath = path.join(root, "concepts", "legacy-actor.md");
  await writeFile(legacyPath, `---
type: Reference
title: Imported legacy actor
generated:
  at: 2026-07-28T12:34:56Z
  by: https://producer.example/agents/finance
verified:
  - at: 2026-07-29T09:15:00Z
    by: https://producer.example/people/reviewer
---
# Imported legacy actor
`);
  try {
    const result = await mutateDocument({
      bundle: { root },
      id: "concepts/legacy-actor",
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      actor: "openai/codex",
      persistActor: true,
      now: () => "2026-08-14T12:00:00Z",
      buildCandidate: (existing) => ({
        frontmatter: { ...existing!.frontmatter, description: "Preserved imported identity." },
        body: existing!.body,
      }),
    });

    assert.deepEqual(result.doc.frontmatter.generated, {
      at: "2026-08-14T12:00:00Z",
      by: "openai/codex",
    });
    assert.deepEqual(result.doc.frontmatter.verified, [{
      at: "2026-07-29T09:15:00Z",
      by: "https://producer.example/people/reviewer",
    }]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
