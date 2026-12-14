import test from "node:test";
import assert from "node:assert/strict";

import { MemoryBackend } from "../src/memory-backend.js";
import { createBackendRouter } from "../../server/test/fixtures/one-bundle-router.js";
import type { OkfDocument, WriteOptions } from "../src/types.js";
import { assertAtomicCasContract, assertSerializedBodyContract } from "../src/storage-harness/index.js";

class NoncanonicalBodyBackend extends MemoryBackend {
  readonly observation: "read" | "readMany";
  constructor(observation: "read" | "readMany") {
    super();
    this.observation = observation;
  }

  override async read(id: string) {
    const result = await super.read(id);
    return this.observation === "read"
      ? { ...result, doc: { ...result.doc, body: result.doc.body.replace(/\n$/, "") } }
      : result;
  }

  override async readMany(ids: string[]) {
    const results = await super.readMany(ids);
    return this.observation === "readMany"
      ? results.map(result => ({ ...result, doc: { ...result.doc, body: result.doc.body.replace(/\n$/, "") } }))
      : results;
  }
}

/** A storage defect: accepts guarded writes unconditionally, while preserving other options. */
class UnconditionalBackend extends MemoryBackend {
  override async write(id: string, doc: OkfDocument, options: WriteOptions = {}) {
    const { expectedVersion: _ignored, ...unguarded } = options;
    return super.write(id, doc, unguarded);
  }
}

for (const observation of ["read", "readMany"] as const) {
  test(`body contract detects noncanonical ${observation} at the body assertion`, async () => {
    await assert.rejects(() => assertSerializedBodyContract(new NoncanonicalBodyBackend(observation)), (error: unknown) => {
      assert.ok(error instanceof assert.AssertionError);
      assert.equal(error.operator, "strictEqual");
      assert.equal(error.actual, "no trailing newline");
      assert.equal(error.expected, "no trailing newline\n");
      assert.match(error.message, new RegExp(`${observation} must expose the serialized body`));
      return true;
    });
  });
}

test("CAS contract detects a backend accepting every stale write", async () => {
  const backend = new UnconditionalBackend();
  await assert.rejects(() => assertAtomicCasContract(() => ({ backend, peers: [backend], cleanup: async () => undefined })), (error: unknown) => {
    assert.ok(error instanceof assert.AssertionError);
    assert.equal(error.operator, "strictEqual");
    assert.equal(error.actual, 8);
    assert.equal(error.expected, 1);
    assert.match(error.message, /CAS must admit exactly one concurrent writer/);
    return true;
  });
});

class RecordingBodyServer extends MemoryBackend {
  readonly submissions: string[] = [];
  override async write(id: string, doc: OkfDocument, options: WriteOptions = {}) {
    this.submissions.push(doc.body);
    return super.write(id, doc, options);
  }
}

test("reference router normalizes submitted bodies before the server store", async () => {
  const server = new RecordingBodyServer();
  const router = createBackendRouter(server);
  const response = await router(new Request("http://wire.local/v0/bundles/test/docs/concepts/body", {
    method: "PUT", body: JSON.stringify({ frontmatter: { type: "Note" }, body: "no trailing newline" }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(server.submissions, ["no trailing newline\n"]);
});
