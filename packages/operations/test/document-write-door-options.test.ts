// What a door may set on a write beyond the store: the full saved result (`onSaved`) and whether the
// person approved dropping links (`links: "replace"`). Everything else is one behavior on every
// door: `timestamp` is managed, a link's text may change, a truncated preview is refused, and the
// type may change to one whose Kind the result satisfies.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import {
  OperationRefusal,
  documentsCreate,
  documentsReplace,
  documentsUpdate,
  runOperation,
  type OperationContext,
  type SavedWrite,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const NOW = "2026-11-30T12:00:00.000Z";
const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

const BODY = "See [A](/notes/a.md).\n\nMore.\n";

async function bundle(edition: "0.1" | "0.2" | "0.3" = "0.2") {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  await store.write("conventions/note", {
    id: "conventions/note",
    frontmatter: { type: "Convention", title: "Note", governs: "Note", fields: { required: [], optional: ["owner"] } },
    body: "",
  });
  const version = await store.write("notes/one", {
    id: "notes/one",
    frontmatter: { type: "Note", title: "One", ...(edition === "0.1" ? { timestamp: "2026-01-01T00:00:00.000Z" } : {}) },
    body: BODY,
  });
  return { store, version };
}

const code = (answer: unknown) => (answer as { error?: { code: string; diagnostics?: { items: { code: string }[] } } }).error;

test("onSaved receives Core's whole result, the stored document it replaced and the edition; the answer is unchanged", async () => {
  const { store, version } = await bundle();
  const seen: SavedWrite[] = [];
  const onSaved = (saved: SavedWrite) => void seen.push(saved);

  const created = await runOperation(
    documentsCreate,
    { documentId: "notes/two", expectAbsent: true, frontmatter: { type: "Note", title: "Two", extra: "x" }, body: "Two.\n" },
    { store, onSaved },
    context(),
  );
  const plain = await runOperation(
    documentsCreate,
    { documentId: "notes/three", expectAbsent: true, frontmatter: { type: "Note", title: "Three", extra: "x" }, body: "Three.\n" },
    { store },
    context(),
  );
  // The wire carries codes only, the same with or without the port.
  assert.deepEqual((created as { data: { warnings: unknown } }).data.warnings, (plain as { data: { warnings: unknown } }).data.warnings);
  const [create] = seen;
  assert.equal(create!.prior, undefined);
  assert.equal(create!.edition, "0.2");
  assert.equal(create!.changed, true);
  assert.equal(create!.doc.id, "notes/two");
  assert.equal(create!.version, (await store.read("notes/two")).version);
  assert.equal(typeof create!.warnings[0]?.message, "string", "Core's warning keeps its message");

  const updated = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { owner: "ada" } }, { store, onSaved }, context());
  assert.equal(updated.ok, true);
  assert.equal(seen[1]!.prior?.frontmatter.owner, undefined);
  assert.equal(seen[1]!.prior?.body, BODY);
  assert.equal(seen[1]!.doc.frontmatter.owner, "ada");

  // A write that changes nothing is reported too, at the stored version.
  const current = (await store.read("notes/one")).version;
  await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: current, setFields: { owner: "ada" } }, { store, onSaved }, context());
  assert.equal(seen[2]!.changed, false);
  assert.equal(seen[2]!.version, current);

  const replaced = await runOperation(
    documentsReplace,
    { documentId: "notes/one", expectedVersion: current, frontmatter: { type: "Note", title: "One again" }, body: BODY },
    { store, onSaved },
    context(),
  );
  assert.equal(replaced.ok, true);
  assert.equal(seen[3]!.prior?.frontmatter.owner, "ada");
  assert.equal(seen[3]!.doc.frontmatter.title, "One again");
});

test("a field action hands onSaved its whole scope, beyond the receipt's bound of 16 source ids", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  const sources = Array.from({ length: 20 }, (_, index) => ({ resource: `https://example.com/${index}`, id: `s${index}` }));
  const version = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note", title: "One", sources }, body: "" });
  let saved: SavedWrite | undefined;
  const answer = await runOperation(
    documentsUpdate,
    { documentId: "notes/one", expectedVersion: version, fieldAction: { action: "replace-all", field: "sources", value: [] } },
    { store, onSaved: (report: SavedWrite) => void (saved = report) },
    context(),
  );
  assert.equal(answer.ok, true);
  const receipt = (answer as { data: { scope: { affectedSourceIds?: string[]; truncated: boolean } } }).data.scope;
  assert.equal(receipt.affectedSourceIds?.length, 16);
  assert.equal(receipt.truncated, true);
  assert.equal(saved!.scope?.affectedSourceIds?.length, 20);
});

test("timestamp is managed on every door: a caller sending it is refused, nothing saved", async () => {
  const { store, version } = await bundle("0.1");
  const at = "2025-05-05T05:05:05.000Z";
  const refused = (answer: unknown, path: string) => {
    const error = code(answer) as { code: string; writeState?: string; inputIssues?: { path: string }[] } | undefined;
    assert.equal(error?.code, "invalid_input");
    assert.equal(error?.writeState, "not_applied");
    assert.equal(error?.inputIssues?.[0]?.path, path);
  };
  refused(await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { timestamp: at } }, { store }, context()), "setFields.timestamp");
  refused(
    await runOperation(documentsReplace, { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note", title: "One", timestamp: at }, body: BODY }, { store }, context()),
    "frontmatter.timestamp",
  );
  refused(
    await runOperation(documentsCreate, { documentId: "notes/two", expectAbsent: true, frontmatter: { type: "Note", title: "Two", timestamp: at }, body: "" }, { store }, context()),
    "frontmatter.timestamp",
  );
  assert.equal((await store.read("notes/one")).version, version);
  assert.deepEqual(await store.list("notes/"), ["notes/one"]);
});

test("on OKF 0.1, an update or replace that changes the document refreshes its timestamp; one that changes nothing does not", async () => {
  const { store, version } = await bundle("0.1");
  const updated = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { owner: "ada" } }, { store }, context());
  assert.equal(updated.ok, true);
  let stored = await store.read("notes/one");
  assert.equal(stored.doc.frontmatter.timestamp, NOW);

  await store.write("notes/one", { ...stored.doc, frontmatter: { ...stored.doc.frontmatter, timestamp: "2026-01-01T00:00:00.000Z" } });
  stored = await store.read("notes/one");
  const same = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: stored.version, setFields: { owner: "ada" } }, { store }, context());
  assert.deepEqual((same as { data: { changed: boolean } }).data.changed, false);
  assert.equal((await store.read("notes/one")).version, stored.version);

  const replaced = await runOperation(
    documentsReplace,
    { documentId: "notes/one", expectedVersion: stored.version, frontmatter: { type: "Note", title: "One, rewritten" }, body: BODY },
    { store },
    context(),
  );
  assert.equal(replaced.ok, true);
  assert.equal((await store.read("notes/one")).doc.frontmatter.timestamp, NOW);
});

test("on OKF 0.1, a change moves a stored timestamp the edition cannot read to the write's instant", async () => {
  const { store } = await bundle("0.1");
  const stored = await store.read("notes/one");
  await store.write("notes/one", { ...stored.doc, frontmatter: { ...stored.doc.frontmatter, timestamp: "yesterday" } });
  const before = await store.read("notes/one");
  const updated = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: before.version, setFields: { owner: "ada" } }, { store }, context());
  assert.equal(updated.ok, true);
  assert.equal((await store.read("notes/one")).doc.frontmatter.timestamp, NOW);
});

test("a dropped link is saved only where the door says the person approved it, on update and replace and on the local ports", async () => {
  const { store, version } = await bundle();
  const input = { documentId: "notes/one", expectedVersion: version, body: "No link.\n" };
  const whole = { ...input, frontmatter: { type: "Note", title: "One" } };
  assert.equal(code(await runOperation(documentsUpdate, input, { store }, context()))?.diagnostics?.items[0]?.code, "BODY_LINK_REMOVAL");
  assert.equal(code(await runOperation(documentsReplace, whole, { store }, context()))?.diagnostics?.items[0]?.code, "BODY_LINK_REMOVAL");
  for (const id of ["documents.update.v1", "documents.replace.v1"]) {
    const local = localOperations.find(({ contract }) => contract.id === id)!;
    const answer = await local.answer(id === "documents.update.v1" ? input : whole, localPorts(store), context());
    assert.equal(code(answer)?.diagnostics?.items[0]?.code, "BODY_LINK_REMOVAL", id);
  }
  assert.equal((await store.read("notes/one")).version, version);
  assert.equal((await runOperation(documentsUpdate, input, { store, links: "replace" }, context())).ok, true);
  assert.equal((await store.read("notes/one")).doc.body, "No link.\n");
});

for (const edition of ["0.1", "0.2", "0.3"] as const)
  test(`on OKF ${edition}, a link's text may change on update and replace, on any door`, async () => {
    const { store } = await bundle(edition);
    const relabeled = "See [Another](/notes/a.md).\n\nMore.\n";
    let { version } = await store.read("notes/one");
    assert.equal((await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, body: relabeled }, { store }, context())).ok, true);
    assert.equal((await store.read("notes/one")).doc.body, relabeled);
    ({ version } = await store.read("notes/one"));
    const local = localOperations.find(({ contract }) => contract.id === "documents.replace.v1")!;
    const replaced = await local.answer(
      { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note", title: "One" }, body: BODY },
      localPorts(store),
      context(),
    );
    assert.equal(replaced.ok, true);
    assert.equal((await store.read("notes/one")).doc.body, BODY);
  });

test("a truncated preview is always refused, even where the person approved dropping links", async () => {
  const { store, version } = await bundle();
  const preview = `${BODY}\n[superbee:body-preview-truncated] 40 more characters are NOT shown\n`;
  const input = { documentId: "notes/one", expectedVersion: version, body: preview };
  for (const ports of [{ store }, { store, links: "replace" as const }]) {
    assert.equal(code(await runOperation(documentsUpdate, input, ports, context()))?.diagnostics?.items[0]?.code, "BODY_PREVIEW_TRUNCATED");
    assert.equal(
      code(await runOperation(documentsReplace, { ...input, frontmatter: { type: "Note", title: "One" } }, ports, context()))?.diagnostics?.items[0]?.code,
      "BODY_PREVIEW_TRUNCATED",
    );
  }
  assert.equal((await store.read("notes/one")).version, version);
});

test("the type may change on update and replace, checked against the new Kind; it is never removed", async () => {
  const { store } = await bundle();
  await store.write("conventions/memo", {
    id: "conventions/memo",
    frontmatter: { type: "Convention", title: "Memo", governs: "Memo", fields: { required: ["owner"], optional: [] } },
    body: "",
  });
  let { version } = await store.read("notes/one");
  const removed = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, removeFields: ["type"] }, { store }, context());
  assert.equal(code(removed)?.code, "invalid_input");
  assert.equal(
    (removed as { error: { message: string } }).error.message,
    "Document type cannot be removed by an update. To change it, send the new type in setFields.",
  );
  const unfit = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { type: "Memo" } }, { store }, context());
  assert.equal(code(unfit)?.code, "validation_failed");
  assert.equal(code(unfit)?.diagnostics?.items[0]?.code, "KIND_FIELD_MISSING");
  assert.equal((await store.read("notes/one")).version, version);

  assert.equal((await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { type: "Memo", owner: "ada" } }, { store }, context())).ok, true);
  assert.equal((await store.read("notes/one")).doc.frontmatter.type, "Memo");
  ({ version } = await store.read("notes/one"));
  const replaced = await runOperation(
    documentsReplace,
    { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note", title: "One" }, body: BODY },
    { store },
    context(),
  );
  assert.equal(replaced.ok, true);
  assert.equal((await store.read("notes/one")).doc.frontmatter.type, "Note");
});

test("what onSaved throws after a save never changes the answer: the write answers as saved", async () => {
  for (const thrown of [new Error("report failed"), new OperationRefusal("internal_error", undefined, { writeState: "not_applied" })]) {
    const { store, version } = await bundle();
    const onSaved = () => {
      throw thrown;
    };
    const updated = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { owner: "ada" } }, { store, onSaved }, context());
    const stored = await store.read("notes/one");
    assert.deepEqual(updated, {
      ok: true,
      operationId: "documents.update.v1",
      data: { documentId: "notes/one", version: stored.version, changed: true, links: { count: 1, targets: ["notes/a"], truncated: false } },
    });
    const created = await runOperation(
      documentsCreate,
      { documentId: "notes/two", expectAbsent: true, frontmatter: { type: "Note", title: "Two" }, body: "" },
      { store, onSaved },
      context(),
    );
    assert.equal(created.ok, true);
    const replaced = await runOperation(
      documentsReplace,
      { documentId: "notes/one", expectedVersion: stored.version, frontmatter: { type: "Note", title: "One again" }, body: BODY },
      { store, onSaved },
      context(),
    );
    assert.equal(replaced.ok, true);
  }
});
