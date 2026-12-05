/**
 * The expiry fields (`stale_after`, `usage_window`) exist only in the editions Core lists for
 * them. The document write operations (update, create, replace) refuse to set or change one on
 * another edition, whichever input carries it, and write nothing; a value the document already
 * holds is kept. Where the edition has them, the same writes save. Raw Core writes are not these
 * operations and are not covered here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EditionUnsupportedFieldError } from "@superbee/core";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OperationContext } from "../dist/index.js";
import { documentsCreate, documentsReplace, documentsUpdate, runOperation } from "../dist/index.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-12-05T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

const FIELDS = { stale_after: "2030-01-01T00:00:00Z", usage_window: { from: "2030-01-01T00:00:00Z" } } as const;

async function bundle(edition: string) {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", `---\nokf_version: '${edition}'\n---\n`);
  const version = await store.write("notes/a", { id: "notes/a", frontmatter: { type: "Note", title: "A" }, body: "Body.\n" });
  return { store, version };
}

/** Each write that can carry the field, as its operation and input. */
const writes = (field: keyof typeof FIELDS, version: string) => [
  ["update", documentsUpdate, { documentId: "notes/a", setFields: { [field]: FIELDS[field] } }],
  ["create", documentsCreate, { documentId: "notes/b", expectAbsent: true, frontmatter: { type: "Note", title: "B", [field]: FIELDS[field] }, body: "" }],
  ["replace", documentsReplace, { documentId: "notes/a", expectedVersion: version, frontmatter: { type: "Note", title: "A", [field]: FIELDS[field] }, body: "Body.\n" }],
] as const;

for (const field of Object.keys(FIELDS) as (keyof typeof FIELDS)[]) {
  test(`${field}: the document write operations refuse it on OKF 0.1 and save nothing`, async () => {
    for (const [name, operation, input] of writes(field, (await bundle("0.1")).version)) {
      const { store, version } = await bundle("0.1");
      let thrown: unknown;
      const answer = await runOperation(operation as typeof documentsUpdate, input as never, { store, actor: "human:ada" }, context(), { thrown: (error) => (thrown = error) });
      assert.equal(answer.ok, false, name);
      assert.deepEqual(answer.ok ? undefined : [answer.error.code, answer.error.message, answer.error.writeState, answer.error.inputIssues], [
        "invalid_input", `'${field}' requires OKF v0.2 or v0.3.`, "not_applied",
        [{ path: `${name === "update" ? "setFields" : "frontmatter"}.${field}`, message: `'${field}' requires OKF v0.2 or v0.3.` }],
      ], name);
      const cause = (thrown as { cause?: unknown } | undefined)?.cause ?? thrown;
      assert.ok(cause instanceof EditionUnsupportedFieldError, `${name}: ${String(cause)}`);
      assert.equal(cause.message, `'${field}' requires OKF v0.2 or v0.3.`, name);
      assert.equal((await store.read("notes/a")).version, version, name);
      assert.equal(await store.exists("notes/b"), false, name);
    }
  });

  test(`${field}: the document write operations save it on OKF 0.2`, async () => {
    for (const [name, operation, input] of writes(field, (await bundle("0.2")).version)) {
      const { store } = await bundle("0.2");
      const answer = await runOperation(operation as typeof documentsUpdate, input as never, { store, actor: "human:ada" }, context());
      assert.equal(answer.ok, true, `${name}: ${JSON.stringify(answer)}`);
      assert.deepEqual((await store.read(name === "create" ? "notes/b" : "notes/a")).doc.frontmatter[field], FIELDS[field], name);
    }
  });
}

test("a 0.1 document that already holds the expiry fields keeps them through other changes", async () => {
  const store = new MemoryBackend();
  await store.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n");
  const held = { type: "Note", title: "A", ...FIELDS };
  let version = await store.write("notes/a", { id: "notes/a", frontmatter: held, body: "Body.\n" });
  const updated = await runOperation(documentsUpdate, { documentId: "notes/a", setFields: { title: "A2" } }, { store, actor: "human:ada" }, context());
  assert.equal(updated.ok, true, JSON.stringify(updated));
  ({ version } = await store.read("notes/a"));
  const replaced = await runOperation(documentsReplace, { documentId: "notes/a", expectedVersion: version, frontmatter: { ...held, title: "A3" }, body: "Body.\n" }, { store, actor: "human:ada" }, context());
  assert.equal(replaced.ok, true, JSON.stringify(replaced));
  const { doc } = await store.read("notes/a");
  assert.deepEqual([doc.frontmatter.title, doc.frontmatter.stale_after, doc.frontmatter.usage_window], ["A3", FIELDS.stale_after, FIELDS.usage_window]);
});
