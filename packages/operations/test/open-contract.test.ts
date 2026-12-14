import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { z } from "zod";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import {
  OperationRefusal,
  OperationStopped,
  answerSchema,
  defineContract,
  defineOperation,
  documentsRead,
  jsonSchema,
  parseInput,
  refusal,
  refusalFor,
  runOperation,
  runParsed,
  seal,
  type OperationContext,
} from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const RUN = ["invalid_input", "result_too_large", "cancelled", "deadline_exceeded", "internal_error"] as const;

// A search-shaped operation: its own port, its own refusal with a retry hint, its own wording.
interface SearchPorts {
  readonly search?: { find(text: string): Promise<string[]> };
}
const searchLike = defineOperation(
  {
    id: "example.search.v1",
    input: z.object({ text: z.string() }).strict(),
    data: z.object({ ids: z.array(z.string()) }).strict(),
    refusals: ["backend_unavailable", ...RUN],
    messages: { backend_unavailable: "Search is not available here." },
    retryable: ["backend_unavailable", "deadline_exceeded"],
    maximumInputBytes: 1024,
    maximumOutputBytes: 1024,
  },
  async (ports: SearchPorts, { text }) => {
    if (!ports.search) throw new OperationRefusal("backend_unavailable");
    const ids = await ports.search.find(text);
    if (ids.length > 3) throw new OperationRefusal("result_too_large", "Too many matches; narrow the text.");
    return { ids };
  },
);

test("a strict client can handle direct, parsed and extended refusals through the public entries", async () => {
  const file = new URL("./fixtures/refusal-consumer.mts", import.meta.url);
  const checked = spawnSync(process.execPath, [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "--strict", "--module", "NodeNext", "--target", "ES2022", "--types", "node", "--noEmit", fileURLToPath(file),
  ], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  await import(file.href);
});

test("an operation refuses with its own code, message and retry hint", async () => {
  assert.deepEqual(await runOperation(searchLike, { text: "a" }, {}, context()), {
    ok: false,
    operationId: "example.search.v1",
    error: { code: "backend_unavailable", message: "Search is not available here.", retryable: true },
  });
  const many = { find: async () => ["a", "b", "c", "d"] };
  assert.deepEqual(await runOperation(searchLike, { text: "a" }, { search: many }, context()), {
    ok: false,
    operationId: "example.search.v1",
    error: { code: "result_too_large", message: "Too many matches; narrow the text.", retryable: false },
  });
  const one = { find: async () => ["a"] };
  assert.deepEqual(await runOperation(searchLike, { text: "a" }, { search: one }, context()), {
    ok: true,
    operationId: "example.search.v1",
    data: { ids: ["a"] },
  });
});

test("a refusal carries the contract's extra error keys after code, message and retryable", () => {
  const write = defineContract({
    id: "example.write.v1",
    input: z.object({ id: z.string() }).strict(),
    data: z.object({ version: z.string() }).strict(),
    refusals: ["version_conflict", "write_outcome_unknown", ...RUN],
    messages: { version_conflict: "The document changed.", write_outcome_unknown: "The write may have saved." },
    error: { currentVersion: z.string().optional() },
    writes: true,
    writeStates: ["not_applied", "unknown"],
    maximumInputBytes: 1024,
    maximumOutputBytes: 1024,
  });
  const answer = refusal(write, "version_conflict", { details: { writeState: "not_applied", currentVersion: "v2" } });
  assert.equal(
    JSON.stringify(answer),
    '{"ok":false,"operationId":"example.write.v1","error":{"code":"version_conflict","message":"The document changed.","retryable":false,"writeState":"not_applied","currentVersion":"v2"}}',
  );
  assert.equal(answerSchema(write).safeParse(answer).success, true);
  const schema = jsonSchema(answerSchema(write)) as { anyOf: Array<{ properties: Record<string, any> }> };
  assert.deepEqual(Object.keys(schema.anyOf[1]!.properties.error.properties), [
    "code",
    "message",
    "retryable",
    "writeState",
    "currentVersion",
  ]);
});

test("refusal() refuses a code the operation does not list", () => {
  assert.throws(() => refusal(documentsRead, "backend_unavailable" as never), /does not list/);
});

test("a contract lists refusals once each, in any order, with a message for each", () => {
  const base = {
    id: "example.order.v1",
    input: z.object({}).strict(),
    data: z.object({}).strict(),
    maximumInputBytes: 10,
    maximumOutputBytes: 10,
  };
  // Not REFUSAL_CODES order: allowed.
  assert.doesNotThrow(() => defineContract({ ...base, refusals: ["internal_error", "invalid_input", "result_too_large", "cancelled", "deadline_exceeded"] }));
  assert.throws(() => defineContract({ ...base, refusals: [...RUN, "invalid_input"] }), /twice/);
  assert.throws(() => defineContract({ ...base, refusals: [...RUN, "busy"] }), /no message for busy/);
  assert.throws(() => defineContract({ ...base, refusals: [...RUN], retryable: ["busy" as never] }), /does not list/);
});

test("a contract refuses an input with an object-level check: such rules live in run", () => {
  const refined = z
    .object({ after: z.string().optional(), order: z.enum(["id", "newest"]).optional() })
    .strict()
    .refine((value) => !(value.after !== undefined && value.order === "newest"));
  assert.throws(
    () =>
      defineContract({
        id: "example.query.v1",
        input: refined,
        data: z.object({}).strict(),
        refusals: [...RUN],
        maximumInputBytes: 10,
        maximumOutputBytes: 10,
      }),
    /object-level check/,
  );
});

// A door's composition, as a hosted door does it: its own key in the input, admission between
// parse and run, its own keys in the answer, its own refusals, then the shared seal.
const DOOR_REFUSALS = ["invalid_input", "bundle_not_found", "backend_unavailable", "document_not_found", "validation_failed", "result_too_large", "cancelled", "deadline_exceeded", "internal_error"] as const;
const doorInput = z.object({ bundleId: z.string(), ...documentsRead.input.shape }).strict();
const doorData = z.object({ ...documentsRead.data.shape, note: z.string().optional() }).strict();
const doorAnswer = answerSchema(documentsRead, { data: doorData, refusals: DOOR_REFUSALS });
class StoreOffline extends Error {}
const doorRefuse = (error: unknown) =>
  error instanceof StoreOffline
    ? { ok: false as const, operationId: documentsRead.id, error: { code: "backend_unavailable", message: "The bundle backend is unavailable.", retryable: true } }
    : undefined;

async function door(input: unknown, store: StorageBackend, note: string, ctx = context()) {
  const parsed = parseInput(documentsRead, input, ctx, { schema: doorInput });
  if (!parsed.ok) return parsed.answer;
  if (parsed.input.bundleId !== "notes.a") return { ok: false, operationId: documentsRead.id, error: { code: "bundle_not_found", message: "The bundle was not found.", retryable: false } };
  try {
    const bare = await runParsed(documentsRead, { store }, { documentId: parsed.input.documentId }, ctx);
    return seal(documentsRead, { ...bare, note }, { schema: doorAnswer });
  } catch (error) {
    return refusalFor(documentsRead, error, ctx, { refuse: doorRefuse });
  }
}

test("a door runs the shared steps around its own admission and keys", async () => {
  const store = new MemoryBackend();
  await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note" }, body: "one\n" });
  const answer = await door({ bundleId: "notes.a", documentId: "notes/one" }, store, "door key");
  assert.equal(answer.ok, true);
  assert.deepEqual(Object.keys((answer as { data: object }).data), ["document", "version", "note"]);
  assert.equal(((await door({ bundleId: "other", documentId: "notes/one" }, store, "")) as any).error.code, "bundle_not_found");
  assert.equal(((await door({ documentId: "notes/one" }, store, "")) as any).error.code, "invalid_input");
});

test("the seal measures the door's whole answer, not only the bare one", async () => {
  const limit = documentsRead.maximumOutputBytes;
  const probe = new MemoryBackend();
  await probe.write("notes/big", { id: "notes/big", frontmatter: {}, body: "" });
  const empty = await door({ bundleId: "notes.a", documentId: "notes/big" }, probe, "");
  const overhead = new TextEncoder().encode(JSON.stringify(empty)).byteLength;
  const store = new MemoryBackend();
  await store.write("notes/big", { id: "notes/big", frontmatter: {}, body: "x".repeat(limit - overhead) });
  assert.equal((await door({ bundleId: "notes.a", documentId: "notes/big" }, store, "")).ok, true);
  // The bare answer still fits; with one more byte of the door's own key, the whole does not.
  assert.equal(((await door({ bundleId: "notes.a", documentId: "notes/big" }, store, "!")) as any).error.code, "result_too_large");
  // And the door's schema is the one checked: a key the door does not declare is internal_error.
  assert.equal(
    (seal(documentsRead, { document: { id: "a", frontmatter: {}, body: "" }, version: `sha256:${"a".repeat(64)}`, extra: 1 }, { schema: doorAnswer }) as any).error.code,
    "internal_error",
  );
});

test("a port or store failure maps through the door, not to internal_error", async () => {
  const offline = { read: async () => Promise.reject(new StoreOffline()) } as unknown as StorageBackend;
  assert.deepEqual(await door({ bundleId: "notes.a", documentId: "notes/one" }, offline, ""), {
    ok: false,
    operationId: "documents.read.v1",
    error: { code: "backend_unavailable", message: "The bundle backend is unavailable.", retryable: true },
  });
});

test("after a write saved, a failing seal or a late failure says the outcome is unknown", () => {
  const write = defineContract({
    id: "example.saved.v1",
    input: z.object({}).strict(),
    data: z.object({ version: z.string(), warnings: z.array(z.string()).optional() }).strict(),
    refusals: ["write_outcome_unknown", ...RUN],
    messages: { write_outcome_unknown: "The write may have saved." },
    // A read in itself: its door writes, and passes `saved` to the seal.
    maximumInputBytes: 64,
    maximumOutputBytes: 120,
  });
  const long = { version: "v1", warnings: ["w".repeat(200)] };
  const receipt = ({ warnings: _warnings, ...rest }: typeof long) => rest;
  assert.deepEqual(seal(write, long, { saved: { code: "write_outcome_unknown", receipt } }), {
    ok: true,
    operationId: "example.saved.v1",
    data: { version: "v1" },
  });
  assert.equal((seal(write, long, { saved: { code: "write_outcome_unknown" } }) as any).error.code, "write_outcome_unknown");
  assert.equal((seal(write, { version: 1 }, { saved: { code: "write_outcome_unknown" } }) as any).error.code, "write_outcome_unknown");
  assert.equal((seal(write, long) as any).error.code, "result_too_large");
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    refusalFor(write, new Error("late"), context({ signal: aborted.signal }), { saved: "write_outcome_unknown" }).error.code,
    "write_outcome_unknown",
  );
});

// An operation that saves inside its own run: the shape every write in this package follows.
const writing = defineOperation(
  {
    id: "example.writing.v1",
    input: z.object({ text: z.string() }).strict(),
    data: z.object({ version: z.string() }).strict(),
    refusals: ["version_conflict", "write_outcome_unknown", ...RUN],
    messages: { version_conflict: "The document changed.", write_outcome_unknown: "The write may have saved." },
    error: { written: z.number().optional() },
    writes: true,
    writeStates: ["not_applied", "partial", "unknown"],
    maximumInputBytes: 64,
    maximumOutputBytes: 128,
  },
  async (ports: { save: (text: string) => Promise<unknown> }, { text }) => {
    const version = await ports.save(text);
    if (text === "conflict") throw new OperationRefusal("version_conflict", undefined, { writeState: "partial", written: 1 });
    return { version } as { version: string };
  },
);

test("a write says so with writes: true, lists the unknown outcome and owns no writeState", () => {
  const base = {
    id: "example.badwrite.v1",
    input: z.object({}).strict(),
    data: z.object({}).strict(),
    refusals: [...RUN, "write_outcome_unknown"],
    maximumInputBytes: 10,
    maximumOutputBytes: 10,
  };
  assert.throws(() => defineContract({ ...base, writes: false as never }), /true or absent/);
  assert.throws(() => defineContract({ ...base, writes: true, refusals: [...RUN] }), /must list write_outcome_unknown/);
  assert.throws(() => defineContract({ ...base, writes: true, error: { writeState: z.string() } }), /runner owns/);
  assert.throws(() => defineContract({ ...base, writes: true, writeStates: ["unknown", "not_applied"] }), /in its order/);
  assert.throws(() => defineContract({ ...base, writes: true, writeStates: ["maybe" as never] }), /subset/);
  assert.throws(() => defineContract({ ...base, writeStates: ["unknown"] }), /only a write/);
  assert.doesNotThrow(() => defineContract({ ...base, writes: true }));
  assert.equal(writing.writes, true);
  assert.equal(documentsRead.writes, undefined);
});

test("a write's refusals say what was saved: not_applied only when known, else unknown, and retry nothing", async () => {
  const save = async () => "v1";
  // Refused input: the operation never ran.
  assert.deepEqual(await runOperation(writing, {}, { save }, context()), {
    ok: false,
    operationId: "example.writing.v1",
    error: { code: "invalid_input", message: "The operation input is invalid.", retryable: false, writeState: "not_applied" },
  });
  assert.deepEqual((await runOperation(writing, { text: "a" }, { save }, context({ deadline: new Date(0) })) as any).error, {
    code: "deadline_exceeded",
    message: "The operation deadline was exceeded.",
    retryable: false,
    writeState: "not_applied",
  });
  assert.deepEqual(refusal(writing, "write_outcome_unknown").error, {
    code: "write_outcome_unknown",
    message: "The write may have saved.",
    retryable: false,
    writeState: "unknown",
  });
  // An error the operation did not classify may have followed a save.
  const broken = async () => Promise.reject(new Error("offline"));
  assert.deepEqual((await runOperation(writing, { text: "a" }, { save: broken }, context()) as any).error, {
    code: "internal_error",
    message: "The operation could not be completed.",
    retryable: false,
    writeState: "unknown",
  });
  // A request that runs out while writing: unknown, and a write's deadline is not retryable.
  const late = { save: async () => Promise.reject(new OperationStopped("deadline_exceeded")) };
  assert.deepEqual((await runOperation(writing, { text: "a" }, late, context()) as any).error, {
    code: "deadline_exceeded",
    message: "The operation deadline was exceeded.",
    retryable: false,
    writeState: "unknown",
  });
  // A door's own code for an unclassified failure says unknown, and is not retryable.
  const offline = (error: unknown) =>
    error instanceof Error && error.message === "offline"
      ? { ok: false as const, operationId: writing.id, error: { code: "backend_unavailable", message: "Offline.", retryable: true } }
      : undefined;
  assert.deepEqual(refusalFor(writing, new Error("offline"), context(), { refuse: offline }).error, {
    code: "backend_unavailable",
    message: "Offline.",
    retryable: false,
    writeState: "unknown",
  });
  // A write contract may still name an explicit retry exception.
  const retrying = defineContract({ ...writing, id: "example.retrying.v1", retryable: ["deadline_exceeded"] });
  assert.equal(refusal(retrying, "deadline_exceeded").error.retryable, true);
});

test("a write that saved is never answered as stopped, nor as nothing saved when its answer fails", async () => {
  const controller = new AbortController();
  // The request is cancelled while the write saves: the answer is still the saved write.
  const saveThenCancel = async () => {
    controller.abort();
    return "v1";
  };
  assert.deepEqual(await runOperation(writing, { text: "a" }, { save: saveThenCancel }, context({ signal: controller.signal })), {
    ok: true,
    operationId: "example.writing.v1",
    data: { version: "v1" },
  });
  // Its own refusal, which says what was saved, wins over the stopped request.
  const late = new AbortController();
  const conflict = await runOperation(writing, { text: "conflict" }, { save: async () => (late.abort(), "v1") }, context({ signal: late.signal }));
  assert.deepEqual((conflict as any).error, {
    code: "version_conflict",
    message: "The document changed.",
    retryable: false,
    writeState: "partial",
    written: 1,
  });
  // An answer that fails its own check after saving says the outcome is unknown.
  for (const version of [1, "v".repeat(100)]) {
    const answer = await runOperation(writing, { text: "a" }, { save: async () => version }, context());
    assert.deepEqual((answer as any).error, {
      code: "write_outcome_unknown",
      message: "The write may have saved.",
      retryable: false,
      writeState: "unknown",
    });
  }
});

test("a door's own bounds and its `thrown` hook: Infinity measures nothing, and the failure behind a refusal reaches the door", async () => {
  const store = new MemoryBackend();
  const body = "x".repeat(1024 * 1024 + 1);
  await store.write("notes/big", { id: "notes/big", frontmatter: { type: "Note" }, body });
  // Over the contract's 1 MiB answer bound: refused with it, answered with a door bound of Infinity.
  assert.equal(((await runOperation(documentsRead, { documentId: "notes/big" }, { store }, context())) as any).error.code, "result_too_large");
  const whole = await runOperation(documentsRead, { documentId: "notes/big" }, { store }, context(), {
    maximumInputBytes: Infinity,
    maximumOutputBytes: Infinity,
  });
  assert.ok(whole.ok && whole.data.document.body.startsWith(body));
  // Past the canonical JSON's value bound too: an unmeasured answer is only checked against its schema.
  const many = { type: "Note", items: Array.from({ length: 10_001 }, (_, index) => index) };
  await store.write("notes/many", { id: "notes/many", frontmatter: many, body: "" });
  assert.equal(((await runOperation(documentsRead, { documentId: "notes/many" }, { store }, context())) as any).error.code, "result_too_large");
  assert.ok((await runOperation(documentsRead, { documentId: "notes/many" }, { store }, context(), { maximumOutputBytes: Infinity })).ok);
  // The error the read threw, before it became the refusal.
  const thrown: unknown[] = [];
  const missing = await runOperation(documentsRead, { documentId: "notes/absent" }, { store }, context(), { thrown: (error) => thrown.push(error) });
  assert.equal((missing as any).error.code, "document_not_found");
  assert.equal(thrown.length, 1);
  assert.equal((thrown[0] as { code?: string }).code, "ENOENT");
  // A refused input threw nothing.
  await runOperation(documentsRead, { documentId: "../x" }, { store }, context(), { thrown: (error) => thrown.push(error) });
  assert.equal(thrown.length, 1);
});
