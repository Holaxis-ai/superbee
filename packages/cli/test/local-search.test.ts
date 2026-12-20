// Local search through the on-disk index kept in private state: the same answers as the in-memory
// source, no corpus-size cap, nothing written inside the bundle, one file per bundle folder, the
// in-memory fallback with its one note, and the error codes a refusal reaches the CLI with. Link
// reads go through the same file, with the same fallback.
import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { initBundle, writeDoc, queryHeads } from "@superbee/core";
import { SearchBroadQueryError, SEARCH_GUIDANCE, SEARCH_LIMITS } from "@superbee/core/search";
import {
  LocalSearchIndexUnavailableError,
  type LocalSearchIndexUnavailableReason,
  type openLocalSearchIndex,
} from "@superbee/core/search-index";
import { EdgeSourceMoved, localOperations } from "@superbee/operations/local";

import { link } from "../src/commands/link.js";
import { search } from "../src/commands/search.js";
import { CliError, EXIT } from "../src/errors.js";
import { cliOperationContext, localBundlePorts, runLocalOperation } from "../src/local-operations.js";
import { localReader, SEARCH_INDEX_DIR_NAME, searchIndexPath, type LocalSearchDeps } from "../src/local-search.js";
import { localViewReaders } from "../src/view-readers.js";
import { canonicalUserStateDir } from "../src/user-state.js";

interface Run {
  readonly out: string;
  readonly err: string;
}

async function run(args: string[], local: LocalSearchDeps): Promise<Run> {
  let out = "";
  let err = "";
  await search([...args, "--json"], {
    stdout: (s) => void (out += s),
    local: { stderr: (s) => void (err += s), ...local },
  });
  return { out, err };
}

const unavailable = (reason: LocalSearchIndexUnavailableReason = "sqlite-unavailable"): typeof openLocalSearchIndex =>
  async () => {
    throw new LocalSearchIndexUnavailableError(reason);
  };

async function scratch(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

/** Every entry under `dir` with its size and mtime, so any write inside it shows. */
async function tree(dir: string): Promise<string[]> {
  const rows: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const status = await stat(file);
    rows.push(`${path.relative(dir, file)} ${entry.isDirectory() ? "dir" : status.size} ${status.mtimeMs}`);
  }
  return rows.sort();
}

async function fixture(): Promise<{ dir: string; home: string; cleanup: () => Promise<void> }> {
  const root = await scratch("superbee-local-search-");
  const dir = path.join(root, "bundle");
  const home = path.join(root, "home");
  await mkdir(home);
  const bundle = await initBundle(dir, { okfVersion: "0.2" });
  const docs: [string, { type: string } & Record<string, unknown>, string][] = [
    ["notes/alpha", { type: "Note", title: "Alpha hive", tags: ["blue", "bees"] }, "alpha honey ".repeat(30)],
    ["notes/beta", { type: "Note", title: "Beta", tags: ["blue"] }, "beta alpha jars"],
    ["tasks/inspect", { type: "Task", title: "Inspect the hive", tags: ["bees"] }, "inspect frames for honey and brood"],
    ["tasks/jars", { type: "Task", title: "Order jars", description: "Honey jars" }, "order jars before harvest"],
    ["people/bob", { type: "Person", title: "Bob" }, "keeps bees and sells honey"],
    ["designs/smoker", { type: "Design", title: "Smoker redesign" }, "a quieter smoker for alpha colonies"],
  ];
  for (const [id, frontmatter, body] of docs) await writeDoc(bundle, { id, frontmatter, body });
  await mkdir(path.join(dir, "broken"), { recursive: true });
  await writeFile(path.join(dir, "broken/bad.md"), "---\ntitle: [unclosed\n---\nhoney\n");
  return { dir, home, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const REQUESTS: string[][] = [
  ["honey"],
  ["alpha", "--match", "any", "--facets", "type,tags"],
  ["honey", "--type", "Task"],
  ["bees", "--tag", "bees", "--prefix", "tasks/"],
  ["alpha honey jars", "--match", "all"],
  ["alpha honey jars", "--match", "any", "--limit", "2"],
  ["nomatches"],
];

test("search answers through the disk index exactly as the in-memory source does, cursors included", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    for (const request of REQUESTS) {
      const disk = await run([...request, "--dir", dir], { home });
      const memory = await run([...request, "--dir", dir], { home, openIndex: unavailable() });
      assert.equal(disk.out, memory.out, request.join(" "));
      assert.equal(disk.err, "", request.join(" "));
    }
    // A cursor from one path continues on the other: both bind the same corpus key and scope.
    const first = JSON.parse((await run(["alpha honey jars", "--match", "any", "--limit", "1", "--dir", dir], { home })).out);
    assert.ok(first.next_cursor);
    const next = ["alpha honey jars", "--match", "any", "--limit", "1", "--cursor", first.next_cursor, "--dir", dir];
    assert.equal((await run(next, { home })).out, (await run(next, { home, openIndex: unavailable() })).out);
    // An edit outside the CLI is seen on the next search.
    await writeFile(path.join(dir, "notes/beta.md"), "---\ntype: Note\n---\nfreshneedle\n");
    assert.equal(JSON.parse((await run(["freshneedle", "--dir", dir], { home })).out).count, 1);
  } finally {
    await cleanup();
  }
});

test("link show and link list read through the same index, and in memory with one note when it is unavailable", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    await writeFile(path.join(dir, "notes/beta.md"), "---\ntype: Note\n---\n[ref](alpha.md) [owner](../people/bob.md)\n");
    await writeFile(path.join(dir, "tasks/jars.md"), "---\ntype: Task\n---\n[for](../notes/alpha.md)\n");
    const read = async (args: string[], local: LocalSearchDeps) => {
      let out = "";
      let err = "";
      await link([...args, "--dir", dir, "--json"], { stdout: (s) => void (out += s), local: { stderr: (s) => void (err += s), ...local } });
      return { out, err };
    };
    const stateRoot = canonicalUserStateDir(home);
    for (const args of [["show", "notes/alpha"], ["list"], ["list", "--to", "notes/alpha"]]) {
      const disk = await read(args, { home });
      const memory = await read(args, { home, openIndex: unavailable() });
      assert.equal(disk.out, memory.out, args.join(" "));
      assert.equal(disk.err, "", args.join(" "));
      assert.match(memory.err, /^note: the local index is unavailable \(sqlite-unavailable: .*\); reading links in memory instead\.\n$/);
      assert.deepEqual(JSON.parse(disk.out).skipped, [{ id: "broken/bad", reason: JSON.parse(disk.out).skipped[0].reason }]);
    }
    // A filtered read reports a broken source in its folder, even when the
    // label misses, but does not report the unrelated broken/bad above.
    await writeFile(path.join(dir, "notes/broken.md"), "---\ntitle: [unclosed\n---\n");
    for (const text of ["owner", "missing"]) {
      const args = ["list", "--from", "notes/", "--text", text];
      const disk = JSON.parse((await read(args, { home })).out);
      assert.deepEqual(disk, JSON.parse((await read(args, { home, openIndex: unavailable() })).out));
      assert.deepEqual(disk.skipped.map((row: { id: string }) => row.id), ["notes/broken"]);
      if (text === "missing") assert.match(disk.help.join(" "), /owner/);
      else assert.deepEqual(disk.edges, [{ from: "notes/beta", to: "people/bob", text }]);
    }
    await stat(await searchIndexPath(stateRoot, dir));
    // An edit outside the CLI is seen on the next read.
    await writeFile(path.join(dir, "people/bob.md"), "---\ntype: Person\n---\n[cites](../notes/alpha.md)\n");
    assert.deepEqual(JSON.parse((await read(["list", "--from", "people/bob"], { home })).out).edges, [{ from: "people/bob", to: "notes/alpha", text: "cites" }]);
  } finally {
    await cleanup();
  }
});

for (const when of ["before opening", "before reading", "between pages", "between directions", "before hints"]) {
  test(`link show discards all buffered rows and skips on a refresh ${when}`, async () => {
    const { dir, home, cleanup } = await fixture();
    try {
      await writeFile(path.join(dir, "notes/beta.md"), "---\ntype: Note\n---\n[cites](alpha.md)\n");
      const { openLocalSearchIndex: open } = await import("@superbee/core/search-index");
      const alpha = path.join(dir, "notes/alpha.md");
      const beforeOpen = when === "before opening";
      const hint = when === "before hints" || beforeOpen;
      if (hint) await writeFile(path.join(dir, "index.md"), "---\nokf_version: '0.3'\n---\n");
      const links = when === "between pages" ? 1001 : 1;
      await writeFile(alpha, "---\ntype: Note\n---\n" + "[old](beta.md) ".repeat(links) + "[old remote](okf://beers/beers/little-whale.md)");
      let sources = 0;
      let pending = 0;
      // The first call primes the index. The second reads the first outbound page.
      const racing: typeof openLocalSearchIndex = async (options) => {
        const index = await open(options);
        const publish = async () => {
          await writeFile(alpha, "---\ntype: Note\n---\n[new](../people/bob.md) [new remote](okf://beers/beers/little-whale.md)\n");
          await writeFile(path.join(dir, "broken/bad.md"), "---\ntype: Note\n---\nfixed\n");
          const other = await open(options);
          await other.edgeSource({ onSkip: () => {} }).heads([]);
          other.close();
        };
        // A change before the first observation needs no retry.
        if (beforeOpen) {
          await publish();
          return index;
        }
        return {
          ...index,
          edgeSource: (sourceOptions) => {
            const source = index.edgeSource(sourceOptions);
            if (++sources > 1) return source;
            let calls = 0;
            const after = async <T extends { status: string }>(read: Promise<T>): Promise<T> => {
              const answer = await read;
              if (answer.status === "pending") pending += 1;
              if (++calls === (when === "before reading" ? 1 : hint ? 3 : 2)) {
                await publish();
              }
              return answer;
            };
            return {
              edges: (...args) => after(source.edges(...args)),
              heads: (ids) => after(source.heads(ids)),
              walk: (start, hops, limit) => after(source.walk(start, hops, limit)),
            };
          },
        };
      };
      let out = "";
      let pulls = 0;
      await link(["show", "notes/alpha", "--dir", dir, "--json", ...(hint ? ["--text", "miss"] : [])], {
        stdout: (s) => void (out += s), local: { home, openIndex: racing }, autoPull: async () => { pulls++; },
      });
      assert.equal(pulls, 1);
      if (!beforeOpen) {
        assert.equal(pending, 1, "the race happened");
        assert.equal(sources, 2, "the read moved to a new source once");
      }
      assert.equal(JSON.parse(out).skipped, undefined);
      if (hint) {
        assert.match(JSON.parse(out).help.join(" "), /new remote/);
        return;
      }
      assert.deepEqual(JSON.parse(out).outbound, [{ to: "people/bob", text: "new" }]);
      assert.deepEqual(JSON.parse(out).backlinks, [{ from: "notes/beta", text: "cites" }]);
    } finally {
      await cleanup();
    }
  });
}

test("an index that fails after reporting skips leaves only the fallback's skips", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    const { openLocalSearchIndex: open } = await import("@superbee/core/search-index");
    const openIndex: typeof open = async (options) => {
      const index = await open(options);
      return { ...index, edgeSource(opts) {
        const source = index.edgeSource(opts);
        return { ...source, async heads(ids) {
          await source.heads(ids);
          throw new LocalSearchIndexUnavailableError("index-unusable");
        } };
      } };
    };
    let out = "";
    await link(["list", "--dir", dir, "--json"], {
      stdout: (s) => void (out += s), local: { home, openIndex, stderr: () => {} },
    });
    assert.deepEqual(JSON.parse(out).skipped.map((row: { id: string }) => row.id), ["broken/bad"]);
  } finally {
    await cleanup();
  }
});

test("the index lives under the private state root, one file per bundle folder, and nothing is written in the bundle", async () => {
  const one = await fixture();
  const two = await fixture();
  try {
    const before = await tree(one.dir);
    await run(["honey", "--dir", one.dir], { home: one.home });
    await run(["honey", "--dir", one.dir], { home: one.home });
    assert.deepEqual(await tree(one.dir), before);
    await run(["honey", "--dir", two.dir], { home: one.home });

    const stateRoot = canonicalUserStateDir(one.home);
    const folder = path.join(stateRoot, SEARCH_INDEX_DIR_NAME);
    const files = (await readdir(folder)).filter((name) => name.endsWith(".sqlite")).sort();
    const expected = [await searchIndexPath(stateRoot, one.dir), await searchIndexPath(stateRoot, two.dir)]
      .map((file) => path.basename(file))
      .sort();
    assert.equal(new Set(expected).size, 2);
    assert.deepEqual(files, expected);
    if (process.platform !== "win32") assert.equal((await stat(folder)).mode & 0o777, 0o700);
  } finally {
    await one.cleanup();
    await two.cleanup();
  }
});

test("leaving a document cancels its local index build and allows a fresh read", async t => {
  const { dir, home, cleanup } = await fixture();
  t.after(cleanup);
  const { openBundle } = await import("../src/bundle.js");
  const bundle = await openBundle(dir);
  const reader = new AbortController();
  let builds = 0;
  const search: LocalSearchDeps = {
    home,
    openIndex: async options => {
      const { openLocalSearchIndex } = await import("@superbee/core/search-index");
      return openLocalSearchIndex({ ...options, onBuild: () => { if (++builds === 1) reader.abort(); } });
    },
  };
  const read = (signal?: AbortSignal) => runLocalOperation(bundle, "documents.edges.v1", { to: "notes/alpha" }, { signal, search });
  const answer = await read(reader.signal);
  assert.ok(!answer.ok && answer.error.code === "cancelled");
  assert.ok((await read()).ok);
  assert.equal(builds, 2, "the abandoned read should stop before indexing the bundle");
});

test("op run documents.search.v1 searches through the same disk index", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    const { openBundle } = await import("../src/bundle.js");
    const bundle = await openBundle(dir);
    const operation = localOperations.find((entry) => entry.contract.id === "documents.search.v1")!;
    let opened = 0;
    const ports = localBundlePorts(bundle, {
      search: {
        home,
        openIndex: async (options) => {
          opened += 1;
          const { openLocalSearchIndex } = await import("@superbee/core/search-index");
          return openLocalSearchIndex(options);
        },
      },
    });
    const answer = (await operation.answer({ query: "honey", type: "Task" }, ports, cliOperationContext())) as {
      ok: boolean;
      data: { hits: { id: string }[] };
    };
    assert.equal(answer.ok, true);
    assert.deepEqual(answer.data.hits.map((hit) => hit.id).sort(), ["tasks/inspect", "tasks/jars"]);
    assert.equal(opened, 1);
    assert.ok((await stat(await searchIndexPath(canonicalUserStateDir(home), dir))).size > 0);
  } finally {
    await cleanup();
  }
});

test("the first build of a large index says so once on stderr; later searches say nothing", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    const { openBundle } = await import("../src/bundle.js");
    const bundle = localReader(await openBundle(dir), home);
    const skipped: string[] = [];
    assert.equal((await queryHeads(bundle, {}, { onSkip: row => skipped.push(row.id) })).length, 6);
    assert.deepEqual(skipped, ["broken/bad"]);
    const first = await run(["honey", "--dir", dir], { home, buildNoticeDocuments: 5 });
    assert.match(first.err, /^note: building this bundle's search index \(7 documents\); this first search takes a few seconds, later ones are fast\.\n$/);
    assert.equal(JSON.parse(first.out).count, 4);
    assert.equal((await run(["honey", "--dir", dir], { home, buildNoticeDocuments: 5 })).err, "");
    // A small bundle's first build is quick and silent.
    const other = await fixture();
    try {
      assert.equal((await run(["honey", "--dir", other.dir], { home })).err, "");
    } finally {
      await other.cleanup();
    }
  } finally {
    await cleanup();
  }
});

test("an unavailable index falls back to the in-memory source with one note on stderr and clean stdout", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    const memory = await run(["honey", "--dir", dir], { home, openIndex: unavailable("sqlite-unavailable") });
    assert.equal(
      memory.err,
      "note: the local search index is unavailable (sqlite-unavailable: The local search index needs node:sqlite, which this Node.js does not provide); searching in memory instead.\n",
    );
    assert.equal(JSON.parse(memory.out).count, 4);

    // A private state root that cannot be used is the same condition, reached for real, and the
    // note says what is wrong with it.
    const blocked = path.join(path.dirname(home), "blocked-home");
    await mkdir(blocked);
    await writeFile(canonicalUserStateDir(blocked), "not a directory\n");
    const fallback = await run(["honey", "--dir", dir], { home: blocked });
    assert.equal(
      fallback.err,
      "note: the local search index is unavailable (index-unusable: Superbee's private state could not hold the search index: private user-state path is not a real directory); searching in memory instead.\n",
    );
    assert.equal(fallback.out, memory.out);
  } finally {
    await cleanup();
  }
});

const posixUser = process.platform !== "win32" && process.getuid?.() !== 0;

test("a state root the process may not write keeps the state root's own reason and fix", { skip: !posixUser && "needs a non-root POSIX user" }, async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    const locked = path.join(path.dirname(home), "locked-home");
    await mkdir(locked, { mode: 0o500 });
    try {
      const fallback = await run(["honey", "--dir", dir], { home: locked });
      assert.match(fallback.err, /^note: the local search index is unavailable \(state_dir_not_writable: cannot write Superbee's private state directory ~\/\.superbee-state \(EACCES on mkdir\).*; searching in memory instead\. To use the index, allow this agent to write ~\/\.superbee-state .*\.\n$/);
      assert.equal(fallback.err.split("\n").length, 2);
      assert.equal(JSON.parse(fallback.out).count, 4);
    } finally {
      await chmod(locked, 0o700);
    }
  } finally {
    await cleanup();
  }
});

test("a search-index folder that is not private names itself and says it is safe to delete", { skip: !posixUser && "needs a non-root POSIX user" }, async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    await run(["honey", "--dir", dir], { home });
    await chmod(path.join(canonicalUserStateDir(home), SEARCH_INDEX_DIR_NAME), 0o755);
    const fallback = await run(["honey", "--dir", dir], { home });
    assert.equal(
      fallback.err,
      "note: the local search index is unavailable (search_index_not_private: ~/.superbee-state/search-index is not a private directory owned by you); searching in memory instead. To use the index, delete ~/.superbee-state/search-index (it is derived and rebuilt on the next search).\n",
    );
    assert.equal(JSON.parse(fallback.out).count, 4);
  } finally {
    await cleanup();
  }
});

test("a too-broad query has its own code, not USAGE", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    const broad: typeof openLocalSearchIndex = async () => ({
      evidence: async () => {
        throw new SearchBroadQueryError(SEARCH_LIMITS.maxEvidenceInstances, SEARCH_LIMITS.maxEvidenceInstances + 1);
      },
      text: async () => new Map(),
      edgeSource: () => assert.fail("a search reads no links"),
      linksOf: async () => assert.fail("a search reads no links"),
      close: () => {},
    });
    await assert.rejects(run(["honey", "--dir", dir], { home, openIndex: broad }), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, "SEARCH_TOO_BROAD");
      assert.equal(error.exitCode, EXIT.USAGE);
      assert.equal(error.message, SEARCH_GUIDANCE.broad);
      return true;
    });
  } finally {
    await cleanup();
  }
});

test("a bundle over the old 64 MiB in-memory cap searches; without the index it refuses as too large, not USAGE", async () => {
  const { dir, home, cleanup } = await fixture();
  try {
    // Three documents of mostly whitespace, together just over the in-memory source's byte cap.
    const each = Math.ceil(SEARCH_LIMITS.maxIndexSourceBytes / 3) + 1024;
    await mkdir(path.join(dir, "bulk"));
    for (const name of ["one", "two", "three"])
      await writeFile(path.join(dir, `bulk/${name}.md`), `---\ntype: Bulk\n---\n${" ".repeat(each)}\nbulkneedle ${name}\n`);
    const found = await run(["bulkneedle", "--type", "Bulk", "--dir", dir], { home });
    assert.equal(JSON.parse(found.out).count, 3);

    await assert.rejects(run(["bulkneedle", "--dir", dir], { home, openIndex: unavailable("fts5-unavailable") }), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.code, "SEARCH_TOO_LARGE");
      assert.equal(error.exitCode, EXIT.RUNTIME);
      assert.match(error.message, /too large for in-memory search/);
      assert.match(error.message, /FTS5/);
      assert.deepEqual(error.details, { limit: "maxIndexSourceBytes", index: "fts5-unavailable" });
      return true;
    });
    if (posixUser) {
      // A state-root refusal keeps its reason and its fix on the too-large refusal too.
      await chmod(path.join(canonicalUserStateDir(home), SEARCH_INDEX_DIR_NAME), 0o755);
      await assert.rejects(run(["bulkneedle", "--dir", dir], { home }), (error: unknown) => {
        assert.ok(error instanceof CliError);
        assert.equal(error.code, "SEARCH_TOO_LARGE");
        assert.match(error.message, /The on-disk search index was not used: ~\/\.superbee-state\/search-index is not a private directory owned by you/);
        assert.deepEqual(error.details, { limit: "maxIndexSourceBytes", index: "search_index_not_private" });
        assert.equal(error.help, "delete ~/.superbee-state/search-index (it is derived and rebuilt on the next search)");
        return true;
      });
    }
  } finally {
    await cleanup();
  }
});
for (const operation of ["connected", "edges", "neighborhood"] as const) {
  test(`local ${operation} keeps titles and destinations together and retries at most one whole answer`, async () => {
    const { dir, home, cleanup } = await fixture();
    const { openLocalSearchIndex: open } = await import("@superbee/core/search-index");
    const { openBundle } = await import("../src/bundle.js");
    const bundle = await openBundle(dir);
    const id = "notes/alpha";
    const edit = (target: string) => writeFile(path.join(dir, "notes/alpha.md"),
      `---\ntype: Note\ntitle: points to ${target}\n---\n[next](../${target}.md)\n`);
    try {
      for (const changes of [0, 1, 2]) {
        let sources = 0;
        let moved = 0;
        await edit("notes/beta");
        const builds: number[] = [];
        const racing: typeof open = async (options) => {
          const index = await open({ ...options, onBuild: n => builds.push(n) });
          return { ...index, edgeSource(opts) {
            sources++;
            const source = index.edgeSource(opts);
            const after = async <T>(read: Promise<T>) => {
              const result = await read;
              if (moved < changes) {
                await edit(++moved === 1 ? "tasks/jars" : "notes/beta");
                const other = await open(options);
                try {
                  await other.edgeSource({ onSkip: () => {} }).heads([]);
                } finally {
                  other.close();
                }
              }
              return result;
            };
            return {
              ...source,
              heads: ids => operation !== "edges" && ids.length ? after(source.heads(ids)) : source.heads(ids),
              edges: (...args) => operation === "edges" ? after(source.edges(...args)) : source.edges(...args),
            };
          } };
        };
        if (operation === "neighborhood") {
          const { readRelationshipPage: read } = localViewReaders(bundle, async () => assert.fail(), { search: { home, openIndex: racing } });
          const skipped: { id: string; reason: string }[] = [];
          if (changes === 2) {
            await assert.rejects(read(id, undefined, skipped), EdgeSourceMoved);
          } else {
            const page = await read(id, undefined, skipped);
            assert.equal(page.status, "ready");
            assert.deepEqual(page.rows.map(row => row.documentId), [changes ? "tasks/jars" : "notes/beta"]);
            assert.deepEqual(skipped.map(row => row.id), ["broken/bad"], "only the successful attempt reports skips");
          }
          assert.equal(sources, changes ? 2 : 1);
          continue;
        }
        const op = localOperations.find((entry) => entry.contract.id === `documents.${operation}.v1`)!;
        const ports = localBundlePorts(bundle, { search: { home, openIndex: racing } });
        try {
          const input = operation === "connected" ? { documentId: id, hops: 1 } : { from: id, to: ["notes/beta", "tasks/jars"], titles: "from" };
          const result = await op.answer(input, ports, cliOperationContext());
          if (changes === 2) {
            assert.ok(!result.ok && result.error.code === "backend_unavailable" && result.error.retryable);
          } else {
            assert.ok(result.ok);
            const data = result.data as {
              matches: { title: string }[]; connected: { id: string }[]; titles: Record<string, string>; edges: { to: string }[];
            };
            const answer = operation === "connected"
              ? [data.matches[0]!.title, data.connected[0]!.id]
              : [data.titles[id], data.edges[0]!.to];
            const target = changes ? "tasks/jars" : "notes/beta";
            assert.deepEqual(answer, [`points to ${target}`, target]);
          }
          if (!changes && operation === "edges") assert.deepEqual(builds, [3]);
          assert.equal(sources, changes ? 2 : 1);
        } finally {
          ports.close();
        }
      }
    } finally {
      await cleanup();
    }
  });
}
