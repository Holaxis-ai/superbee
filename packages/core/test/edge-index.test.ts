// The local index's links (`openLocalSearchIndex(...).edgeSource()`): every read answers what Core's
// in-memory link read answers on the same folder, unreadable documents included, as the folder
// changes; a file from before the links rebuilds cleanly; several processes may build and read it at
// once; a source that outlives a refresh says so instead of mixing two states.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { FilesystemBackend } from "../src/backend.js";
import type { SkippedDoc } from "../src/document-scan.js";
import { edgeSelection, findEdges, type EdgeSelectionV1, type EdgeSource } from "../src/edges/index.js";
import { edgeSourceFromBackend } from "../src/engine.js";
import { relationshipPage } from "../src/relationships.js";
import { searchDocuments, searchSourceFromBackend } from "../src/search/index.js";
import { openLocalSearchIndex, type LocalSearchIndexV1 } from "../src/search-index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);

interface Fixture {
  readonly root: string;
  readonly indexPath: string;
  readonly backend: FilesystemBackend;
}

async function withBundle(edition: string, body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-edge-index-bundle-"));
  const state = await mkdtemp(path.join(tmpdir(), "superbee-edge-index-state-"));
  try {
    await writeFile(path.join(root, "index.md"), `---\nokf_version: '${edition}'\n---\n`);
    await body({ root, indexPath: path.join(state, "search-index", "bundle.sqlite"), backend: new FilesystemBackend(root) });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
}

async function put(fixture: Fixture, id: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(fixture.root, `${id}.md`)), { recursive: true });
  await writeFile(path.join(fixture.root, `${id}.md`), text);
}

const doc = (frontmatter: string, body: string) => `---\n${frontmatter}\n---\n${body}\n`;

async function writeCorpus(fixture: Fixture): Promise<void> {
  await put(fixture, "tasks/a", doc("type: Task\ntitle: '  Task A  '", "[owner](../people/p.md) [dep](b.md) [dep](b.md) [self](a.md)"));
  await put(fixture, "tasks/b", doc("type: Task", "[back](a.md) [ghost](../ghost/x.md) [untyped](../notes/plain.md)"));
  await put(fixture, "people/p", doc("type: Person\ntitle: P", "[works on](../tasks/a.md) [notes](../notes/plain.md)"));
  await put(fixture, "notes/plain", doc("title: Plain", "[cites](../tasks/a.md)"));
  await put(fixture, "notes/broken", "---\ntitle: [unclosed\n---\n[x](../tasks/a.md)\n");
}

const SELECTIONS: EdgeSelectionV1[] = [
  {},
  { from: { ids: ["tasks/a"], prefixes: [] } },
  { to: { ids: ["tasks/a"], prefixes: [] } },
  { from: { ids: [], prefixes: ["tasks/"] }, to: { ids: [], prefixes: ["notes/", "people/"] } },
  { text: "dep" },
  { to: { ids: ["ghost/x", "notes/plain"], prefixes: [] } },
  { from: { ids: [], prefixes: [] } },
];

/** Every answer a source gives on the corpus, with the documents it skipped. */
async function answers(make: (onSkip: (skip: SkippedDoc) => void) => Promise<EdgeSource> | EdgeSource): Promise<string> {
  const skipped: SkippedDoc[] = [];
  const source = await make((skip) => void skipped.push(skip));
  const out: unknown[] = [];
  for (const selection of SELECTIONS) for (const limit of [undefined, 0, 1, 3]) out.push(await source.edges(selection, limit));
  for (const selection of SELECTIONS) out.push(await findEdges(source, selection));
  for (const id of ["tasks/a", "tasks/b", "people/p", "notes/plain", "notes/broken", "ghost/x"]) {
    out.push(await relationshipPage(source, id, 2), await relationshipPage(source, id, 30));
  }
  out.push(await source.heads(["tasks/a", "notes/plain", "notes/broken", "ghost/x", "people/p"]));
  for (const start of [["tasks/a"], ["people/p", "notes/plain"], ["ghost/x", "tasks/b", "tasks/b"], ["notes/broken"]])
    for (const [hops, limit] of [[1, 100], [3, 100], [3, 1], [2, 2], [0, 5]] as const) out.push(await source.walk(start, hops, limit));
  return JSON.stringify({ out, skipped }, (_key, value: unknown) => (value instanceof Map ? [...value] : value));
}

async function assertSameAsMemory(index: LocalSearchIndexV1, fixture: Fixture, label: string): Promise<void> {
  const memory = await answers((onSkip) => edgeSourceFromBackend(new FilesystemBackend(fixture.root), { onSkip }));
  assert.equal(await answers((onSkip) => index.edgeSource({ onSkip })), memory, label);
  // Taking no skips, an unreadable document fails the read, with the same error.
  const failure = (read: Promise<unknown>) => read.then(() => undefined, (error: Error) => [error.constructor.name, error.message, (error as { code?: unknown }).code]);
  assert.deepEqual(await failure(index.edgeSource().edges({})), await failure(edgeSourceFromBackend(new FilesystemBackend(fixture.root))), `${label}, no skips`);
}

for (const edition of ["0.2", "0.3"])
  test(`OKF ${edition}: the index answers what the in-memory link read answers as the folder changes`, async () => {
    await withBundle(edition, async (fixture) => {
      await writeCorpus(fixture);
      const index = await openLocalSearchIndex(fixture);
      try {
        await assertSameAsMemory(index, fixture, "cold");
        await assertSameAsMemory(index, fixture, "warm");
        // A target becomes a node: in OKF 0.3 links to it count from now on, with no change to their sources.
        await put(fixture, "notes/plain", doc("type: Note\ntitle: Plain", "[cites](../tasks/a.md)"));
        await assertSameAsMemory(index, fixture, "typed");
        await put(fixture, "ghost/x", doc("type: Ghost", ""));
        await assertSameAsMemory(index, fixture, "created");
        await unlink(path.join(fixture.root, "tasks", "b.md"));
        await assertSameAsMemory(index, fixture, "deleted");
        await rename(path.join(fixture.root, "people", "p.md"), path.join(fixture.root, "people", "q.md"));
        await assertSameAsMemory(index, fixture, "renamed");
        await put(fixture, "notes/broken", doc("type: Note", "[x](../tasks/a.md) [x](../tasks/a.md)"));
        await put(fixture, "tasks/a", "---\ntype: [unclosed\n---\n");
        await assertSameAsMemory(index, fixture, "repaired and broken");
      } finally {
        index.close();
      }
    });
  });

for (const edition of ["0.2", "0.3"])
  test(`OKF ${edition}: an endpoint refresh keeps complete link positions and leaves other sources intact`, async () => {
    await withBundle(edition, async (fixture) => {
      const selection = edgeSelection({ from: "notes/", to: ["tasks/b", "tasks/gone"] });
      await put(fixture, "notes/a", doc("type: Note", "[outside](../other/c.md) [b](../tasks/b.md) [gone](../tasks/gone.md) [again](../tasks/b.md)"));
      await put(fixture, "tasks/b", doc("type: Task", ""));
      await put(fixture, "other/c", doc("type: Other", "[back](../notes/a.md)"));
      const builds: number[] = [];
      const index = await openLocalSearchIndex({ ...fixture, onBuild: n => builds.push(n) });
      try {
        const scoped = () => index.edgeSource({ selection });
        const first = await scoped().edges(selection, 1);
        assert.deepEqual(builds, [2]);
        assert.ok(first.status === "ready" && first.more);
        assert.deepEqual(first.next, { from: "notes/a", ordinal: 1 });
        const expected = edition === "0.3" ? ["again"] : ["gone", "again"];
        for (const source of [scoped(), await edgeSourceFromBackend(fixture.backend, { selection })]) {
          const rest = await source.edges(selection, 10, first.next);
          assert.ok(rest.status === "ready");
          assert.deepEqual(rest.edges.map(row => row.text), expected);
          assert.equal((await source.edges({ from: selection.from! })).status, "pending");
          assert.equal((await source.heads(["other/c"])).status, "pending");
          assert.equal((await source.walk(["notes/a"], 1, 10)).status, "pending");
        }
        const full = await index.edgeSource().edges({});
        assert.ok(full.status === "ready");
        assert.deepEqual(full.edges.map(row => row.text), ["outside", "b", ...expected, "back"]);
        await unlink(path.join(fixture.root, "tasks/b.md"));
        const removed = await scoped().edges(selection);
        assert.ok(removed.status === "ready");
        assert.equal(removed.edges.length, edition === "0.3" ? 0 : 3);
        await put(fixture, "tasks/b", doc("title: Untyped", ""));
        assert.deepEqual(await scoped().edges(selection), removed);
        await put(fixture, "tasks/b", doc("type: Task", ""));
        assert.deepEqual(await scoped().edges(selection, 1), first);
        await unlink(path.join(fixture.root, "notes/a.md"));
        assert.deepEqual(await scoped().edges(selection), { status: "ready", edges: [], more: false });
        assert.deepEqual((await searchDocuments(index, { query: "back" })).hits.map(hit => hit.id), ["other/c"]);
        assert.deepEqual(builds, [2], "a narrow refresh must not evict unrelated rows");
      } finally {
        index.close();
      }
    });
  });

for (const edition of ["0.2", "0.3"])
  test(`OKF ${edition}: outgoing reads follow just the authored targets, including absent ones`, async () => {
    await withBundle(edition, async (fixture) => {
      const selection = edgeSelection({ from: "notes/", text: "ref" });
      const source = (body: string) => put(fixture, "notes/a", doc("type: Note", body));
      await source("[ref](../people/z.md) [ref](../missing.md) [ref](../people/z.md) [other](../extra.md)");
      await put(fixture, "people/z", doc("type: Person\ntitle: Zed", "[further](../extra.md)"));
      await put(fixture, "extra", doc("type: Note", ""));
      const seen: string[] = [];
      const read = fixture.backend.readMany.bind(fixture.backend);
      fixture.backend.readMany = async ids => { seen.push(...ids); return read(ids); };
      const index = await openLocalSearchIndex(fixture);
      try {
        const open = () => index.edgeSource({ selection });
        const first = open();
        const page = await first.edges(selection, 1);
        assert.deepEqual([...new Set(seen)], ["notes/a", "people/z"]);
        assert.ok(page.status === "ready" && page.more && page.next);
        seen.length = 0;
        const memory = await edgeSourceFromBackend(fixture.backend, { selection });
        assert.deepEqual([...new Set(seen)], ["notes/a", "people/z"]);
        const full = await edgeSourceFromBackend(new FilesystemBackend(fixture.root));
        for (const reader of [first, memory]) {
          assert.deepEqual(await reader.edges(selection, 1, page.next), await full.edges(selection, 1, page.next));
          assert.deepEqual(await reader.heads(["people/z", "missing"]), await full.heads(["people/z", "missing"]));
          assert.equal((await reader.heads(["extra"])).status, "pending");
          assert.equal((await reader.edges(edgeSelection({ from: "people/z" }))).status, "pending");
          assert.equal((await reader.edges(edgeSelection({ from: "notes/" }))).status, "pending");
          assert.equal((await reader.walk(["notes/a"], 1, 5)).status, "pending");
        }
        const check = async () => {
          const scoped = open();
          const reference = await edgeSourceFromBackend(new FilesystemBackend(fixture.root));
          for (const limit of [1, 10])
            assert.deepEqual(await findEdges(scoped, selection, limit), await findEdges(reference, selection, limit));
        };
        // The first read across the missing target must keep its written cursor
        // even when an edition hides the dangling occurrence.
        const two = await first.edges(selection, 2);
        assert.ok(two.status === "ready" && (edition === "0.3" ? !two.more : two.next?.ordinal === 1));
        await put(fixture, "missing", doc("type: Person", ""));
        await check();
        assert.equal((await first.edges(selection, 1, page.next)).status, "pending");
        await rename(path.join(fixture.root, "people/z.md"), path.join(fixture.root, "people/y.md"));
        await check();
        await put(fixture, "missing", doc("title: No type", ""));
        await check();
        await source("[ref](../people/y.md)");
        await check();
        await unlink(path.join(fixture.root, "notes/a.md"));
        await check();
      } finally {
        index.close();
      }
    });
  });

test("scoped link discovery visits only the chosen folders and the parents of authored targets", async t => {
  await withBundle("0.3", async fixture => {
    await put(fixture, "notes/a", doc("type: Note", "[ref](../people/b.md) [ref](../later/c.md)"));
    await put(fixture, "people/b", doc("type: Person", ""));
    await put(fixture, "people/other/x", doc("type: Person", ""));
    await put(fixture, "notes-old/n", doc("type: Note", ""));
    const selection = edgeSelection({ from: "notes/" });
    const index = await openLocalSearchIndex(fixture);
    try {
      const full = await index.edgeSource().edges(selection);
      const reads = t.mock.method(fs, "readdir");
      const check = async (expected: string[]) => {
        const memory = await edgeSourceFromBackend(fixture.backend, { selection });
        const result = await memory.edges(selection);
        assert.ok(result.status === "ready");
        assert.deepEqual(result.edges.map(e => e.to), expected);
        assert.deepEqual(await index.edgeSource({ selection }).edges(selection), result);
        const visited = reads.mock.calls.map(({ arguments: [dir] }) => path.relative(fixture.root, String(dir)));
        assert.ok(!visited.includes("notes-old") && !visited.includes(path.join("people", "other")));
      };
      assert.ok(full.status === "ready" && full.edges.length === 1);
      await check(["people/b"]);
      await put(fixture, "later/c", doc("type: Note", ""));
      await unlink(path.join(fixture.root, "people/b.md"));
      await check(["later/c"]);
    } finally { index.close(); }
  });
});

test("a deleted target leaves no indexed edge when only sources remain", async () => {
  await withBundle("0.3", async fixture => {
    await put(fixture, "a", doc("type: Note", "[ref](b.md)"));
    await put(fixture, "b", doc("type: Note", ""));
    const index = await openLocalSearchIndex(fixture);
    try {
      await index.edgeSource().edges({});
      await unlink(path.join(fixture.root, "b.md"));
      const selection = edgeSelection({ from: "a" });
      assert.deepEqual(await index.edgeSource({ selection }).edges(selection), { status: "ready", edges: [], more: false });
    } finally { index.close(); }
  });
});

for (const path of ["index", "memory"]) test(`a direct edit during ${path} target discovery cannot manufacture an edge`, async () => {
  await withBundle("0.3", async fixture => {
    await put(fixture, "a", doc("type: Note", "[ref](b.md)"));
    await put(fixture, "b", doc("title: Untyped", ""));
    await put(fixture, "c", doc("type: Note", ""));
    const read = fixture.backend.readMany.bind(fixture.backend);
    let edited = false;
    fixture.backend.readMany = async ids => {
      const rows = await read(ids);
      if (!edited && ids.includes("a")) {
        edited = true;
        // No other index writer. The edge to b is invalid both before and after the edit.
        await put(fixture, "a", doc("type: Note", "[ref](c.md)"));
        await put(fixture, "b", doc("type: Note", ""));
      }
      return rows;
    };
    const selection = edgeSelection({ from: "a" });
    const index = await openLocalSearchIndex(fixture);
    try {
      const source = path === "index" ? index.edgeSource({ selection }) : await edgeSourceFromBackend(fixture.backend, { selection });
      const page = await source.edges(selection);
      assert.ok(edited && page.status === "ready");
      assert.deepEqual(page.edges.map(edge => edge.to), ["c"]);
    } finally {
      index.close();
    }
  });
});

test("a discovered target with no trusted stamp must still be readable on every refresh", async () => {
  await withBundle("0.3", async (fixture) => {
    await put(fixture, "notes/source", doc("type: Note", "[ref](../a.md)"));
    await put(fixture, "notes/broken", "---\ntitle: [\n---\n");
    await put(fixture, "a", doc("type: Person\ntitle: Alice", ""));
    const selection = edgeSelection({ from: "notes/" });
    let denied = false;
    const check = (id: string) => {
      if (denied && id === "a") throw Object.assign(new Error("private path"), { code: "EACCES" });
    };
    const { backend } = fixture;
    const read = backend.read.bind(backend);
    const many = backend.readMany.bind(backend);
    backend.read = async id => { check(id); return read(id); };
    backend.readMany = async ids => { ids.forEach(check); return many(ids); };
    const { openLocalSearchIndexWith } = await import("../src/local-search-index.js");
    const index = await openLocalSearchIndexWith(fixture, { contentStamp: async () => undefined });
    try {
      for (denied of [false, true, false]) {
        const skipped: string[] = [];
        const options = { selection, onSkip: (row: SkippedDoc) => skipped.push(row.id) };
        const source = index.edgeSource(options);
        const page = await source.edges(selection);
        assert.ok(page.status === "ready");
        assert.equal(page.edges.length, denied ? 0 : 1);
        const heads = await source.heads(["a"]);
        assert.ok(heads.status === "ready");
        assert.equal(heads.heads.get("a")?.title, denied ? undefined : "Alice");
        const expected = denied ? ["a", "notes/broken"] : ["notes/broken"];
        assert.deepEqual(skipped, expected);
        skipped.length = 0;
        assert.deepEqual(await (await edgeSourceFromBackend(backend, options)).edges(selection), page);
        assert.deepEqual(skipped, expected);
      }
    } finally {
      index.close();
    }
  });
});

test("a document whose links cannot be derived fails a link read with Core's error, and is still searched", async () => {
  await withBundle("0.3", async (fixture) => {
    await writeCorpus(fixture);
    await unlink(path.join(fixture.root, "notes", "broken.md"));
    await put(fixture, "notes/huge", doc("type: Note", `huge [x](../tasks/a.md) ${"a".repeat(270_000)}`));
    const index = await openLocalSearchIndex(fixture);
    try {
      const selection = edgeSelection({ from: "tasks/", to: "people/p" });
      const narrow = await index.edgeSource({ selection }).edges(selection);
      assert.ok(narrow.status === "ready" && narrow.edges.length === 1);
      assert.deepEqual(await (await edgeSourceFromBackend(fixture.backend, { selection })).edges(selection), narrow);
      const memory = await edgeSourceFromBackend(fixture.backend).then(
        () => assert.fail("the in-memory read derives every document"),
        (error: Error) => error,
      );
      const disk = await index.edgeSource().edges({}).then(() => assert.fail("the index derives every document"), (error: Error) => error);
      assert.deepEqual([disk.name, disk.message, disk instanceof memory.constructor], [memory.name, memory.message, true]);
      assert.deepEqual((await searchDocuments(index, { query: "huge" })).hits.map((hit) => hit.id), ["notes/huge"]);
    } finally {
      index.close();
    }
  });
});

test("a file the host refuses to read is skipped as the in-memory link read skips it, and still fails a search", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async () => {
  await withBundle("0.2", async (fixture) => {
    await writeCorpus(fixture);
    // One unreadable document: which of two fails an in-memory read first is a race.
    await unlink(path.join(fixture.root, "notes", "broken.md"));
    const locked = path.join(fixture.root, "tasks", "b.md");
    await chmod(locked, 0o000);
    try {
      const index = await openLocalSearchIndex(fixture);
      try {
        await assertSameAsMemory(index, fixture, "denied");
        await assert.rejects(searchDocuments(index, { query: "task" }), { code: "EACCES" });
        await assert.rejects(searchSourceFromBackend(fixture.backend), { code: "EACCES" });
      } finally {
        index.close();
      }
    } finally {
      await chmod(locked, 0o644);
    }
  });
});

test("a source that outlives another refresh answers pending, never a mix of two states", async () => {
  await withBundle("0.3", async (fixture) => {
    await writeCorpus(fixture);
    const index = await openLocalSearchIndex(fixture);
    const other = await openLocalSearchIndex(fixture);
    try {
      const skip = { onSkip: () => {} };
      const source = index.edgeSource(skip);
      assert.equal((await source.edges({})).status, "ready");
      await put(fixture, "tasks/c", doc("type: Task", "[new](a.md)"));
      // Another process refreshes the file; this source's state is gone.
      assert.equal((await other.edgeSource(skip).edges({})).status, "ready");
      assert.deepEqual(await source.edges({}), { status: "pending" });
      assert.deepEqual(await source.heads(["tasks/a"]), { status: "pending" });
      assert.deepEqual(await source.walk(["tasks/a"], 3, 100), { status: "pending" });
      // A refresh that finds nothing changed writes nothing, and a new source reads the new state.
      const fresh = index.edgeSource(skip);
      assert.equal((await fresh.edges({ from: { ids: ["tasks/c"], prefixes: [] } })).status, "ready");
      await other.edgeSource(skip).edges({});
      assert.deepEqual(await fresh.edges({ from: { ids: ["tasks/c"], prefixes: [] } }), {
        status: "ready",
        edges: [{ from: "tasks/c", to: "tasks/a", text: "new", href: "a.md" }],
        more: false,
      });
    } finally {
      index.close();
      other.close();
    }
  });
});

test("a file built before the link tables is rebuilt, and search answers as before", async () => {
  await withBundle("0.3", async (fixture) => {
    await writeCorpus(fixture);
    const first = await openLocalSearchIndex(fixture);
    await first.edgeSource({ onSkip: () => {} }).edges({});
    first.close();
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(fixture.indexPath);
    // The search index as it was before this schema: no link tables or columns.
    old.exec(`
      UPDATE meta SET value = '1' WHERE key = 'schema';
      DELETE FROM meta WHERE key IN ('links', 'generation');
      DROP TABLE edges;
      ALTER TABLE docs DROP COLUMN link_error;
      ALTER TABLE docs DROP COLUMN head_type;
      ALTER TABLE docs DROP COLUMN head_title;
      ALTER TABLE docs DROP COLUMN node;
    `);
    old.close();
    const index = await openLocalSearchIndex(fixture);
    try {
      await assertSameAsMemory(index, fixture, "rebuilt");
      const memory = await searchSourceFromBackend(fixture.backend);
      for (const request of [{ query: "task" }, { query: "plain cites", match: "any" as const }])
        assert.deepEqual(await searchDocuments(index, request), await searchDocuments(memory, request));
      const check = new DatabaseSync(fixture.indexPath);
      try {
        assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value, "3");
      } finally {
        check.close();
      }
    } finally {
      index.close();
    }
  });
});

test("four processes building and reading one file at once all answer the in-memory read", { timeout: 120_000 }, async () => {
  await withBundle("0.3", async (fixture) => {
    for (let i = 0; i < 300; i++)
      await put(fixture, `notes/n${i}`, doc(`type: Note\ntitle: N${i}`, `[next](n${(i + 1) % 300}.md) [hub](../tasks/a.md)`));
    await writeCorpus(fixture);
    const skipped: SkippedDoc[] = [];
    const memory = await edgeSourceFromBackend(fixture.backend, { onSkip: (skip) => void skipped.push(skip) });
    const expected = JSON.stringify({ edges: await findEdges(memory, {}), skipped, page: await relationshipPage(memory, "tasks/a", 30) });
    const child = path.join(HERE, "fixtures", "edge-index-child.ts");
    const runs = await Promise.all(
      Array.from({ length: 4 }, () =>
        run(process.execPath, ["--import", path.join(HERE, "ts-loader.mjs"), child, fixture.root, fixture.indexPath, "tasks/a"], {
          maxBuffer: 64 * 1024 * 1024,
        }),
      ),
    );
    for (const { stdout } of runs) assert.equal(stdout, expected);
  });
});

test("linksOf answers the links of exactly the documents a caller read, refreshing only when the file holds others", async () => {
  await withBundle("0.3", async (fixture) => {
    await writeCorpus(fixture);
    await unlink(path.join(fixture.root, "notes", "broken.md"));
    const index = await openLocalSearchIndex(fixture);
    try {
      const readAll = async () => {
        const ids = await fixture.backend.list();
        return Promise.all(ids.map(async (id) => ({ id, version: (await fixture.backend.read(id)).version })));
      };
      const expected = async () => (await edgeSourceFromBackend(new FilesystemBackend(fixture.root)).then((source) => source.edges({}))) as { edges: unknown[] };
      // A file with no tables yet is built first.
      assert.deepEqual(await index.linksOf(await readAll(), "0.3"), (await expected()).edges);
      // An edit the file has not seen: brought up to the folder, then answered.
      await put(fixture, "tasks/b", doc("type: Task", "[changed](a.md)"));
      assert.deepEqual(await index.linksOf(await readAll(), "0.3"), (await expected()).edges);
      // Another edition's rule, a document the caller did not read, or a version the folder no longer has: none.
      assert.equal(await index.linksOf(await readAll(), "0.2"), undefined);
      assert.equal(await index.linksOf((await readAll()).slice(1), "0.3"), undefined);
      const stale = (await readAll()).map((row) => (row.id === "tasks/a" ? { ...row, version: `sha256:${"0".repeat(64)}` } : row));
      assert.equal(await index.linksOf(stale, "0.3"), undefined);
    } finally {
      index.close();
    }
  });
});

test("indexing keeps the root interpretation captured before the first batch", async () => {
  await withBundle("0.3", async (fixture) => {
    // Legal stored number in 0.3, outside the date range used by the legacy decoder.
    await put(fixture, "notes/a", doc("type: Note\ntimestamp: 9999999999999999", ""));
    const { openLocalSearchIndexWith } = await import("../src/local-search-index.js");
    const index = await openLocalSearchIndexWith(fixture, {
      contentStamp: async () => {
        await put(fixture, "index", doc("okf_version: '0.1'", ""));
        return undefined;
      },
    });
    try {
      const result = await index.edgeSource().heads(["notes/a"]);
      assert.ok(result.status === "ready" && result.heads.has("notes/a"));
    } finally {
      index.close();
    }
  });
});

test("a reader stays invalid after a rebuild, even when the original edition returns", async () => {
  await withBundle("0.3", async (fixture) => {
    const first = await openLocalSearchIndex(fixture);
    const second = await openLocalSearchIndex(fixture);
    try {
      await put(fixture, "notes/a", doc("type: Note", "[first](b.md)"));
      await put(fixture, "notes/b", doc("type: Note", ""));
      await put(fixture, "notes/c", doc("type: Note", ""));
      const held = first.edgeSource();
      assert.equal((await held.edges({})).status, "ready");
      for (const edition of ["0.2", "0.3"]) {
        await put(fixture, "index", doc(`okf_version: '${edition}'`, ""));
        await put(fixture, "notes/a", doc("type: Note", "[second](c.md)"));
        assert.equal((await second.edgeSource().edges({})).status, "ready");
        assert.deepEqual(await held.edges({}), { status: "pending" });
      }
    } finally {
      first.close();
      second.close();
    }
  });
});

for (const edition of ["0.3", "0.2"]) for (const outgoing of [false, true]) {
  test(`a slower ${outgoing ? "outgoing" : "full"} refresh cannot restore a removed row or invalidate the winning reader (0.3 to ${edition})`, async () => {
    await withBundle("0.3", async (fixture) => {
      await put(fixture, "notes/a", doc("type: Note", "[old](b.md)"));
      await put(fixture, "notes/c", doc("type: Note", ""));
      await put(fixture, "notes/b", doc("type: Note", "[back](a.md)"));
      const fast = await openLocalSearchIndex({ ...fixture, backend: new FilesystemBackend(fixture.root) });
      const slow = await openLocalSearchIndex(fixture);
      const read = fixture.backend.readMany.bind(fixture.backend);
      const winner = fast.edgeSource();
      const expected = { status: "ready", edges: [{ from: "notes/a", to: "notes/c", text: "new", href: "c.md" }], more: false };
      let paused = false;
      fixture.backend.readMany = async (ids) => {
        const rows = await read(ids);
        // For the scoped read, let the competing writer win during target refresh.
        if (!paused && (!outgoing || ids.includes("notes/b"))) {
          paused = true;
          await unlink(path.join(fixture.root, "notes", "b.md"));
          await put(fixture, "notes/a", doc("type: Note", "[new](c.md)"));
          if (edition !== "0.3") await put(fixture, "index", doc(`okf_version: '${edition}'`, ""));
          assert.deepEqual(await winner.edges({}), expected);
        }
        return rows;
      };
      try {
        const selection = outgoing ? edgeSelection({ from: "notes/a" }) : {};
        const answer = await slow.edgeSource({ selection }).edges(selection);
        assert.ok(paused);
        assert.deepEqual(await winner.edges({}), expected);
        assert.deepEqual(answer, expected);
      } finally {
        slow.close();
        fast.close();
      }
    });
  });
}

test("restoring the original bytes keeps readers valid but fences off a stale writer", async () => {
  await withBundle("0.3", async (fixture) => {
    const { openLocalSearchIndexWith } = await import("../src/local-search-index.js");
    let stamp = "original";
    const seams = { contentStamp: async () => ({ value: stamp, settled: true }) };
    const replace = async (id: string, title: string) => {
      await put(fixture, "notes/a", doc(`type: Note\ntitle: ${title}`, ""));
      stamp = id;
    };
    const slow = await openLocalSearchIndexWith(fixture, seams);
    const fast = await openLocalSearchIndexWith({ ...fixture, backend: new FilesystemBackend(fixture.root) }, seams);
    const read = fixture.backend.readMany.bind(fixture.backend);
    try {
      await replace("original", "current");
      const held = fast.edgeSource();
      const original = await held.heads(["notes/a"]);
      await replace("intermediate", "temporary");
      fixture.backend.readMany = async (ids) => {
        const result = await read(ids);
        if (stamp === "intermediate") {
          await replace("restored", "current");
          assert.deepEqual(await fast.edgeSource().heads(["notes/a"]), original);
        }
        return result;
      };
      const resumed = await slow.edgeSource().heads(["notes/a"]);
      assert.equal(stamp, "restored");
      assert.deepEqual(await held.heads(["notes/a"]), original);
      assert.deepEqual(resumed, original);
    } finally {
      fast.close();
      slow.close();
    }
  });
});

test("a walk through a hub with thousands of backlinks, cycles and two paths: the index answers what memory answers", async () => {
  await withBundle("0.3", async (fixture) => {
    // 3,000 notes link to one hub and to the next note (a cycle round them all); the hub links to
    // two tasks that link to each other, and task b is also reached from note 7 (two paths).
    await put(fixture, "hub/h", doc("type: Hub\ntitle: Hub", "[first](../tasks/a.md) [second](../tasks/b.md) [self](h.md)"));
    await put(fixture, "tasks/a", doc("type: Task\ntitle: A", "[next](b.md)"));
    await put(fixture, "tasks/b", doc("type: Task\ntitle: B", "[back](a.md) [gone](../ghost/x.md)"));
    const notes = 3_000;
    for (let i = 0; i < notes; i++) {
      const extra = i === 7 ? " [also](../tasks/b.md)" : "";
      await put(fixture, `notes/n-${i}`, doc(`type: Note\ntitle: Note ${i}`, `[hub](../hub/h.md) [next](n-${(i + 1) % notes}.md)${extra}`));
    }
    const index = await openLocalSearchIndex(fixture);
    try {
      const memory = await edgeSourceFromBackend(new FilesystemBackend(fixture.root));
      const disk = index.edgeSource();
      for (const start of [["tasks/a"], ["hub/h"], ["notes/n-7"], ["notes/n-0", "tasks/b"]])
        for (const [hops, limit] of [[1, 100], [2, 100], [3, 100], [3, 2_999], [3, 5_000], [2, 0]] as const) {
          const read = await disk.walk(start, hops, limit);
          assert.deepEqual(read, await memory.walk(start, hops, limit), JSON.stringify({ start, hops, limit }));
        }
      // From task a: b and the hub at one hop, then every note through the hub's backlinks; capped.
      const capped = await disk.walk(["tasks/a"], 2, 100);
      assert.equal(capped.status, "ready");
      if (capped.status !== "ready") return;
      assert.equal(capped.more, true);
      assert.equal(capped.steps.length, 100);
      assert.deepEqual(capped.steps.slice(0, 2).map(({ id, hop, direction }) => [id, hop, direction]), [
        ["tasks/b", 1, "outgoing"],
        ["hub/h", 1, "incoming"],
      ]);
      // Note 7 is reached once, by its least link: from task b (rank 0) before the hub (rank 1).
      const seven = capped.steps.filter(({ id }) => id === "notes/n-7");
      assert.deepEqual(seven.map(({ hop, link }) => [hop, link.from, link.to, link.text]), [[2, "notes/n-7", "tasks/b", "also"]]);
      assert.equal(new Set(capped.steps.map(({ id }) => id)).size, 100);
    } finally {
      index.close();
    }
  });
});
