/**
 * What each document-write door answers when the bundle root changes edition after Core chose the
 * write's rules and before the storage write: nothing saved, said as an edition change.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import type { OperationContext } from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const MESSAGE = "The bundle edition changed. Retry against its current declaration.";
const TASK = { type: "Convention", title: "Task", governs: "Task", fields: { required: ["stage"], optional: ["owner"], values: { stage: ["open", "done"] } } };

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-12-04T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

const root = (edition: string | null) =>
  edition === null ? "---\ntitle: Board\n---\n" : `---\nokf_version: '${edition}'\n---\n`;

async function bundle(edition: string) {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", root(edition));
  await store.write("conventions/task", { id: "conventions/task", frontmatter: TASK, body: "Tasks.\n" });
  const version = await store.write("tasks/a", {
    id: "tasks/a",
    frontmatter: { type: "Task", title: "A", stage: "open", generated: { by: "process:writer", at: "2026-11-01T00:00:00Z" } },
    body: "Body.\n",
  });
  await store.write("plans/p", { id: "plans/p", frontmatter: { type: "Plan", title: "P" }, body: "" });
  return { store, version };
}

/** Snapshot of every document's version. */
async function versions(store: StorageBackend): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of await store.list()) out[id] = (await store.read(id)).version;
  return out;
}

/** The store's first `write` (or `delete`) moves the root to `to` just before it runs. */
function flipFirst(store: MemoryBackend, to: string | null): void {
  let flipped = false;
  const flip = async () => {
    if (flipped) return;
    flipped = true;
    await store.writeReserved("", "index.md", root(to));
  };
  const write = store.write.bind(store);
  const remove = store.delete.bind(store);
  store.write = async (...args) => { await flip(); return write(...args); };
  store.delete = async (...args) => { await flip(); return remove(...args); };
}

const answer = (id: string, input: Record<string, unknown>, store: StorageBackend) =>
  localOperations.find(({ contract }) => contract.id === id)!.answer(input, localPorts(store, { actor: "human:ada" }), context()) as Promise<{
    ok: boolean;
    error?: { code: string; message: string; writeState: string };
  }>;

const CASES: { operation: string; code: string; from: string; to: string | null; input: (version: string) => Record<string, unknown> }[] = [
  { operation: "documents.create.v1", code: "validation_failed", from: "0.2", to: "0.3",
    input: () => ({ documentId: "tasks/new", expectAbsent: true, frontmatter: { type: "Task", title: "New", stage: "open" }, body: "" }) },
  { operation: "documents.update.v1", code: "version_conflict", from: "0.3", to: "0.2",
    input: () => ({ documentId: "tasks/a", setFields: { stage: "done" } }) },
  { operation: "documents.replace.v1", code: "version_conflict", from: "0.2", to: null,
    input: (version) => ({ documentId: "tasks/a", expectedVersion: version, frontmatter: { type: "Task", title: "A2", stage: "open" }, body: "New.\n" }) },
  { operation: "documents.verify.v1", code: "version_conflict", from: "0.2", to: "0.4",
    input: (version) => ({ documentId: "tasks/a", expectedVersion: version }) },
  { operation: "documents.delete.v1", code: "version_conflict", from: "0.2", to: "0.4",
    input: (version) => ({ documentId: "tasks/a", expectedVersion: version }) },
  { operation: "links.add.v1", code: "version_conflict", from: "0.2", to: "0.3",
    input: (version) => ({ documentId: "tasks/a", to: "plans/p", text: "plan", expectedVersion: version }) },
  { operation: "kinds.change-field.v1", code: "version_conflict", from: "0.2", to: "0.3",
    input: () => ({ kind: "Task", field: "due", action: "add" }) },
];

for (const { operation, code, from, to, input } of CASES) {
  test(`${operation}: a root that changes edition before the write is refused as ${code}, with nothing saved`, async () => {
    const { store, version } = await bundle(from);
    const before = await versions(store);
    flipFirst(store, to);
    const answered = await answer(operation, input(version), store);
    assert.equal(answered.ok, false, JSON.stringify(answered));
    assert.deepEqual(
      { code: answered.error!.code, message: answered.error!.message, writeState: answered.error!.writeState },
      { code, message: MESSAGE, writeState: "not_applied" },
    );
    assert.deepEqual(await versions(store), before);
  });
}

test("kinds.apply-draft.v1: a root that changes edition before the write is refused as version_conflict, with nothing saved", async () => {
  const { store } = await bundle("0.2");
  const previewed = await answer("kinds.preview-draft.v1", { kind: "Plan" }, store) as unknown as { ok: boolean; data: { planToken: string } };
  assert.equal(previewed.ok, true, JSON.stringify(previewed));
  const before = await versions(store);
  flipFirst(store, "0.4");
  const answered = await answer("kinds.apply-draft.v1", { kind: "Plan", planToken: previewed.data.planToken }, store);
  assert.equal(answered.ok, false, JSON.stringify(answered));
  assert.deepEqual(
    { code: answered.error!.code, message: answered.error!.message, writeState: answered.error!.writeState },
    { code: "version_conflict", message: MESSAGE, writeState: "not_applied" },
  );
  assert.deepEqual(await versions(store), before);
});
