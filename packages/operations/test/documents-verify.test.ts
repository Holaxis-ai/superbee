// `documents.verify.v1`: the verifier and the instant come from the door, never from input; the
// write is a compare-and-swap at the version read, checked strictly against the Kind.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { supportedEditionsText } from "@superbee/core/okf-authoring";
import { TRUST_TIERS as CORE_TRUST_TIERS } from "@superbee/core/verification";
import {
  OperationRefusal,
  TRUST_TIERS,
  answerSchema,
  documentsUpdate,
  documentsVerify,
  documentsVerifyContract,
  runOperation,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";
import { operationTool } from "../dist/tools.js";

const NOW = "2026-12-01T12:00:00.000Z";
const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const TASK = { type: "Convention", title: "Task", governs: "Task", fields: { required: ["stage"], values: { stage: ["open", "done"] } } };
const GENERATED = { by: "process:writer", at: "2026-11-01T00:00:00Z" };

async function bundle(edition = "0.2") {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  await store.write("conventions/task", { id: "conventions/task", frontmatter: TASK, body: "" });
  const version = await store.write("tasks/a", {
    id: "tasks/a",
    frontmatter: { type: "Task", title: "A", stage: "open", ...(edition === "0.1" ? {} : { generated: GENERATED }) },
    body: "Body.\n",
  });
  return { store, version };
}

const run = (store: MemoryBackend, input: unknown, ports: Record<string, unknown> = {}, extra: Partial<OperationContext> = {}) =>
  runOperation(documentsVerify, input, { store, actor: "human:ada", ...ports }, context(extra));
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  assert.ok(answerSchema(documentsVerifyContract).safeParse(answer).success, JSON.stringify(answer));
  return (answer as { data: any }).data;
};
const refused = (code: string, details: Record<string, unknown> = {}) => ({
  ok: false,
  operationId: "documents.verify.v1",
  error: { code, message: (documentsVerifyContract.messages as Record<string, string>)[code], retryable: false, writeState: "not_applied", ...details },
});

test("the door's actor is the verifier and its clock the instant; body and other fields stay", async () => {
  for (const edition of ["0.2", "0.3"]) {
    const { store, version } = await bundle(edition);
    const verified = data(await run(store, { documentId: "tasks/a", expectedVersion: version }));
    assert.deepEqual(
      { ...verified, version: undefined },
      { documentId: "tasks/a", version: undefined, changed: true, trust: "human-reviewed", verified: { count: 1, latestAt: NOW } },
      edition,
    );
    const { doc, version: stored } = await store.read("tasks/a");
    assert.equal(stored, verified.version);
    assert.deepEqual(doc.frontmatter.verified, [{ by: "human:ada", at: NOW }]);
    assert.deepEqual(doc.frontmatter.generated, GENERATED);
    assert.equal(doc.frontmatter.superbee_updated_by, "human:ada");
    assert.equal(doc.body, "Body.\n");
  }
});

test("a writer clock at or behind a review refuses a 0.3 edit before storage", async () => {
  for (const edition of ["0.2", "0.3"]) {
    const { store, version } = await bundle(edition);
    const documentId = "tasks/a";
    const reviewed = data(await run(store, { documentId, expectedVersion: version }));
    const update = (delta: number) => runOperation(documentsUpdate,
      { documentId, body: "Revised.\n", expectedVersion: reviewed.version },
      { store, actor: "process:writer" }, context({ now: new Date(Date.parse(NOW) + delta) }));
    if (edition === "0.3") {
      for (const delta of [-1000, 0]) {
        const answer = await update(delta);
        assert.equal(answer.ok, false);
        if (!answer.ok) assert.equal(answer.error.writeState, "not_applied");
        assert.equal((await store.read(documentId)).version, reviewed.version);
      }
    }
    assert.equal((await update(edition === "0.3" ? 1 : 0)).ok, true);
  }
});

test("who and when are never input: a by, at or verified key is refused, nothing saved", async () => {
  const { store, version } = await bundle();
  for (const extra of [{ by: "human:eve" }, { at: "2020-01-01T00:00:00Z" }, { verified: [{ by: "human:eve" }] }, { actor: "human:eve" }]) {
    const answer = await run(store, { documentId: "tasks/a", ...extra });
    assert.equal((answer as any).ok, false);
    assert.equal((answer as any).error.code, "invalid_input", JSON.stringify(extra));
  }
  assert.equal((await store.read("tasks/a")).version, version);
});

test("the same verifier at the same instant again changes nothing; another verifier or instant appends", async () => {
  const { store } = await bundle();
  const first = data(await run(store, { documentId: "tasks/a" }));
  const again = data(await run(store, { documentId: "tasks/a" }));
  assert.equal(again.changed, false);
  assert.equal(again.version, first.version);
  const machine = data(await run(store, { documentId: "tasks/a" }, { actor: "process:checker" }));
  assert.deepEqual([machine.changed, machine.trust, machine.verified.count], [true, "human-reviewed", 2]);
  const later = data(await run(store, { documentId: "tasks/a" }, { clock: () => new Date("2026-12-02T00:00:00Z") }));
  assert.deepEqual(later.verified, { count: 3, latestAt: "2026-12-02T00:00:00.000Z" });
});

test("a stale expectedVersion is a conflict naming the current version; without one, each attempt saves at its read", async () => {
  const { store, version } = await bundle();
  const moved = await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "B", stage: "open", generated: GENERATED }, body: "Body.\n" }, { expectedVersion: version });
  assert.deepEqual(await run(store, { documentId: "tasks/a", expectedVersion: version }), refused("version_conflict", { currentVersion: moved }));
  // Another writer changes the document after every read: the attempts run out, nothing saved.
  let reads = 0;
  const contended = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "read") return typeof value === "function" ? value.bind(target) : value;
      return async (id: string) => {
        const answer = await target.read(id);
        if (id === "tasks/a") {
          reads += 1;
          await target.write(id, { ...answer.doc, frontmatter: { ...answer.doc.frontmatter, title: `T${reads}` } });
        }
        return answer;
      };
    },
  });
  const raced = await runOperation(documentsVerify, { documentId: "tasks/a" }, { store: contended, actor: "human:ada" }, context());
  assert.equal((raced as any).error.code, "version_conflict");
  assert.equal((await store.read("tasks/a")).doc.frontmatter.verified, undefined);
});

test("refusals: missing document, OKF 0.1, no or unusable verifier, a document failing its Kind, an unreadable verified", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(await run(store, { documentId: "tasks/none" }), refused("document_not_found"));
  assert.deepEqual(await run((await bundle("0.1")).store, { documentId: "tasks/a" }), refused("verification_unsupported"));
  assert.deepEqual(await run(store, { documentId: "tasks/a" }, { actor: undefined }), refused("verifier_refused"));
  assert.deepEqual(await run(store, { documentId: "tasks/a" }, { actor: "ada" }), refused("verifier_refused"));
  assert.equal((await store.read("tasks/a")).version, version);

  await store.write("tasks/b", { id: "tasks/b", frontmatter: { type: "Task", title: "B", generated: GENERATED }, body: "" });
  const invalid = await run(store, { documentId: "tasks/b" });
  assert.equal((invalid as any).error.code, "validation_failed");
  assert.equal((invalid as any).error.diagnostics.items[0].code, "KIND_FIELD_MISSING");
  assert.equal((await store.read("tasks/b")).doc.frontmatter.verified, undefined);

  await store.write("tasks/c", { id: "tasks/c", frontmatter: { type: "Task", title: "C", stage: "open", verified: "yes" }, body: "" });
  assert.deepEqual(await run(store, { documentId: "tasks/c" }), refused("validation_failed"));
  assert.equal((await store.read("tasks/c")).doc.frontmatter.verified, "yes");
  assert.deepEqual(await run(store, { documentId: "index" }), refused("invalid_input", {
    inputIssues: [{ path: "documentId", message: "This id is kept for a bundle's own files (index, log). Choose another id." }],
  }));
});

test("the door's checkCandidate sees the candidate with the event and refuses before the save", async () => {
  const { store, version } = await bundle();
  let seen: unknown;
  const answer = await run(store, { documentId: "tasks/a" }, {
    checkCandidate: (_stored: unknown, candidate: { frontmatter: Record<string, unknown> }) => {
      seen = candidate.frontmatter.verified;
      throw new OperationRefusal("invalid_input", "held");
    },
  });
  assert.deepEqual(seen, [{ by: "human:ada", at: NOW }]);
  assert.deepEqual((answer as any).error, { code: "invalid_input", message: "held", retryable: false, writeState: "not_applied" });
  assert.equal((await store.read("tasks/a")).version, version);
});

test("onSaved gets the whole result and the stored document it replaced", async () => {
  const { store } = await bundle();
  let saved: any;
  data(await run(store, { documentId: "tasks/a" }, { onSaved: (write: unknown) => void (saved = write) }));
  assert.equal(saved.edition, "0.2");
  assert.equal(saved.prior.frontmatter.verified, undefined);
  assert.deepEqual(saved.doc.frontmatter.verified, [{ by: "human:ada", at: NOW }]);
});

test("the local ports run it with the door's actor; the tools table has its row; the tiers are Core's", async () => {
  const { store } = await bundle();
  const local = localOperations.find(({ contract }) => contract.id === "documents.verify.v1")!;
  const answer = await local.answer({ documentId: "tasks/a" }, localPorts(store, { actor: "human:ada" }), context());
  assert.equal(data(answer).trust, "human-reviewed");
  assert.equal((await local.answer({ documentId: "tasks/a" }, localPorts(store), context()) as any).error.code, "verifier_refused");
  assert.equal(operationTool("documents.verify.v1")?.toolName, "verify_document");
  assert.deepEqual(TRUST_TIERS, CORE_TRUST_TIERS);
});

test("edition support: verification needs OKF 0.2 or 0.3, and the refusal says so", async () => {
  // The contract and tool table load without Core, so their words are written out; they must name Core's list.
  assert.equal((documentsVerifyContract.messages as Record<string, string>).verification_unsupported,
    `This bundle's OKF edition defines no verification events (they need OKF ${supportedEditionsText("verification", "or")}); nothing was saved.`);
  // So does the tool's description, which doors publish as is.
  assert.ok(operationTool("documents.verify.v1")!.description.endsWith(` Needs an OKF ${supportedEditionsText("verification", "or")} bundle.`));
  const declared: Record<string, string | undefined> = { "0.1": "0.1", "0.2": "0.2", "0.3": "0.3", undeclared: undefined, unknown: "0.4" };
  const expected: Record<string, string> = { "0.1": "verification_unsupported", "0.2": "ok", "0.3": "ok", undeclared: "verification_unsupported", unknown: "verification_unsupported" };
  for (const [edition, value] of Object.entries(declared)) {
    const { store } = await bundle(value === "0.1" || value === undefined ? "0.1" : "0.2");
    if (value !== "0.1") await store.writeReserved("", "index.md", value === undefined ? "---\ntitle: Root\n---\n" : `---\nokf_version: "${value}"\n---\n`);
    const answer = await run(store, { documentId: "tasks/a" }) as { ok: boolean; error?: { code: string } };
    assert.equal(answer.ok ? "ok" : answer.error!.code, expected[edition], edition);
  }
});
