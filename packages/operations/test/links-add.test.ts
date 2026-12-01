import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { OperationRefusal, answerSchema, linksAdd, linksAddContract, runOperation, type OperationContext } from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const NOW = "2026-12-01T12:00:00.000Z";
const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const TASK = {
  type: "Convention",
  title: "Task",
  governs: "Task",
  fields: { required: ["stage"], values: { stage: ["open", "done"] } },
  links: { "depends on": "Task" },
};

async function bundle(edition = "0.2") {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  await store.write("conventions/task", { id: "conventions/task", frontmatter: TASK, body: "" });
  await store.write("people/ada", { id: "people/ada", frontmatter: { type: "Person", title: "Ada" }, body: "" });
  await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", title: "A", stage: "open" }, body: "" });
  const version = await store.write("tasks/b", {
    id: "tasks/b",
    frontmatter: { type: "Task", title: "B", stage: "open" },
    body: "First step.\n\n",
  });
  return { store, version };
}

const run = (store: MemoryBackend | FilesystemBackend, input: unknown, ports: Record<string, unknown> = {}, extra: Partial<OperationContext> = {}) =>
  runOperation(linksAdd, input, { store, actor: "human:ada", ...ports }, context(extra));
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  assert.ok(answerSchema(linksAddContract).safeParse(answer).success, JSON.stringify(answer));
  return (answer as { data: any }).data;
};
const refused = (code: string, details: Record<string, unknown> = {}, writeState = "not_applied") => ({
  ok: false,
  operationId: "links.add.v1",
  error: { code, message: (linksAddContract.messages as Record<string, string>)[code], retryable: false, writeState, ...details },
});
const issue = (at: string, message: string) => refused("invalid_input", { inputIssues: [{ path: at, message }] });

test("a link is appended to the body at the read version, and the same link again changes nothing", async () => {
  const { store, version } = await bundle();
  const added = data(await run(store, { documentId: "tasks/b", to: "tasks/a", text: "depends on", expectedVersion: version }));
  assert.deepEqual(
    { ...added, version: undefined },
    { documentId: "tasks/b", version: undefined, changed: true, to: "tasks/a", href: "a.md", text: "depends on" },
  );
  const stored = await store.read("tasks/b");
  assert.equal(stored.version, added.version);
  assert.equal(stored.doc.body, "First step.\n\n[depends on](a.md)\n");
  assert.equal(stored.doc.frontmatter.superbee_updated_by, "human:ada");
  const again = data(await run(store, { documentId: "tasks/b", to: "tasks/a", text: "depends on" }));
  assert.equal(again.changed, false);
  assert.equal(again.version, added.version);
  // Other text to the same target is another link.
  const other = data(await run(store, { documentId: "tasks/b", to: "tasks/a", text: "blocks" }));
  assert.equal(other.changed, true);
  assert.equal((await store.read("tasks/b")).doc.body, "First step.\n\n[depends on](a.md)\n\n[blocks](a.md)\n");
});

test("text defaults to the target id, trimmed text is kept, and a blank one is the default", async () => {
  const { store } = await bundle();
  assert.equal(data(await run(store, { documentId: "tasks/b", to: "tasks/a" })).text, "tasks/a");
  assert.equal(data(await run(store, { documentId: "tasks/b", to: "people/ada", text: "  owner " })).text, "owner");
  assert.equal(data(await run(store, { documentId: "tasks/b", to: "people/ada", text: "  " })).text, "people/ada");
});

test("Core's findings ride on the receipt: a missing target and a declared link type to the wrong Kind", async () => {
  const { store } = await bundle();
  const absent = data(await run(store, { documentId: "tasks/b", to: "tasks/later" }));
  assert.deepEqual(absent.warnings, [{ code: "LINK_TARGET_ABSENT", severity: "warning", field: "to" }]);
  const wrong = data(await run(store, { documentId: "tasks/b", to: "people/ada", text: "depends on" }));
  assert.deepEqual(wrong.warnings, [{ code: "LINK_TYPE_VIOLATION", severity: "warning", field: "text" }]);
  const variant = data(await run(store, { documentId: "tasks/b", to: "tasks/a", text: "Depends On" }));
  assert.deepEqual(variant.warnings, [{ code: "LINK_TYPE_CASE_VARIANT", severity: "warning", field: "text" }]);
  // No findings on a link that is already there.
  assert.equal(Object.hasOwn(data(await run(store, { documentId: "tasks/b", to: "tasks/later" })), "warnings"), false);
});

test("a link into another bundle is written as okf://alias/id.md, by alias or by href", async () => {
  const { store } = await bundle();
  const byAlias = data(await run(store, { documentId: "tasks/b", to: "notes/x", alias: "other" }));
  assert.deepEqual(
    { ...byAlias, version: undefined },
    {
      documentId: "tasks/b",
      version: undefined,
      changed: true,
      to: "notes/x",
      alias: "other",
      href: "okf://other/notes/x.md",
      text: "notes/x",
      warnings: [{ code: "LINK_ALIAS_UNDECLARED", severity: "warning", field: "alias" }],
    },
  );
  const byHref = data(await run(store, { documentId: "tasks/b", to: "okf://other/notes/x.md" }));
  assert.equal(byHref.changed, false);
  assert.deepEqual(await run(store, { documentId: "tasks/b", to: "okf://other/notes/x.md", alias: "else" }), issue("alias", "The alias differs from the one in the okf:// link."));
});

test("Core's refusals of the link are invalid_input at the input they are about, never quoting it", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(
    await run(store, { documentId: "tasks/b", to: "index" }),
    issue("to", "A bundle's own files (index, log) are never documents and cannot be linked to."),
  );
  assert.deepEqual(await run(store, { documentId: "tasks/b", to: "tasks/a", text: "a]b" }), issue("text", "Link text cannot contain [, ], \\ or a line break."));
  assert.deepEqual(
    await run(store, { documentId: "tasks/b", to: "../a" }),
    issue("to", "Send a document id in this bundle, or an alias with an id in that bundle."),
  );
  assert.deepEqual(await run(store, { documentId: "index", to: "tasks/a" }), issue("documentId", "This id is kept for a bundle's own files (index, log). Choose another id."));
  assert.equal((await store.read("tasks/b")).version, version);
});

test("a missing source, a stale version and a Kind the source breaks are refused with nothing saved", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(await run(store, { documentId: "tasks/none", to: "tasks/a" }), refused("document_not_found"));
  await store.write("tasks/b", { id: "tasks/b", frontmatter: { type: "Task", title: "B", stage: "done" }, body: "Moved.\n" });
  const current = (await store.read("tasks/b")).version;
  assert.deepEqual(
    await run(store, { documentId: "tasks/b", to: "tasks/a", expectedVersion: version }),
    refused("version_conflict", { currentVersion: current }),
  );
  const before = await store.write("tasks/c", { id: "tasks/c", frontmatter: { type: "Task", title: "C" }, body: "" });
  const strict = (await run(store, { documentId: "tasks/c", to: "tasks/a" })) as { ok: false; error: Record<string, any> };
  assert.equal(strict.error.code, "validation_failed");
  assert.equal(strict.error.writeState, "not_applied");
  assert.equal(strict.error.diagnostics.items[0].code, "KIND_FIELD_MISSING");
  assert.equal((await store.read("tasks/c")).version, before);
});

test("the door's candidate check runs on the candidate and refuses before the save", async () => {
  const { store, version } = await bundle();
  const seen: string[] = [];
  const answer = await run(store, { documentId: "tasks/b", to: "tasks/a" }, {
    checkCandidate: (_stored: unknown, candidate: { body: string }) => {
      seen.push(candidate.body);
      throw new OperationRefusal("invalid_input", undefined, { inputIssues: [{ path: "documentId", message: "Not here." }] });
    },
  });
  assert.deepEqual(answer, issue("documentId", "Not here."));
  assert.deepEqual(seen, ["First step.\n\n[tasks/a](a.md)\n"]);
  assert.equal((await store.read("tasks/b")).version, version);
});

test("without expectedVersion, a write that lands first is kept and the link is added onto it", async () => {
  const { store } = await bundle();
  let attempts = 0;
  const checkCandidate = async () => {
    // Another writer saves between this attempt's read and its save, once.
    if (attempts++ === 0)
      await store.write("tasks/b", { id: "tasks/b", frontmatter: { type: "Task", title: "B", stage: "done" }, body: "Other writer.\n" });
  };
  const added = data(await run(store, { documentId: "tasks/b", to: "tasks/a", text: "depends on" }, { checkCandidate }));
  assert.equal(attempts, 2);
  const stored = await store.read("tasks/b");
  assert.equal(stored.version, added.version);
  assert.equal(stored.doc.frontmatter.stage, "done");
  assert.equal(stored.doc.body, "Other writer.\n\n[depends on](a.md)\n");
});

test("onSaved gets Core's result with the stored document it replaced", async () => {
  const { store } = await bundle();
  let saved: any;
  data(await run(store, { documentId: "tasks/b", to: "tasks/a" }, { onSaved: (value: unknown) => void (saved = value) }));
  assert.equal(saved.prior.body, "First step.\n\n");
  assert.equal(saved.doc.body, "First step.\n\n[tasks/a](a.md)\n");
  assert.equal(saved.edition, "0.2");
});

test("on OKF 0.1 a change refreshes the legacy timestamp to the write's instant; a repeat leaves it", async () => {
  const { store } = await bundle("0.1");
  const first = data(await run(store, { documentId: "tasks/b", to: "tasks/a" }));
  assert.equal((await store.read("tasks/b")).doc.frontmatter.timestamp, NOW);
  const again = data(await run(store, { documentId: "tasks/b", to: "tasks/a" }, {}, { now: new Date("2026-12-02T00:00:00.000Z") }));
  assert.equal(again.version, first.version);
});

test("on OKF 0.1 a door that keeps the legacy timestamp leaves it as stored, usable or not", async () => {
  const { store } = await bundle("0.1");
  await store.write("tasks/c", { id: "tasks/c", frontmatter: { type: "Task", title: "C", stage: "open", timestamp: "yesterday" }, body: "" });
  data(await run(store, { documentId: "tasks/c", to: "tasks/a" }, { keepLegacyTimestamp: true }));
  const { doc } = await store.read("tasks/c");
  assert.equal(doc.frontmatter.timestamp, "yesterday");
  assert.match(doc.body, /\[tasks\/a\]\(a\.md\)/);
});

test("a cancelled request saves nothing", async () => {
  const { store, version } = await bundle();
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(store, { documentId: "tasks/b", to: "tasks/a" }, {}, { signal: aborted.signal }), refused("cancelled"));
  assert.equal((await store.read("tasks/b")).version, version);
});

test("the local adapter adds a link in a plain folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "operations-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "tasks"), { recursive: true });
  await writeFile(path.join(root, "index.md"), '---\nokf_version: "0.2"\n---\n');
  await writeFile(path.join(root, "tasks/a.md"), "---\ntype: Note\ntitle: A\n---\nHello.\n");
  const store = new FilesystemBackend(root);
  const operation = localOperations.find((op) => op.contract.id === "links.add.v1")!;
  const answer = await operation.answer({ documentId: "tasks/a", to: "tasks/b", text: "next" }, localPorts(store, { actor: "human:ada" }), context());
  const added = data(answer);
  assert.equal(added.changed, true);
  assert.match(await readFile(path.join(root, "tasks/a.md"), "utf8"), /Hello\.\n\n\[next\]\(b\.md\)\n$/);
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(linksAdd.id, "links.add.v1");
  assert.equal(linksAdd.writes, true);
  assert.deepEqual(linksAdd.writeStates, ["not_applied", "unknown"]);
  assert.deepEqual(linksAdd.refusals, [
    "invalid_input",
    "document_not_found",
    "version_conflict",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
    "document_id_collision",
  ]);
});
