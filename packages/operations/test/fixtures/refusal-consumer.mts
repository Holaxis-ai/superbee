import assert from "node:assert/strict";
import { z } from "zod";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { documentsRead, documentsUpdate, recipesApplyInstall, runOperation } from "@superbee/operations";
import {
  WRITE_REFUSALS,
  answerSchema,
  defineContract,
  documentsUpdateContract,
  writeStateSchema,
  type OperationContract,
} from "@superbee/operations/contracts";
import { localPorts } from "@superbee/operations/local";

const store = new MemoryBackend();
const ports = localPorts(store, { actor: "human:ada" });
const context = {
  requestId: "save",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
};
const documentId = "notes/one";
const note = { id: documentId, frontmatter: { type: "Note" }, body: "first" };
const expectedVersion = await store.write(documentId, note);
const winner = await store.write(documentId, { ...note, body: "winner" });
const saved = await runOperation(documentsUpdate, { documentId, expectedVersion, body: "stale" }, ports, context);
const parsed = answerSchema(documentsUpdateContract).parse(saved);

type UpdateCode = (typeof documentsUpdateContract.refusals)[number];
for (const reply of [saved, parsed]) {
  if (reply.ok) assert.fail("the stale save succeeded");
  const code: UpdateCode = reply.error.code;
  const state: "not_applied" | "unknown" = reply.error.writeState;
  const retryable: false = reply.error.retryable;
  const current: string | undefined = reply.error.currentVersion;
  assert.equal(code, "version_conflict");
  assert.equal(state, "not_applied");
  assert.equal(current, winner);
  assert.equal(retryable, false);
}

const extended = answerSchema(documentsUpdateContract, {
  refusals: ["offline", ...documentsUpdateContract.refusals],
  error: { host: z.string(), retryable: z.boolean() },
}).parse({
  ok: false,
  operationId: documentsUpdateContract.id,
  error: { code: "offline", message: "Offline", retryable: true, writeState: "unknown", host: "local" },
});
if (extended.ok) assert.fail();
const code: UpdateCode | "offline" = extended.error.code;
const offline: typeof extended.error.code = "offline";
assert.equal(code, offline);
const retryable: typeof extended.error.retryable = true;
assert.equal(extended.error.retryable, retryable);
assert.equal(extended.error.host.toUpperCase(), "LOCAL");
assert.equal(extended.error.writeState, "unknown");

const read = await runOperation(documentsRead, { documentId: "absent" }, ports, context);
for (const reply of [read, answerSchema(documentsRead).parse(read)]) {
  if (reply.ok) assert.fail();
  const code: (typeof documentsRead.refusals)[number] = reply.error.code;
  assert.equal(code, "document_not_found");
  // @ts-expect-error Reads have no write outcome.
  const state: string = reply.error.writeState;
  assert.equal(state, undefined);
}

// A generic adapter can report every refusal, including when the operation has no message of its own.
function describe<Op extends OperationContract>(op: Op, raw: unknown): { code: string; message: string; retryable: boolean } {
  const reply = answerSchema(op).parse(raw);
  if (reply.ok) assert.fail();
  return { code: reply.error.code, message: reply.error.message, retryable: reply.error.retryable };
}
assert.equal(describe(documentsUpdateContract, saved).code, "version_conflict");
for (const code of recipesApplyInstall.refusals) {
  const message: string | undefined = recipesApplyInstall.messages?.[code];
  if (message !== undefined) assert.ok(message.length);
}

// A caller may omit a configured subset. With no list, the whole write-state enum is valid.
const options: { writeStates?: readonly ["unknown"] } = {};
const write = defineContract({
  id: "example.write.v1",
  input: z.object({}),
  data: z.object({}),
  refusals: WRITE_REFUSALS,
  writes: true,
  ...options,
  maximumInputBytes: 1024,
  maximumOutputBytes: 1024,
});
const state = writeStateSchema(options).parse("applied");
const reply = answerSchema(write).parse({
  ok: false,
  operationId: write.id,
  error: { code: "internal_error", message: "Check failed", retryable: false, writeState: state },
});
if (reply.ok) assert.fail();
const applied: typeof state = "applied";
const outcome: typeof reply.error.writeState = applied;
assert.equal(reply.error.writeState, outcome);
