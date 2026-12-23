// A scoped local relationship page uses the same edge reader on both sides of the graph limit.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { edgeSourceFromBackend } from "@superbee/core/engine";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { relationshipPage } from "@superbee/core/relationships";
import { openLocalSearchIndex } from "@superbee/core/search-index";
import type { OperationContext } from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";
import { linkedId, writeLinkedBundle } from "./fixtures/linked-bundle.ts";

const context = (): OperationContext => ({
  requestId: "beyond-graph",
  now: new Date(0),
  deadline: new Date(Date.now() + 600_000),
  signal: new AbortController().signal,
});
const relationships = localOperations.find((op) => op.contract.id === "documents.relationships.v1")!;
const SCOPE = "local-test";

type Answer = { ok: boolean; data?: { links: unknown[]; next?: Record<string, unknown> }; error?: { code: string } };

async function pages(ports: ReturnType<typeof localPorts>, documentId: string): Promise<Answer[]> {
  const out: Answer[] = [];
  let cursor: unknown;
  for (let page = 0; page < 50; page++) {
    const answer = (await relationships.answer({ documentId, ...(cursor ? { cursor } : {}) }, ports, context())) as Answer;
    out.push(answer);
    cursor = answer.ok ? answer.data?.next : undefined;
    if (cursor === undefined) break;
  }
  return out;
}

async function withFolder(documents: number, body: (store: FilesystemBackend, root: string, state: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "operations-beyond-graph-"));
  const state = await mkdtemp(path.join(tmpdir(), "operations-beyond-graph-state-"));
  try {
    await writeLinkedBundle(root, "0.3", documents, 3);
    await body(new FilesystemBackend(root), root, state);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
}

test("scoped relationships seek on new reads but resume existing graph offsets against their original graph", async () => {
  await withFolder(400, async (store, root) => {
    const documentId = linkedId(0);
    const graph = await pages(localPorts(store), documentId);
    const cursor = graph[0]!.data!.next!;
    assert.equal(cursor.offset, 30);
    const scoped = localPorts(store, { relationshipScope: SCOPE });
    const run = (cursor: unknown) => relationships.answer({ documentId, cursor }, scoped, context()) as Promise<Answer>;
    assert.deepEqual(await run(cursor), graph[1]);
    const indexed = await pages(scoped, documentId);
    const next = indexed[0]!.data!.next!;
    assert.equal(next.bundleId, SCOPE);
    const rows = (answers: Answer[]) => answers.flatMap(answer => answer.data!.links.map(row => JSON.stringify(row))).sort();
    assert.deepEqual(rows(indexed), rows(graph));

    await writeFile(path.join(root, "notes/new.md"), "---\ntitle: Untyped\n---\n");
    assert.equal((await pages(scoped, "notes/new"))[0]!.error?.code, "document_not_found");
    assert.equal((await run(cursor)).error?.code, "invalid_input");
    assert.deepEqual(await run(next), indexed[1]);
  });
});

test("over the graph's ceiling a local door pages through its edge source, from memory or the disk index", { timeout: 300_000 }, async () => {
  await withFolder(1_100, async (store, root, state) => {
    assert.equal((await pages(localPorts(store), linkedId(0)))[0]!.error?.code, "result_too_large", "refused without a scope, as before");
    const index = await openLocalSearchIndex({ backend: store, root, indexPath: path.join(state, "index.sqlite") });
    try {
      const memory = await edgeSourceFromBackend(store, { onSkip: () => {} });
      const ports = localPorts(store, { relationshipScope: SCOPE });
      const disk = localPorts(store, {
        relationshipScope: SCOPE,
        edgeSource: (_, selection, scan) => index.edgeSource({ ...scan, ...(selection && { selection }) }),
      });
      const indexedPages = async (n: number) => {
        const id = linkedId(n);
        // Core's page reader over the same edges, read whole.
        const whole = await relationshipPage(memory, id, 10_000);
        assert.equal(whole.status, "ready");
        const expected = whole.rows.map(({ documentId, title, label, direction }) => ({
          documentId, title: (title?.trim() || documentId).slice(0, 256), label: label.slice(0, 256), direction,
        }));
        const answers = await pages(disk, id);
        assert.ok(answers.every((answer) => answer.ok), id);
        assert.equal(answers.length, Math.ceil(expected.length / 30), id);
        assert.deepEqual(answers.flatMap((answer) => answer.data!.links), expected, id);
        for (const answer of answers.slice(0, -1)) {
          assert.equal(answer.data!.links.length, 30);
          assert.equal(answer.data!.next!.bundleId, SCOPE);
        }
        return answers;
      };
      const run = (input: unknown) => relationships.answer(input, ports, context()) as Promise<Answer>;
      // The folder reader scans every file per page. Exercise each pagination shape once.
      const partial = await indexedPages(0);
      assert.ok(partial.length > 1 && partial.at(-1)!.data!.links.length < 30);
      assert.deepEqual(await pages(ports, linkedId(0)), partial);
      // A seek names the folder, so the fallback can finish a read started on disk.
      const full = await indexedPages(1);
      assert.equal(full.at(-1)!.data!.links.length, 30);
      assert.deepEqual(await run({ documentId: linkedId(1), cursor: full.at(-2)!.data!.next }), full.at(-1));
      for (const n of [2, 10, 44]) await indexedPages(n);
      assert.deepEqual(await pages(ports, linkedId(1_099)), await indexedPages(1_099));

      assert.equal((await run({ documentId: "ghost/missing-1" })).error?.code, "document_not_found");
      const next = partial[0]!.data!.next!;
      assert.equal((await run({ documentId: linkedId(0), cursor: { ...next, bundleId: "local-other" } })).error?.code, "invalid_input");
      assert.equal((await run({ documentId: linkedId(1), cursor: next })).error?.code, "invalid_input");
      // A graph cursor is the graph's: refused as the graph refuses this bundle.
      const graphCursor = { readIdentity: `sha256:${"a".repeat(64)}`, documentId: linkedId(0), offset: 30 };
      assert.equal((await run({ documentId: linkedId(0), cursor: graphCursor })).error?.code, "result_too_large");
      await writeFile(path.join(root, "notes/broken.md"), "---\ntitle: [\n---\n");
      for (const reader of [ports, disk])
        assert.equal((await pages(reader, linkedId(0)))[0]!.error?.code, "validation_failed");
    } finally {
      index.close();
    }
  });
});
