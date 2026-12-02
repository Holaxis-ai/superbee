// Core's edge sources against the edge contract every source must pass: the in-memory source over
// parsed documents, and the source Core reads a store through, over a memory store and a folder
// (a fresh link cache, then the cache it wrote), and the local index on disk (built cold, then
// read warm from the file it built).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { registerEdgeSourceContract } from "../src/edge-harness/index.js";
import { edgeSelection, findEdges, memoryEdgeSource } from "../src/edges/index.js";
import { edgeSourceFromBackend, queryEdges, relationshipSource } from "../src/engine.js";
import { FilesystemBackend } from "../src/filesystem.js";
import { parseMarkdown } from "../src/frontmatter.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { resolveRelationshipSources } from "../src/relationships.js";
import { openLocalSearchIndex } from "../src/search-index.js";

const documents = (files: Readonly<Record<string, string>>, edition: string) =>
  Object.entries(files)
    .filter(([rel]) => rel !== "index.md")
    .map(([rel, text]) => ({ id: rel.slice(0, -".md".length), ...parseMarkdown(text, rel, { okfVersion: edition }) }));

registerEdgeSourceContract({
  name: "memoryEdgeSource",
  create: (files, edition) => ({
    source: memoryEdgeSource(resolveRelationshipSources(documents(files, edition).map((doc) => relationshipSource(doc, edition)), edition)),
  }),
});

registerEdgeSourceContract({
  name: "edgeSourceFromBackend over a memory store",
  create: async (files, edition) => {
    const backend = new MemoryBackend();
    await backend.writeReserved("", "index.md", files["index.md"]!);
    for (const doc of documents(files, edition)) await backend.write(doc.id, doc);
    return { source: await edgeSourceFromBackend(backend) };
  },
});

async function folder(files: Readonly<Record<string, string>>) {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-edge-contract-"));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

for (const warm of [false, true])
  registerEdgeSourceContract({
    name: `edgeSourceFromBackend over a folder, ${warm ? "from its link cache" : "parsing every file"}`,
    create: async (files) => {
      const root = await folder(files);
      // The first read writes the folder's link cache; a second backend reads it back.
      if (warm) await edgeSourceFromBackend(new FilesystemBackend(root));
      return { source: await edgeSourceFromBackend(new FilesystemBackend(root)), cleanup: () => rm(root, { recursive: true, force: true }) };
    },
  });

for (const warm of [false, true])
  registerEdgeSourceContract({
    name: `the local index's edge source, ${warm ? "warm" : "cold"}`,
    create: async (files) => {
      const root = await folder(files);
      const state = await mkdtemp(path.join(tmpdir(), "superbee-edge-index-state-"));
      const open = () => openLocalSearchIndex({ backend: new FilesystemBackend(root), root, indexPath: path.join(state, "index.sqlite") });
      if (warm) {
        const first = await open();
        await first.edgeSource().edges({});
        first.close();
      }
      const index = await open();
      return {
        source: index.edgeSource(),
        cleanup: async () => {
          index.close();
          await rm(root, { recursive: true, force: true });
          await rm(state, { recursive: true, force: true });
        },
      };
    },
  });

test("findEdges sorts by from, to and text in code points, keeping written order among equal rows", async () => {
  const link = (from: string, to: string, text: string, href: string) => ({ from, to, text, href });
  const source = memoryEdgeSource([
    { id: "b", title: null, links: [link("b", "～", "y", "1"), link("b", "\u{1D49C}", "x", "2"), link("b", "～", "y", "3")] },
    { id: "a", title: "A", links: [link("a", "b", "z", "4"), link("a", "b", "a", "5")] },
  ]);
  const read = await findEdges(source, {});
  assert.equal(read.status, "ready");
  assert.deepEqual(read.status === "ready" && read.edges.map(({ href }) => href), ["5", "4", "1", "3", "2"]);
  assert.deepEqual(await findEdges(source, {}, 4), { status: "ready", edges: [], more: true });
  assert.deepEqual(await findEdges(source, { to: { ids: ["b"], prefixes: [] } }, 2), {
    status: "ready",
    edges: [link("a", "b", "a", "5"), link("a", "b", "z", "4")],
    more: false,
  });
});

test("edge selectors are canonical ids or id/ prefixes, refused before anything is read", async () => {
  assert.deepEqual(edgeSelection({ from: ["a/", "a/b"], to: "c", text: " t " }), {
    from: { ids: ["a/b"], prefixes: ["a/"] },
    to: { ids: ["c"], prefixes: [] },
    text: " t ",
  });
  assert.deepEqual(edgeSelection({ from: [] }), { from: { ids: [], prefixes: [] } });
  const backend = new MemoryBackend();
  backend.list = async () => assert.fail("a refused selector must not read the store");
  for (const filter of [{ from: "../up" }, { to: "a//" }, { from: ["ok", "x.md/../y"] }])
    await assert.rejects(queryEdges(backend, filter), { name: "InvalidInputError" }, JSON.stringify(filter));
});

test("a source's limit is a non-negative integer", async () => {
  const source = memoryEdgeSource([]);
  for (const limit of [-1, 1.5, Number.NaN]) await assert.rejects(source.edges({}, limit), TypeError, String(limit));
  assert.deepEqual(await source.edges({}, 0), { status: "ready", edges: [], more: false });
});
