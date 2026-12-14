// Core's rules for the bundle's own documents, which every write runs on every door (`docs/bundle`
// keeps its id; `docs/dependencies` gains no problem the parser drops), and `convention_schema`,
// which a folder door asks for (a Convention keeps its type, what it governs and its fields).
import test from "node:test";
import assert from "node:assert/strict";
import { BundleIdRefusedError, DependencyDeclarationRefusedError } from "@superbee/core/dependencies";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OkfDocument } from "@superbee/core/storage";
import {
  OperationRefusal,
  WRITE_RULE_MESSAGES,
  documentsCreate,
  documentsReplace,
  documentsUpdate,
  runParsed,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

/** An OKF 0.2 bundle with a Kind, a note, a verified note, the bundle's id and its dependencies;
 * each stored version by id. */
async function store() {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  const versions: Record<string, string> = {};
  const put = async (id: string, frontmatter: OkfDocument["frontmatter"], body = "") => {
    versions[id] = await backend.write(id, { id, frontmatter: { ...frontmatter, generated: { by: "process:superbee", at: "2026-11-01T00:00:00.000Z" } }, body });
  };
  await put("conventions/note", { type: "Convention", title: "Note", governs: "Note", fields: { required: [], optional: ["owner"] } }, "# Note\n");
  await put("notes/one", { type: "Note", title: "One" }, "One.\n\nSee [two](two.md).\n");
  await put("notes/verified", { type: "Note", title: "Verified", verified: true }, "Verified.\n");
  await put("docs/bundle", { type: "Bundle Name", title: "Here", bundle_id: "here-bundle" });
  await put("docs/dependencies", {
    type: "Bundle Dependencies",
    title: "Dependencies",
    dependencies: { other: { bundle_id: "other-bundle", path: "../other" } },
  });
  return { backend, versions };
}

type Write = (backend: MemoryBackend, versions: Record<string, string>) => Promise<unknown>;
const replace = (documentId: string, frontmatter: Record<string, unknown>, body: string): Write => (backend, versions) =>
  runParsed(documentsReplace, { store: backend }, { documentId, expectedVersion: versions[documentId]! as `sha256:${string}`, frontmatter, body }, context());
const update = (documentId: string, setFields: Record<string, unknown>): Write => (backend, versions) =>
  runParsed(documentsUpdate, { store: backend }, { documentId, expectedVersion: versions[documentId]! as `sha256:${string}`, setFields }, context());
const create = (documentId: string, frontmatter: Record<string, unknown>): Write => (backend) =>
  runParsed(documentsCreate, { store: backend }, { documentId, expectAbsent: true, frontmatter, body: "" }, context());

/** `write`, on a door that sets nothing, refuses `invalid_input` with the rule's own message and an
 * input issue, nothing saved, with Core's `reason` behind it. */
async function refused(
  write: Write,
  id: string,
  cause: abstract new (...args: never[]) => Error,
  reason: string,
  setup?: (backend: MemoryBackend, versions: Record<string, string>) => Promise<void>,
) {
  const { backend, versions } = await store();
  await setup?.(backend, versions);
  const before = await backend.read(id).then(({ version }) => version, () => null);
  const error = await write(backend, versions).then(
    () => assert.fail(`saved ${id}`),
    (thrown: unknown) => thrown,
  );
  assert.ok(error instanceof OperationRefusal);
  assert.equal(error.code, "invalid_input");
  assert.equal(error.details?.writeState, "not_applied");
  assert.match(String(error.answerMessage), /nothing was saved/);
  const issues = error.details?.inputIssues as { path: string; message: string }[];
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.message, error.answerMessage);
  assert.ok(error.cause instanceof cause, String(error.cause));
  assert.equal((error.cause as { reason?: string }).reason, reason);
  assert.equal(await backend.read(id).then(({ version }) => version, () => null), before);
}

/** `write` saves on a door that sets nothing. */
async function saves(write: Write) {
  const { backend, versions } = await store();
  await write(backend, versions);
}

test("every door: docs/bundle keeps its declared id through a replace or an update; its other fields change", async () => {
  await refused(replace("docs/bundle", { type: "Bundle Name", title: "Here", bundle_id: "elsewhere" }, ""), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await refused(replace("docs/bundle", { type: "Bundle Name", title: "Here" }, ""), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await refused(replace("docs/bundle", { type: "Note", title: "Here" }, ""), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await refused(update("docs/bundle", { bundle_id: "elsewhere" }), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await saves(replace("docs/bundle", { type: "Bundle Name", title: "Renamed", bundle_id: "here-bundle" }, "About us.\n"));
  await saves(update("docs/bundle", { title: "Renamed" }));
});

test("a first bundle declaration must be portable on create, update and replace", async () => {
  const id = "docs/bundle";
  const unnamed = async (backend: MemoryBackend, versions: Record<string, string>) => {
    versions[id] = await backend.write(id, { id, frontmatter: { type: "Bundle Name" }, body: "" });
  };
  for (const bundle_id of ["Not valid", 42]) {
    const fields = { type: "Bundle Name", bundle_id };
    await refused(create(id, fields), id, BundleIdRefusedError, "invalid_bundle_id", async (backend, versions) => {
      await backend.delete(id, { expectedVersion: versions[id]! });
    });
    await refused(update(id, { bundle_id }), id, BundleIdRefusedError, "invalid_bundle_id", unnamed);
    await refused(replace(id, fields, ""), id, BundleIdRefusedError, "invalid_bundle_id", unnamed);
  }
});

test("unrelated fields and existing malformed ids survive edits without becoming declarations", async () => {
  for (const type of ["Note", "Bundle Name"]) {
    const { backend, versions } = await store();
    const id = "docs/bundle";
    versions[id] = await backend.write(id, { id, frontmatter: { type, bundle_id: "Not valid" }, body: "" });
    await update(id, { title: "Edited" })(backend, versions);
    assert.equal((await backend.read(id)).doc.frontmatter.bundle_id, "Not valid");
  }
});

test("every door: another document is not taken over as docs/bundle", async () => {
  await refused(update("docs/bundle", { type: "Bundle Name", bundle_id: "mine" }),
    "docs/bundle",
    BundleIdRefusedError,
    "not_bundle_name_doc",
    async (backend, versions) => {
      versions["docs/bundle"] = await backend.write("docs/bundle", { id: "docs/bundle", frontmatter: { type: "Bundle Name Draft", title: "Unrelated" }, body: "" });
    },
  );
});

test("a missing identity permits a dependency, a failed identity read leaves the declaration unchanged", async () => {
  const { backend, versions } = await store();
  const id = "docs/dependencies";
  const write = update(id, { dependencies: { me: { bundle_id: "here-bundle" } } });
  const read = backend.read.bind(backend);
  backend.read = async (key) => {
    if (key === "docs/bundle") throw Object.assign(new Error("identity unavailable"), { code: "EIO" });
    return read(key);
  };
  await assert.rejects(write(backend, versions), (error: unknown) =>
    error instanceof OperationRefusal && error.code === "internal_error" && error.details?.writeState === "not_applied");
  assert.equal((await backend.read(id)).version, versions[id]);
  backend.read = read;
  await backend.delete("docs/bundle", { expectedVersion: versions["docs/bundle"]! });
  await write(backend, versions);
  assert.notEqual((await backend.read(id)).version, versions[id]);
});

test("every door: docs/dependencies gains no problem the parser drops, through create, update or replace", async () => {
  const bad = { other: { bundle_id: "other-bundle", path: "../other" }, "BAD!": { bundle_id: "x" } };
  await refused(replace("docs/dependencies", { type: "Bundle Dependencies", title: "D", dependencies: bad }, ""), "docs/dependencies", DependencyDeclarationRefusedError, "problem_introduced");
  await refused(update("docs/dependencies", { dependencies: bad }), "docs/dependencies", DependencyDeclarationRefusedError, "problem_introduced");
  // Naming the bundle's own id (docs/bundle declares here-bundle).
  await refused(update("docs/dependencies", { dependencies: { me: { bundle_id: "here-bundle" } } }), "docs/dependencies", DependencyDeclarationRefusedError, "problem_introduced");
  await refused(update("docs/dependencies", { dependencies: "none" }), "docs/dependencies", DependencyDeclarationRefusedError, "document_shape");
  await refused(create("docs/dependencies", { type: "Bundle Dependencies", dependencies: bad }),
    "docs/dependencies",
    DependencyDeclarationRefusedError,
    "problem_introduced",
    async (backend, versions) => {
      await backend.delete("docs/dependencies", { expectedVersion: versions["docs/dependencies"]! });
    },
  );
  await saves(update("docs/dependencies", { dependencies: { other: { bundle_id: "other-bundle" }, more: { bundle_id: "more-bundle" } } }));
  // Retyped, it declares nothing.
  await saves(replace("docs/dependencies", { type: "Note", title: "Not a declaration" }, ""));
});

test("every door: a problem the stored declaration already has does not block another change", async () => {
  const { backend } = await store();
  const broken = { type: "Bundle Dependencies", title: "D", dependencies: { "BAD!": { bundle_id: "x" } } };
  const version = await backend.write("docs/dependencies", { id: "docs/dependencies", frontmatter: broken, body: "" });
  await runParsed(
    documentsReplace,
    { store: backend },
    { documentId: "docs/dependencies", expectedVersion: version, frontmatter: { ...broken, title: "D 2" }, body: "" },
    context(),
  );
  assert.equal((await backend.read("docs/dependencies")).doc.frontmatter.title, "D 2");
});

test("the local ports run the bundle rules and keep a Convention's schema; an empty body is a body", async () => {
  const { backend, versions } = await store();
  const ports = localPorts(backend);
  type Answer = { ok: boolean; data?: { version: string }; error?: { code: string; message: string; inputIssues?: { path: string }[] } };
  const answer = (id: string, input: Record<string, unknown>) =>
    localOperations.find(({ contract }) => contract.id === id)!.answer(input, ports, context()) as Promise<Answer>;
  const bundleId = await answer("documents.update.v1", { documentId: "docs/bundle", expectedVersion: versions["docs/bundle"], setFields: { bundle_id: "elsewhere" } });
  assert.equal(bundleId.error?.code, "invalid_input");
  assert.equal(bundleId.error?.message, WRITE_RULE_MESSAGES.bundle_id);
  assert.equal(bundleId.error?.inputIssues?.[0]?.path, "setFields.bundle_id");
  const blank = await answer("documents.replace.v1", { documentId: "notes/verified", expectedVersion: versions["notes/verified"], frontmatter: { type: "Note", title: "V" }, body: "" });
  assert.equal(blank.ok, true);

  // A Convention through the local tools door: everything but its type, governs and fields may change.
  const authored = async () => {
    const { doc, version } = await backend.read("conventions/note");
    const { generated: _generated, ...frontmatter } = doc.frontmatter;
    return { frontmatter, body: doc.body, version };
  };
  const replace = async (change: (frontmatter: Record<string, unknown>) => Record<string, unknown>, body?: (body: string) => string) => {
    const read = await authored();
    return answer("documents.replace.v1", { documentId: "conventions/note", expectedVersion: read.version, frontmatter: change(read.frontmatter), body: body ? body(read.body) : read.body });
  };
  assert.equal((await replace((f) => f, (b) => `${b}\nA longer description.\n`)).ok, true, "a body edit");
  const linked = await authored();
  assert.equal((await answer("documents.update.v1", { documentId: "conventions/note", expectedVersion: linked.version, body: `${linked.body}\nSee [one](../notes/one.md).\n` })).ok, true);
  assert.equal((await replace((f) => f, (b) => b.replace("See [one](../notes/one.md)", "See [the first](../notes/one.md)"))).ok, true, "a link's text changed by replace");
  assert.match((await backend.read("conventions/note")).doc.body, /\[the first\]\(\.\.\/notes\/one\.md\)/);
  assert.equal((await replace((f) => ({ ...f, title: "Notes", links: { cites: "Note" }, claim: { field: "owner" } }))).ok, true, "links and claim");
  const fields = { required: [], optional: ["owner"] };
  for (const [label, change, path] of [
    ["governs", (f: Record<string, unknown>) => ({ ...f, governs: "Memo" }), "frontmatter.governs"],
    ["a required field", (f: Record<string, unknown>) => ({ ...f, fields: { ...fields, required: ["owner"], optional: [] } }), "frontmatter.fields"],
    ["a field's values", (f: Record<string, unknown>) => ({ ...f, fields: { ...fields, values: { owner: ["ada"] } } }), "frontmatter.fields"],
    ["a field's type", (f: Record<string, unknown>) => ({ ...f, fields: { ...fields, types: { owner: "slug" } } }), "frontmatter.fields"],
    ["a retype away from Convention", (f: Record<string, unknown>) => ({ ...f, type: "Note" }), "frontmatter.type"],
  ] as const) {
    const before = (await backend.read("conventions/note")).version;
    const refused = await replace(change);
    assert.equal(refused.error?.code, "invalid_input", label);
    assert.equal(refused.error?.message, WRITE_RULE_MESSAGES.convention_schema, label);
    assert.equal(refused.error?.inputIssues?.[0]?.path, path, label);
    assert.equal((await backend.read("conventions/note")).version, before, `${label}: nothing saved`);
  }
});

test("a dependency refusal on create says what the declaration needs, at the entry, in error.inputIssues", async () => {
  const { backend, versions } = await store();
  await backend.delete("docs/dependencies", { expectedVersion: versions["docs/dependencies"]! });
  const ports = localPorts(backend);
  const create = localOperations.find(({ contract }) => contract.id === "documents.create.v1")!;
  for (const [entries, need, path] of [
    [{ "BAD!": { bundle_id: "x" } }, /each alias is a lowercase letter/, "frontmatter.dependencies.BAD!"],
    [{ me: { bundle_id: "here-bundle" } }, /no entry names this bundle's own bundle_id/, "frontmatter.dependencies.me"],
  ] as const) {
    const answer = (await create.answer(
      { documentId: "docs/dependencies", expectAbsent: true, frontmatter: { type: "Bundle Dependencies", dependencies: entries }, body: "" },
      ports,
      context(),
    )) as { ok: boolean; error?: { code: string; message: string; inputIssues?: { path: string; message: string }[] } };
    assert.equal(answer.error?.code, "invalid_input");
    assert.match(answer.error!.message, need);
    assert.doesNotMatch(answer.error!.message, /here-bundle|BAD!/, "the message quotes no value");
    assert.deepEqual(answer.error?.inputIssues, [{ path, message: answer.error!.message }]);
    await assert.rejects(backend.read("docs/dependencies"));
  }
});

test("through the local tools door, a second Convention for a governed Kind is refused in any spelling; one for a new Kind is created", async () => {
  const { backend } = await store();
  const ports = localPorts(backend);
  const create = localOperations.find(({ contract }) => contract.id === "documents.create.v1")!;
  const answer = (documentId: string, governs: string) =>
    create.answer(
      {
        documentId,
        expectAbsent: true,
        frontmatter: { type: "Convention", title: governs, governs, fields: { required: ["title", "owner"], optional: [] } },
        body: "",
      },
      ports,
      context(),
    ) as Promise<{ ok: boolean; error?: { code: string; message: string; writeState?: string; inputIssues?: { path: string }[] } }>;
  // `conventions/a-note` sorts before `conventions/note` and would become the Note definition.
  for (const [id, governs] of [["conventions/a-note", "Note"], ["conventions/b-note", "n_O-te"]] as const) {
    const refused = await answer(id, governs);
    assert.equal(refused.error?.code, "invalid_input", governs);
    assert.equal(refused.error?.writeState, "not_applied");
    assert.equal(refused.error?.message, WRITE_RULE_MESSAGES.convention_governed);
    assert.doesNotMatch(refused.error!.message, /Note|n_O-te/, "the message quotes no value");
    assert.equal(refused.error?.inputIssues?.[0]?.path, "frontmatter.governs");
    await assert.rejects(backend.read(id), `${id}: nothing saved`);
  }
  const fresh = await answer("conventions/memo", "Memo");
  assert.equal(fresh.ok, true);
  assert.equal((await backend.read("conventions/memo")).doc.frontmatter.governs, "Memo");
});
