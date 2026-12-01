// Core's rules a door asks a write to run (`rules`): the whole-replace guards (a Convention is not
// replaced whole; an empty body does not blank a stored one) and the bundle rules (`docs/bundle`
// keeps its id; `docs/dependencies` gains no problem the parser drops). Off unless named, so a door
// with its own check answers as before (`door-defaults.test.ts`); the local ports turn on the
// bundle rules.
import test from "node:test";
import assert from "node:assert/strict";
import { BundleIdRefusedError, DependencyDeclarationRefusedError } from "@superbee/core/dependencies";
import { DocumentReplaceRefusedError } from "@superbee/core/document-replace-rules";
import type { MemoryBackend } from "@superbee/core/memory-backend";
import {
  LOCAL_WRITE_RULES,
  OperationRefusal,
  documentsCreate,
  documentsReplace,
  documentsUpdate,
  runParsed,
  type OperationContext,
  type WriteRule,
} from "../dist/index.js";
import { localOperations, localPorts } from "../dist/local.js";
import { store } from "./fixtures/door-defaults-cases.ts";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

type Write = (backend: MemoryBackend, versions: Record<string, string>, rules: readonly WriteRule[]) => Promise<unknown>;
const replace = (documentId: string, frontmatter: Record<string, unknown>, body: string): Write => (backend, versions, rules) =>
  runParsed(documentsReplace, { store: backend, rules, allowTypeChange: true }, { documentId, expectedVersion: versions[documentId]! as `sha256:${string}`, frontmatter, body }, context());
const update = (documentId: string, setFields: Record<string, unknown>): Write => (backend, versions, rules) =>
  runParsed(documentsUpdate, { store: backend, rules, allowTypeChange: true }, { documentId, expectedVersion: versions[documentId]! as `sha256:${string}`, setFields }, context());
const create = (documentId: string, frontmatter: Record<string, unknown>): Write => (backend, _versions, rules) =>
  runParsed(documentsCreate, { store: backend, rules }, { documentId, expectAbsent: true, frontmatter, body: "" }, context());

/** `write` with `rule` on refuses `validation_failed`, nothing saved, with Core's `reason` behind
 * it; with no rules it saves. */
async function refusedOnlyUnder(
  rule: WriteRule,
  write: Write,
  id: string,
  cause: abstract new (...args: never[]) => Error,
  reason: string,
  setup?: (backend: MemoryBackend, versions: Record<string, string>) => Promise<void>,
) {
  for (const rules of [[rule], []] as const) {
    const { backend, versions } = await store("0.2");
    await setup?.(backend, versions);
    const before = await backend.read(id).then(({ version }) => version, () => null);
    try {
      await write(backend, versions, rules);
      assert.equal(rules.length, 0, `${rule} saved ${id}`);
    } catch (error) {
      assert.equal(rules.length, 1, `refused without ${rule}: ${String(error)}`);
      assert.ok(error instanceof OperationRefusal);
      assert.equal(error.code, "validation_failed");
      assert.equal(error.details?.writeState, "not_applied");
      assert.ok(error.cause instanceof cause, String(error.cause));
      assert.equal((error.cause as { reason?: string }).reason, reason);
      assert.equal(await backend.read(id).then(({ version }) => version, () => null), before);
    }
  }
}

/** `write` saves under `rules`. */
async function saves(rules: readonly WriteRule[], write: Write) {
  const { backend, versions } = await store("0.2");
  await write(backend, versions, rules);
}

test("convention_overwrite: a Convention is not replaced whole; another document is", async () => {
  await refusedOnlyUnder(
    "convention_overwrite",
    replace("conventions/note", { type: "Convention", title: "Note", governs: "Note", fields: { required: [], optional: ["owner"] } }, "# Note\n"),
    "conventions/note",
    DocumentReplaceRefusedError,
    "convention_overwrite",
  );
  await saves(["convention_overwrite"], replace("notes/one", { type: "Note", title: "One again" }, "One.\n\nSee [two](two.md).\n"));
});

test("body_would_blank: an empty body does not blank a stored one; a body, or an empty stored body, saves", async () => {
  await refusedOnlyUnder("body_would_blank", replace("notes/verified", { type: "Note", title: "Verified" }, ""), "notes/verified", DocumentReplaceRefusedError, "body_would_blank");
  await saves(["body_would_blank"], replace("notes/verified", { type: "Note", title: "Verified" }, "New body.\n"));
  await saves(["body_would_blank"], replace("docs/bundle", { type: "Bundle Name", title: "Here 2", bundle_id: "here-bundle" }, ""));
});

test("bundle_id: docs/bundle keeps its declared id through a replace or an update; its other fields change", async () => {
  await refusedOnlyUnder("bundle_id", replace("docs/bundle", { type: "Bundle Name", title: "Here", bundle_id: "elsewhere" }, ""), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await refusedOnlyUnder("bundle_id", replace("docs/bundle", { type: "Bundle Name", title: "Here" }, ""), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await refusedOnlyUnder("bundle_id", replace("docs/bundle", { type: "Note", title: "Here" }, ""), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await refusedOnlyUnder("bundle_id", update("docs/bundle", { bundle_id: "elsewhere" }), "docs/bundle", BundleIdRefusedError, "bundle_id_differs");
  await saves(["bundle_id"], replace("docs/bundle", { type: "Bundle Name", title: "Renamed", bundle_id: "here-bundle" }, "About us.\n"));
  await saves(["bundle_id"], update("docs/bundle", { title: "Renamed" }));
});

test("bundle_id: another document is not taken over as docs/bundle", async () => {
  await refusedOnlyUnder(
    "bundle_id",
    update("docs/bundle", { type: "Bundle Name", bundle_id: "mine" }),
    "docs/bundle",
    BundleIdRefusedError,
    "not_bundle_name_doc",
    async (backend, versions) => {
      versions["docs/bundle"] = await backend.write("docs/bundle", { id: "docs/bundle", frontmatter: { type: "Bundle Name Draft", title: "Unrelated" }, body: "" });
    },
  );
});

test("dependencies: docs/dependencies gains no problem the parser drops, through create, update or replace", async () => {
  const bad = { other: { bundle_id: "other-bundle", path: "../other" }, "BAD!": { bundle_id: "x" } };
  await refusedOnlyUnder("dependencies", replace("docs/dependencies", { type: "Bundle Dependencies", title: "D", dependencies: bad }, ""), "docs/dependencies", DependencyDeclarationRefusedError, "problem_introduced");
  await refusedOnlyUnder("dependencies", update("docs/dependencies", { dependencies: bad }), "docs/dependencies", DependencyDeclarationRefusedError, "problem_introduced");
  // Naming the bundle's own id (docs/bundle declares here-bundle).
  await refusedOnlyUnder("dependencies", update("docs/dependencies", { dependencies: { me: { bundle_id: "here-bundle" } } }), "docs/dependencies", DependencyDeclarationRefusedError, "problem_introduced");
  await refusedOnlyUnder("dependencies", update("docs/dependencies", { dependencies: "none" }), "docs/dependencies", DependencyDeclarationRefusedError, "document_shape");
  await refusedOnlyUnder(
    "dependencies",
    create("docs/dependencies", { type: "Bundle Dependencies", dependencies: bad }),
    "docs/dependencies",
    DependencyDeclarationRefusedError,
    "problem_introduced",
    async (backend, versions) => {
      await backend.delete("docs/dependencies", { expectedVersion: versions["docs/dependencies"]! });
    },
  );
  await saves(["dependencies"], update("docs/dependencies", { dependencies: { other: { bundle_id: "other-bundle" }, more: { bundle_id: "more-bundle" } } }));
  // Retyped, it declares nothing.
  await saves(["dependencies"], replace("docs/dependencies", { type: "Note", title: "Not a declaration" }, ""));
});

test("dependencies: a problem the stored declaration already has does not block another change", async () => {
  const { backend } = await store("0.2");
  const broken = { type: "Bundle Dependencies", title: "D", dependencies: { "BAD!": { bundle_id: "x" } } };
  const version = await backend.write("docs/dependencies", { id: "docs/dependencies", frontmatter: broken, body: "" });
  await runParsed(
    documentsReplace,
    { store: backend, rules: ["dependencies"] },
    { documentId: "docs/dependencies", expectedVersion: version, frontmatter: { ...broken, title: "D 2" }, body: "" },
    context(),
  );
  assert.equal((await backend.read("docs/dependencies")).doc.frontmatter.title, "D 2");
});

test("the local ports run the bundle rules, and not the whole-replace guards' blank-body rule", async () => {
  assert.deepEqual([...LOCAL_WRITE_RULES], ["convention_overwrite", "bundle_id", "dependencies"]);
  const { backend, versions } = await store("0.2");
  const ports = localPorts(backend);
  const answer = (id: string, input: Record<string, unknown>) =>
    localOperations.find(({ contract }) => contract.id === id)!.answer(input, ports, context()) as Promise<{ ok: boolean; error?: { code: string } }>;
  const convention = await answer("documents.replace.v1", {
    documentId: "conventions/note",
    expectedVersion: versions["conventions/note"],
    frontmatter: { type: "Convention", title: "Note", governs: "Note" },
    body: "# Note\n",
  });
  assert.equal(convention.error?.code, "validation_failed");
  const bundleId = await answer("documents.update.v1", { documentId: "docs/bundle", expectedVersion: versions["docs/bundle"], setFields: { bundle_id: "elsewhere" } });
  assert.equal(bundleId.error?.code, "validation_failed");
  const blank = await answer("documents.replace.v1", { documentId: "notes/verified", expectedVersion: versions["notes/verified"], frontmatter: { type: "Note", title: "V" }, body: "" });
  assert.equal(blank.ok, true);
});
