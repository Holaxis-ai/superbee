// `documents.relationships.v1` on a local door with a relationship scope: a bundle the whole graph
// refuses as too large is paged through the door's edge source (Core's `relationshipPage`), with
// index cursors naming the scope; a bundle the graph answers is answered exactly as without it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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

test("under the graph's ceiling a relationship scope changes no answer or cursor", async () => {
  await withFolder(400, async (store) => {
    for (const n of [0, 1, 3, 44]) {
      const id = linkedId(n);
      assert.deepEqual(await pages(localPorts(store, { relationshipScope: SCOPE }), id), await pages(localPorts(store), id), id);
    }
  });
});

test("over the graph's ceiling a local door pages through its edge source, from memory or the disk index", { timeout: 300_000 }, async () => {
  await withFolder(1_100, async (store, root, state) => {
    assert.equal((await pages(localPorts(store), linkedId(0)))[0]!.error?.code, "result_too_large", "refused without a scope, as before");
    const index = await openLocalSearchIndex({ backend: store, root, indexPath: path.join(state, "index.sqlite") });
    try {
      const memory = await edgeSourceFromBackend(store, { onSkip: () => {} });
      for (const n of [0, 1, 2, 10, 44, 1_099]) {
        const id = linkedId(n);
        // Core's page reader over the same edges, read whole.
        const whole = await relationshipPage(memory, id, 10_000);
        assert.equal(whole.status, "ready");
        const expected = whole.status === "ready"
          ? whole.rows.map(({ documentId, title, label, direction }) => ({ documentId, title: (title?.trim() || documentId).slice(0, 256), label: label.slice(0, 256), direction }))
          : [];
        for (const ports of [localPorts(store, { relationshipScope: SCOPE }), localPorts(store, { relationshipScope: SCOPE, edgeSource: () => index.edgeSource({ onSkip: () => {} }) })]) {
          const answers = await pages(ports, id);
          assert.ok(answers.every((answer) => answer.ok), id);
          assert.deepEqual(answers.flatMap((answer) => answer.data!.links), expected, id);
          for (const answer of answers.slice(0, -1)) {
            assert.equal(answer.data!.links.length, 30);
            assert.equal(answer.data!.next!.bundleId, SCOPE);
          }
        }
      }
      const ports = localPorts(store, { relationshipScope: SCOPE });
      const run = (input: unknown) => relationships.answer(input, ports, context()) as Promise<Answer>;
      assert.equal((await run({ documentId: "ghost/missing-1" })).error?.code, "document_not_found");
      const first = await run({ documentId: linkedId(0) });
      const next = first.data!.next!;
      assert.equal((await run({ documentId: linkedId(0), cursor: { ...next, bundleId: "local-other" } })).error?.code, "invalid_input");
      assert.equal((await run({ documentId: linkedId(1), cursor: next })).error?.code, "invalid_input");
      // A graph cursor is the graph's: refused as the graph refuses this bundle.
      const graphCursor = { readIdentity: `sha256:${"a".repeat(64)}`, documentId: linkedId(0), offset: 30 };
      assert.equal((await run({ documentId: linkedId(0), cursor: graphCursor })).error?.code, "result_too_large");
    } finally {
      index.close();
    }
  });
});
