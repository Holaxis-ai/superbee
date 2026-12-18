/** Check equivalent engine results with and without projection, and the router's thin pages. */
import { OverReturningBackend } from "./projected-memory-backend.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createBundleRouter } from "../../server/test/fixtures/one-bundle-router.js";
import { MemoryBackend as ServerMemoryBackend } from "@superbee/core";

import { MemoryBackend } from "../src/memory-backend.js";
import { MalformedDocumentError } from "../src/frontmatter.js";
import {
  initBundle,
  matchesFilter,
  query,
  queryHeads,
  writeDocVersioned,
} from "../src/bundle.js";
import type {
  Bundle,
  ConceptId,
  OkfDocument,
  QueryFilter,
  Version,
} from "../src/types.js";

// ── fixtures ──────────────────────────────────────────────────────────────────

const SEED_DOCS: OkfDocument[] = [
  {
    id: "tasks/a",
    frontmatter: {
      type: "Task",
      title: "A",
      timestamp: "2026-07-01T00:00:00.000Z",
      tags: ["work"],
      status: "done",
      priority: 1,
    },
    body: "# A\n\nbody-a\n",
  },
  {
    id: "tasks/b",
    frontmatter: {
      type: "Task",
      title: "B",
      timestamp: "2026-07-02T00:00:00.000Z",
      tags: ["work", "urgent"],
      status: "todo",
    },
    body: "# B\n\nbody-b\n",
  },
  {
    id: "notes/c",
    frontmatter: { type: "Note", title: "C", timestamp: "2026-07-03T00:00:00.000Z" },
    body: "# C\n\nbody-c\n",
  },
];

/** Every filter shape the scan surface exercises, incl. the not-pushed-down `fields` facet. */
const FILTERS: QueryFilter[] = [
  {},
  { type: "Task" },
  { tags: ["work", "urgent"] },
  { prefix: "tasks/" },
  { match: "S/B" },
  { fields: { status: "done" } },
  { fields: { priority: "1" } }, // string-coerced match of an unquoted YAML number
  { type: "Task", fields: { status: "todo" } },
  { type: "NoSuchType" },
];

async function seed(bundle: Bundle): Promise<Map<string, Version>> {
  const versions = new Map<string, Version>();
  for (const d of SEED_DOCS) {
    versions.set(d.id, (await writeDocVersioned(bundle, d)).version);
  }
  return versions;
}

function freshMemoryBundle(): Bundle {
  return { root: "mem://heads", backend: new MemoryBackend() };
}

async function freshFsBundle(): Promise<Bundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aslite-heads-"));
  return initBundle(dir, { okfVersion: "0.2" });
}

async function assertParity(bundle: Bundle, seededVersions: Map<string, Version>): Promise<void> {
  for (const filter of FILTERS) {
    const docs = await query(bundle, filter);
    const heads = await queryHeads(bundle, filter);
    assert.deepEqual(
      heads.map((h) => ({ id: h.id, frontmatter: h.frontmatter })),
      docs.map((d) => ({ id: d.id, frontmatter: d.frontmatter })),
      `heads ≠ query for filter ${JSON.stringify(filter)}`,
    );
    for (const h of heads) {
      assert.equal(
        h.version,
        seededVersions.get(h.id),
        `head version for '${h.id}' must be the write's version token`,
      );
      assert.ok(!("body" in h), "a HeadResult must not carry a body");
    }
  }
}

// ── 1. parity across all three backends ───────────────────────────────────────

test("queryHeads ≡ query minus bodies on MemoryBackend (fallback path)", async () => {
  const bundle = freshMemoryBundle();
  await assertParity(bundle, await seed(bundle));
});

test("queryHeads ≡ query minus bodies on FilesystemBackend (fallback path)", async () => {
  const bundle = await freshFsBundle();
  await assertParity(bundle, await seed(bundle));
});

test("query and head projections exclude precisely the Kind convention records when requested", async () => {
  const projected = { root: "mem://projection", backend: new OverReturningBackend() };
  const rows = [
    { id: "conventions/invalid", type: "Convention" },
    { id: "conventions/nested/duplicate-a", type: "Convention", governs: "Note" },
    { id: "conventions/nested/duplicate-b", type: "Convention", governs: "Note" },
    { id: "conventions/ordinary", type: "Note" },
    { id: "conventions/lowercase", type: "convention" },
    { id: "Conventions/upper-prefix", type: "Convention" },
    { id: "notes/definition", type: "Convention" },
  ];
  const expected = [
    "Conventions/upper-prefix", "conventions/lowercase", "conventions/ordinary", "notes/definition",
  ];
  assert.equal(matchesFilter({ id: "conventions/untyped", frontmatter: {} }, { excludeConventions: true }), true);
  for (const bundle of [freshMemoryBundle(), projected]) {
    for (const { id, ...frontmatter } of rows) await writeDocVersioned(bundle, { id, frontmatter, body: "" });
    for (const read of [query, queryHeads]) {
      const all = await read(bundle, {});
      const scoped = await read(bundle, { excludeConventions: true });
      assert.equal(all.length, rows.length);
      assert.deepEqual((await read(bundle, { excludeConventions: false })).map(({ id }) => id), all.map(({ id }) => id));
      assert.deepEqual(scoped.map(({ id }) => id).sort(), expected);
      const typed = await read(bundle, { excludeConventions: true, type: "Convention" });
      assert.deepEqual(typed.map(({ id }) => id).sort(), ["Conventions/upper-prefix", "notes/definition"]);
    }
  }
});

// ── 2. thinness: what actually crosses the wire ───────────────────────────────

test("a remote heads scan is fields=frontmatter round-trips carrying no bodies", async () => {
  const bundle = { root: "mem://wire-heads", backend: new ServerMemoryBackend() };
  await seed(bundle);
  const router = createBundleRouter(bundle);
  const get = async (query: string) => {
    const response = await router(new Request(`http://wire.local/v0/bundles/test/docs?fields=frontmatter&${query}`));
    assert.equal(response.status, 200);
    return (await response.json()).docs;
  };
  const heads = await get("type=Task");
  assert.equal(heads.length, 2);
  assert.ok(heads.every(row => !("body" in row) && row.frontmatter.status));
  assert.deepEqual((await get("tag=work&tag=urgent")).map(row => row.id), ["tasks/b"]);
});

test("engine re-filters an over-returning backend push-down", async () => {
  const bundle: Bundle = { root: "mem://over", backend: new OverReturningBackend() };
  await assertParity(bundle, await seed(bundle));
});

// ── fallback resilience + the predicate itself ─────────────────────────────────

test("fallback path honors onSkip for a malformed doc; loud without it", async () => {
  const bundle = await freshFsBundle();
  await seed(bundle);
  fs.writeFileSync(path.join(bundle.root, "broken.md"), "---\ntype: [oops\n---\nbody\n");

  const skipped: { id: string; reason: string }[] = [];
  const heads = await queryHeads(bundle, {}, { onSkip: (s) => skipped.push(s) });
  assert.deepEqual(skipped.map((s) => s.id), ["broken"]);
  assert.ok(!heads.some((h) => h.id === "broken"));
  assert.equal(heads.length, SEED_DOCS.length);

  await assert.rejects(() => queryHeads(bundle, {}), MalformedDocumentError);
});

// ── wire-scan resilience (router-side fixes from this unit's review) ───────────

/** Simulates the listed-then-gone race server-side: `list` reports an id whose
 * document is already gone by the time the batch read runs. */
class StaleListBackend extends MemoryBackend {
  ghost: ConceptId | null = null;
  override async list(prefix?: string): Promise<ConceptId[]> {
    const ids = await super.list(prefix);
    return this.ghost ? [...ids, this.ghost] : ids;
  }
}

test("wire scan tolerates a doc deleted between server-side list and batch read", async () => {
  const stale = new StaleListBackend();
  const bundle = { root: "mem://stale", backend: stale };
  const router = createBundleRouter(bundle);
  await seed(bundle);
  stale.ghost = "ghost/vanished"; // listed on every scan, readable never
  // Without handleList's readManyExisting, the server's readMany rejects ENOENT and the
  // whole scan 404s; with it, the vanished doc is skipped and every real doc survives.
  const response = await router(new Request("http://wire.local/v0/bundles/test/docs?fields=frontmatter"));
  assert.equal(response.status, 200);
  const heads = (await response.json()).docs;
  assert.deepEqual(
    heads.map((h) => h.id),
    ["notes/c", "tasks/a", "tasks/b"],
  );
});

test("vanished-cursor fallback uses the sort's comparator — no duplicate/skipped rows", async () => {
  // Locale order (a < B < c) diverges from the engine's code-unit order (B < a < c).
  const serverBackend = new ServerMemoryBackend();
  const serverBundle: Bundle = { root: "mem://cursor-fallback", backend: serverBackend };
  const router = createBundleRouter(serverBundle);
  for (const id of ["a", "B", "c"]) {
    await writeDocVersioned(serverBundle, {
      id,
      frontmatter: { type: "X", timestamp: "2026-07-01T00:00:00.000Z" },
      body: "",
    });
  }
  const page = async (qs: string) => {
    const res = await router(new Request(`http://wire.local/v0/bundles/test/docs?${qs}`));
    assert.equal(res.status, 200);
    return (await res.json()) as { docs: Array<{ id: string }>; next_cursor: string | null };
  };
  const p1 = await page("limit=1");
  assert.deepEqual(p1.docs.map((d) => d.id), ["B"]);
  const p2 = await page(`limit=1&cursor=${encodeURIComponent(p1.next_cursor!)}`);
  assert.deepEqual(p2.docs.map((d) => d.id), ["a"]);
  // The cursor doc vanishes between pages. Locale comparison would re-emit B after a.
  await serverBackend.delete("a");
  const p3 = await page("limit=1&cursor=a");
  assert.deepEqual(p3.docs.map((d) => d.id), ["c"]);
  assert.equal(p3.next_cursor, null);
});

test("match requires every substring across title, id and Kind, alongside the exact filters", () => {
  const doc = {
    id: "archive/notes/one",
    frontmatter: { title: "Überprüfung", type: "Decision", tags: ["urgent"], description: "proposal" },
    body: "budget",
  };
  const match = "  ERPRÜF\tive/NO\ncisi ";
  assert.equal(matchesFilter(doc, { match, type: "Decision" }), true);
  assert.equal(matchesFilter(doc, { match, type: "Task" }), false);
  for (const term of ["budget", "urgent", "proposal", "uberprufung", "missing"]) {
    assert.equal(matchesFilter(doc, { match: "ive/no " + term }), false, term);
  }
  assert.equal(matchesFilter(doc, { match: " \t" }), false);
});

test("matchesFilter: every facet, ANDed, with string coercion", () => {
  const doc = {
    id: "tasks/a",
    frontmatter: { type: "Task", tags: ["work"], status: "done", priority: 1 },
  };
  assert.equal(matchesFilter(doc, {}), true);
  assert.equal(matchesFilter(doc, { prefix: "tasks/" }), true);
  assert.equal(matchesFilter(doc, { prefix: "notes/" }), false);
  assert.equal(matchesFilter(doc, { type: "Task" }), true);
  assert.equal(matchesFilter(doc, { type: "Note" }), false);
  assert.equal(matchesFilter(doc, { tags: ["work"] }), true);
  assert.equal(matchesFilter(doc, { tags: ["work", "urgent"] }), false);
  assert.equal(matchesFilter(doc, { fields: { status: "done" } }), true);
  assert.equal(matchesFilter(doc, { fields: { priority: "1" } }), true); // String-coerced
  assert.equal(matchesFilter(doc, { fields: { status: "todo" } }), false);
  assert.equal(matchesFilter(doc, { fields: { missing: "x" } }), false); // absent field never matches
  assert.equal(matchesFilter(doc, { type: "Task", fields: { status: "todo" } }), false); // ANDed
});
