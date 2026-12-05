/**
 * A door that has already read the bundle's edition hands it to a write (`edition`): the write
 * decides on it without reading the root again, and storage refuses it if the root declares
 * another edition by then. Without it, the write reads the root itself.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OperationContext } from "../dist/index.js";
import { documentsCreate, documentsUpdate, runOperation } from "../dist/index.js";

const MESSAGE = "The bundle edition changed. Retry against its current declaration.";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-12-05T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

async function store(edition: string) {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", `---\nokf_version: '${edition}'\n---\n`);
  let rootReads = 0;
  const readReserved = backend.readReserved.bind(backend);
  backend.readReserved = async (folder, name) => {
    if (folder === "" && name === "index.md") rootReads += 1;
    return readReserved(folder, name);
  };
  return { backend, rootReads: () => rootReads };
}

const create = { documentId: "notes/a", expectAbsent: true, frontmatter: { type: "Note", title: "A" }, body: "Body.\n" };

test("a write given the door's edition does not read the root to decide, and saves", async () => {
  const { backend, rootReads } = await store("0.2");
  const answer = await runOperation(documentsCreate, create, { store: backend, edition: "0.2", actor: "human:ada" }, context());
  assert.equal(answer.ok, true);
  const decided = rootReads();
  const { backend: other, rootReads: otherReads } = await store("0.2");
  assert.equal((await runOperation(documentsCreate, create, { store: other, actor: "human:ada" }, context())).ok, true);
  assert.equal(otherReads(), decided + 1);
});

test("a door's edition the root no longer declares is refused at storage, and nothing is written", async () => {
  const { backend } = await store("0.3");
  const created = await runOperation(documentsCreate, create, { store: backend, edition: "0.2", actor: "human:ada" }, context());
  assert.equal(created.ok, false);
  assert.deepEqual(created.ok ? undefined : [created.error.code, created.error.message, created.error.writeState], ["validation_failed", MESSAGE, "not_applied"]);
  assert.equal(await backend.exists("notes/a"), false);

  const version = await backend.write("notes/b", { id: "notes/b", frontmatter: { type: "Note", title: "B" }, body: "" });
  const updated = await runOperation(documentsUpdate, { documentId: "notes/b", expectedVersion: version, setFields: { title: "B2" } }, { store: backend, edition: "0.2", actor: "human:ada" }, context());
  assert.equal(updated.ok, false);
  assert.deepEqual(updated.ok ? undefined : [updated.error.code, updated.error.message], ["version_conflict", MESSAGE]);
  assert.equal((await backend.read("notes/b")).version, version);
});
