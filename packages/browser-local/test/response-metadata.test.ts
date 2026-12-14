import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core";
import { createBundleRouter } from "../../server/test/fixtures/one-bundle-router.ts";
import { bootstrap, isComplete, openLocalBundle } from "../src/local-bundle.ts";
import { MemoryJournaledBackend } from "./fixtures/memory-journaled-backend.ts";
import { fixturePorts } from "./fixtures/fixture-ports.ts";

test("late incompatible snapshot metadata leaves bootstrap incomplete and does not reconcile deletions", async () => {
  const authority = new MemoryBackend();
  await authority.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n");
  for (let index = 0; index < 51; index++) {
    const id = `notes/${String(index).padStart(3, "0")}`;
    await authority.write(id, { id, frontmatter: { type: "Note", extra: index === 50 ? Infinity : index }, body: "hello" });
  }
  const { remote } = fixturePorts("http://wire.local", createBundleRouter({ root: "memory://test", backend: authority }));
  const local = openLocalBundle("response-loss", { backend: new MemoryJournaledBackend() });
  try {
    await local.backend.write("notes/local", { id: "notes/local", frontmatter: { type: "Note" }, body: "keep" });
    let hydrated = 0;
    await assert.rejects(bootstrap(remote, local, { batchSize: 1, onHydrated: () => { hydrated++; } }));
    assert.equal(hydrated, 50, "valid first server batch reaches the working copy");
    assert.equal(await isComplete(local), false);
    assert.equal((await local.backend.readMeta<{ headsDigest?: string }>("bootstrap"))?.headsDigest, undefined);
    assert.equal((await local.backend.read("notes/local")).doc.body.trim(), "keep");
    await authority.write("notes/050", { id: "notes/050", frontmatter: { type: "Note", extra: 50 }, body: "hello" });
    const completed = await bootstrap(remote, local);
    assert.equal(completed.complete, true);
    assert.equal(completed.documentCount, 51);
    assert.ok(completed.headsDigest);
  } finally { local.close(); }
});
