// Two write defaults every door gets: an update that omits its version saves with a
// compare-and-swap at the version each attempt read, and a delete of a document already gone
// answers ok with `changed: false`. The answers that must not change are pinned byte for byte.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OkfDocument, StorageBackend, WriteOptions } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import {
  answerSchema,
  documentsDelete,
  documentsDeleteContract,
  documentsUpdate,
  documentsUpdateContract,
  jsonSchema,
  runOperation,
  type DeletePorts,
  type OperationContext,
  type UpdatePorts,
} from "../dist/index.js";
import { localDocumentDeleter, localOperations, localPorts } from "../dist/local.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-12-01T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

async function bundle() {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  const version = await store.write("notes/one", {
    id: "notes/one",
    frontmatter: { type: "Note", title: "One", tags: ["a"] },
    body: "One.\n",
  });
  return { store, version };
}

const update = (ports: UpdatePorts, input: unknown) => runOperation(documentsUpdate, input, ports, context());
const CONFLICT_MESSAGE = "The document changed; read it and reconcile your changes before trying again.";

test("the update input lists expectedVersion as optional; the delete answer's versions are optional", () => {
  assert.deepEqual((jsonSchema(documentsUpdateContract.input) as { required: string[] }).required, ["documentId"]);
  assert.deepEqual((jsonSchema(documentsDeleteContract.input) as { required: string[] }).required, ["documentId", "expectedVersion"]);
  assert.deepEqual((jsonSchema(documentsDeleteContract.data) as { required: string[] }).required, ["documentId", "changed", "deleted"]);
});

test("an update without a version compare-and-swaps at the version it read", async () => {
  const { store, version } = await bundle();
  const seen: (string | undefined)[] = [];
  const write = store.write.bind(store);
  store.write = (id: string, doc: OkfDocument, options?: WriteOptions) => {
    seen.push(options?.expectedVersion ?? undefined);
    return write(id, doc, options);
  };
  const answer = (await update({ store }, { documentId: "notes/one", setFields: { owner: "x" } })) as {
    ok: boolean;
    data: { version: string; changed: boolean };
  };
  assert.equal(answer.ok, true);
  assert.equal(answer.data.changed, true);
  assert.deepEqual(seen, [version]);
  const stored = await store.read("notes/one");
  assert.equal(stored.version, answer.data.version);
  assert.equal(stored.doc.frontmatter.owner, "x");
});

test("without a version a concurrent change is read again, never overwritten; one that never stops answers version_conflict after five attempts", async () => {
  const { store } = await bundle();
  let calls = 0;
  let writes = 0;
  // Another writer changes the document after each read and before the save.
  const racing = (times: number) => async (stored: OkfDocument) => {
    calls += 1;
    if (calls > times) return;
    writes += 1;
    await store.write("notes/one", { ...stored, frontmatter: { ...stored.frontmatter, [`other${writes}`]: writes } });
  };
  const saved = (await update({ store, checkCandidate: racing(2) }, { documentId: "notes/one", setFields: { owner: "x" } })) as {
    ok: boolean;
  };
  assert.equal(saved.ok, true);
  assert.equal(calls, 3);
  const { frontmatter } = (await store.read("notes/one")).doc;
  assert.equal(frontmatter.owner, "x");
  assert.equal(frontmatter.other1, 1);
  assert.equal(frontmatter.other2, 2);

  calls = 0;
  const before = await store.read("notes/one");
  const refused = (await update({ store, checkCandidate: racing(Infinity) }, { documentId: "notes/one", setFields: { owner: "y" } })) as {
    ok: boolean;
    error: { code: string; writeState: string; currentVersion?: string };
  };
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "version_conflict");
  assert.equal(refused.error.writeState, "not_applied");
  assert.equal(calls, 5);
  const after = await store.read("notes/one");
  assert.notEqual(after.version, before.version);
  assert.equal(refused.error.currentVersion, after.version);
  assert.equal(after.doc.frontmatter.owner, "x");
});

test("a field action edit or replace-all without a version is refused, saying why; add is not", async () => {
  const { store, version } = await bundle();
  for (const fieldAction of [
    { action: "replace-all", field: "tags", value: ["b"] },
    { action: "edit", field: "sources", selector: { resource: "r" }, patch: { title: "t" } },
  ]) {
    const answer = (await update({ store }, { documentId: "notes/one", fieldAction })) as {
      error: { code: string; writeState: string; inputIssues: unknown };
    };
    assert.equal(answer.error.code, "invalid_input");
    assert.equal(answer.error.writeState, "not_applied");
    assert.deepEqual(answer.error.inputIssues, [
      { path: "expectedVersion", message: `A fieldAction ${fieldAction.action} needs expectedVersion, the version you read.` },
    ]);
  }
  assert.equal((await store.read("notes/one")).version, version);
  const added = (await update({ store }, { documentId: "notes/one", fieldAction: { action: "add", field: "tags", value: "b" } })) as {
    ok: boolean;
  };
  assert.equal(added.ok, true);
  assert.deepEqual((await store.read("notes/one")).doc.frontmatter.tags, ["a", "b"]);
});

test("a whole new body without a version is refused, saying why, and saves nothing; a bodyEdit or field change is not", async () => {
  const { store, version } = await bundle();
  for (const input of [{ body: "Mine.\n" }, { body: "Mine.\n", setFields: { owner: "x" } }]) {
    const answer = (await update({ store }, { documentId: "notes/one", ...input })) as {
      error: { code: string; writeState: string; inputIssues: unknown };
    };
    assert.equal(answer.error.code, "invalid_input");
    assert.equal(answer.error.writeState, "not_applied");
    assert.deepEqual(answer.error.inputIssues, [
      { path: "expectedVersion", message: "A whole new body needs expectedVersion, the version you read." },
    ]);
  }
  assert.equal((await store.read("notes/one")).version, version);
  const withVersion = (await update({ store }, { documentId: "notes/one", expectedVersion: version, body: "Mine.\n" })) as { ok: boolean };
  assert.equal(withVersion.ok, true);
  const edited = (await update({ store }, { documentId: "notes/one", bodyEdit: { oldText: "Mine.", newText: "Ours." } })) as { ok: boolean };
  assert.equal(edited.ok, true);
  assert.equal((await store.read("notes/one")).doc.body, "Ours.\n");
});

test("an update without a version of a document that is not there is document_not_found", async () => {
  const { store } = await bundle();
  const answer = (await update({ store }, { documentId: "notes/none", setFields: { owner: "x" } })) as {
    error: { code: string; writeState: string };
  };
  assert.equal(answer.error.code, "document_not_found");
  assert.equal(answer.error.writeState, "not_applied");
});

test("unchanged: an update with a version is one attempt at that version, and a stale one is version_conflict", async () => {
  const { store, version } = await bundle();
  const saved = await update({ store }, { documentId: "notes/one", expectedVersion: version, setFields: { owner: "x" } });
  const current = (await store.read("notes/one")).version;
  assert.equal(
    JSON.stringify(saved),
    `{"ok":true,"operationId":"documents.update.v1","data":{"documentId":"notes/one","version":"${current}","changed":true,"links":{"count":0,"targets":[],"truncated":false}}}`,
  );
  let calls = 0;
  const stale = await update(
    { store, checkCandidate: async () => void (calls += 1) },
    { documentId: "notes/one", expectedVersion: version, setFields: { owner: "y" } },
  );
  assert.equal(calls, 0);
  assert.equal(
    JSON.stringify(stale),
    `{"ok":false,"operationId":"documents.update.v1","error":{"code":"version_conflict","message":"${CONFLICT_MESSAGE}","retryable":false,"writeState":"not_applied","currentVersion":"${current}"}}`,
  );
});

const deletePorts = (store: StorageBackend, extra: Partial<DeletePorts> = {}): DeletePorts => ({
  store,
  deleteDocument: localDocumentDeleter(store),
  ...extra,
});
const remove = (ports: DeletePorts, input: unknown) => runOperation(documentsDelete, input, ports, context());

test("unchanged: a delete of a document that is there names the removal", async () => {
  const { store, version } = await bundle();
  const removed = (await remove(deletePorts(store), { documentId: "notes/one", expectedVersion: version })) as {
    data: { version: string };
  };
  assert.equal(
    JSON.stringify(removed),
    `{"ok":true,"operationId":"documents.delete.v1","data":{"documentId":"notes/one","version":"${removed.data.version}","deletedVersion":"${version}","changed":true,"deleted":true}}`,
  );
  assert.notEqual(removed.data.version, version);
});

test("unchanged: a delete at a stale version of a document that is there is version_conflict", async () => {
  const { store, version } = await bundle();
  const current = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note", title: "Changed" }, body: "Two.\n" });
  const answer = await remove(deletePorts(store), { documentId: "notes/one", expectedVersion: version });
  assert.equal(
    JSON.stringify(answer),
    `{"ok":false,"operationId":"documents.delete.v1","error":{"code":"version_conflict","message":"${CONFLICT_MESSAGE}","retryable":false,"writeState":"not_applied","currentVersion":"${current}"}}`,
  );
  assert.equal((await store.read("notes/one")).version, current);
});

test("a delete of a document already gone answers ok with changed: false, whatever version was sent", async () => {
  const { store, version } = await bundle();
  const ports = deletePorts(store);
  await remove(ports, { documentId: "notes/one", expectedVersion: version });
  for (const sent of [version, versionOfBytes("never-stored")]) {
    const again = await remove(ports, { documentId: "notes/one", expectedVersion: sent });
    assert.equal(JSON.stringify(again), '{"ok":true,"operationId":"documents.delete.v1","data":{"documentId":"notes/one","changed":false,"deleted":true}}');
    assert.equal(answerSchema(documentsDeleteContract).safeParse(again).success, true);
  }
});

test("a delete whose read fails is refused, never answered as success", async () => {
  const { store, version } = await bundle();
  const failing = Object.create(store) as StorageBackend;
  failing.read = async () => {
    throw Object.assign(new Error("store unavailable"), { code: "EIO" });
  };
  let called = false;
  const answer = (await remove(
    deletePorts(failing, {
      deleteDocument: async () => {
        called = true;
        throw Object.assign(new Error("absent"), { code: "ENOENT" });
      },
    }),
    { documentId: "notes/one", expectedVersion: version },
  )) as { ok: boolean };
  assert.equal(answer.ok, false);
  assert.equal(called, false);
});

test("a store that answers a repeat removal itself is answered as it said, with its versions", async () => {
  const { store, version } = await bundle();
  const removal = versionOfBytes("removal-1");
  const answer = await remove(
    deletePorts(store, {
      deleteDocument: async (_id, { expectedVersion }) => ({ version: removal, deletedVersion: expectedVersion, changed: false }),
    }),
    { documentId: "notes/gone", expectedVersion: version },
  );
  assert.deepEqual(answer, {
    ok: true,
    operationId: "documents.delete.v1",
    data: { documentId: "notes/gone", version: removal, deletedVersion: version, changed: false, deleted: true },
  });
});

test("the local operations run the same contracts", async () => {
  const { store, version } = await bundle();
  const local = (id: string) => localOperations.find(({ contract }) => contract.id === id)!;
  const updateOp = local("documents.update.v1");
  const deleteOp = local("documents.delete.v1");
  assert.equal(updateOp.contract, documentsUpdate);
  assert.equal(deleteOp.contract, documentsDelete);
  const updated = (await updateOp.answer({ documentId: "notes/one", setFields: { owner: "x" } }, localPorts(store), context())) as {
    ok: boolean;
    data: { version: string };
  };
  assert.equal(updated.ok, true);
  const gone = await deleteOp.answer({ documentId: "notes/none", expectedVersion: version }, localPorts(store), context());
  assert.deepEqual(gone, { ok: true, operationId: "documents.delete.v1", data: { documentId: "notes/none", changed: false, deleted: true } });
  assert.equal((await store.read("notes/one")).version, updated.data.version);
});
