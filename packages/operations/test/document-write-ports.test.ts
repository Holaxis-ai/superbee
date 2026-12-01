// The ports every write that saves a document shares: a Kind registry the door already loaded,
// and a clock the door fixes; and the door's check of an update's or replace's candidate.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { loadKinds } from "@superbee/core/kinds-load";
import type { OkfDocument, StorageBackend } from "@superbee/core/storage";
import {
  OperationRefusal,
  documentsCreate,
  documentsReplace,
  documentsUpdate,
  refusalFor,
  runOperation,
  type CandidateCheck,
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

/** A bundle whose stored Task now fails its Kind (an owner became required), so every change to
 * it answers a Kind finding unless something refuses first. */
async function failingKind(): Promise<{ store: MemoryBackend; version: string }> {
  const { store, version } = await bundle();
  await store.write("conventions/task", convention(["owner"]));
  return { store, version };
}

const changes = (version: string) =>
  [
    [documentsUpdate, { documentId: "tasks/a", expectedVersion: version, setFields: { stage: "x" } }, { stage: "x", title: "A" }],
    [documentsUpdate, { documentId: "tasks/a", expectedVersion: version, fieldAction: { action: "add", field: "tags", value: "t" } }, { tags: ["t"], title: "A" }],
    [documentsReplace, { documentId: "tasks/a", expectedVersion: version, frontmatter: { type: "Task", title: "B" }, body: "new" }, { title: "B" }],
  ] as const;

test("a door's candidate check sees the stored document and the candidate, and refuses before the Kind check", async () => {
  const { store, version } = await failingKind();
  for (const [operation, input, fields] of changes(version)) {
    const seen: [OkfDocument, OkfDocument][] = [];
    const checkCandidate: CandidateCheck = (stored, candidate) => {
      seen.push([stored, candidate]);
      throw new OperationRefusal("outside_limit", "Not yours to change.");
    };
    // The door's own code, not one the contract lists: the door reads the run's refusal itself.
    const refused = await (operation.run as (...args: unknown[]) => Promise<unknown>)({ store, checkCandidate }, input, context()).then(
      () => assert.fail("saved"),
      (error: unknown) => error,
    );
    assert.ok(refused instanceof OperationRefusal);
    assert.equal(refused.code, "outside_limit");
    assert.equal(refused.answerMessage, "Not yours to change.");
    assert.equal(refused.details?.writeState, "not_applied");
    // The door maps its own code and names no state: the answer keeps the refusal's `not_applied`.
    const refuse = (error: unknown) =>
      error instanceof OperationRefusal && error.code === "outside_limit"
        ? { ok: false as const, operationId: operation.id, error: { code: "outside_limit", message: "Not yours to change.", retryable: false } }
        : undefined;
    assert.deepEqual(refusalFor(operation, refused, context(), { refuse }).error, {
      code: "outside_limit",
      message: "Not yours to change.",
      retryable: false,
      writeState: "not_applied",
    });
    assert.equal(seen.length, 1);
    const [stored, candidate] = seen[0]!;
    assert.deepEqual(stored, (await store.read("tasks/a")).doc);
    assert.equal(candidate.id, "tasks/a");
    assert.equal(candidate.frontmatter.type, "Task");
    for (const [field, value] of Object.entries(fields)) assert.deepEqual(candidate.frontmatter[field], value);
    // A listed code answers as the operation's own refusal, saying nothing was saved.
    const answer = await runOperation(operation as typeof documentsUpdate, input, {
      store,
      checkCandidate: () => {
        throw new OperationRefusal("invalid_input", undefined, { writeState: "unknown" });
      },
    }, context());
    assert.deepEqual(
      [answer.ok, (answer as { error: { code: string; writeState: string } }).error.code, (answer as { error: { writeState: string } }).error.writeState],
      [false, "invalid_input", "not_applied"],
    );
    assert.equal((await store.read("tasks/a")).version, version);
    // A check that passes leaves the Kind to answer.
    const kind = await runOperation(operation as typeof documentsUpdate, input, { store, checkCandidate: () => {} }, context());
    assert.equal((kind as { error: { code: string } }).error.code, "validation_failed");
  }
});

test("a door's candidate check gets copies, and a passing check changes nothing about the save", async () => {
  for (const [operation, input] of changes((await bundle()).version)) {
    const plain = await bundle();
    const checked = await bundle();
    const vandal: CandidateCheck = async (stored, candidate) => {
      stored.frontmatter.title = "changed";
      candidate.frontmatter.title = "changed";
      candidate.body = "changed";
    };
    const run = (store: MemoryBackend, ports: object) =>
      runOperation(operation as typeof documentsUpdate, { ...input, expectedVersion: plain.version }, { store, ...ports }, context());
    const [one, two] = [await run(plain.store, {}), await run(checked.store, { checkCandidate: vandal })];
    assert.deepEqual(two, one);
    assert.deepEqual((await checked.store.read("tasks/a")).doc, (await plain.store.read("tasks/a")).doc);
  }
});

test("a write that lands while the door checks is a version conflict: no unchecked candidate is saved", async () => {
  for (const [operation, input] of changes((await bundle()).version)) {
    const { store, version } = await bundle();
    let checks = 0;
    const checkCandidate: CandidateCheck = async () => {
      checks++;
      await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "Moved" }, body: "" });
    };
    const answer = await runOperation(operation as typeof documentsUpdate, { ...input, expectedVersion: version }, { store, checkCandidate }, context());
    const { error } = answer as { error: { code: string; writeState: string } };
    assert.deepEqual([error.code, error.writeState], ["version_conflict", "not_applied"]);
    assert.equal(checks, 1);
    assert.equal((await store.read("tasks/a")).doc.frontmatter.title, "Moved");
  }
});
