import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { enableLocalCatalog } from "@superbee/core/search-index";
import { queryHeads } from "@superbee/core/engine";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { MalformedDocumentError, type HeadQueryOptions, type QueryFilter, type ReadResult } from "@superbee/core/storage";
import { localInventory } from "../dist/local.js";
import { queryLimitedHeads } from "../dist/query-heads.js";

// The bounded head query behind documents.query.v1, over stores that record what they were asked:
// the same answers as Core's full query, read no more than a page needs, and stop without a
// partial result.

class RecordingBackend extends MemoryBackend {
  ids: string[] = [];
  batches: string[][] = [];
  reads: string[] = [];
  fail = new Map<string, Error>();
  onList?: () => void;
  onBatch?: () => void;
  mismatch = false;
  override async list(prefix?: string) {
    this.onList?.();
    return prefix ? this.ids.filter((id) => id.startsWith(prefix)) : this.ids;
  }
  override async read(id: string): Promise<ReadResult> {
    this.reads.push(id);
    if (this.fail.has(id)) throw this.fail.get(id);
    const result = await super.read(id);
    if (this.mismatch) result.doc.id = "other/id";
    return result;
  }
  override async readMany(ids: string[]) {
    this.batches.push([...ids]);
    const results = await Promise.all(ids.map((id) => this.read(id)));
    this.onBatch?.();
    return results;
  }
}
async function fixture(count = 150) {
  const backend = new RecordingBackend();
  for (let i = 0; i < count; i++) {
    const id = `notes/${String(i).padStart(4, "0")}`;
    backend.ids.unshift(id);
    await backend.write(id, {
      id,
      frontmatter: {
        type: i % 3 ? "Note" : "Task",
        tags: i % 5 ? ["a"] : ["a", "b"],
        rank: i,
        flags: [i % 2, "x"],
        id: "misleading/frontmatter-id",
      },
      body: `body ${i}`,
    });
  }
  return backend;
}
const active = () => {};

test("limited scan matches canonical full query for every filter and sparse combinations", async () => {
  const backend = await fixture();
  const filters: QueryFilter[] = [
    {},
    { prefix: "notes/00" },
    { type: "Task" },
    { tags: ["a", "b"] },
    { fields: { rank: "97" } },
    { fields: { flags: "0" } },
    { type: "Task", tags: ["b"], fields: { flags: "0" }, prefix: "notes/" },
    { type: "absent" },
    { fields: { missing: "null" } },
  ];
  for (const filter of filters) {
    for (const limit of [1, 7, 25, 100]) {
      const expected = (await queryHeads(backend, filter)).slice(0, limit);
      assert.deepEqual(await queryLimitedHeads(backend, filter, limit, active), expected);
    }
  }
});

test("large unfiltered query reads exactly its requested limit and does not mutate list order", async () => {
  const backend = await fixture(1985),
    before = [...backend.ids];
  const result = await queryLimitedHeads(backend, {}, 100, active);
  assert.equal(result.length, 100);
  assert.equal(backend.reads.length, 100);
  assert.deepEqual(
    backend.batches.map((b) => b.length),
    [100],
    "one read pass: the first batch is what the limit needs",
  );
  assert.deepEqual(backend.ids, before);
});

test("a sparse filter reads in growing batches, not one small pass after another", async () => {
  const backend = await fixture(1985);
  assert.deepEqual(await queryLimitedHeads(backend, { type: "absent" }, 100, active), []);
  assert.deepEqual(
    backend.batches.map((b) => b.length),
    [100, 200, 400, 512, 512, 261],
  );
  backend.batches = [];
  // Every match (a count, or newest first) starts small and grows the same way.
  await queryLimitedHeads(backend, { type: "absent" }, "all", active);
  assert.deepEqual(
    backend.batches.map((b) => b.length),
    [32, 64, 128, 256, 512, 512, 481],
  );
});

test("fallback limit chooses the first code-unit ID before reading, matching an explicit first page", async () => {
  const backend = new RecordingBackend();
  backend.ids = ["c", "a", "B"];
  for (const id of backend.ids) await backend.write(id, { id, frontmatter: { type: "Note" }, body: id });
  for (const paging of [{}, { after: "" }]) {
    backend.reads = [];
    const heads = await queryLimitedHeads(backend, {}, 1, active, "id", undefined, paging);
    assert.deepEqual(
      heads.map((head) => head.id),
      ["B"],
    );
    assert.deepEqual(backend.reads, ["B"], "later IDs must not consume the bounded read");
  }
});

test("Core keeps native and multi-batch fallback results in the same code-unit order", async () => {
  class NativeBackend extends RecordingBackend {
    async queryHeads(filter?: QueryFilter) {
      const scanning = new Proxy(this, {
        get: (target, property) => (property === "queryHeads" ? undefined : Reflect.get(target, property, target)),
      });
      return queryHeads(scanning as RecordingBackend, filter);
    }
  }
  const expected = [
    "notes/B",
    ...Array.from({ length: 31 }, (_, i) => `notes/a${String(i).padStart(2, "0")}`),
    "notes/a_b",
  ];
  for (const Backend of [RecordingBackend, NativeBackend]) {
    const backend = new Backend();
    backend.ids = [...expected].reverse();
    for (const id of backend.ids) await backend.write(id, { id, frontmatter: { type: "Note" }, body: id });
    const ids = async (limit: number, after?: string) =>
      (await queryLimitedHeads(backend, {}, limit, active, "id", undefined, after === undefined ? {} : { after })).map(
        (head) => head.id,
      );
    assert.deepEqual(await ids(33), expected, Backend.name);
    assert.deepEqual(await ids(1), ["notes/B"], Backend.name);
    assert.deepEqual(await ids(1, ""), ["notes/B"], Backend.name);
    await backend.delete("notes/a15");
    backend.ids = backend.ids.filter((id) => id !== "notes/a15");
    assert.deepEqual(await ids(2, "notes/a15"), ["notes/a16", "notes/a17"], Backend.name);
  }
});

test("fallback caps Unicode/case and repeated candidates in code-unit order", async () => {
  const backend = new RecordingBackend();
  backend.ids = ["notes/É", "notes/z", "notes/e\u0301", "notes/A", "notes/a", "notes/É"];
  for (const id of new Set(backend.ids)) await backend.write(id, { id, frontmatter: { type: "Note" }, body: id });
  const before = [...backend.ids];
  const expected = ["notes/A", "notes/a", "notes/e\u0301", "notes/z", "notes/É", "notes/É"];
  for (const limit of [1, 3, 5, 6]) {
    const heads = await queryLimitedHeads(backend, {}, limit, active);
    // Selection happens before Core decodes/orders each bounded slice. Older Core releases
    // still collate that slice differently, without changing which IDs the limit admitted.
    assert.deepEqual(heads.map((head) => head.id).sort(), expected.slice(0, limit));
  }
  assert.deepEqual(backend.ids, before);
});

test("after pages in code-unit order on scanned and native stores, reading only what a page needs", async () => {
  class NativeBackend extends RecordingBackend {
    async queryHeads(filter?: QueryFilter) {
      const scanning = new Proxy(this, {
        get: (target, property) => (property === "queryHeads" ? undefined : Reflect.get(target, property, target)),
      });
      return queryHeads(scanning as RecordingBackend, filter);
    }
  }
  // localeCompare orders these differently from code units ("_" and case).
  const ids = ["notes/a_b", "notes/a-b", "notes/a1", "notes/B", "notes/b", "other/x"];
  const expected = ids.filter((id) => id.startsWith("notes/")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const Backend of [RecordingBackend, NativeBackend]) {
    const backend = new Backend();
    backend.ids = [...ids];
    for (const id of ids) await backend.write(id, { id, frontmatter: { type: "Note" }, body: id });
    const seen: string[] = [];
    let after = "";
    for (;;) {
      backend.reads = [];
      const page = await queryLimitedHeads(backend, { prefix: "notes/" }, 2, active, "id", undefined, { after });
      if (Backend === RecordingBackend) assert.ok(backend.reads.length <= 2, Backend.name);
      if (page.length === 0) break;
      seen.push(...page.map((head) => head.id));
      after = page.at(-1)!.id;
    }
    assert.deepEqual(seen, expected, Backend.name);
    // Without after, the default order is still core's.
    assert.deepEqual(
      await queryLimitedHeads(backend, {}, 6, active),
      (await queryHeads(backend)).slice(0, 6),
      Backend.name,
    );
  }
  await assert.rejects(
    queryLimitedHeads(new RecordingBackend(), {}, 2, active, "newest", undefined, { after: "" }),
    /id order only/,
  );
});

test("native id pages refill past skipped and rejected candidates without enumerating every head", async () => {
  const store = await fixture(40);
  const all = await queryHeads(store);
  const calls: [string, number][] = [];
  const native = Object.assign(store, {
    async queryHeads(_filter?: QueryFilter, options?: HeadQueryOptions) {
      const page = options?.page;
      if (!page) return all;
      calls.push([page.after, page.limit]);
      const rows = all.filter(({ id }) => id > page.after).slice(0, page.limit);
      if (rows.length === page.limit) page.onMore(rows.at(-1)!.id);
      return rows.filter(({ id }) => {
        if (id !== "notes/0003") return true;
        options?.onSkip?.({ id, reason: "malformed" });
        return false;
      });
    },
  });
  const skips: string[] = [];
  const found = await queryLimitedHeads(native, { type: "Task" }, 2, active, "id", ({ id }) => skips.push(id), {
    after: "notes/0002",
    select: (heads) => heads.filter(({ id }) => id !== "notes/0006"),
  });
  assert.deepEqual(found.map(({ id }) => id), ["notes/0009", "notes/0012"]);
  assert.deepEqual(skips, ["notes/0003"]);
  assert.deepEqual(calls[0], ["notes/0002", 2]);
  assert.equal(calls[1]![0], "notes/0004");
  assert.ok(calls.reduce((n, [, size]) => n + size, 0) < all.length);
  const before = calls.length;
  assert.equal((await queryLimitedHeads(native, {}, "all", active, "id", undefined, { after: "" })).length, 40);
  assert.equal(calls.length, before);
});

test("a native adapter may decline mid-walk but cannot repeat a cursor", async () => {
  const store = await fixture(4);
  const all = await queryHeads(store);
  const native = Object.assign(store, {
    async queryHeads(_filter?: QueryFilter, options?: HeadQueryOptions) {
      if (options?.page?.after !== "") return all;
      options.page.onMore(all[1]!.id);
      return all.slice(0, 2);
    },
  });
  const page = await queryLimitedHeads(native, {}, 3, active, "id", undefined, { after: "" });
  assert.deepEqual(page, all.slice(0, 3));
  native.queryHeads = async (_filter, options) => {
    options!.page!.onMore(options!.page!.after);
    return [];
  };
  await assert.rejects(queryLimitedHeads(native, {}, 1, active, "id", undefined, { after: "" }), /cursor/);
});

test("native projection stays native, bound, and canonically filtered/ordered", async () => {
  class NativeBackend extends RecordingBackend {
    #calls = 0;
    get calls() {
      return this.#calls;
    }
    async queryHeads() {
      this.#calls++;
      return [
        { id: "z", frontmatter: { type: "Task" }, version: "sha256:" + "a".repeat(64) },
        { id: "a", frontmatter: { type: "Note" }, version: "sha256:" + "b".repeat(64) },
        { id: "b", frontmatter: { type: "Task" }, version: "sha256:" + "c".repeat(64) },
      ];
    }
    override async list(): Promise<string[]> {
      throw new Error("native path must not list");
    }
  }
  const backend = new NativeBackend();
  assert.equal((await queryLimitedHeads(backend, { type: "Task" }, 1, active))[0].id, "b");
  assert.equal(backend.calls, 1);
  assert.equal(backend.reads.length, 0);
});

test("scanned malformed/unavailable documents fail; after-limit documents stay unread", async () => {
  for (const error of [new Error("unavailable"), new MalformedDocumentError("notes/0001", "malformed")]) {
    const backend = await fixture(5);
    backend.fail.set("notes/0001", error);
    assert.equal((await queryLimitedHeads(backend, {}, 1, active)).length, 1);
    assert.ok(!backend.reads.includes("notes/0001"));
    await assert.rejects(queryLimitedHeads(backend, {}, 2, active), (e) => e === error);
    await assert.rejects(queryHeads(backend), (e) => e === error);
  }
});

test("with onSkip a malformed document is named and the scan continues to the limit; an unavailable one still fails", async () => {
  const backend = await fixture(5);
  backend.fail.set("notes/0001", new MalformedDocumentError("notes/0001", "bad indentation"));
  const skipped: string[] = [];
  const heads = await queryLimitedHeads(backend, {}, 3, active, "id", ({ id }) => skipped.push(id));
  assert.deepEqual(
    heads.map((head) => head.id),
    ["notes/0000", "notes/0002", "notes/0003"],
  );
  assert.deepEqual(skipped, ["notes/0001"]);

  const unavailable = new Error("unavailable");
  backend.fail.set("notes/0002", unavailable);
  await assert.rejects(
    queryLimitedHeads(backend, {}, 3, active, "id", () => {}),
    (e) => e === unavailable,
  );
});

test("a native head query that fails on one unparsable document falls back to the scan, also through a wrapped or foreign error", async () => {
  // Another copy of Core's class (a store package's own), seen only by name.
  const foreign = (id: string) =>
    Object.assign(new Error(`malformed frontmatter in '${id}'`), {
      name: "MalformedDocumentError",
      detail: "bad indentation",
    });
  for (const wrap of [
    (e: Error) => e,
    (e: Error) => Object.assign(new Error("validation_failed"), { name: "BundleModelReadError", cause: e }),
  ]) {
    const backend = await fixture(4);
    (backend as unknown as { queryHeads: () => Promise<never> }).queryHeads = async () => {
      throw wrap(foreign("notes/0002"));
    };
    backend.fail.set("notes/0002", wrap(foreign("notes/0002")));
    const skipped: { id: string; reason: string }[] = [];
    const heads = await queryLimitedHeads(backend, {}, 10, active, "id", (row) => skipped.push(row));
    assert.deepEqual(
      heads.map((head) => head.id),
      ["notes/0000", "notes/0001", "notes/0003"],
    );
    assert.deepEqual(skipped, [{ id: "notes/0002", reason: "bad indentation" }]);
    const inventory = await localInventory(backend, "notes/000");
    assert.deepEqual(inventory.documents.map((doc) => doc.id), heads.map((head) => head.id));
    assert.deepEqual(inventory.skipped, ["notes/0002"]);
  }
});

test("core ENOENT fallback skips disappearing files and continues to the match limit", async () => {
  const backend = await fixture(7);
  backend.fail.set("notes/0001", Object.assign(new Error("missing"), { code: "ENOENT" }));
  assert.deepEqual(await queryLimitedHeads(backend, {}, 5, active), (await queryHeads(backend)).slice(0, 5));
});

test("mismatched backend document identities fail instead of corrupting ordered selection", async () => {
  const backend = await fixture(1);
  backend.mismatch = true;
  await assert.rejects(queryLimitedHeads(backend, {}, 1, active), /identity mismatch/);
  await assert.rejects(localInventory(backend), /identity mismatch/);
});

test("cancellation before listing, during listing, and after a chunk stops without partial results", async () => {
  for (const stage of ["before", "list", "chunk"]) {
    const backend = await fixture(100),
      controller = new AbortController();
    const check = () => controller.signal.throwIfAborted();
    if (stage === "before") controller.abort();
    if (stage === "list") backend.onList = () => controller.abort();
    if (stage === "chunk") backend.onBatch = () => controller.abort();
    await assert.rejects(queryLimitedHeads(backend, {}, 100, check));
    assert.equal(backend.batches.length, stage === "chunk" ? 1 : 0);
  }
});

test("sparse and no-match scans fail at their deadline without returning accumulated matches", async () => {
  for (const filter of [{ type: "Task" }, { type: "absent" }]) {
    const backend = await fixture(1985);
    let expired = false;
    backend.onBatch = () => {
      if (backend.batches.length === 2) expired = true;
    };
    await assert.rejects(
      queryLimitedHeads(backend, filter, 100, () => {
        if (expired) throw new Error("deadline");
      }),
      /deadline/,
    );
    assert.equal(backend.batches.length, 2);
  }
});

/** The shared newest-first order table. */
const newestOrder = JSON.parse(
  readFileSync(new URL("../../view-runtime/test/fixtures/query-newest-order.json", import.meta.url), "utf8"),
) as {
  cases: { name: string; okfVersion: string; rows: { id: string; frontmatter: object }[]; expected: string[] }[];
};

test("order newest sorts every match before the limit, under the bundle's edition, on native and scanned stores", async () => {
  class NativeBackend extends RecordingBackend {
    async queryHeads(filter?: QueryFilter) {
      const scanning = new Proxy(this, {
        get: (target, property) => (property === "queryHeads" ? undefined : Reflect.get(target, property, target)),
      });
      return queryHeads(scanning as RecordingBackend, filter);
    }
  }
  for (const Backend of [RecordingBackend, NativeBackend]) {
    for (const { name, okfVersion, rows, expected } of newestOrder.cases) {
      const backend = new Backend();
      await backend.writeReserved("", "index.md", `---\nokf_version: "${okfVersion}"\n---\n`);
      for (const row of rows) {
        const id = `fx/${row.id}`;
        backend.ids.push(id);
        await backend.write(id, { id, frontmatter: { type: "Note", ...row.frontmatter }, body: "" });
      }
      const label = `${Backend.name}: ${name}`;
      const all = await queryLimitedHeads(backend, {}, 100, active, "newest");
      assert.deepEqual(
        all.map((head) => head.id),
        expected.map((id) => `fx/${id}`),
        label,
      );
      // The limit keeps the newest rows, not a sorted slice of the id-ordered head.
      backend.reads = [];
      assert.deepEqual(
        (await queryLimitedHeads(backend, {}, 2, active, "newest")).map((head) => head.id),
        expected.slice(0, 2).map((id) => `fx/${id}`),
        label,
      );
      // A scanning store decodes every listed document to answer newest, not only `limit` of them.
      if (Backend === RecordingBackend) assert.equal(backend.reads.length, rows.length, label);
      const defaultHeads = await queryLimitedHeads(backend, {}, 2, active);
      if (Backend === NativeBackend) {
        assert.deepEqual(defaultHeads, (await queryHeads(backend)).slice(0, 2));
      } else {
        assert.deepEqual(
          defaultHeads.map((head) => head.id).sort(),
          rows
            .map((row) => `fx/${row.id}`)
            .sort()
            .slice(0, 2),
        );
      }
    }
  }
});

test("order newest answers like an id query when the bundle root's frontmatter doesn't parse", async () => {
  const backend = new RecordingBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: [\n---\n");
  for (const [id, at] of [
    ["fx/a", "2026-01-01T00:00:00.000Z"],
    ["fx/b", "2026-02-01T00:00:00.000Z"],
  ]) {
    backend.ids.push(id);
    await backend.write(id, { id, frontmatter: { type: "Note", generated: { at } }, body: "" });
  }
  assert.equal((await queryLimitedHeads(backend, {}, 10, active)).length, 2);
  assert.deepEqual(
    (await queryLimitedHeads(backend, {}, 10, active, "newest")).map((head) => head.id),
    ["fx/b", "fx/a"],
  );
});

test("order newest still fails at the deadline of a scan instead of returning the rows read so far", async () => {
  const backend = await fixture(150);
  let expired = false;
  backend.onBatch = () => {
    if (backend.batches.length === 3) expired = true;
  };
  await assert.rejects(
    queryLimitedHeads(
      backend,
      {},
      1,
      () => {
        if (expired) throw new Error("deadline");
      },
      "newest",
    ),
    /deadline/,
  );
  assert.equal(backend.batches.length, 3);
});

for (const source of ["catalog", "unavailable index", "scan"]) {
  test(`newest uses one edition across refills and sorting, including a switch back before sort (${source})`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), "query-edition-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new FilesystemBackend(root);
    const marker = (edition: string) => writeFile(path.join(root, "index.md"), `---\nokf_version: '${edition}'\n---\n`);
    await mkdir(path.join(root, "notes"));
    for (let i = 0; i < 79; i++) {
      await writeFile(path.join(root, "notes", `${i}.md`), "---\ntype: Note\ntimestamp: 1750000000000\n---\n");
    }
    // A modern edition leaves numbers untimed. A legacy sort would put these numbers first.
    await writeFile(path.join(root, "notes", "z.md"), "---\ntype: Note\ntimestamp: 1750000000000\ngenerated: {at: '2020-01-01T00:00:00Z'}\n---\n");
    if (source !== "scan") {
      const state = await mkdtemp(path.join(tmpdir(), "query-index-"));
      t.after(() => rm(state, { recursive: true, force: true }));
      enableLocalCatalog(store, async () => {
        if (source === "unavailable index") throw new Error("no private state");
        return path.join(state, "index.sqlite");
      });
    }
    const opened = t.mock.method(fs, "open");
    const rootOpens = () => opened.mock.calls.filter(call => call.arguments[0] === path.join(root, "index.md")).length;
    await marker("0.3");
    assert.deepEqual(await queryLimitedHeads(store, { prefix: "absent/" }, 10, active, "newest"), []);
    assert.equal(rootOpens(), 0);
    const short = await queryLimitedHeads(store, { prefix: "notes/" }, 10, active);
    assert.equal(short.length, 10);
    assert.equal(rootOpens(), 1);
    const openedNotes = opened.mock.calls.map(call => String(call.arguments[0])).filter(file => path.dirname(file) === path.join(root, "notes"));
    assert.deepEqual(openedNotes.sort(), short.map(head => path.join(root, head.id + ".md")).sort());

    const run = async (initial: string, switchTo?: string, restore = false) => {
      await marker(initial);
      const batches: number[] = [];
      opened.mock.resetCalls();
      const rows = await queryLimitedHeads(store, { prefix: "notes/" }, 100, active, "newest", undefined, {
        async select(heads) {
          batches.push(heads.length);
          if (switchTo && batches.length === 1) await marker(switchTo);
          if (restore && batches.length === 2) await marker(initial);
          return heads;
        },
      });
      assert.deepEqual(batches, [32, 48]);
      assert.equal(rows.filter(row => typeof row.frontmatter.timestamp === "number").length, initial === "0.3" ? 80 : 0);
      assert.equal(rows[0]!.id, initial === "0.3" ? "notes/z" : "notes/0");
      return rootOpens();
    };
    const roots = [await run("0.3"), await run("0.1"), await run("0.3", "0.1"), await run("0.3", "0.1", true)];
    assert.deepEqual(roots, [1, 1, 1, 1]);
  });
}
