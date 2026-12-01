// The ports every write that saves a document shares: a Kind registry the door already loaded,
// and a clock the door fixes.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { loadKinds } from "@superbee/core/kinds-load";
import type { StorageBackend } from "@superbee/core/storage";
import {
  documentsCreate,
  documentsReplace,
  documentsUpdate,
  runOperation,
  type OperationContext,
} from "../dist/index.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

const convention = (required: string[]) => ({
  id: "conventions/task",
  frontmatter: { type: "Convention", title: "Task", governs: "Task", fields: { required, optional: ["owner", "stage"] } },
  body: "",
});

async function bundle(): Promise<{ store: MemoryBackend; version: string }> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  await store.write("conventions/task", convention([]));
  const version = await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "A" }, body: "" });
  return { store, version };
}

/** A store that counts reads of the conventions folder, where a registry load starts. */
function counting(store: StorageBackend): { store: StorageBackend; loads: () => number } {
  let loads = 0;
  const watched = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (property === "list" && args[0] === "conventions/") loads++;
        return value.apply(target, args);
      };
    },
  });
  return { store: watched, loads: () => loads };
}

test("a door's Kind registry is used as given, and the write loads none", async () => {
  const { store, version } = await bundle();
  // A registry from a bundle whose Task requires an owner: the stored Kind does not.
  const strict = new MemoryBackend();
  await strict.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  await strict.write("conventions/task", convention(["owner"]));
  const kinds = await loadKinds({ root: "/", backend: strict });
  const watched = counting(store);
  const writes = [
    runOperation(documentsCreate, { documentId: "tasks/b", expectAbsent: true, frontmatter: { type: "Task", title: "B" }, body: "" }, { store: watched.store, kinds }, context()),
    runOperation(documentsUpdate, { documentId: "tasks/a", expectedVersion: version, setFields: { stage: "x" } }, { store: watched.store, kinds }, context()),
    runOperation(documentsReplace, { documentId: "tasks/a", expectedVersion: version, frontmatter: { type: "Task", title: "A" }, body: "" }, { store: watched.store, kinds }, context()),
  ];
  for (const answer of await Promise.all(writes)) {
    const { error } = answer as { error: { code: string; diagnostics: { items: { code: string; location: { name: string } }[] } } };
    assert.equal(error.code, "validation_failed");
    assert.deepEqual(error.diagnostics.items.map(({ code, location }) => [code, location.name]), [["KIND_FIELD_MISSING", "owner"]]);
  }
  assert.equal(watched.loads(), 0);
  // Without one, each write loads the bundle's own.
  const own = await runOperation(documentsUpdate, { documentId: "tasks/a", expectedVersion: version, setFields: { stage: "x" } }, { store: watched.store }, context());
  assert.equal(own.ok, true);
  assert.equal(watched.loads(), 1);
});

test("a door's clock stamps the write; without one the request's now does", async () => {
  const { store, version } = await bundle();
  const fixed = new Date("2020-02-02T02:02:02.000Z");
  const clock = () => fixed;
  const create = await runOperation(
    documentsCreate,
    { documentId: "tasks/b", expectAbsent: true, frontmatter: { type: "Task", title: "B" }, body: "" },
    { store, actor: "human:ada", clock },
    context(),
  );
  assert.equal(create.ok, true);
  assert.deepEqual((await store.read("tasks/b")).doc.frontmatter.generated, { by: "human:ada", at: fixed.toISOString() });
  const update = await runOperation(documentsUpdate, { documentId: "tasks/a", expectedVersion: version, setFields: { owner: "ada" } }, { store, actor: "human:ada", clock }, context());
  assert.equal(update.ok, true);
  const updated = await store.read("tasks/a");
  assert.equal((updated.doc.frontmatter.generated as { at: string }).at, fixed.toISOString());
  const replace = await runOperation(
    documentsReplace,
    { documentId: "tasks/a", expectedVersion: updated.version, frontmatter: { type: "Task", title: "A, again" }, body: "" },
    { store, actor: "human:ada" },
    context(),
  );
  assert.equal(replace.ok, true);
  assert.equal(((await store.read("tasks/a")).doc.frontmatter.generated as { at: string }).at, "2026-11-30T12:00:00.000Z");
});
