// What a door may set on a write beyond the store: the full saved result (`onSaved`), an authored
// legacy timestamp, and what a body change may do to links and previews. Each is off unless set,
// so a door that sets none answers as before.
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

test("an authored timestamp is the door's to allow; allowed, it is kept as sent", async () => {
  const { store, version } = await bundle("0.1");
  const at = "2025-05-05T05:05:05.000Z";
  const refused = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { timestamp: at } }, { store }, context());
  assert.equal(code(refused)?.code, "invalid_input");

  const ports = { store, authoredTimestamp: true };
  assert.equal((await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { timestamp: at } }, ports, context())).ok, true);
  let stored = await store.read("notes/one");
  assert.equal(stored.doc.frontmatter.timestamp, at, "a write that changes only the timestamp is a change");

  const later = "2025-06-06T06:06:06.000Z";
  const replaced = await runOperation(
    documentsReplace,
    { documentId: "notes/one", expectedVersion: stored.version, frontmatter: { type: "Note", title: "One", timestamp: later }, body: BODY },
    ports,
    context(),
  );
  assert.equal(replaced.ok, true);
  stored = await store.read("notes/one");
  assert.equal(stored.doc.frontmatter.timestamp, later);

  const created = await runOperation(
    documentsCreate,
    { documentId: "notes/two", expectAbsent: true, frontmatter: { type: "Note", title: "Two", timestamp: at }, body: "" },
    ports,
    context(),
  );
  assert.equal(created.ok, true);
  assert.equal((await store.read("notes/two")).doc.frontmatter.timestamp, at);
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

test("on OKF 0.1, a door that keeps the legacy timestamp saves it as stored, usable or not", async () => {
  const { store } = await bundle("0.1");
  const stored = await store.read("notes/one");
  await store.write("notes/one", { ...stored.doc, frontmatter: { ...stored.doc.frontmatter, timestamp: "yesterday" } });
  const before = await store.read("notes/one");
  const ports = { store, keepLegacyTimestamp: true };
  const updated = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: before.version, setFields: { owner: "ada" } }, ports, context());
  assert.equal(updated.ok, true);
  const after = await store.read("notes/one");
  assert.equal(after.doc.frontmatter.timestamp, "yesterday");
  const replaced = await runOperation(
    documentsReplace,
    { documentId: "notes/one", expectedVersion: after.version, frontmatter: { type: "Note", title: "Kept" }, body: BODY },
    ports,
    context(),
  );
  assert.equal(replaced.ok, true);
  assert.equal((await store.read("notes/one")).doc.frontmatter.timestamp, "yesterday");
});

test("an update drops a link only where the door allows removal; the local ports never allow it on an update", async () => {
  const { store, version } = await bundle();
  const input = { documentId: "notes/one", expectedVersion: version, body: "No link.\n" };
  assert.equal(code(await runOperation(documentsUpdate, input, { store }, context()))?.diagnostics?.items[0]?.code, "BODY_LINK_REMOVAL");
  const local = localOperations.find(({ contract }) => contract.id === "documents.update.v1")!;
  assert.equal(code(await local.answer(input, localPorts(store), context()))?.diagnostics?.items[0]?.code, "BODY_LINK_REMOVAL");
  assert.equal((await store.read("notes/one")).version, version);
  assert.equal((await runOperation(documentsUpdate, input, { store, links: "replace" }, context())).ok, true);
  assert.equal((await store.read("notes/one")).doc.body, "No link.\n");
});

for (const edition of ["0.2", "0.3"] as const)
  test(`on OKF ${edition}, a relabel is the door's to allow, and a dropped link still needs removal`, async () => {
    const { store, version } = await bundle(edition);
    const relabel = { documentId: "notes/one", expectedVersion: version, body: "See [Another](/notes/a.md).\n\nMore.\n" };
    const drop = { documentId: "notes/one", expectedVersion: version, body: "More.\n" };
    assert.equal(code(await runOperation(documentsUpdate, relabel, { store }, context()))?.diagnostics?.items[0]?.code, "BODY_LINK_REMOVAL");
    const ports = { store, links: "relabel" as const };
    assert.equal(code(await runOperation(documentsUpdate, drop, ports, context()))?.code, "validation_failed");
    assert.equal(code(await runOperation(documentsReplace, { ...drop, frontmatter: { type: "Note", title: "One" } }, ports, context()))?.code, "validation_failed");
    assert.equal((await store.read("notes/one")).version, version);
    assert.equal((await runOperation(documentsUpdate, relabel, ports, context())).ok, true);
    assert.match((await store.read("notes/one")).doc.body, /\[Another\]/);
  });

test("a truncated preview is saved only where the door allows it", async () => {
  const { store, version } = await bundle();
  const preview = `${BODY}\n[superbee:body-preview-truncated] 40 more characters are NOT shown\n`;
  const input = { documentId: "notes/one", expectedVersion: version, body: preview };
  for (const ports of [{ store }, { store, links: "replace" as const }])
    assert.equal(code(await runOperation(documentsUpdate, input, ports, context()))?.diagnostics?.items[0]?.code, "BODY_PREVIEW_TRUNCATED");
  assert.equal(
    code(await runOperation(documentsReplace, { ...input, frontmatter: { type: "Note", title: "One" } }, { store }, context()))?.diagnostics?.items[0]?.code,
    "BODY_PREVIEW_TRUNCATED",
  );
  assert.equal((await store.read("notes/one")).version, version);
  assert.equal((await runOperation(documentsUpdate, input, { store, allowTruncatedBody: true }, context())).ok, true);
  assert.equal((await store.read("notes/one")).doc.body, preview);
});

// OKF 0.3 keeps no legacy clock: an authored `timestamp` is kept as sent there, as Core keeps it
// (`document-write-whole.test.ts`).
for (const edition of ["0.1", "0.2"] as const)
  test(`on OKF ${edition}, an authored timestamp the edition cannot read is invalid_input, nothing saved`, async () => {
    const { store, version } = await bundle(edition);
    const ports = { store, authoredTimestamp: true };
    const invalid = (at: string) => ({
      ok: false,
      code: "invalid_input",
      writeState: "not_applied",
      inputIssues: [{ path: `${at}.timestamp`, message: "Send timestamp as a date and time this bundle's OKF edition reads, such as 2026-09-08T12:30:00Z." }],
    });
    const shape = (answer: unknown) => {
      const { ok, error } = answer as { ok: boolean; error: { code: string; writeState: string; inputIssues: unknown } };
      return { ok, code: error?.code, writeState: error?.writeState, inputIssues: error?.inputIssues };
    };
    const garbage = "garbage";
    assert.deepEqual(
      shape(await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { timestamp: garbage } }, ports, context())),
      invalid("setFields"),
    );
    assert.deepEqual(
      shape(
        await runOperation(
          documentsReplace,
          { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note", title: "One", timestamp: garbage }, body: BODY },
          ports,
          context(),
        ),
      ),
      invalid("frontmatter"),
    );
    assert.deepEqual(
      shape(
        await runOperation(
          documentsCreate,
          { documentId: "notes/two", expectAbsent: true, frontmatter: { type: "Note", title: "Two", timestamp: garbage }, body: "" },
          ports,
          context(),
        ),
      ),
      invalid("frontmatter"),
    );
    assert.equal((await store.read("notes/one")).version, version);
    assert.deepEqual(await store.list("notes/"), ["notes/one"]);
    // OKF 0.2 needs an explicit offset; 0.1 reads what a date parser reads.
    const local = await runOperation(documentsUpdate, { documentId: "notes/one", expectedVersion: version, setFields: { timestamp: "2025-05-05T05:05:05" } }, ports, context());
    if (edition === "0.1") assert.equal(local.ok, true);
    else assert.deepEqual(shape(local), invalid("setFields"));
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

test("with allowTypeChange off, a type change answers main's bytes, before the store is read, whatever else the door sets", async () => {
  const { store, version } = await bundle();
  const ports = { store, authoredTimestamp: true, links: "replace" as const, allowTruncatedBody: true, onSaved: () => {}, checkCandidate: () => {} };
  const immutable = JSON.stringify({
    ok: false,
    operationId: "documents.update.v1",
    error: {
      code: "invalid_input",
      message: "Document type cannot be changed or removed by an update. Omit type from the changes.",
      retryable: false,
      writeState: "not_applied",
    },
  });
  const stale = "sha256:" + "0".repeat(64);
  for (const target of [
    { documentId: "notes/one", expectedVersion: version },
    { documentId: "notes/none", expectedVersion: version },
    { documentId: "notes/one", expectedVersion: stale },
  ])
    for (const change of [
      { setFields: { type: "Memo" } },
      { setFields: { owner: "ada", type: "Memo" } },
      { removeFields: ["type"] },
      { fieldAction: { action: "set", field: "type", value: "Memo" } },
    ])
      for (const door of [{ store }, ports])
        assert.equal(JSON.stringify(await runOperation(documentsUpdate, { ...target, ...change }, door, context())), immutable);
  const replaceRefused = JSON.stringify({
    ok: false,
    operationId: "documents.replace.v1",
    error: { code: "invalid_input", message: "The write input is invalid; nothing was saved.", retryable: false, writeState: "not_applied" },
  });
  for (const door of [{ store }, ports])
    assert.equal(
      JSON.stringify(
        await runOperation(documentsReplace, { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Memo", title: "One" }, body: BODY }, door, context()),
      ),
      replaceRefused,
    );
  assert.equal((await store.read("notes/one")).version, version);
});
