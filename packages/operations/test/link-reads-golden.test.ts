// The three link reads (`documents.edges.v1`, `documents.relationships.v1`, `bundles.graph.v1`) on
// generated folders of each OKF edition, against the digest of the answers recorded before the reads
// moved onto Core's edge source: any change to any answer, byte for byte, changes the digest. Each
// folder is read twice: through Core's in-memory source, and through the local index on disk.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { openLocalSearchIndex, type LocalSearchIndexV1 } from "@superbee/core/search-index";
import type { OperationContext } from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";
import { linkedId, writeLinkedBundle, type Edition } from "./fixtures/linked-bundle.ts";

const context = (): OperationContext => ({
  requestId: "golden",
  now: new Date(0),
  deadline: new Date(Date.now() + 600_000),
  signal: new AbortController().signal,
});

let answeredByIndex = 0;

/** Every answer the three reads give on one folder, in a fixed order. */
async function answers(store: FilesystemBackend, documents: number, edgesOnly: boolean, index?: LocalSearchIndexV1): Promise<unknown[]> {
  // Through the index, as the CLI wires it: edges, relationships and the graph's links. As Core's
  // in-memory source for an operation, an unreadable document has no links.
  const ports = localPorts(
    store,
    index === undefined
      ? {}
      : {
          edgeSource: () => index.edgeSource({ onSkip: () => {} }),
          linksOf: async (documents, okfVersion) => {
            const links = await index.linksOf(documents, okfVersion);
            if (links !== undefined) answeredByIndex += 1;
            return links;
          },
        },
  );
  const run = (id: string, input: unknown) =>
    localOperations.find((op) => op.contract.id === id)!.answer(input, ports, context());
  const out: unknown[] = [];
  const some = (from: number, count: number, step: number) =>
    Array.from({ length: count }, (_, i) => linkedId((from + i * step) % documents));
  for (const input of [
    {},
    { text: "contains" },
    { text: "Ünïcödé" },
    { to: linkedId(3) },
    { to: some(1, 32, 37) },
    { from: some(2, 32, 41) },
    { from: "people/", to: "tasks/" },
    { from: ["notes/", linkedId(10), "notes/"], text: "owner" },
    { to: "ghost/" },
    { to: ["ghost/missing-1", "ghost/missing-2"] },
    { from: linkedId(0), to: linkedId(0) },
    { from: "metrics/", text: "resource" },
    { from: "roadmap-items/", text: "sources.resource" },
    { to: "tasks/", text: "𝒜 link" },
    { from: linkedId(5) },
    { from: linkedId(3) },
  ].slice(0, edgesOnly ? 6 : undefined))
    out.push(await run("documents.edges.v1", input));
  if (edgesOnly) {
    out.push(await run("documents.relationships.v1", { documentId: linkedId(0) }));
    out.push(await run("bundles.graph.v1", {}));
    return out;
  }
  for (const n of [0, 3, 4, 5, 7, 18, 44, 61, documents - 1]) {
    const documentId = linkedId(n % documents);
    let cursor: unknown;
    for (let page = 0; page < 20; page++) {
      const answer = (await run("documents.relationships.v1", { documentId, ...(cursor ? { cursor } : {}) })) as {
        ok: boolean;
        data?: { next?: unknown };
      };
      out.push(answer);
      cursor = answer.ok ? answer.data?.next : undefined;
      if (cursor === undefined) break;
    }
  }
  out.push(await run("documents.relationships.v1", { documentId: "ghost/missing-1" }));
  out.push(await run("bundles.graph.v1", {}));
  out.push(await run("bundles.graph.v1", { includeBodies: true }));
  return out;
}

// The digests main's answers had before the reads moved onto Core's edge source.
const RECORDED: Record<string, string> = {
  "0.1/400": "c3e847f78b1aa5ae759281ee3ef2c92c51d62ad0852c18c173329079f80c3ca7",
  "0.2/400": "30100b80db4e76b4a54f8fa9e15a014e28eba7fe148132cfce189e09e66eaee6",
  "0.3/400": "162757624cab47a1f80ba99f2c8fffc41f2cbf6c2970e5aabf935b6e0407fc42",
  "0.3/2500": "ded424df3ea8d800e6746ba5e8561815c51aa1af3511abf5eb7955991b7d1e4a",
};

// Every read on a folder small enough for the graph in each edition; edges on a larger one.
const CASES: [Edition, number][] = [["0.1", 400], ["0.2", 400], ["0.3", 400], ["0.3", 2500]];

for (const [edition, documents] of CASES)
  for (const disk of [false, true])
    test(`OKF ${edition}, ${documents} documents${disk ? ", through the local index" : ""}: the link reads answer exactly as recorded`, async (t) => {
      const root = await mkdtemp(path.join(tmpdir(), "operations-link-golden-"));
      const state = await mkdtemp(path.join(tmpdir(), "operations-link-golden-state-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      t.after(() => rm(state, { recursive: true, force: true }));
      await writeLinkedBundle(root, edition, documents);
      const store = new FilesystemBackend(root);
      const index = disk ? await openLocalSearchIndex({ backend: store, root, indexPath: path.join(state, "index.sqlite") }) : undefined;
      t.after(() => index?.close());
      const bytes = JSON.stringify(await answers(store, documents, documents > 1000, index));
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (process.env.SUPERBEE_LINK_GOLDEN_OUT) {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(path.join(process.env.SUPERBEE_LINK_GOLDEN_OUT, `${edition}-${documents}${disk ? "-disk" : ""}.json`), bytes);
      }
      assert.equal(digest, RECORDED[`${edition}/${documents}`], `${edition}/${documents}`);
      // The graph read its links from the index whenever it answered.
      if (disk && documents <= 1000) assert.ok(answeredByIndex > 0);
    });
