import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { VersionConflict, type StorageBackend } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import { z } from "zod";
import {
  OperationRefusal,
  answerSchema,
  documentsDelete,
  documentsDeleteContract,
  jsonSchema,
  refusal,
  runOperation,
  runParsed,
  type DocumentDeleter,
  type OperationContext,
} from "../dist/index.js";
import { localDocumentDeleter, localOperations, localPorts } from "../dist/local.js";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../core/test/fixtures/hosted-sync-v1/${name}.json`, import.meta.url), "utf8"),
  ) as { request: { body: string }; response: { body: string } };

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

async function bundle(): Promise<{ store: MemoryBackend; version: string }> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  const version = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note" }, body: "See [two](/notes/two.md).\n" });
  await store.write("notes/two", { id: "notes/two", frontmatter: { type: "Note" }, body: "See [one](/notes/one.md).\n" });
  return { store, version };
}

const run = (store: StorageBackend, input: unknown, deleteDocument: DocumentDeleter = localDocumentDeleter(store), extra: Partial<OperationContext> = {}) =>
  runOperation(documentsDelete, input, { store, deleteDocument }, context(extra));
const refused = (code: string, details: Record<string, unknown> = {}, writeState = "not_applied") => ({
  ok: false,
  operationId: "documents.delete.v1",
  error: {
    code,
    message: (documentsDeleteContract.messages as Record<string, string>)[code],
    retryable: false,
    writeState,
    ...details,
  },
});

test("a delete removes the document at the read version and names the removal", async () => {
  const { store, version } = await bundle();
  const answer = await run(store, { documentId: "notes/one", expectedVersion: version });
  assert.deepEqual(answer, {
    ok: true,
    operationId: "documents.delete.v1",
    data: {
      documentId: "notes/one",
      version: versionOfBytes(JSON.stringify({ deletedVersion: version, id: "notes/one", superbee: "removed" })),
      deletedVersion: version,
      changed: true,
      deleted: true,
    },
  });
  assert.deepEqual(await store.list("notes/"), ["notes/two"]);
  // Links to it are neither checked nor changed.
  assert.equal((await store.read("notes/two")).doc.body, "See [one](/notes/one.md).\n");
  assert.equal(answerSchema(documentsDelete).safeParse(answer).success, true);
});

test("a stale version is version_conflict with the current one, and nothing is removed", async () => {
  const { store, version } = await bundle();
  const current = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note", title: "Changed" }, body: "" });
  assert.deepEqual(await run(store, { documentId: "notes/one", expectedVersion: version }), refused("version_conflict", { currentVersion: current }));
  assert.deepEqual(await store.list("notes/"), ["notes/one", "notes/two"]);
});

test("a stale version carries Core's conflict behind it, for a door in the same process", async () => {
  const { store, version } = await bundle();
  const current = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note", title: "Changed" }, body: "" });
  const thrown = await runParsed(documentsDelete, { store, deleteDocument: localDocumentDeleter(store) }, { documentId: "notes/one", expectedVersion: version }, context()).then(
    () => assert.fail("expected a refusal"),
    (error: unknown) => error,
  );
  assert.ok(thrown instanceof OperationRefusal && thrown.code === "version_conflict");
  assert.ok(thrown.cause instanceof VersionConflict);
  assert.deepEqual([thrown.cause.expected, thrown.cause.actual], [version, current]);
});

test("a file whose frontmatter does not parse is removed at its version, and kept at another", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "operations-delete-malformed-"));
  try {
    const store = new FilesystemBackend(root);
    const broken = "---\ntype: [unclosed\n---\nBody.\n";
    await mkdir(path.join(root, "notes"));
    await writeFile(path.join(root, "notes/one.md"), broken);
    const stale = await run(store, { documentId: "notes/one", expectedVersion: `sha256:${"c".repeat(64)}` });
    assert.equal(stale.ok === false && stale.error.code, "version_conflict");
    assert.equal(await readFile(path.join(root, "notes/one.md"), "utf8"), broken);
    const removed = await run(store, { documentId: "notes/one", expectedVersion: versionOfBytes(broken) });
    assert.equal(removed.ok, true);
    assert.deepEqual(await store.list(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a document that is not there answers ok with changed: false, as does a second delete at the same version", async () => {
  const { store, version } = await bundle();
  const gone = (documentId: string) => ({ ok: true, operationId: "documents.delete.v1", data: { documentId, changed: false, deleted: true } });
  assert.deepEqual(await run(store, { documentId: "notes/none", expectedVersion: version }), gone("notes/none"));
  assert.equal((await run(store, { documentId: "notes/one", expectedVersion: version })).ok, true);
  assert.deepEqual(await run(store, { documentId: "notes/one", expectedVersion: version }), gone("notes/one"));
});

test("a store that answers a repeat at the same version itself is answered as it said", async () => {
  const { store, version } = await bundle();
  const removal = { version: `sha256:${"a".repeat(64)}`, deletedVersion: version, changed: false };
  const remembered: DocumentDeleter = async () => removal;
  await store.delete("notes/one");
  assert.deepEqual(await run(store, { documentId: "notes/one", expectedVersion: version }, remembered), {
    ok: true,
    operationId: "documents.delete.v1",
    data: { documentId: "notes/one", ...removal, deleted: true },
  });
});

test("the port's refusals before it removes anything say not_applied; anything else is unknown", async () => {
  const { store, version } = await bundle();
  const other = `sha256:${"b".repeat(64)}`;
  const input = { documentId: "notes/one", expectedVersion: version };
  assert.deepEqual(
    await run(store, input, async () => { throw new VersionConflict("notes/one", version, other); }),
    refused("version_conflict", { currentVersion: other }),
  );
  assert.deepEqual(
    await run(store, input, async () => { throw new OperationRefusal("validation_failed", undefined, { writeState: "not_applied" }); }),
    refused("validation_failed"),
  );
  assert.deepEqual(
    await run(store, input, async () => { throw new Error("connection reset after the request was sent"); }),
    refused("write_outcome_unknown", {}, "unknown"),
  );
  for (const answered of [
    { version: "not-a-version", deletedVersion: version, changed: true },
    { version: other, deletedVersion: other, changed: true },
  ])
    assert.deepEqual(await run(store, input, async () => answered), refused("write_outcome_unknown", {}, "unknown"));
});

test("refusals before the removal say nothing was saved", async () => {
  const { store, version } = await bundle();
  let called = false;
  const watching: DocumentDeleter = async () => {
    called = true;
    throw new Error("must not be reached");
  };
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(store, { documentId: "notes/one", expectedVersion: version }, watching, { signal: aborted.signal }), refused("cancelled"));
  assert.deepEqual(
    await run(store, { documentId: "notes/one" }, watching),
    refused("invalid_input", { inputIssues: [{ path: "expectedVersion", message: "Required." }] }),
  );
  assert.deepEqual(
    await run(store, { documentId: "notes/Index", expectedVersion: version }, watching),
    refused("invalid_input", {
      inputIssues: [{ path: "documentId", message: "This id is kept for a bundle's own files (index, log). Choose another id." }],
    }),
  );
  const unreadable = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "read") return async () => { throw new Error("disk unavailable"); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.deepEqual(await run(unreadable, { documentId: "notes/one", expectedVersion: version }, watching), refused("internal_error"));
  assert.equal(called, false);
  assert.deepEqual(await store.list("notes/"), ["notes/one", "notes/two"]);
});

test("the shared fixtures' answers are this operation's, with the door's bundleId", () => {
  const { shape } = documentsDeleteContract.data;
  const doorAnswer = answerSchema(documentsDelete, { data: z.object({ bundleId: z.string(), ...shape }).strict() });
  for (const name of ["delete-200-ok", "delete-200-ok-accepted", "delete-200-unchanged", "delete-200-version-conflict"])
    assert.equal(doorAnswer.safeParse(JSON.parse(fixture(name).response.body)).success, true, name);
  const conflict = fixture("delete-200-version-conflict");
  const current = (JSON.parse(conflict.response.body) as { error: { currentVersion: string } }).error.currentVersion;
  assert.equal(
    JSON.stringify(refusal(documentsDelete, "version_conflict", { details: { writeState: "not_applied", currentVersion: current } })),
    conflict.response.body,
  );
  const { bundleId: _bundleId, ...own } = JSON.parse(conflict.request.body) as Record<string, unknown>;
  assert.equal(documentsDeleteContract.input.safeParse(own).success, true);
});

test("the contract: hosted's codes in hosted's order, two states, an id and a version in", () => {
  assert.deepEqual(documentsDeleteContract.refusals, [
    "invalid_input", "document_not_found", "version_conflict", "validation_failed", "result_too_large", "cancelled",
    "deadline_exceeded", "write_outcome_unknown", "internal_error", "document_id_not_canonical", "document_id_collision",
  ]);
  assert.deepEqual(documentsDeleteContract.writeStates, ["not_applied", "unknown"]);
  assert.equal(documentsDeleteContract.maximumInputBytes, 65_536);
  assert.deepEqual(jsonSchema(documentsDeleteContract.input), {
    type: "object",
    properties: {
      documentId: { type: "string" },
      expectedVersion: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
    },
    required: ["documentId", "expectedVersion"],
    additionalProperties: false,
  });
});

test("the local ports run the delete", async () => {
  const { store, version } = await bundle();
  const local = localOperations.find(({ contract }) => contract.id === "documents.delete.v1")!;
  const answer = await local.answer({ documentId: "notes/one", expectedVersion: version }, localPorts(store), context());
  assert.equal(answer.ok, true);
  assert.deepEqual(await store.list("notes/"), ["notes/two"]);
});

test("a bundle whose edition Core cannot author is not changed: validation_failed, as an update answers", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "9.9"\n---\n');
  const version = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note" }, body: "" });
  let called = false;
  const watching: DocumentDeleter = async (...args) => {
    called = true;
    return localDocumentDeleter(store)(...args);
  };
  assert.deepEqual(await run(store, { documentId: "notes/one", expectedVersion: version }, watching), refused("validation_failed"));
  assert.equal(called, false);
  assert.deepEqual(await store.list(), ["notes/one"]);
});
