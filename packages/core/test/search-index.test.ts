// The local search index (`@superbee/core/search-index`): its answers equal the in-memory source's on
// the same bundle, it follows outside edits, it is safe to lose, two processes can search at once,
// it writes nothing inside the bundle, and it holds no corpus-size limit.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile, chmod, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { promises as fs } from "node:fs";
import { FilesystemBackend, filesystemDocumentStamp } from "../src/backend.js";
import { queryDocumentVersions, queryHeads } from "../src/engine.js";
import { MemoryBackend } from "../src/memory-backend.js";
import {
  SEARCH_LIMITS,
  SearchBroadQueryError,
  SearchLimitError,
  searchDocuments,
  searchSourceFromBackend,
  type SearchDocumentV1,
  type SearchRequestV1,
} from "../src/search/index.js";
import { enableLocalCatalog, openLocalSearchIndex, localSearchIndexFileKey, LocalSearchIndexUnavailableError, type LocalSearchIndexV1 } from "../src/search-index.js";
import { openLocalSearchIndexWith, type ContentStampV1 } from "../src/local-search-index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const parity = JSON.parse(await readFile(path.join(HERE, "fixtures/search-parity.json"), "utf8")) as {
  documents: SearchDocumentV1[];
  cases: { request: SearchRequestV1 }[];
};
const rowText = JSON.parse(await readFile(path.join(HERE, "fixtures/search-row-text-v1.json"), "utf8")) as {
  rows: { document: SearchDocumentV1 }[];
};

interface Fixture {
  readonly root: string;
  readonly indexPath: string;
  readonly backend: FilesystemBackend;
}

async function withBundle(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-search-index-bundle-"));
  const state = await mkdtemp(path.join(tmpdir(), "superbee-search-index-state-"));
  try {
    await writeFile(path.join(root, "index.md"), "---\nokf_version: '0.2'\n---\n");
    await body({ root, indexPath: path.join(state, "search-index", "bundle.sqlite"), backend: new FilesystemBackend(root) });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
}

async function put(fixture: Fixture, id: string, frontmatter: Record<string, unknown>, body: string): Promise<void> {
  await fixture.backend.write(id, { id, frontmatter, body });
}

/** The parity corpus plus the row-text golden's Unicode documents, a Convention record, a document
 * over the body-term cap and an unreadable one. */
async function writeParityCorpus(fixture: Fixture): Promise<void> {
  for (const document of [...parity.documents, ...rowText.rows.map((row) => row.document)]) {
    // `Alpha/` would alias `alpha/` on a case-insensitive disk; the id's own text is what matters here.
    const id = document.id.replace(/^Alpha\//, "Mixed/");
    await put(fixture, id, { ...document.frontmatter }, document.body);
  }
  await put(fixture, "conventions/naming", { type: "Convention", title: "Naming alpha" }, "alpha rules\n");
  await put(fixture, "notes/long", { type: "Note", title: "Long" }, `${"alpha ".repeat(SEARCH_LIMITS.maxTermsPerDocument + 1)}\n`);
  await writeFile(path.join(fixture.root, "notes", "broken.md"), "---\ntitle: [unclosed alpha\n---\nalpha body\n");
}

const REQUESTS: SearchRequestV1[] = [
  ...parity.cases.map(({ request }) => ({ ...request, limit: 50 })),
  { query: "alpha", limit: 3, facets: ["type", "tags"] },
  { query: "alpha beta", match: "any", facets: ["tags"] },
  { query: "alpha", prefix: "notes/" },
  { query: "alpha", excludeConventions: true, limit: 50 },
  { query: "alpha", tag: "blue", type: "Note" },
  { query: "lock keeper", facets: ["type"] },
  { query: "nothing matches this" },
];

/** A request's answer as JSON text, or its refusal's name, message and members. */
function settle(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    (value) => JSON.stringify(value),
    (error: Error) => `${error.name}: ${error.message} ${JSON.stringify(error)}`,
  );
}

/** Every request answered by the disk source and by a fresh in-memory source over the same bundle. */
async function assertParity(index: LocalSearchIndexV1, fixture: Fixture, requests = REQUESTS, options = {}): Promise<void> {
  const memory = await searchSourceFromBackend(fixture.backend);
  for (const request of requests) {
    const disk = await settle(searchDocuments(index, request, { scope: "s" }, undefined, options));
    assert.equal(disk, await settle(searchDocuments(memory, request, { scope: "s" }, undefined, options)), JSON.stringify(request));
  }
}

test("the disk source answers byte for byte as the in-memory source on the parity corpus", async () => {
  await withBundle(async (fixture) => {
    await writeParityCorpus(fixture);
    const index = await openLocalSearchIndex(fixture);
    try {
      await assertParity(index, fixture);
      // Every page of a paged answer, following each source's own cursor.
      const request: SearchRequestV1 = { query: "alpha beta", match: "any", limit: 2 };
      const memory = await searchSourceFromBackend(fixture.backend);
      let [cursorDisk, cursorMemory]: (string | undefined)[] = [undefined, undefined];
      let pages = 0;
      do {
        const disk = await searchDocuments(index, { ...request, ...(cursorDisk ? { cursor: cursorDisk } : {}) }, { scope: "s" });
        const mem = await searchDocuments(memory, { ...request, ...(cursorMemory ? { cursor: cursorMemory } : {}) }, { scope: "s" });
        assert.equal(JSON.stringify(disk), JSON.stringify(mem));
        [cursorDisk, cursorMemory] = [disk.nextCursor, mem.nextCursor];
        pages += 1;
      } while (cursorDisk !== undefined);
      assert.ok(pages > 2);
      // The answer counts the long document as skipped and reports the unreadable one.
      const result = await searchDocuments(index, { query: "alpha" });
      assert.equal(result.corpus.skipped, 2);
      assert.deepEqual(result.skipped?.map((row) => row.id), ["notes/broken"]);
      // The breadth refusal agrees, before and after its bound.
      for (const max of [1, 3, 1_000]) await assertParity(index, fixture, [{ query: "alpha beta" }], { maxEvidenceInstances: max });
      await assert.rejects(searchDocuments(index, { query: "alpha" }, {}, undefined, { maxEvidenceInstances: 1 }), SearchBroadQueryError);
    } finally {
      index.close();
    }
  });
});

test("outside edits are seen: edit, touch, delete, rename, a new edition and an unreadable file", async () => {
  await withBundle(async (fixture) => {
    await writeParityCorpus(fixture);
    const index = await openLocalSearchIndex(fixture);
    const requests: SearchRequestV1[] = [{ query: "alpha" }, { query: "zebra" }, { query: "giraffe" }, { query: "alpha beta", match: "any", limit: 50 }];
    try {
      await assertParity(index, fixture, requests);
      // Edit outside the backend.
      const file = path.join(fixture.root, "notes", "body.md");
      await writeFile(file, (await readFile(file, "utf8")).replace("alpha beta alpha beta", "zebra zebra"));
      await assertParity(index, fixture, requests);
      assert.equal((await searchDocuments(index, { query: "zebra" })).total, 1);
      // Touch without a change: same answers, same corpus key (cursors survive).
      const before = await searchDocuments(index, { query: "alpha", limit: 1 });
      const later = new Date(Date.now() + 60_000);
      await utimes(file, later, later);
      const after = await searchDocuments(index, { query: "alpha", limit: 1 });
      assert.equal(JSON.stringify(after), JSON.stringify(before));
      await searchDocuments(index, { query: "alpha", limit: 1, cursor: before.nextCursor! });
      // Delete, then rename.
      await rm(file);
      await assertParity(index, fixture, requests);
      assert.equal((await searchDocuments(index, { query: "zebra" })).total, 0);
      await mkdir(path.join(fixture.root, "moved"));
      await rename(path.join(fixture.root, "notes", "exact.md"), path.join(fixture.root, "moved", "giraffe.md"));
      await assertParity(index, fixture, requests);
      assert.deepEqual((await searchDocuments(index, { query: "giraffe" })).hits.map((hit) => hit.id), ["moved/giraffe"]);
      // An unreadable file becomes readable, and a readable one unreadable.
      await writeFile(path.join(fixture.root, "notes", "broken.md"), "---\ntitle: Fixed\n---\nzebra\n");
      await writeFile(path.join(fixture.root, "notes", "prefix.md"), "---\ntitle: [unclosed\n---\n");
      await assertParity(index, fixture, requests);
      // A different bundle edition re-derives every row.
      await writeFile(path.join(fixture.root, "index.md"), "---\nokf_version: '0.1'\n---\n");
      await assertParity(index, fixture, requests);
    } finally {
      index.close();
    }
  });
});

test("a same-size edit inside one timestamp tick is seen: an unsettled stamp is never trusted", async () => {
  await withBundle(async (fixture) => {
    await put(fixture, "notes/a", { type: "Note" }, "zebra\n");
    // Every file reports one stamp that never moves, as a coarse clock would within one tick.
    const frozen = (settled: boolean) => async (): Promise<ContentStampV1> => ({ value: "frozen", settled });
    const unsettled = await openLocalSearchIndexWith(fixture, { contentStamp: frozen(false) });
    try {
      assert.equal((await searchDocuments(unsettled, { query: "zebra" })).total, 1);
      await writeFile(path.join(fixture.root, "notes", "a.md"), (await readFile(path.join(fixture.root, "notes", "a.md"), "utf8")).replace("zebra", "horse"));
      assert.equal((await searchDocuments(unsettled, { query: "horse" })).total, 1);
      assert.equal((await searchDocuments(unsettled, { query: "zebra" })).total, 0);
    } finally {
      unsettled.close();
    }
    // A settled stamp is trusted: the file is not read again while its stamp stands.
    let reads = 0;
    const read = fixture.backend.readMany.bind(fixture.backend);
    fixture.backend.readMany = async (ids) => ((reads += ids.length), read(ids));
    const settled = await openLocalSearchIndexWith(fixture, { contentStamp: frozen(true) });
    try {
      await searchDocuments(settled, { query: "horse" }); // records the settled stamp
      reads = 0;
      assert.equal((await searchDocuments(settled, { query: "horse" })).total, 1);
      assert.equal(reads, 1, "only the hit's text is read");
    } finally {
      settled.close();
    }
  });
});

test("the index is safe to lose: deleted, corrupt, truncated, foreign, older-schema or other-text-version files are rebuilt", async () => {
  await withBundle(async (fixture) => {
    await writeParityCorpus(fixture);
    const requests: SearchRequestV1[] = [{ query: "alpha", limit: 50 }, { query: "café" }];
    const reopen = async (damage: () => Promise<void>, label: string) => {
      await damage();
      const index = await openLocalSearchIndex(fixture);
      try {
        await assertParity(index, fixture, requests);
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message}`);
      } finally {
        index.close();
      }
    };
    const { DatabaseSync } = await import("node:sqlite");
    const edit = (sql: string) => async () => {
      const db = new DatabaseSync(fixture.indexPath);
      db.exec(sql);
      db.close();
    };
    await reopen(async () => {}, "fresh");
    await reopen(() => rm(fixture.indexPath), "deleted");
    await reopen(() => writeFile(fixture.indexPath, "not a database at all, just text ".repeat(200)), "garbage");
    await reopen(async () => {}, "rebuilt after garbage");
    await reopen(async () => {
      const { size } = await stat(fixture.indexPath);
      await truncate(fixture.indexPath, Math.floor(size / 2));
    }, "truncated");
    await reopen(edit("UPDATE meta SET value = '0' WHERE key = 'schema'"), "older schema");
    await reopen(edit("UPDATE meta SET value = 'other/1/0000' WHERE key = 'textVersion'"), "other text version");
    await reopen(edit("DROP TABLE meta; CREATE TABLE unrelated (x)"), "foreign tables");
    await reopen(edit("DROP TABLE meta; CREATE TABLE meta (name TEXT, data TEXT)"), "meta with other columns");
    await reopen(edit("DROP TABLE meta; CREATE VIEW meta AS SELECT 1 AS other"), "meta as a view");
    await reopen(edit("DROP TABLE meta; CREATE VIEW meta AS SELECT 'schema' AS key, 'x' AS value"), "meta as a view of rows");
    await reopen(
      edit("DROP TABLE meta; DROP TABLE fts; DROP TABLE docs; CREATE TABLE fts_data (x); CREATE VIEW docs AS SELECT 1; CREATE TABLE meta (key, value)"),
      "orphaned and foreign objects under the index's names",
    );
    // Damage between two searches of one open source is repaired on the next search.
    const index = await openLocalSearchIndex(fixture);
    try {
      await assertParity(index, fixture, requests);
      await writeFile(fixture.indexPath, Buffer.alloc(8192, 0x5a));
      await rm(`${fixture.indexPath}-wal`, { force: true });
      await rm(`${fixture.indexPath}-shm`, { force: true });
      await assertParity(index, fixture, requests);
    } finally {
      index.close();
    }
  });
});

test("nothing is written inside the bundle, and an index path inside it is refused", async () => {
  await withBundle(async (fixture) => {
    await writeParityCorpus(fixture);
    const listing = async () => {
      const rows: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walk(full);
          else {
            const info = await stat(full);
            rows.push(`${path.relative(fixture.root, full)} ${info.size} ${info.mtimeMs}`);
          }
        }
      };
      await walk(fixture.root);
      return rows.sort();
    };
    const before = await listing();
    const index = await openLocalSearchIndex(fixture);
    try {
      await searchDocuments(index, { query: "alpha" });
      await searchDocuments(index, { query: "beta" });
    } finally {
      index.close();
    }
    assert.deepEqual(await listing(), before);
    for (const inside of [path.join(fixture.root, "search.sqlite"), path.join(fixture.root, "deep", "er", "search.sqlite"), fixture.root])
      await assert.rejects(openLocalSearchIndex({ ...fixture, indexPath: inside }), { name: "LocalSearchIndexUnavailableError", reason: "index-inside-bundle" });
    assert.deepEqual(await listing(), before);
  });
});

test("two processes searching one bundle at once both answer correctly", { timeout: 120_000 }, async () => {
  await withBundle(async (fixture) => {
    await mkdir(path.join(fixture.root, "notes"));
    await Promise.all(
      Array.from({ length: 400 }, (_, i) =>
        writeFile(path.join(fixture.root, "notes", `n${i}.md`), `---\ntype: Note\ntags: [${i % 2 ? "odd" : "even"}]\n---\nalpha ${"word".repeat(i % 7)} beta${i % 13}\n`),
      ),
    );
    const request: SearchRequestV1 = { query: "alpha beta3", match: "any", limit: 20, facets: ["tags"] };
    const child = () =>
      run(process.execPath, ["--import", path.join(HERE, "ts-loader.mjs"), path.join(HERE, "fixtures", "search-index-child.ts"), fixture.root, fixture.indexPath, JSON.stringify(request)], {
        maxBuffer: 16 * 1024 * 1024,
      });
    const expected = JSON.stringify(await searchDocuments(await searchSourceFromBackend(fixture.backend), request));
    for (let round = 0; round < 2; round++) {
      const outputs = await Promise.all([child(), child(), child()]);
      for (const { stdout } of outputs) assert.equal(stdout, expected, `round ${round}`);
    }
  });
});

test("node:sqlite's ExperimentalWarning is silenced, and only it", { timeout: 60_000 }, async () => {
  await withBundle(async (fixture) => {
    await put(fixture, "notes/a", { type: "Note" }, "alpha\n");
    const { stdout, stderr } = await run(process.execPath, [
      "--import",
      path.join(HERE, "ts-loader.mjs"),
      path.join(HERE, "fixtures", "search-index-child.ts"),
      fixture.root,
      fixture.indexPath,
      JSON.stringify({ query: "alpha" }),
      "warn",
    ]);
    assert.equal(JSON.parse(stdout).total, 1);
    assert.doesNotMatch(stderr, /SQLite/);
    assert.match(stderr, /ExperimentalWarning: an unrelated experiment/);
  });
});

test("a host without node:sqlite or FTS5, or an unwritable index folder, refuses with a typed reason", async () => {
  await withBundle(async (fixture) => {
    await assert.rejects(
      openLocalSearchIndexWith(fixture, { loadSqlite: () => Promise.reject(new Error("No such built-in module: node:sqlite")) }),
      (error: unknown) => error instanceof LocalSearchIndexUnavailableError && error.reason === "sqlite-unavailable",
    );
    const real = await import("node:sqlite");
    class NoFts5 extends real.DatabaseSync {
      override exec(sql: string): void {
        if (/fts5/i.test(sql)) throw Object.assign(new Error("no such module: fts5"), { errcode: 1 });
        super.exec(sql);
      }
    }
    await assert.rejects(
      openLocalSearchIndexWith(fixture, { loadSqlite: async () => ({ ...real, DatabaseSync: NoFts5 }) as typeof real }),
      (error: unknown) => error instanceof LocalSearchIndexUnavailableError && error.reason === "fts5-unavailable",
    );
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = path.join(path.dirname(fixture.indexPath), "locked");
      await mkdir(locked, { recursive: true });
      await chmod(locked, 0o500);
      try {
        await assert.rejects(
          openLocalSearchIndex({ ...fixture, indexPath: path.join(locked, "index.sqlite") }),
          (error: unknown) => error instanceof LocalSearchIndexUnavailableError && error.reason === "index-unusable",
        );
      } finally {
        await chmod(locked, 0o700);
      }
    }
  });
});

test("no corpus-size limit: more documents than maxIndexDocuments are indexed and searched", { timeout: 120_000 }, async () => {
  // In a memory backend, so the count is large without 20,001 files on disk: the limit under test
  // belongs to the source, not to the storage. With no files under the root, no stamp can vouch for
  // a row and every search reads the corpus again, as on a volume whose stamps are not trusted.
  const root = await mkdtemp(path.join(tmpdir(), "superbee-search-index-empty-"));
  try {
    const backend = new MemoryBackend();
    const count = SEARCH_LIMITS.maxIndexDocuments + 1;
    for (let i = 0; i < count; i++) await backend.write(`d${Math.floor(i / 1_000)}/n${i}`, { id: `d${Math.floor(i / 1_000)}/n${i}`, frontmatter: { type: "Note" }, body: `n${i} common\n` });
    await assert.rejects(searchSourceFromBackend(backend), (error: unknown) => error instanceof SearchLimitError && error.limit === "maxIndexDocuments");
    const index = await openLocalSearchIndex({ backend, root, indexPath: path.join(root, "..", `${path.basename(root)}.sqlite`) });
    try {
      const result = await searchDocuments(index, { query: "n20000" });
      assert.deepEqual(result.hits.map((hit) => hit.id), ["d20/n20000"]);
      assert.equal(result.corpus.documents, count);
      assert.equal((await searchDocuments(index, { query: "common", limit: 1 })).total, count);
    } finally {
      index.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    for (const suffix of ["", "-wal", "-shm"]) await rm(`${root}.sqlite${suffix}`, { force: true });
  }
});

test("no corpus-size limit: more source bytes than maxIndexSourceBytes are indexed and searched", { timeout: 300_000 }, async () => {
  await withBundle(async (fixture) => {
    // Three documents of mostly whitespace pass the byte limit while holding few terms.
    const filler = " ".repeat(Math.ceil(SEARCH_LIMITS.maxIndexSourceBytes / 3) + 1);
    for (const [i, word] of ["kiwi", "lime", "plum"].entries())
      await writeFile(path.join(fixture.root, `big${i}.md`), `---\ntype: Note\n---\n${word}${filler}tail${i}\n`);
    await assert.rejects(searchSourceFromBackend(fixture.backend), (error: unknown) => error instanceof SearchLimitError && error.limit === "maxIndexSourceBytes");
    const index = await openLocalSearchIndex(fixture);
    try {
      const result = await searchDocuments(index, { query: "tail2" });
      assert.deepEqual(result.hits.map((hit) => hit.id), ["big2"]);
      assert.equal(result.hits[0]!.excerpt.endsWith("tail2"), true);
      assert.equal((await searchDocuments(index, { query: "lime" })).total, 1);
    } finally {
      index.close();
    }
  });
});

test("a no-change search takes no write lock, and one that must write while another holds it refuses typed", { timeout: 60_000 }, async () => {
  await withBundle(async (fixture) => {
    await put(fixture, "notes/a", { type: "Note" }, "zebra\n");
    await put(fixture, "notes/b", { type: "Note" }, "horse\n");
    // Untrusted stamps (as on Windows): every search reads every file again.
    const index = await openLocalSearchIndexWith(fixture, { contentStamp: async () => undefined, busyTimeoutMs: 200 });
    const { DatabaseSync } = await import("node:sqlite");
    const other = new DatabaseSync(fixture.indexPath);
    try {
      await searchDocuments(index, { query: "zebra" });
      const committed = () => (other.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      const before = committed();
      // Another process holds the write lock with a pending write.
      other.exec("BEGIN IMMEDIATE; UPDATE meta SET value = value WHERE key = 'schema';");
      assert.equal((await searchDocuments(index, { query: "zebra" })).total, 1, "a no-change search needs no write lock");
      await writeFile(path.join(fixture.root, "notes", "a.md"), "---\ntype: Note\n---\ngiraffe\n");
      await assert.rejects(
        searchDocuments(index, { query: "giraffe" }),
        (error: unknown) => error instanceof LocalSearchIndexUnavailableError && error.reason === "index-unusable" && error.cause !== undefined,
      );
      other.exec("ROLLBACK");
      assert.equal(committed(), before, "no search committed a write while nothing changed");
      await assertParity(index, fixture, [{ query: "giraffe" }, { query: "zebra horse", match: "any" }]);
      assert.notEqual(committed(), before);
    } finally {
      other.close();
      index.close();
    }
  });
});

test("corruption is recognized from SQLite's message when an error carries no result code", async () => {
  await withBundle(async (fixture) => {
    await writeParityCorpus(fixture);
    const real = await import("node:sqlite");
    // Errors as a node:sqlite without `errcode` and `errstr` would raise them.
    const strip = (error: unknown) => {
      const bare = new Error((error as Error).message);
      return Object.assign(bare, { code: (error as { code?: unknown }).code });
    };
    const wrap = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(object, key) {
          const value = Reflect.get(object, key, object);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            try {
              const result = value.apply(object, args);
              return result !== null && typeof result === "object" && typeof (result as { all?: unknown }).all === "function" ? wrap(result) : result;
            } catch (error) {
              throw strip(error);
            }
          };
        },
      });
    class Bare extends real.DatabaseSync {
      constructor(...args: ConstructorParameters<typeof real.DatabaseSync>) {
        super(...args);
        return wrap(this);
      }
    }
    const sqlite = { ...real, DatabaseSync: Bare };
    await (await openLocalSearchIndex(fixture)).close();
    await writeFile(fixture.indexPath, "not a database at all, just text ".repeat(200));
    const index = await openLocalSearchIndexWith(fixture, { loadSqlite: async () => sqlite });
    try {
      await assertParity(index, fixture, [{ query: "alpha", limit: 50 }]);
    } finally {
      index.close();
    }
  });
});

test("a token over SEARCH_LIMITS.maxTermBytes is no term in either source; one at the bound is", async () => {
  // FTS5 keeps a token's first 32,768 bytes, so without the rule the disk source would find the
  // longer run by its prefix and the in-memory source by the whole run.
  const max = SEARCH_LIMITS.maxTermBytes;
  const [over, prefix, atBound, wide] = ["7".repeat(max + 7_232), "7".repeat(max), "8".repeat(max), "é".repeat(max / 2 + 1)];
  await withBundle(async (fixture) => {
    await put(fixture, "notes/blob", { title: `Blob ${wide}` }, `alpha ${over} ${atBound} ${wide}\n`);
    await put(fixture, "notes/plain", { title: "Plain" }, "alpha beta\n");
    const index = await openLocalSearchIndex(fixture);
    try {
      const memory = await searchSourceFromBackend(fixture.backend);
      const read = async (source: typeof memory, terms: string[]): Promise<string> => {
        const batch = await source.evidence(terms, {}, { maxInstances: SEARCH_LIMITS.maxEvidenceInstances });
        return JSON.stringify(batch, (_key, value: unknown) => (value instanceof Map ? [...value] : value));
      };
      for (const terms of [[over], [prefix], [atBound], [wide], ["alpha", over, atBound]]) {
        assert.equal(await read(index, terms), await read(memory, terms), `${terms.map((term) => term.length).join(",")}`);
      }
      assert.equal((await memory.evidence([atBound], {}, { maxInstances: 10 })).documents.length, 1);
      assert.equal((await memory.evidence([prefix], {}, { maxInstances: 10 })).documents.length, 0);
      await assertParity(index, fixture, [{ query: "alpha", limit: 50 }, { query: "blob" }]);
    } finally {
      index.close();
    }
  });
});

test("the index file key is short, stable and names what built the file", () => {
  const key = localSearchIndexFileKey();
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.equal(localSearchIndexFileKey(), key);
});

function settleFileStamps(t: TestContext) {
  if (process.platform === "linux") t.mock.method(fs, "statfs", async () => ({ type: 0xef53 }));
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 4000);
}

test("a cold catalog shares directory listings across a large selection and bounds retries after a bad file", async t => {
  await withBundle(async ({ root, indexPath, backend }) => {
    const dir = path.join(root, "notes");
    await mkdir(dir);
    const ids = Array.from({ length: 1_500 }, (_, i) => `notes/${String(i).padStart(4, "0")}`);
    for (const id of ids) await writeFile(path.join(root, id + ".md"), `---\ntitle: ${id}\n---\nBody\n`);
    settleFileStamps(t);
    const listed = t.mock.method(fs, "readdir");
    enableLocalCatalog(backend, async () => indexPath);
    const expected = await queryHeads(new FilesystemBackend(root));
    listed.mock.resetCalls();
    assert.deepEqual(await queryHeads(backend), expected);
    const listings = listed.mock.calls.filter(call => call.arguments[0] === dir).length;
    assert.ok(listings > 1 && listings <= 8, `listed notes/ ${listings} times`);

    const broken = ids.at(-1)!;
    await writeFile(path.join(root, broken + ".md"), "---\ntitle: [\n---\n");
    const fresh = new FilesystemBackend(root);
    enableLocalCatalog(fresh, async () => indexPath + ".fresh");
    const opened = t.mock.method(fs, "open");
    const skipped: string[] = [];
    assert.deepEqual(await queryHeads(fresh, {}, { onSkip: skip => skipped.push(skip.id) }), expected.slice(0, -1));
    assert.deepEqual(skipped, [broken]);
    assert.equal(opened.mock.calls.filter(call => call.arguments[0] === path.join(root, ids[0] + ".md")).length, 1);
  });
});

test("a wide index read still stops within a search interval and can resume on the same folder", async t => {
  await withBundle(async fixture => {
    const dir = path.join(fixture.root, "notes");
    await mkdir(dir);
    const file = (i: number) => path.join(dir, String(i).padStart(3, "0") + ".md");
    for (let i = 0; i < 384; i++) await writeFile(file(i), "honey\n");
    settleFileStamps(t);
    const index = await openLocalSearchIndex(fixture);
    try {
      const opened = t.mock.method(fs, "open");
      const reads = () => opened.mock.calls.filter(call => path.dirname(String(call.arguments[0])) === dir).length;
      async function interrupt(deadline: Error, links = false) {
        opened.mock.resetCalls();
        let fired = false;
        const stop = {
          check() {
            if (!fired && reads()) {
              fired = true;
              throw deadline;
            }
          },
        };
        const read = links ? index.edgeSource({ stop }).heads([]) : searchDocuments(index, { query: "honey" }, {}, stop);
        await assert.rejects(read, error => error === deadline);
        assert.ok(reads() > 0 && reads() <= 128, `stopped after ${reads()} reads`);
      }
      // A host error can look like a vanished file. A malformed sibling can also
      // fail earlier in the same concurrent window as the first deadline check.
      await interrupt(Object.assign(new Error("host stopped"), { code: "ENOENT" }));
      await writeFile(file(122), "---\ntitle: [\n---\n");
      await interrupt(new Error("deadline"));
      await writeFile(file(122), "honey\n");

      await interrupt(new Error("link deadline"), true);

      const listed = t.mock.method(fs, "readdir");
      const graph = await index.edgeSource().heads(["notes/000"]);
      assert.equal(graph.status, "ready");
      const listings = listed.mock.calls.filter(call => call.arguments[0] === dir).length;
      if (await filesystemDocumentStamp(fixture.backend, "notes/000"))
        assert.ok(listings > 1 && listings <= 4, `listed notes/ ${listings} times`);
      assert.equal((await searchDocuments(index, { query: "honey" })).total, 384);
    } finally {
      index.close();
    }
  });
});

test("a refresh keeps oversized inputs separate without losing their neighbours", async () => {
  await withBundle(async fixture => {
    const ids = ["a", "b", "c"];
    for (const id of ids) await writeFile(path.join(fixture.root, id + ".md"), "honey\n");
    const read = fixture.backend.readMany.bind(fixture.backend);
    const batches: string[][] = [];
    fixture.backend.readMany = async batch => {
      batches.push(batch);
      return read(batch);
    };
    const index = await openLocalSearchIndexWith(fixture, {
      contentStamp: async id => ({ value: id, settled: true, bytes: id === "b" ? 32 * 1024 * 1024 : 10 }),
    });
    try {
      await index.edgeSource().heads(ids);
      assert.deepEqual(batches, [["a"], ["b"], ["c"]]);
    } finally {
      index.close();
    }
  });
});

test("a graph or search refresh supplies settled document heads for a later listing", async t => {
  await withBundle(async fixture => {
    const { root, indexPath, backend } = fixture;
    const file = path.join(root, "a.md");
    await writeFile(file, "---\ntitle: Alpha\nextra: {nested: [one, two]}\n---\nhoney\n");
    settleFileStamps(t);
    const opened = t.mock.method(fs, "open");
    async function verify() {
      const expected = await queryHeads(backend);
      const trusted = (await filesystemDocumentStamp(backend, "a"))?.settled;
      const reader = new FilesystemBackend(root);
      enableLocalCatalog(reader, async () => indexPath);
      opened.mock.resetCalls();
      assert.deepEqual(await queryHeads(reader), expected);
      assert.equal(opened.mock.calls.filter(call => call.arguments[0] === file).length, trusted ? 0 : 1);
    }
    const index = await openLocalSearchIndex({ ...fixture, cacheDocumentHeads: true });
    try {
      assert.equal((await index.edgeSource().heads(["a"])).status, "ready");
      await verify();
      await writeFile(file, "---\ntitle: New title\nextra: 42\n---\nhoney\n");
      await searchDocuments(index, { query: "honey" });
    } finally {
      index.close();
    }
    await verify();
  });
});

test("a catalog prefix reuses matching heads and leaves unrelated cached rows intact", async t => {
  settleFileStamps(t);
  await withBundle(async fixture => {
    const { backend, root, indexPath } = fixture;
    for (const id of ["docs/a", "docs/ab", "docs/b", "other/c"]) await put(fixture, id, { title: id }, "");
    enableLocalCatalog(backend, async () => indexPath);
    const all = await queryHeads(backend);
    const opened = t.mock.method(fs, "open");
    assert.deepEqual(await queryHeads(backend, { prefix: "docs/a" }), all.filter(h => h.id.startsWith("docs/a")));
    assert.deepEqual(await queryHeads(backend), all);
    if ((await filesystemDocumentStamp(backend, "other/c"))?.settled) {
      assert.ok(!opened.mock.calls.some(call => call.arguments[0] === path.join(root, "other", "c.md")));
    }
  });
});

test("standalone search keeps arbitrary frontmatter out of the index by default", async t => {
  settleFileStamps(t);
  await withBundle(async fixture => {
    await put(fixture, "a", { title: "Alpha", extra: "unrelated metadata" }, "honey");
    const index = await openLocalSearchIndex(fixture);
    try {
      await searchDocuments(index, { query: "honey" });
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(fixture.indexPath, { readOnly: true });
      try { assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='catalog_v1'").get(), undefined); }
      finally { db.close(); }
    } finally { index.close(); }
  });
});

test("incompatible metadata storage cannot abort a graph refresh", async t => {
  settleFileStamps(t);
  const { DatabaseSync } = await import("node:sqlite");
  for (const setup of [
    "CREATE VIEW catalog_v1 AS SELECT 1 AS id",
    // A foreign table can hand node:sqlite a lastInsertRowid outside the safe number range.
    `CREATE TABLE catalog_v1 (id TEXT PRIMARY KEY, root TEXT, stamp TEXT, version TEXT, metadata TEXT);
     INSERT INTO catalog_v1 (rowid,id) VALUES (9007199254740993, 'other')`,
  ]) {
    await withBundle(async fixture => {
      const index = await openLocalSearchIndex({ ...fixture, cacheDocumentHeads: true });
      try {
        const db = new DatabaseSync(fixture.indexPath);
        try { db.exec(setup); }
        finally { db.close(); }
        await put(fixture, "a", { title: "Alpha" }, "honey");
        assert.equal((await index.edgeSource().heads(["a"])).status, "ready");
      } finally { index.close(); }
    });
  }
});

test("a reopened catalog reads only changed or uncertain files and matches a clean scan", async t => {
  await withBundle(async ({ root, indexPath, backend }) => {
    const a = path.join(root, "a.md");
    const b = path.join(root, "b.md");
    await writeFile(a, "---\ntitle: Alpha\ntags: [one, two]\n---\n");
    await writeFile(b, "---\ntitle: Bravo\n---\n");
    settleFileStamps(t);
    const trusted = (await filesystemDocumentStamp(backend, "a"))?.settled;
    const opened = t.mock.method(fs, "open");
    const read = async () => {
      const store = new FilesystemBackend(root);
      enableLocalCatalog(store, async () => indexPath);
      const skipped: string[] = [];
      opened.mock.resetCalls();
      const heads = await queryHeads(store, {}, { onSkip: skip => skipped.push(skip.id) });
      const files = opened.mock.calls.map(call => call.arguments[0]).filter(file => file === a || file === b);
      const expected: string[] = [];
      assert.deepEqual(heads, await queryHeads(backend, {}, { onSkip: skip => expected.push(skip.id) }));
      assert.deepEqual(skipped, expected);
      const omissions: string[] = [];
      const versions = await queryDocumentVersions(store, { onSkip: skip => omissions.push(skip.id) });
      assert.deepEqual(versions, heads.map(({ id, version }) => ({ id, version })));
      assert.deepEqual(omissions, expected);
      return { heads, skipped, files };
    };
    const first = await read();
    first.heads[0]!.frontmatter.title = "mutated by caller";
    const warm = await read();
    assert.equal(warm.heads[0]!.frontmatter.title, "Alpha");
    if (trusted) assert.deepEqual(warm.files, []);
    const before = await stat(a);
    await writeFile(a, "---\ntitle: Omega\ntags: [one, two]\n---\n");
    await utimes(a, before.atime, before.mtime);
    const changed = await read();
    if (trusted) assert.deepEqual(changed.files, [a]);
    assert.equal(changed.heads[0]!.frontmatter.title, "Omega");
    await writeFile(b, "---\nbad: [\n---\n");
    assert.deepEqual((await read()).skipped, ["b"]);
    await rename(a, path.join(root, "renamed.md"));
    await writeFile(b, "---\nvalue: .nan\ntimestamp: 2025-01-02\n---\n");
    await read();
    await writeFile(path.join(root, "index.md"), "---\nokf_version: '0.3'\n---\n");
    await read();
    await rm(b);
    assert.deepEqual((await read()).heads.map(head => head.id), ["renamed"]);
    if (process.getuid?.() && process.platform !== "win32") {
      const renamed = path.join(root, "renamed.md");
      await chmod(renamed, 0);
      try {
        assert.deepEqual((await read()).skipped, ["renamed"]);
      } finally {
        await chmod(renamed, 0o600);
      }
      assert.equal((await read()).heads.length, 1);
      const index = path.join(root, "index.md");
      await chmod(index, 0);
      try {
        assert.deepEqual((await read()).skipped, ["renamed"]);
        const store = new FilesystemBackend(root);
        enableLocalCatalog(store, async () => indexPath);
        assert.deepEqual(await queryHeads(store, { prefix: "missing/" }), []);
      } finally {
        await chmod(index, 0o600);
      }
    }
  });
});

test("catalog storage never replaces guarded reads or makes an unavailable index mandatory", async () => {
  await withBundle(async ({ root, indexPath, backend }) => {
    await put({ root, indexPath, backend }, "doc", { title: "Visible" }, "text");
    enableLocalCatalog(backend, async () => indexPath);
    await queryHeads(backend);
    const denied = new Proxy(new FilesystemBackend(root), {
      get(target, key) {
        if (key === "readMany" || key === "read") return () => { throw new Error("guard refused"); };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    enableLocalCatalog(denied, async () => indexPath);
    await assert.rejects(queryHeads(denied), /guard refused/);
    await assert.rejects(queryDocumentVersions(denied), /guard refused/);

    const direct = new FilesystemBackend(root);
    enableLocalCatalog(direct, async () => path.join(root, "forbidden.db"));
    assert.deepEqual(await queryHeads(direct), await queryHeads(backend));
    assert.deepEqual(await queryDocumentVersions(direct), await queryDocumentVersions(backend));
    Object.assign(backend, { queryHeads: async () => [] });
    assert.deepEqual(await queryDocumentVersions(backend), [], "a replacement reader retains control");
    assert.deepEqual((await readdir(root)).sort(), ["doc.md", "index.md"]);
  });
});
