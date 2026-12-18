import { selectViews } from "../dist/local.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import { runOperation, viewsList, type OperationContext } from "../dist/index.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

async function list(store: StorageBackend, input: Record<string, unknown> = {}) {
  const answer = await runOperation(viewsList, input, { store }, context());
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return (answer as { data: { views: Record<string, unknown>[]; next?: string } }).data;
}

async function memory(docs: Record<string, Record<string, unknown>>): Promise<MemoryBackend> {
  const store = new MemoryBackend();
  for (const [id, frontmatter] of Object.entries(docs)) await store.write(id, { id, frontmatter, body: "" });
  return store;
}

const view = (entry: string, extra: Record<string, unknown> = {}) => ({ type: "View", entry, ...extra });

test("a complete local View listing reads each registration once across both prefixes", async () => {
  const store = await memory(Object.fromEntries(Array.from({ length: 205 }, (_, i) => {
    const root = i % 2 ? "pages" : "views";
    return [`${root}-registry/v${i}`, view(`${root}/v${i}.html`)];
  })));
  const read = store.readMany.bind(store);
  const visits: string[] = [];
  store.readMany = async ids => {
    visits.push(...ids);
    return read(ids);
  };
  const rows = await selectViews(store, context());
  assert.equal(rows.length, 205);
  assert.deepEqual(visits.sort(), rows.map(row => row.registryId));
});

test("lists exactly the documents Core's registration rule accepts, in id order, without reading entries", async () => {
  const store = await memory({
    "views-registry/board": view("views/board.html", {
      title: "  Board  ",
      description: "The team board",
      access: "bundle-propose",
      presentation: "workspace",
      actor: "agent:builder",
      timestamp: "2026-12-01T00:00:00.000Z",
    }),
    "pages-registry/legacy/nested": view("pages/legacy.html"),
    "views-registry/Upper.Case": view("views/upper.html", { access: "bundle-read" }),
    // Not registrations: outside the registry, a retired kind name, an entry outside views/, an
    // entry_version that is no content version, and a document of another type.
    "docs/not-registered": view("views/x.html"),
    "views-registry/page-typed": { type: "Page", entry: "views/p.html" },
    "views-registry/bad-entry": view("other/x.html"),
    "views-registry/bad-pin": view("views/pinned.html", { entry_version: "v1" }),
    "views-registry/note": { type: "Note" },
  });
  const { views, next } = await list(store);
  assert.equal(next, undefined);
  assert.deepEqual(
    views.map((row) => row.registryId),
    ["pages-registry/legacy/nested", "views-registry/Upper.Case", "views-registry/board"],
  );
  const board = views[2]!;
  assert.match(String(board.version), /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(
    { ...board, version: "v" },
    {
      registryId: "views-registry/board",
      version: "v",
      title: "Board",
      description: "The team board",
      access: "bundle-propose",
      presentation: "workspace",
      actor: "agent:builder",
      timestamp: "2026-12-01T00:00:00.000Z",
    },
  );
  assert.deepEqual(Object.keys(board), ["registryId", "version", "title", "description", "access", "presentation", "actor", "timestamp"]);
  // No entry bytes exist for any of them: listing never reads them.
  assert.deepEqual(views[0], { registryId: "pages-registry/legacy/nested", version: views[0]!.version, access: "none" });
});

test("labels outside their bounds or of another shape are left out, and an unknown access is none", async () => {
  const store = await memory({
    "views-registry/a": view("views/a.html", {
      title: "x".repeat(121),
      description: "y".repeat(321),
      access: "bundle-write",
      presentation: "fullscreen",
      actor: "z".repeat(257),
    }),
    "views-registry/b": view("views/b.html", { title: "   ", description: 7, access: ["bundle-read"] }),
    "views-registry/c": view("views/c.html", { title: "t".repeat(120), description: "d".repeat(320) }),
  });
  const { views } = await list(store);
  assert.deepEqual(views[0], { registryId: "views-registry/a", version: views[0]!.version, access: "none" });
  assert.deepEqual(views[1], { registryId: "views-registry/b", version: views[1]!.version, access: "none" });
  assert.equal(views[2]!.title, "t".repeat(120));
  assert.equal(views[2]!.description, "d".repeat(320));
});

test("pages in id order: next is the last id while more follow, and after continues from it", async () => {
  const docs: Record<string, Record<string, unknown>> = {};
  for (const name of ["e", "a", "d", "b", "c"]) docs[`views-registry/${name}`] = view(`views/${name}.html`);
  docs["pages-registry/z"] = view("pages/z.html");
  const store = await memory(docs);
  const seen: string[] = [];
  let after: string | undefined;
  let pages = 0;
  do {
    const page = await list(store, { limit: 2, ...(after === undefined ? {} : { after }) });
    pages++;
    seen.push(...page.views.map((row) => String(row.registryId)));
    if (page.next !== undefined) assert.equal(page.next, page.views.at(-1)!.registryId);
    after = page.next;
  } while (after !== undefined);
  assert.equal(pages, 3);
  assert.deepEqual(seen, ["pages-registry/z", "views-registry/a", "views-registry/b", "views-registry/c", "views-registry/d", "views-registry/e"]);
  assert.deepEqual(await list(store, { after: "views-registry/e" }), { views: [] });
  assert.deepEqual((await list(store, { after: "views-registry/c", limit: 2 })).views.map((row) => row.registryId), ["views-registry/d", "views-registry/e"]);
});

test("a limit outside 1..100 or an unknown key is invalid_input", async () => {
  const store = await memory({});
  for (const input of [{ limit: 0 }, { limit: 101 }, { bundleId: "b" }]) {
    const answer = await runOperation(viewsList, input, { store }, context());
    assert.equal(answer.ok, false);
    assert.equal((answer as { error: { code: string } }).error.code, "invalid_input", JSON.stringify(input));
  }
});

test("over a folder: both registry folders are read, and an unreadable View document is left out", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "operations-views-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    "views-registry/board.md": "---\ntype: View\ntitle: Board\nentry: views/board.html\naccess: bundle-read\n---\n",
    "pages-registry/team/old.md": "---\ntype: View\nentry: pages/old.html\n---\n",
    "views-registry/broken.md": "---\ntype: [unclosed\n---\n",
    "notes/view-like.md": "---\ntype: View\nentry: views/n.html\n---\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const { views } = await list(new FilesystemBackend(root));
  assert.deepEqual(
    views.map((row) => [row.registryId, row.title, row.access]),
    [
      ["pages-registry/team/old", undefined, "none"],
      ["views-registry/board", "Board", "bundle-read"],
    ],
  );
});
