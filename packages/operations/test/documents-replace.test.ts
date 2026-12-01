import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import { z } from "zod";
import {
  answerSchema,
  documentsReplace,
  documentsReplaceContract,
  jsonSchema,
  refuseTypeChange,
  refusal,
  runOperation,
  writeDataShape,
  type OperationContext,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";

// The shared sync fixtures record what a hosted door answers today: the door adds `bundleId`.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../core/test/fixtures/hosted-sync-v1/${name}.json`, import.meta.url), "utf8"),
  ) as { request: { body: string }; response: { body: string } };
const doorAnswer = answerSchema(documentsReplace, { data: z.object({ bundleId: z.string(), ...writeDataShape }).strict() });

const NOW = "2026-11-30T12:00:00.000Z";
const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(NOW),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const NOTE = {
  type: "Convention",
  title: "Note",
  governs: "Note",
  fields: { required: [], optional: ["stage", "owner"], values: { stage: ["open", "done"] } },
};
const BODY = "See [A](/notes/a.md).\n\nMore.\n";

async function bundle(): Promise<{ store: MemoryBackend; version: string }> {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.2"\n---\n');
  await store.write("conventions/note", { id: "conventions/note", frontmatter: NOTE, body: "" });
  const version = await store.write("notes/one", {
    id: "notes/one",
    frontmatter: { type: "Note", title: "One", owner: "ada", superbee_updated_by: "human:bob", generated: { by: "human:bob", at: "2026-01-01T00:00:00.000Z" } },
    body: BODY,
  });
  return { store, version };
}

const run = (store: StorageBackend, input: unknown, ports: { allowLinkRemoval?: boolean } = {}, extra: Partial<OperationContext> = {}) =>
  runOperation(documentsReplace, input, { store, actor: "human:ada", ...ports }, context(extra));
const replace = (version: string, change: Record<string, unknown> = {}) => ({
  documentId: "notes/one",
  expectedVersion: version,
  frontmatter: { type: "Note", title: "One, rewritten" },
  body: BODY,
  ...change,
});
const refused = (code: string, details: Record<string, unknown> = {}, writeState = "not_applied") => ({
  ok: false,
  operationId: "documents.replace.v1",
  error: {
    code,
    message: (documentsReplaceContract.messages as Record<string, string>)[code],
    retryable: false,
    writeState,
    ...details,
  },
});

test("a replace saves the whole authored document, keeps the managed fields, and removes what was left out", async () => {
  const { store, version } = await bundle();
  const answer = await run(store, replace(version));
  const stored = await store.read("notes/one");
  assert.deepEqual(answer, {
    ok: true,
    operationId: "documents.replace.v1",
    data: { documentId: "notes/one", version: stored.version, changed: true, links: { count: 1, targets: ["notes/a"], truncated: false } },
  });
  assert.equal(stored.doc.frontmatter.title, "One, rewritten");
  assert.equal(Object.hasOwn(stored.doc.frontmatter, "owner"), false);
  assert.equal(stored.doc.frontmatter.superbee_updated_by, "human:ada");
  assert.deepEqual(stored.doc.frontmatter.generated, { by: "human:ada", at: NOW });
  assert.equal(answerSchema(documentsReplace).safeParse(answer).success, true);
});

test("a replace never creates", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(await run(store, replace(version, { documentId: "notes/none" })), refused("document_not_found"));
  assert.deepEqual(await store.list("notes/"), ["notes/one"]);
  assert.equal((await store.read("notes/one")).version, version);
});

test("a replace may change the type; a door that keeps types puts refuseTypeChange in checkCandidate", async () => {
  const { store, version } = await bundle();
  const retype = replace(version, { frontmatter: { type: "Task", title: "x" } });
  assert.deepEqual(
    await runOperation(documentsReplace, retype, { store, checkCandidate: refuseTypeChange }, context()),
    refused("invalid_input"),
  );
  assert.equal((await store.read("notes/one")).version, version);
  assert.equal((await run(store, retype)).ok, true);
  assert.equal((await store.read("notes/one")).doc.frontmatter.type, "Task");
});

test("a stale version is version_conflict with the current one", async () => {
  const { store, version } = await bundle();
  assert.equal((await run(store, replace(version))).ok, true);
  const current = (await store.read("notes/one")).version;
  assert.deepEqual(await run(store, replace(version, { body: "Other.\n" })), refused("version_conflict", { currentVersion: current }));
});

test("link removal is the door's to allow; a truncated preview is always refused", async () => {
  const { store, version } = await bundle();
  const linkRemoval = refused("validation_failed", {
    diagnostics: {
      version: 2,
      items: [
        {
          code: "BODY_LINK_REMOVAL",
          severity: "error",
          message:
            "The edit removes or relabels an existing link. Keep every link as it is, or read the whole document and call replace_document to remove or relabel links.",
        },
      ],
      truncated: false,
    },
  });
  assert.deepEqual(await run(store, replace(version, { body: "More.\n" })), linkRemoval);
  assert.deepEqual(await run(store, replace(version, { body: "More.\n" }), { allowLinkRemoval: false }), linkRemoval);
  const preview = `${BODY}\n[superbee:body-preview-truncated] 40 more characters are NOT shown\n`;
  const previewAnswer = await run(store, replace(version, { body: preview }), { allowLinkRemoval: true });
  assert.equal((previewAnswer as { error: { diagnostics: { items: { code: string }[] } } }).error.diagnostics.items[0]!.code, "BODY_PREVIEW_TRUNCATED");
  assert.equal((await store.read("notes/one")).version, version);
  assert.equal((await run(store, replace(version, { body: "More.\n" }), { allowLinkRemoval: true })).ok, true);
  assert.equal((await store.read("notes/one")).doc.body, "More.\n");
});

test("an input refusal says nothing was saved and names what to fix", async () => {
  const { store, version } = await bundle();
  assert.deepEqual(
    await run(store, replace(version, { frontmatter: { title: "No type" } })),
    refused("invalid_input", { inputIssues: [{ path: "frontmatter", message: "Invalid input" }] }),
  );
  assert.deepEqual(
    await run(store, replace(version, { frontmatter: { type: "Note", generated: { by: "x", at: NOW } } })),
    refused("invalid_input", {
      inputIssues: [
        {
          path: "frontmatter.generated",
          message:
            "Managed frontmatter is set by the server; remove it (timestamp, actor, generated, superbee_updated_by, verified, okf_version).",
        },
      ],
    }),
  );
  assert.deepEqual(
    await run(store, { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note" } }),
    refused("invalid_input", { inputIssues: [{ path: "body", message: "Required." }] }),
  );
  assert.deepEqual(
    await run(store, replace(version, { allowLinkRemoval: true })),
    refused("invalid_input", { inputIssues: [{ path: "(input)", message: "Not accepted here: allowLinkRemoval." }] }),
  );
  assert.deepEqual(
    await run(store, replace(version, { documentId: "notes/LOG" })),
    refused("invalid_input", {
      inputIssues: [{ path: "documentId", message: "This id is kept for a bundle's own files (index, log). Choose another id." }],
    }),
  );
  assert.equal((await store.read("notes/one")).version, version);
});

test("a Kind refusal answers the shared fixture's refusal bytes", async () => {
  const { store, version } = await bundle();
  const recorded = fixture("replace-200-validation-failed-kind");
  const sent = JSON.parse(recorded.request.body) as Record<string, unknown>;
  // The recorded body drops the stored link, which this caller may do.
  const answer = await run(
    store,
    { documentId: sent.documentId, expectedVersion: version, frontmatter: sent.frontmatter, body: sent.body },
    { allowLinkRemoval: true },
  );
  assert.equal(JSON.stringify((answer as { error: unknown }).error), JSON.stringify(JSON.parse(recorded.response.body).error));
});

test("the shared fixtures' answers are this operation's, with the door's bundleId", () => {
  for (const name of ["replace-200-ok", "replace-200-validation-failed-kind", "replace-200-version-conflict"])
    assert.equal(doorAnswer.safeParse(JSON.parse(fixture(name).response.body)).success, true, name);
  const conflict = JSON.parse(fixture("replace-200-version-conflict").response.body) as { error: { currentVersion: string } };
  assert.equal(
    JSON.stringify(refusal(documentsReplace, "version_conflict", { details: { writeState: "not_applied", currentVersion: conflict.error.currentVersion } })),
    fixture("replace-200-version-conflict").response.body,
  );
  const sent = JSON.parse(fixture("replace-200-ok").request.body) as Record<string, unknown>;
  const { bundleId: _bundleId, ...own } = sent;
  assert.equal(documentsReplaceContract.input.safeParse(own).success, true);
});

test("a write that fails once it has started is an unknown outcome", async () => {
  const { store, version } = await bundle();
  const failing = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "write") return async () => { throw new Error("connection reset after the request was sent"); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.deepEqual(await run(failing, replace(version)), refused("write_outcome_unknown", {}, "unknown"));
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(store, replace(version), {}, { signal: aborted.signal }), refused("cancelled"));
});

test("the contract and advertised input match the whole-document write a door serves", () => {
  assert.deepEqual(documentsReplaceContract.refusals, [
    "invalid_input", "document_not_found", "version_conflict", "validation_failed", "result_too_large", "cancelled",
    "deadline_exceeded", "write_outcome_unknown", "internal_error", "document_id_not_canonical", "document_id_collision",
  ]);
  assert.deepEqual(documentsReplaceContract.writeStates, ["not_applied", "unknown"]);
  assert.deepEqual(jsonSchema(documentsReplaceContract.input), {
    type: "object",
    properties: {
      documentId: { type: "string" },
      expectedVersion: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
      frontmatter: {
        type: "object",
        additionalProperties: {},
        required: ["type"],
        properties: { type: { type: "string", pattern: "\\S" } },
        description: "Complete authored frontmatter. Managed fields are carried from the stored document.",
      },
      body: { type: "string" },
    },
    required: ["documentId", "expectedVersion", "frontmatter", "body"],
    additionalProperties: false,
  });
});

test("the local ports run the replace, and allow it to remove links", async () => {
  const { store, version } = await bundle();
  const local = localOperations.find(({ contract }) => contract.id === "documents.replace.v1")!;
  const answer = await local.answer(replace(version, { body: "No links now.\n" }), localPorts(store), context());
  assert.equal(answer.ok, true);
  assert.equal((await store.read("notes/one")).doc.body, "No links now.\n");
});

test("on an OKF 0.3 bundle, a replace drops a link only where the door allows it, with the 0.3 wording otherwise", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", '---\nokf_version: "0.3"\n---\n');
  const version = await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note", title: "One" }, body: "See [Two](/notes/two.md).\n" });
  const input = { documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note", title: "One" }, body: "No link.\n" };
  assert.deepEqual(
    await run(store, input),
    refused("validation_failed", {
      diagnostics: {
        version: 2,
        items: [
          {
            code: "BODY_LINK_REMOVAL",
            severity: "error",
            message: "The edit removes or relabels an existing link. Keep each link’s target and label, then try again.",
          },
        ],
        truncated: false,
      },
    }),
  );
  assert.equal((await run(store, input, { allowLinkRemoval: true })).ok, true);
  assert.equal((await store.read("notes/one")).doc.body, "No link.\n");
});
