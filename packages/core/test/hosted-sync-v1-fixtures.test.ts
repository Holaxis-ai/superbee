/**
 * `@superbee/core/hosted-transport` against the `/sync/v1` golden exchanges: each fixture under
 * `fixtures/hosted-sync-v1/` is one request and the exact answer the real hosted gateway app
 * emitted. The files are generated in superbee-hosted (`test/support/sync-v1-exchanges.ts`) and
 * copied here unchanged, with the index's `source` naming the hosted commit; a hosted CI job fails
 * when these copies and the generator's output differ, so edit them only by copying. Every
 * read, write and outcome answer the CLI checkout depends on must decode, refuse or classify as
 * the row it names, through the real fetch carrier. The CLI's fake host is held to the same
 * exchanges by `packages/cli/test/hosted-fake-contract.test.ts`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyWriteAnswer,
  BLOB_OPERATION_IDS,
  createFetchCarrier,
  createPortRunner,
  HostedCarrierError,
  isPageRestart,
  createHostedReadAdapter,
  decodeDocumentRead,
  decodeHostedCapabilities,
  decodeOutcomeAnswer,
  decodeDocumentHistory,
  definitionFindingsText,
  DEFINITION_FINDINGS_TEXT_BYTES,
  parseWriteResult,
  decodeHistoryAnswer,
  decodeOperationListing,
  decodeOperationRun,
  HOSTED_READ_BOUNDS,
  isOperationId,
  familyRefusal,
  isAnswerTooLarge,
  operationRunBody,
  operationRefusal,
  readRefusal,
  classifyRootAnswer,
  rootVersionOf,
  rootWriteRequest,
  ROOT_OPERATION_ID,
  sendRootWrite,
  SYNC_READ_ROUTES,
  type HostedAnswer,
  type HostedHistoryRequest,
} from "../src/hosted-transport/index.js";
import { MALFORMED_ANSWER, MalformedAnswer, RemoteError } from "../src/remote-error.js";
import { versionOfBytes } from "../src/versioning.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "hosted-sync-v1");

interface Exchange {
  name: string;
  route: string;
  rows: string[];
  request: { method: string; headers: Record<string, string>; body: string };
  response: { status: number; headers: Record<string, string>; body: string; truncated: boolean };
}

/** The export route's 200 answer is a zip, recorded as base64 in place of `body`. */
interface BinaryExchange {
  response: { status: number; headers: Record<string, string>; bodyBase64: string };
}

const index = JSON.parse(readFileSync(path.join(FIXTURES, "index.json"), "utf8")) as {
  source: string;
  exchanges: { name: string; file: string; route: string; rows: string[]; status: number }[];
};
const exchanges = new Map<string, Exchange>(index.exchanges.map((entry) => [entry.name, JSON.parse(readFileSync(path.join(FIXTURES, entry.file), "utf8")) as Exchange]));
const fixture = (name: string): Exchange => exchanges.get(name) ?? assert.fail(`no fixture ${name}`);

const BUNDLE = "notes.a";
const OPERATIONS_ROUTE = "/sync/v1/operations";
const RUN_ROUTE = "/sync/v1/run";

/** The routes the Sync door's read adapter asks: the working copy's, and `run` for document reads. */
type ReadRoute = keyof typeof SYNC_READ_ROUTES | "run";

/** An answer written in the test, for a situation no golden records. */
type InlineAnswer = { status: number; headers: Record<string, string>; body: string };

/** A read adapter whose fetch answers every request with the named exchange's exact bytes. */
function adapterAnswering(byRoute: Partial<Record<ReadRoute, string | InlineAnswer>>, sent: Record<string, unknown>[] = []) {
  return adapterServing((route) => byRoute[route], sent);
}

/**
 * A read adapter, with the Sync door's port runner, whose fetch answers each request with the
 * exchange `pick` names for its route and input. Each request body is recorded in `sent`.
 */
function adapterServing(pick: (route: ReadRoute, input: Record<string, unknown>) => string | InlineAnswer | undefined, sent: Record<string, unknown>[] = []) {
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const pathname = new URL(String(input)).pathname;
    const route = pathname === RUN_ROUTE ? "run" : (Object.keys(SYNC_READ_ROUTES) as (keyof typeof SYNC_READ_ROUTES)[]).find((key) => SYNC_READ_ROUTES[key] === pathname);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    sent.push(body);
    const name = route && pick(route, body);
    if (!name) return assert.fail(`no exchange for ${pathname}`);
    const response = typeof name === "string" ? fixture(name).response : name;
    return new Response(response.status === 304 || response.body === "" ? null : response.body, { status: response.status, headers: response.headers });
  }) as typeof fetch;
  const carrier = createFetchCarrier({ baseUrl: "https://hosted.example", fetch, credentials: async () => ({ Authorization: "Bearer token" }) });
  const runner = createPortRunner({ carrier, prefix: "/sync/v1" });
  return createHostedReadAdapter({ carrier, bundleId: BUNDLE, routes: SYNC_READ_ROUTES, runner, sleep: async () => {} });
}

function answerOf(exchange: Exchange): HostedAnswer {
  const { body, status, headers } = exchange.response;
  return { status, headers: new Headers(headers), body: body === "" ? undefined : JSON.parse(body) };
}

test(`golden /sync/v1 exchanges (${index.source}) are indexed as recorded`, () => {
  assert.equal(exchanges.size, index.exchanges.length);
  assert.deepEqual(index.exchanges.map(entry => entry.file).sort(), readdirSync(FIXTURES).filter(name => name.endsWith(".json") && name !== "index.json").sort());
  for (const entry of index.exchanges) {
    const exchange = fixture(entry.name);
    assert.equal(exchange.route, entry.route);
    assert.equal(exchange.response.status, entry.status);
    assert.deepEqual(exchange.rows, entry.rows);
  }
});

test("export 200 is a complete store-only zip whose last entry is the manifest", () => {
  const { response } = fixture("export-200") as unknown as BinaryExchange;
  assert.equal(response.headers["content-type"], "application/zip");
  assert.equal(response.headers["content-disposition"], 'attachment; filename="notes.a-2.zip"');
  const bytes = Buffer.from(response.bodyBase64, "base64");
  // The end record closes the archive (a stopped export has none) and names the entries.
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
  assert.equal(bytes.readUInt16LE(bytes.length - 12), 3);
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.equal(bytes.readUInt16LE(8), 0, "stored, not compressed");
});

test("export refusals carry the working copy routes' bytes", () => {
  assert.deepEqual(JSON.parse(fixture("export-404-bundle-not-found").response.body).error.code, "bundle_not_found");
  assert.deepEqual(JSON.parse(fixture("export-400-invalid-input").response.body), { error: { code: "invalid_input" } });
  assert.equal(fixture("export-401-unauthenticated").response.body, fixture("run-401-unauthenticated").response.body);
});

// ── reads ──────────────────────────────────────────────────────────────────────────────────

test("run 200 read ok: documents.read.v1 run by id decodes to the document at its version, from the golden request", async () => {
  const sent: Record<string, unknown>[] = [];
  const adapter = adapterAnswering({ run: "run-200-read-ok" }, sent);
  const read = await adapter.read("notes/one");
  const expected = JSON.parse(fixture("run-200-read-ok").response.body) as { data: { document: { frontmatter: object; body: string }; version: string } };
  assert.deepEqual(read, { doc: { id: "notes/one", frontmatter: expected.data.document.frontmatter, body: expected.data.document.body }, version: expected.data.version });
  assert.deepEqual(sent, [JSON.parse(fixture("run-200-read-ok").request.body)]);
});

test("run 200 read ok qualified: an envelope naming the bundle <workspace>/<bundle-id> gets the bare id's answer, byte for byte", () => {
  const qualified = fixture("run-200-read-ok-qualified");
  const bare = fixture("run-200-read-ok");
  const [q, b] = [qualified, bare].map((exchange) => JSON.parse(exchange.request.body) as { bundleId: string; input: unknown });
  assert.equal(q!.bundleId, `tenant-a/${b!.bundleId}`);
  assert.deepEqual(q!.input, b!.input);
  assert.equal(qualified.response.body, bare.response.body);
});

test("whoami 200 names each workspace with its slug", () => {
  const body = JSON.parse(fixture("whoami-200").response.body) as { tenantIds: string[]; workspaces: { tenantId: string; slug: string | null }[] };
  assert.deepEqual(body.workspaces.map((w) => w.tenantId), body.tenantIds);
});

test("run 200 read ok: an answer naming another document is malformed, naming the route", () => {
  const body = JSON.parse(fixture("run-200-read-ok").response.body);
  assert.throws(() => decodeDocumentRead("notes/other", body, RUN_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === RUN_ROUTE && error.code === MALFORMED_ANSWER);
});

test("read: the write-result shape (bundleId, documentId beside data) is not documents.read.v1's answer", async () => {
  const real = JSON.parse(fixture("run-200-read-ok").response.body) as { data: { document: { frontmatter: object; body: string }; version: string } };
  const writeShaped = { ok: true, operationId: "documents.read.v1", data: { bundleId: BUNDLE, documentId: "notes/one", version: real.data.version, document: { frontmatter: real.data.document.frontmatter, body: real.data.document.body } } };
  const error = (() => {
    try {
      decodeDocumentRead("notes/one", writeShaped, RUN_ROUTE);
    } catch (caught) {
      return caught;
    }
    return undefined;
  })();
  assert.ok(error instanceof MalformedAnswer);
  assert.equal(error.route, RUN_ROUTE);
});

test("run 200 read document_not_found is the ENOENT every backend answers absence with", async () => {
  const adapter = adapterAnswering({ run: "run-200-read-document-not-found" });
  await assert.rejects(adapter.read("notes/absent"), (error: unknown) => (error as { code?: unknown }).code === "ENOENT");
});

test("a read's bundle_not_found is an authority refusal, not a malformed answer", async () => {
  // The golden bundle refusal is a history run's; a read's names its own operation, with the same error.
  const golden = fixture("run-200-bundle-not-found").response;
  const refusal = { ...golden, body: JSON.stringify({ ...JSON.parse(golden.body), operationId: "documents.read.v1" }) };
  const adapter = adapterAnswering({ run: refusal });
  await assert.rejects(adapter.read("notes/one"), (error: unknown) => error instanceof RemoteError && !(error instanceof MalformedAnswer) && error.code === "bundle_not_found");
});

test("run 400 and 401 refuse a read with the host's status", async () => {
  await assert.rejects(adapterAnswering({ run: "run-400-invalid-input" }).read("notes/one"), (error: unknown) => error instanceof RemoteError && error.status === 400 && error.code === "invalid_input");
  // The sync bearer admission answers `{"error":"invalid_token"}`: a string, not `{ code }`.
  await assert.rejects(adapterAnswering({ run: "run-401-unauthenticated" }).read("notes/one"), (error: unknown) => error instanceof RemoteError && error.status === 401 && error.code === "AUTH_REQUIRED");
});

test("capabilities 200 decodes", () => {
  const decoded = decodeHostedCapabilities(JSON.parse(fixture("capabilities-200").response.body));
  assert.equal(decoded.operations, true);
  assert.ok(decoded.root);
  assert.equal(versionOfBytes(decoded.root.content), decoded.root.version);
});

test("capabilities 200 says whether the caller may change the model: absent is null, then allowed or refused", () => {
  assert.equal(decodeHostedCapabilities(JSON.parse(fixture("capabilities-200").response.body)).definitionWrites, null);
  assert.equal(decodeHostedCapabilities(JSON.parse(fixture("capabilities-200-definition-writes-allowed").response.body)).definitionWrites, "allowed");
  assert.equal(decodeHostedCapabilities(JSON.parse(fixture("capabilities-200-definition-writes-refused").response.body)).definitionWrites, "refused");
  // A value the client does not know fails closed, and never stops the pull.
  for (const value of ["yes", true, 1, null]) {
    const body = { ...JSON.parse(fixture("capabilities-200-definition-writes-allowed").response.body), definitionWrites: value };
    assert.equal(decodeHostedCapabilities(body).definitionWrites, "refused");
  }
});

test("capabilities 200 says whether the caller may replace the root index.md; absent (an older host) and anything unknown read as refused", () => {
  assert.equal(decodeHostedCapabilities(JSON.parse(fixture("capabilities-200").response.body)).rootWrites, "allowed");
  assert.equal(decodeHostedCapabilities(JSON.parse(fixture("capabilities-200-root-writes-allowed").response.body)).rootWrites, "allowed");
  assert.equal(decodeHostedCapabilities(JSON.parse(fixture("capabilities-200-root-writes-refused").response.body)).rootWrites, "refused");
  // A host from before the root write states nothing: the root stays held.
  const { rootWrites: _stated, ...older } = JSON.parse(fixture("capabilities-200").response.body) as Record<string, unknown>;
  assert.equal(decodeHostedCapabilities(older).rootWrites, "refused");
  for (const value of ["refused", "yes", true, null]) {
    assert.equal(decodeHostedCapabilities({ ...older, rootWrites: value }).rootWrites, "refused", String(value));
  }
  // After a root write, the capabilities answer serves the bytes it stored at their digest: what a
  // client that lost the write's answer compares with the digest of what it sent.
  const moved = decodeHostedCapabilities(JSON.parse(fixture("capabilities-200-root-moved").response.body));
  const written = JSON.parse(fixture("root-200-ok").request.body) as { content: string };
  assert.deepEqual(moved.root, { content: written.content, version: rootVersionOf(written.content) });
  assert.equal(moved.root!.version, (JSON.parse(fixture("root-200-ok").response.body) as { data: { version: string } }).data.version);
});

test("root writes: the client's request is the recorded one byte for byte, and every recorded answer classifies as its row", async () => {
  const expected: Record<string, { kind: string; code?: string; authorization?: string; malformed?: true }> = {
    "root-200-ok": { kind: "committed" },
    "root-200-ok-created": { kind: "committed" },
    "root-200-version-conflict": { kind: "conflict" },
    "root-200-document-exists": { kind: "conflict" },
    "root-200-validation-failed": { kind: "refused", code: "validation_failed" },
    "root-200-insufficient-scope": { kind: "refused", code: "insufficient_scope", authorization: "PERMISSION_DENIED" },
    "root-400-identified": { kind: "refused", code: "invalid_input", malformed: true },
  };
  assert.deepEqual(index.exchanges.filter((entry) => entry.route === "/sync/v1/root").map((entry) => entry.name).sort(), Object.keys(expected).sort());
  for (const [name, want] of Object.entries(expected)) {
    const exchange = fixture(name);
    const body = JSON.parse(exchange.request.body) as { bundleId: string; content: string; expectedVersion?: string; expectAbsent?: true };
    const base = body.expectAbsent ? null : body.expectedVersion!;
    const outcome = classifyRootAnswer(answerOf(exchange), { bundleId: body.bundleId, sent: rootVersionOf(body.content) }) as Record<string, unknown>;
    assert.equal(outcome.kind, want.kind, name);
    for (const key of ["code", "authorization", "malformed"] as const) if (want[key] !== undefined) assert.equal(outcome[key], want[key], `${name} ${key}`);
    if (want.kind === "committed") assert.equal(outcome.version, rootVersionOf(body.content), `${name}: the host's version is the digest of the bytes sent`);
    if (want.kind === "conflict") assert.match(String(outcome.current), /^sha256:[0-9a-f]{64}$/, name);
    // The 400 is the host refusing an identified root write: the client never sends that header.
    if (name === "root-400-identified") {
      assert.ok("x-superbee-write-request" in exchange.request.headers);
      continue;
    }
    assert.equal(rootWriteRequest(body.bundleId, body.content, base).body, exchange.request.body, `${name}: request bytes`);
    // Through the real fetch carrier: the headers sent are the recorded ones, and never an identity.
    let sent: Headers | undefined;
    const carrier = createFetchCarrier({
      baseUrl: "https://hosted.example",
      credentials: async () => ({ Authorization: "Bearer token" }),
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        sent = new Headers(init?.headers);
        assert.equal(String(init?.body), exchange.request.body, name);
        return new Response(exchange.response.body, { status: exchange.response.status, headers: exchange.response.headers });
      }) as typeof fetch,
    });
    const via = exchange.request.headers["x-superbee-via"];
    const answered = await sendRootWrite({ carrier, route: exchange.route, bundleId: body.bundleId, binding: exchange.request.headers["x-superbee-checkout"]!, content: body.content, base, ...(via ? { via } : {}) });
    assert.equal(answered.kind, want.kind, name);
    assert.equal(sent!.get("x-superbee-write-request"), null, name);
    assert.equal(sent!.get("x-superbee-checkout"), exchange.request.headers["x-superbee-checkout"], name);
    assert.equal(sent!.get("x-superbee-via"), via ?? null, name);
  }
  assert.equal(ROOT_OPERATION_ID, (JSON.parse(fixture("root-200-ok").response.body) as { operationId: string }).operationId);
});

test("capabilities 200 states the host's document write bound; an absent or malformed one reads as none, never a refusal", () => {
  const body = JSON.parse(fixture("capabilities-200").response.body);
  assert.equal(decodeHostedCapabilities(body).documentInputBytes, 983_040);
  const { limits: _stated, ...older } = body;
  assert.equal(decodeHostedCapabilities(older).documentInputBytes, null);
  for (const limits of [{ documentInputBytes: "983040" }, { documentInputBytes: 0 }, { documentInputBytes: -1 }, { documentInputBytes: 1.5 }, [983_040], null, "big"]) {
    assert.equal(decodeHostedCapabilities({ ...body, limits }).documentInputBytes, null);
  }
});

test("200 definition_incompatible carries the findings; the transport's refusal names them, never beyond the host's bounds", () => {
  const exchange = fixture("replace-200-definition-incompatible");
  const expected = { operationIds: ["documents.replace.v1"], documentId: "conventions/note", bundleId: BUNDLE };
  const { row, result } = classifyWriteAnswer(answerOf(exchange), expected);
  assert.equal(row.answer, "200 definition_incompatible");
  assert.deepEqual([row.recorded, row.outcome], ["settled-only", "refused"]);
  assert.ok(result && !result.ok);
  assert.equal(
    definitionFindingsText(result.error.definitionDetails),
    "instance_invalid on Kind 'Note' field 'stage' (KIND_FIELD_MISSING): 1 document, notes/one",
  );
  const body = JSON.parse(exchange.response.body) as { error: Record<string, unknown> };
  // The details ride only on the refusal they explain: on another code or write state the envelope is not admitted.
  const { definitionDetails: _details, ...bareError } = body.error;
  for (const bad of [
    { ...body, error: { ...body.error, code: "validation_failed" } },
    { ...body, error: { ...body.error, writeState: "unknown" } },
    // A model-change refusal always says nothing was applied, with or without its findings.
    { ...body, error: { ...bareError, writeState: "unknown" } },
  ]) {
    assert.throws(() => parseWriteResult(bad, expected));
    assert.equal(classifyWriteAnswer({ status: 200, body: bad, headers: new Headers() } as HostedAnswer, expected).row.answer, "200 other");
  }
  // Their contents are read leniently: a host that adds a field, or a finding the client cannot
  // read, never makes the recorded refusal unreadable (it would stay unknown on every sync).
  const finding = (body.error.definitionDetails as { findings: Record<string, unknown>[] }).findings[0]!;
  const extended = { ...body, error: { ...body.error, definitionDetails: { version: 2, findings: [{ ...finding, severity: "high" }, { rule: 7 }, "x"], truncated: false, extra: true } } };
  assert.equal(classifyWriteAnswer({ status: 200, body: extended, headers: new Headers() } as HostedAnswer, expected).row.answer, "200 definition_incompatible");
  assert.equal(definitionFindingsText(extended.error.definitionDetails), "instance_invalid on Kind 'Note' field 'stage' (KIND_FIELD_MISSING): 1 document, notes/one");
  for (const unreadable of [undefined, null, "x", { findings: "x" }, { findings: [{}] }]) assert.equal(definitionFindingsText(unreadable), "");
  // Host text: control and format characters never reach the journal or the terminal.
  assert.equal(definitionFindingsText({ findings: [{ rule: "instance_invalid", type: "No\u001b[31mte\u202e", instances: { count: 1, ids: ["a\u0007b"] } }] }), "instance_invalid on Kind 'No[31mte': 1 document, ab");
  const many = { version: 1, findings: [{ rule: "convention_removed_in_use", conventionId: "conventions/note", type: "Note", instances: { count: 40, ids: Array.from({ length: 16 }, (_, n) => `notes/${n}`) } }], truncated: true };
  assert.equal(definitionFindingsText(many), "convention_removed_in_use on Kind 'Note': 40 documents, notes/0, notes/1, notes/2, notes/3, notes/4, ...; and more");
  // The text stays within its bound however large the host's findings (16 findings, every part at 256).
  const long = "x".repeat(256);
  const largest = { version: 1, findings: Array.from({ length: 16 }, () => ({ rule: long, type: long, field: long, detail: long, instances: { count: 99, ids: Array.from({ length: 16 }, () => long) } })), truncated: true };
  const text = definitionFindingsText(largest);
  assert.ok(new TextEncoder().encode(text).byteLength <= DEFINITION_FINDINGS_TEXT_BYTES, `${text.length}`);
  assert.match(text, /and 15 more$/);
});

test("heads 200 and 304 decode through the adapter", async () => {
  const listing = await adapterAnswering({ heads: "heads-200" }).heads();
  const expected = JSON.parse(fixture("heads-200").response.body) as { digest: string; heads: unknown[] };
  assert.deepEqual(listing, { digest: expected.digest, heads: expected.heads });
  assert.equal(await adapterAnswering({ heads: "heads-304" }).heads({ ifNoneMatch: expected.digest }), null);
});

test("snapshot 200 decodes whole, and each document's version is its read's", async () => {
  const snapshot = await adapterAnswering({ snapshot: "snapshot-200" }).snapshot();
  const docs = [];
  for await (const doc of snapshot.docs) docs.push(doc);
  assert.equal(docs.length, snapshot.header.count);
  const read = JSON.parse(fixture("run-200-read-ok").response.body) as { data: { version: string; document: { body: string } } };
  assert.equal(docs[0]!.version, read.data.version);
  assert.equal(docs[0]!.body, read.data.document.body);
});

test("heads 200 no root decodes, with the root version header saying none", async () => {
  const listing = await adapterAnswering({ heads: "heads-200-no-root" }).heads();
  const expected = JSON.parse(fixture("heads-200-no-root").response.body) as { digest: string; heads: unknown[] };
  assert.deepEqual(listing, { digest: expected.digest, heads: expected.heads });
  assert.equal(fixture("heads-200-no-root").response.headers["x-superbee-root-version"], "none");
});

/** The paged exchanges: the first page for a request without a cursor, the last for one with it. */
const byCursor = (first: string, last: string) => (_route: string, input: Record<string, unknown>) => (input.cursor === undefined ? first : last);

test("heads 200 page: the adapter follows the cursor and assembles the whole listing under its digest", async () => {
  const listing = await adapterServing(byCursor("heads-200-page-first", "heads-200-page-last")).heads();
  const [first, last] = ["heads-200-page-first", "heads-200-page-last"].map((name) => JSON.parse(fixture(name).response.body) as { count: number; digest: string; heads: unknown[] });
  assert.deepEqual(listing, { digest: first!.digest, heads: [...first!.heads, ...last!.heads] });
  assert.equal(listing!.heads.length, first!.count);
});

test("snapshot 200 page: the adapter stitches the pages into one snapshot of every document", async () => {
  const snapshot = await adapterServing(byCursor("snapshot-200-page-first", "snapshot-200-page-last")).snapshot();
  const docs = [];
  for await (const doc of snapshot.docs) docs.push(doc);
  const heads = JSON.parse(fixture("heads-200-page-first").response.body) as { count: number; digest: string };
  assert.deepEqual(snapshot.header, { count: heads.count, digest: heads.digest });
  const last = JSON.parse(fixture("heads-200-page-last").response.body) as { heads: { id: string; version: string }[] };
  assert.deepEqual(docs.map((doc) => doc.id).slice(-1), last.heads.map((head) => head.id));
  assert.equal(docs.length, heads.count);
});

test("refusal 409 concurrent_change: a page of a listing that moved restarts, and the refusal stands after the attempts", async () => {
  let firsts = 0;
  const adapter = adapterServing((_route, input) => {
    if (input.cursor !== undefined) return "heads-409-concurrent-change";
    firsts += 1;
    return "heads-200-page-first";
  });
  await assert.rejects(adapter.heads(), (error: unknown) => isPageRestart(error) && (error as RemoteError).status === 409);
  assert.equal(firsts, 3, "the listing started again from the first page");
});

test("refusal 503 backend_unavailable is the carrier's unavailable, not an authority refusal", async () => {
  await assert.rejects(adapterAnswering({ heads: "heads-503-backend-unavailable" }).heads(), (error: unknown) => error instanceof HostedCarrierError && error.code === "unavailable");
});

test("refusal 403 access_denied (a client without the sync surface) asks for sign-in with the host's status", async () => {
  await assert.rejects(adapterAnswering({ run: "run-403-access-denied" }).read("notes/one"), (error: unknown) => error instanceof RemoteError && error.status === 403 && error.code === "AUTH_REQUIRED");
});

test("a malformed heads or capabilities answer names its route", async () => {
  const fetch = (async () => {
    return new Response(JSON.stringify({ unexpected: true }), { status: 200, headers: { "content-type": "application/json", "x-superbee-root-version": "none" } });
  }) as typeof fetch;
  const carrier = createFetchCarrier({ baseUrl: "https://hosted.example", fetch, credentials: async () => ({ Authorization: "Bearer token" }) });
  const adapter = createHostedReadAdapter({ carrier, bundleId: BUNDLE, routes: SYNC_READ_ROUTES });
  await assert.rejects(adapter.heads(), (error: unknown) => error instanceof MalformedAnswer && error.route === SYNC_READ_ROUTES.heads);
  await assert.rejects(adapter.hostedCapabilities(), (error: unknown) => error instanceof MalformedAnswer && error.route === SYNC_READ_ROUTES.capabilities);
});

// ── history ────────────────────────────────────────────────────────────────────────────────

// History runs documents.history.v1 by id: each exchange is a run of it.
const HISTORY_ROUTE = RUN_ROUTE;

/** The page a run exchange's input asks for, as the client states it. */
function historyRequestOf(exchange: Exchange): HostedHistoryRequest {
  const { input } = JSON.parse(exchange.request.body) as { input: { documentId: string; limit?: number; before?: number; includeContent?: true } };
  return { documentId: input.documentId, limit: input.limit ?? 20, ...(input.before === undefined ? {} : { before: input.before }), ...(input.includeContent ? { includeContent: true } : {}) };
}

/** The run exchange's answer, through the real fetch carrier under the history bound. */
async function historyAnswer(name: string): Promise<HostedAnswer> {
  assert.equal(fixture(name).route, HISTORY_ROUTE);
  return exchangeAnswer(name, HOSTED_READ_BOUNDS.historyBytes);
}

test("history (run 200 ok): documents.history.v1 decodes newest first, with each agent label and the first page's total", async () => {
  const answer = await historyAnswer("run-200-ok");
  assert.equal(answer.status, 200);
  const decoded = decodeHistoryAnswer(historyRequestOf(fixture("run-200-ok")), answer.body, HISTORY_ROUTE);
  assert.ok(decoded.ok);
  const expected = JSON.parse(fixture("run-200-ok").response.body) as { data: { versions: { seq: number; version: string; actor: string; timestamp: string; agent?: string }[]; total: number } };
  assert.deepEqual(decoded.page.versions, expected.data.versions);
  assert.deepEqual(decoded.page.versions.map((row) => row.seq), [2, 1]);
  assert.equal(decoded.page.versions[1]!.agent, "sync/credential:cli;via=claude-code");
  assert.equal(decoded.page.more, false);
  assert.equal(decoded.page.total, 2);
});

test("run 200 history content: a page back carries the version's bytes, which hash to its version, and no total", async () => {
  const exchange = fixture("run-200-history-content");
  // The client's run body for this page is the golden request.
  const { input } = JSON.parse(exchange.request.body) as { input: { documentId: string; limit: number; before: number; includeContent: true } };
  assert.equal(JSON.stringify(operationRunBody(BUNDLE, "documents.history.v1", { documentId: input.documentId, limit: input.limit, before: input.before, includeContent: input.includeContent })), exchange.request.body);
  const decoded = decodeHistoryAnswer(historyRequestOf(exchange), (await historyAnswer("run-200-history-content")).body, HISTORY_ROUTE);
  assert.ok(decoded.ok);
  const [version] = decoded.page.versions;
  assert.equal(version!.seq, 1);
  assert.equal(versionOfBytes(version!.content!), version!.version);
  assert.equal(decoded.page.total, undefined);
  // The same row's content, altered by one byte, no longer matches its version.
  const tampered = JSON.parse(exchange.response.body) as { data: { versions: { content: string }[] } };
  tampered.data.versions[0]!.content = tampered.data.versions[0]!.content.replace("via", "vib");
  assert.throws(() => decodeDocumentHistory(historyRequestOf(exchange), tampered, HISTORY_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === HISTORY_ROUTE);
});

test("history (run 200 document_not_found) is the operation's refusal, not a malformed answer", async () => {
  const decoded = decodeHistoryAnswer(historyRequestOf(fixture("run-200-document-not-found")), (await historyAnswer("run-200-document-not-found")).body, HISTORY_ROUTE);
  assert.deepEqual(decoded, { ok: false, refusal: { code: "document_not_found", message: "The document was not found.", retryable: false } });
});

test("history (run 400 invalid_input) refuses with the host's status", async () => {
  const answer = await historyAnswer("run-400-invalid-input");
  const error = readRefusal(answer);
  assert.ok(error instanceof RemoteError && error.status === 400 && error.code === "invalid_input");
});

test("history: an answer that breaks the page asked for is malformed, naming the route", () => {
  const ok = fixture("run-200-ok");
  const request = historyRequestOf(ok);
  const body = () => JSON.parse(ok.response.body) as { operationId: string; data: Record<string, unknown> & { versions: Record<string, unknown>[] } };
  const refuses = (mutate: (value: ReturnType<typeof body>) => void, asked: HostedHistoryRequest = request) => {
    const value = body();
    mutate(value);
    assert.throws(() => decodeDocumentHistory(asked, value, HISTORY_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === HISTORY_ROUTE);
  };
  assert.ok(decodeDocumentHistory(request, body(), HISTORY_ROUTE));
  refuses((value) => void (value.operationId = "documents.read.v1"));
  refuses((value) => void (value.data.documentId = "notes/other"));
  refuses((value) => void value.data.versions.reverse());
  refuses((value) => void (value.data.versions[0]!.seq = 1));
  refuses((value) => void (value.data.versions[0]!.version = "not-a-version"));
  refuses((value) => void (value.data.versions[0]!.content = "---\n"));
  refuses((value) => void delete value.data.total);
  refuses((value) => void (value.data.total = 5));
  refuses((value) => void (value.data.more = "no"));
  refuses(() => {}, { ...request, limit: 1 });
  refuses(() => {}, { ...request, before: 2 });
  refuses((value) => void (value.data.more = true), { ...request, limit: 3 });
  refuses(() => {}, { ...request, includeContent: true });
  // A first page that says more exists lists fewer than the total.
  refuses((value) => void (value.data.more = true), { ...request, limit: 2 });
});

test("operationRefusal: one reading of every operation's refusal, strict about whose it is", () => {
  const body = JSON.parse(fixture("run-200-document-not-found").response.body);
  assert.equal(operationRefusal(JSON.parse(fixture("run-200-ok").response.body), "documents.history.v1"), undefined);
  assert.deepEqual(operationRefusal(body, "documents.history.v1"), { code: "document_not_found", message: "The document was not found.", retryable: false });
  assert.deepEqual(operationRefusal(JSON.parse(fixture("run-200-read-document-not-found").response.body), "documents.read.v1")?.code, "document_not_found");
  for (const bad of [{ ...body, operationId: "documents.read.v1" }, { ...body, error: { code: "" } }, { ok: false, operationId: "documents.history.v1" }]) {
    assert.throws(() => operationRefusal(bad, "documents.history.v1", HISTORY_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === HISTORY_ROUTE);
  }
});

// ── operations by id ───────────────────────────────────────────────────────────────────────

/** The exchange's answer, through the real fetch carrier under `maximum`, after checking the request the client would send. */
async function exchangeAnswer(name: string, maximum: number): Promise<HostedAnswer> {
  const exchange = fixture(name);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new URL(String(input)).pathname, exchange.route);
    assert.equal(String(init?.body), exchange.request.body, "the client sends the golden request's exact bytes");
    return new Response(exchange.response.body, { status: exchange.response.status, headers: exchange.response.headers });
  }) as typeof fetch;
  const carrier = createFetchCarrier({ baseUrl: "https://hosted.example", fetch, credentials: async () => ({ Authorization: "Bearer token" }) });
  return carrier.json(exchange.route, JSON.parse(exchange.request.body), new AbortController().signal, { maximum });
}

const HISTORY_RUN_INPUT = { documentId: "notes/via" };

test("operations 200: the listing decodes to its pinned descriptors, read and history, host text intact, schemas carried as data", async () => {
  const answer = await exchangeAnswer("operations-200", HOSTED_READ_BOUNDS.operationsBytes);
  assert.equal(answer.status, 200);
  const listing = decodeOperationListing(answer.body, OPERATIONS_ROUTE);
  const raws = (JSON.parse(fixture("operations-200").response.body) as { operations: Record<string, unknown>[] }).operations;
  assert.deepEqual(listing.notes, []);
  assert.deepEqual(listing.operations.map((operation) => operation.operationId), ["documents.read.v1", "documents.history.v1"]);
  for (const [n, operation] of listing.operations.entries()) {
    const raw = raws[n]!;
    assert.equal(operation.operationId, raw.operationId);
    assert.equal(operation.title, raw.title);
    assert.equal(operation.description, raw.description);
    assert.equal(operation.maximumOutputBytes, 1048576);
    assert.deepEqual(operation.inputJsonSchema, raw.inputJsonSchema);
    assert.deepEqual(operation.resultJsonSchema, raw.resultJsonSchema);
    assert.deepEqual(operation.dataJsonSchema, raw.dataJsonSchema);
    assert.equal(typeof operation.dataJsonSchema, "object");
    assert.deepEqual(operation.annotations, raw.annotations);
  }
});

test("operations: the data schema is passed on when the host states one, and left out otherwise", () => {
  const good = goldenDescriptor();
  const { dataJsonSchema: _, ...older } = good as Record<string, unknown>;
  const rows = [
    { ...older, operationId: "documents.read.v1" },
    { ...good, operationId: "documents.graph.v1", dataJsonSchema: "not an object" },
    { ...good, operationId: "bundles.inspect.v1", dataJsonSchema: nested(33) },
    { ...good, operationId: "bundles.model.v1", dataJsonSchema: nested(32) },
    good,
  ];
  const { operations, notes } = decodeOperationListing({ operations: rows }, OPERATIONS_ROUTE);
  assert.deepEqual(notes, []);
  assert.deepEqual(operations.map((operation) => "dataJsonSchema" in operation), [false, false, false, true, true]);
});

test("refusal 404 bundle_not_found on operations is the capabilities refusal, with the host's status", async () => {
  const error = readRefusal(await exchangeAnswer("operations-404-bundle-not-found", HOSTED_READ_BOUNDS.operationsBytes));
  assert.ok(error instanceof RemoteError && error.status === 404 && error.code === "bundle_not_found");
  assert.equal(fixture("operations-404-bundle-not-found").response.body, fixture("export-404-bundle-not-found").response.body);
});

test("run 200 ok: the client's run body is the golden request, and the answer decodes to the history page", async () => {
  assert.equal(JSON.stringify(operationRunBody("notes.a", "documents.history.v1", HISTORY_RUN_INPUT)), fixture("run-200-ok").request.body);
  // An input already naming the same bundle sends the same bytes.
  assert.equal(JSON.stringify(operationRunBody("notes.a", "documents.history.v1", { documentId: "notes/via", bundleId: "notes.a" })), fixture("run-200-ok").request.body);
  const answer = await exchangeAnswer("run-200-ok", HOSTED_READ_BOUNDS.runBytes);
  const run = decodeOperationRun("documents.history.v1", answer.body, RUN_ROUTE);
  assert.ok(run.ok);
  assert.deepEqual(run.data, (JSON.parse(fixture("run-200-ok").response.body) as { data: unknown }).data);
  // A read runs by id the same way.
  const read = fixture("run-200-read-ok");
  assert.equal(JSON.stringify(operationRunBody("notes.a", "documents.read.v1", { documentId: "notes/one" })), read.request.body);
  const decoded = decodeOperationRun("documents.read.v1", (await exchangeAnswer("run-200-read-ok", HOSTED_READ_BOUNDS.runBytes)).body, RUN_ROUTE);
  assert.ok(decoded.ok);
});

test("run 200 document_not_found and bundle_not_found are the operation's refusals", async () => {
  const absent = decodeOperationRun("documents.history.v1", (await exchangeAnswer("run-200-document-not-found", HOSTED_READ_BOUNDS.runBytes)).body, RUN_ROUTE);
  assert.deepEqual(absent, { ok: false, refusal: { code: "document_not_found", message: "The document was not found.", retryable: false } });
  const gone = decodeOperationRun("documents.history.v1", (await exchangeAnswer("run-200-bundle-not-found", HOSTED_READ_BOUNDS.runBytes)).body, RUN_ROUTE);
  assert.equal(gone.ok, false);
  assert.equal(!gone.ok && gone.refusal.code, "bundle_not_found");
  const unread = decodeOperationRun("documents.read.v1", (await exchangeAnswer("run-200-read-document-not-found", HOSTED_READ_BOUNDS.runBytes)).body, RUN_ROUTE);
  assert.deepEqual(unread, { ok: false, refusal: { code: "document_not_found", message: "The document was not found.", retryable: false } });
});

test("run 400 unknown_operation and invalid_input refuse with the host's status and code; an old gateway's unknown route is its own body", async () => {
  const unknown = readRefusal(await exchangeAnswer("run-400-unknown-operation", HOSTED_READ_BOUNDS.runBytes));
  assert.ok(unknown instanceof RemoteError && unknown.status === 400 && unknown.code === "unknown_operation");
  assert.equal(fixture("run-400-unknown-operation").response.body, '{"error":{"code":"unknown_operation"}}');
  const invalid = readRefusal(await exchangeAnswer("run-400-invalid-input", HOSTED_READ_BOUNDS.runBytes));
  assert.ok(invalid instanceof RemoteError && invalid.status === 400 && invalid.code === "invalid_input");
  // The client never sends an input naming another bundle than the envelope's.
  const request = JSON.parse(fixture("run-400-invalid-input").request.body) as { bundleId: string; operationId: string; input: Record<string, unknown> };
  assert.throws(() => operationRunBody(request.bundleId, request.operationId, request.input), RangeError);
  const old = fixture("unknown-route-404");
  assert.equal(old.response.status, 404);
  assert.deepEqual(JSON.parse(old.response.body), { error: "not_found" });
});

test("run: data nested deeper than the run bound is malformed, naming the route; at the bound it decodes", () => {
  const deep = (levels: number): unknown => {
    let value: unknown = "leaf";
    for (let level = 0; level < levels; level += 1) value = level % 2 === 0 ? [value] : { next: value };
    return value;
  };
  const at = decodeOperationRun("documents.history.v1", { ok: true, operationId: "documents.history.v1", data: deep(HOSTED_READ_BOUNDS.runDepth) }, RUN_ROUTE);
  assert.ok(at.ok);
  for (const levels of [HOSTED_READ_BOUNDS.runDepth + 1, 100_000]) {
    assert.throws(
      () => decodeOperationRun("documents.history.v1", { ok: true, operationId: "documents.history.v1", data: deep(levels) }, RUN_ROUTE),
      (error: unknown) => error instanceof MalformedAnswer && error.route === RUN_ROUTE && /deeper than 256 levels/.test(error.message),
    );
  }
});

test("run: an answer that is not the operation's result is malformed, naming the route", () => {
  const ok = JSON.parse(fixture("run-200-ok").response.body) as Record<string, unknown>;
  for (const bad of [{ ...ok, operationId: "documents.read.v1" }, { ...ok, ok: "yes" }, { ok: true, operationId: "documents.history.v1" }, null, "text"]) {
    assert.throws(() => decodeOperationRun("documents.history.v1", bad, RUN_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === RUN_ROUTE);
  }
});

/** The golden history descriptor, as a fresh object to vary. */
const goldenDescriptor = () => (JSON.parse(fixture("operations-200").response.body) as { operations: Record<string, unknown>[] }).operations.find((operation) => operation.operationId === "documents.history.v1")!;

/** An object nested `levels` deep (the object itself is level 1). */
function nested(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = { type: "string" };
  for (let level = 1; level < levels; level += 1) value = { next: value };
  return value;
}

test("operations: ESC sequences and U+202E in a title or description are stripped, and each is bounded", () => {
  const descriptor = {
    ...goldenDescriptor(),
    title: "\u001b[31mRead\u001b[0m a history\u202e",
    description: `Lists versions.\u202e\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007 ${"x".repeat(5000)}`,
  };
  const { operations, notes } = decodeOperationListing({ operations: [descriptor] }, OPERATIONS_ROUTE);
  assert.deepEqual(notes, []);
  const [operation] = operations;
  for (const text of [operation!.title, operation!.description]) {
    assert.doesNotMatch(text, /[\u0000-\u001f\u007f\u202e]/u);
  }
  assert.equal(operation!.title, "[31mRead[0m a history");
  assert.ok(operation!.description.startsWith("Lists versions.]8;;https://evil.example"));
  assert.ok(operation!.description.length <= 2048);
  const long = decodeOperationListing({ operations: [{ ...goldenDescriptor(), title: "t".repeat(500) }] }).operations[0]!;
  assert.equal(long.title.length, 200);
});

test("operations: a descriptor with a bad id, an over-deep schema or a bad bound is dropped with a note, and the rest list", () => {
  const good = goldenDescriptor();
  const other = { ...good, operationId: "documents.graph.v1", title: "Graph" };
  const rows = [
    { ...good, operationId: "../../etc/passwd" },
    good,
    { ...good, operationId: "bundles.model.v1", inputJsonSchema: nested(33) },
    { ...good, operationId: "bundles.inspect.v1", resultJsonSchema: nested(32) },
    { ...good, operationId: "bundles.graph.v1", maximumOutputBytes: 0 },
    { ...good, operationId: "Documents.Read" },
    { ...good, operationId: `a.${"b".repeat(130)}.v1` },
    { ...good, title: undefined, operationId: "documents.query.v1" },
    "not an object",
    good,
    other,
  ];
  const { operations, notes } = decodeOperationListing({ operations: rows, extra: true }, OPERATIONS_ROUTE);
  assert.deepEqual(operations.map((operation) => operation.operationId), ["documents.history.v1", "bundles.inspect.v1", "documents.graph.v1"]);
  assert.equal(notes.length, 8);
  assert.match(notes[0]!, /^dropped the host's operation #1: its id is not an operation id$/);
  assert.match(notes[1]!, /#3 \(bundles\.model\.v1\): a schema is nested deeper than 32 levels/);
  assert.match(notes[2]!, /#5 \(bundles\.graph\.v1\): its maximumOutputBytes is not a positive integer/);
  assert.match(notes[7]!, /#10 \(documents\.history\.v1\): its id repeats an earlier one/);
  // A dropped id outside the grammar never reaches a note.
  assert.ok(notes.every((note) => !note.includes("passwd") && !note.includes("Documents.Read")));
  assert.equal(isOperationId("documents.history.v1"), true);
  assert.equal(isOperationId("documents.history"), false);
});

test("operations: at most 200 descriptors are read, and a body that is not a listing is malformed", () => {
  const rows = Array.from({ length: HOSTED_READ_BOUNDS.operations + 5 }, (_, index) => ({ ...goldenDescriptor(), operationId: `synthetic.op${index}.v1` }));
  const { operations, notes } = decodeOperationListing({ operations: rows });
  assert.equal(operations.length, HOSTED_READ_BOUNDS.operations);
  assert.deepEqual(notes, ["dropped 5 operations past the first 200 the host listed"]);
  for (const bad of [{}, { operations: {} }, [], null, "operations"]) {
    assert.throws(() => decodeOperationListing(bad, OPERATIONS_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === OPERATIONS_ROUTE);
  }
});

test("a refusal code outside the code grammar is never echoed: malformed in a result, ignored in a family body", async () => {
  const hostile = "x\u202eevil\u009b";
  const body = JSON.parse(fixture("run-200-document-not-found").response.body) as { error: { code: string } };
  body.error.code = hostile;
  assert.throws(() => decodeOperationRun("documents.history.v1", body, RUN_ROUTE), (error: unknown) => error instanceof MalformedAnswer && error.route === RUN_ROUTE);
  for (const code of [hostile, "Bundle_Not_Found", "a".repeat(65)]) {
    const refused = readRefusal({ status: 400, body: { error: { code } } });
    assert.ok(refused instanceof RemoteError && refused.code === "USAGE", code);
    assert.equal(familyRefusal({ body: { error: { code, message: "m" } } }), undefined);
  }
});

test("a refusal's message is host text: control and format characters stripped, bounded", () => {
  const body = JSON.parse(fixture("run-200-document-not-found").response.body) as { error: { message: string } };
  body.error.message = `\u001b[31mgone\u202e ${"z".repeat(900)}`;
  const decoded = decodeOperationRun("documents.history.v1", body, RUN_ROUTE);
  assert.ok(!decoded.ok);
  assert.ok(decoded.refusal.message.startsWith("[31mgone "));
  assert.equal(decoded.refusal.message.length, 500);
  const family = familyRefusal(answerOf(fixture("operations-404-bundle-not-found")));
  assert.deepEqual(family, { code: "bundle_not_found", message: JSON.parse(fixture("operations-404-bundle-not-found").response.body).error.message, retryable: false });
  assert.equal(familyRefusal(answerOf(fixture("unknown-route-404"))), undefined);
  assert.equal(familyRefusal({ body: { error: { code: "x", message: "\u202e" } } })?.message, "x");
});

test("an answer over the request's bound is the carrier's unavailable, marked as too large rather than an outage", async () => {
  const exchange = fixture("run-200-ok");
  const fetch = (async () => new Response(exchange.response.body, { status: 200, headers: exchange.response.headers })) as typeof fetch;
  const carrier = createFetchCarrier({ baseUrl: "https://hosted.example", fetch, credentials: async () => ({ Authorization: "Bearer token" }) });
  const small = await carrier.json(RUN_ROUTE, {}, new AbortController().signal, { maximum: 64 }).catch((error: unknown) => error);
  assert.ok(small instanceof HostedCarrierError && small.code === "unavailable");
  assert.equal(isAnswerTooLarge(small), true);
  assert.equal(isAnswerTooLarge(new HostedCarrierError("unavailable")), false);
});

// ── writes and outcomes ────────────────────────────────────────────────────────────────────

const OPERATION = { "/sync/v1/create": "documents.create.v1", "/sync/v1/replace": "documents.replace.v1", "/sync/v1/delete": "documents.delete.v1" } as Record<string, string>;

for (const entry of index.exchanges.filter((candidate) => OPERATION[candidate.route] !== undefined)) {
  test(`write answer row: ${entry.name} is '${entry.rows.join("' / '")}'`, () => {
    const exchange = fixture(entry.name);
    const request = JSON.parse(exchange.request.body) as { bundleId: string; documentId: string };
    const { row, result } = classifyWriteAnswer(answerOf(exchange), { operationIds: [OPERATION[entry.route]!], documentId: request.documentId, bundleId: request.bundleId });
    assert.ok(entry.rows.includes(row.answer), `classified as '${row.answer}'`);
    if (exchange.response.status === 200) assert.ok(result, "a 200 answer carries its validated envelope");
    if (row.answer === "200 ok") assert.equal(exchange.response.headers["x-superbee-write-settled"], exchange.request.headers["x-superbee-write-request"]);
  });
}

for (const entry of index.exchanges.filter((candidate) => candidate.route === "/sync/v1/outcome" && !BLOB_OPERATION_IDS.includes(JSON.parse(fixture(candidate.name).request.body).operationId))) {
  test(`outcome answer: ${entry.name} decodes as its row`, () => {
    const exchange = fixture(entry.name);
    const request = JSON.parse(exchange.request.body) as { bundleId: string; documentId: string; expectAbsent?: true; expectedVersion?: string; body?: string };
    const operationId = request.expectAbsent ? "documents.create.v1" : request.body === undefined ? "documents.delete.v1" : "documents.replace.v1";
    const decoded = decodeOutcomeAnswer(answerOf(exchange).body, {
      requestId: exchange.request.headers["x-superbee-write-request"]!,
      binding: exchange.request.headers["x-superbee-checkout"]!,
      bundleId: request.bundleId,
      documentId: request.documentId,
      operationIds: [operationId],
    });
    assert.ok(entry.rows.includes(`200 ${decoded.status}`), decoded.status);
    if (decoded.status === "committed" && decoded.content) assert.equal(versionOfBytes(new TextDecoder().decode(decoded.content.bytes)), decoded.content.version);
  });
}
