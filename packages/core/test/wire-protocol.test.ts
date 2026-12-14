/**
 * Exercise the private reference router with raw Requests and a real loopback listener.
 * The public heads and snapshot parsers consume the same responses as browser-local.
 *
 * Note on module identity: the router's capabilities endpoint does
 * `backend instanceof MemoryBackend` against the COMPILED `@superbee/core`
 * it imports transitively via `@superbee/server`. The server-side backend
 * constructed here therefore uses `MemoryBackend` imported from the `@superbee/core`
 * package (not the local `../src` module) so that check observes a true match — the
 * rest of this file uses the local `../src` imports, matching `dual-backend.test.ts`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { MemoryOperationOutcomeStore } from "@superbee/server";
import { createBundleRouter, createBackendRouter } from "../../server/test/fixtures/one-bundle-router.js";
import { requestFromIncomingMessage, writeResponseToServerResponse } from "../../ui-server/dist/node-http.js";
import { createServer } from "node:http";
import { FilesystemBackend as ServerFilesystemBackend, MemoryBackend as ServerMemoryBackend } from "@superbee/core";

import { headsDigest, sortHeads } from "../src/heads-digest.js";
import { RemoteError } from "../src/remote-error.js";
import { parseHeadsAnswer, readSnapshotStream } from "../src/remote-parsers.js";
import {
  writeDocVersioned,
  writeBlob,
} from "../src/bundle.js";
import { sha256HexOfUtf8 } from "../src/sha256.js";
import { T_DOC } from "./scenario.js";
import type {
  Bundle,
  ConceptId,
  DeleteOptions,
  OkfDocument,
  ReservedFilename,
  StorageBackend,
  WriteOptions,
} from "../src/types.js";

/** Mount the one-bundle router on a loopback socket, as the UI host does, for socket-level checks. */
async function listen(options: { bundle: Bundle; port: 0 }): Promise<{ host: string; port: number; close(): Promise<void> }> {
  const router = createBundleRouter(options.bundle);
  const host = "127.0.0.1";
  const server = createServer((req, res) => {
    requestFromIncomingMessage(req, `http://${req.headers.host ?? host}`)
      .then((request) => router(request))
      .then((response) => writeResponseToServerResponse(res, response))
      .catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(options.port, host, resolve));
  const address = server.address() as { port: number };
  return { host, port: address.port, close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))) };
}

/**
 * A `StorageBackend` wrapper that records every call it receives — used to prove a
 * rejected (traversal / invalid-id / invalid-dir) request never reaches the backend
 * at all, not just that it happens to 4xx.
 */
class SpyBackend implements StorageBackend {
  readonly calls: string[] = [];
  private readonly inner: StorageBackend;
  constructor(inner: StorageBackend) {
    this.inner = inner;
  }
  read(id: ConceptId) {
    this.calls.push(`read:${id}`);
    return this.inner.read(id);
  }
  readMany(ids: ConceptId[]) {
    this.calls.push(`readMany:${ids.join(",")}`);
    return this.inner.readMany(ids);
  }
  write(id: ConceptId, doc: OkfDocument, options?: WriteOptions) {
    this.calls.push(`write:${id}`);
    return this.inner.write(id, doc, options);
  }
  exists(id: ConceptId) {
    this.calls.push(`exists:${id}`);
    return this.inner.exists(id);
  }
  list(prefix?: string) {
    this.calls.push(`list:${prefix ?? ""}`);
    return this.inner.list(prefix);
  }
  versions(id: ConceptId) {
    this.calls.push(`versions:${id}`);
    return this.inner.versions(id);
  }
  readReserved(dir: string, name: ReservedFilename) {
    this.calls.push(`readReserved:${dir}/${name}`);
    return this.inner.readReserved(dir, name);
  }
  writeReserved(dir: string, name: ReservedFilename, content: string, options?: WriteOptions) {
    this.calls.push(`writeReserved:${dir}/${name}`);
    return this.inner.writeReserved(dir, name, content, options);
  }
  // Forwarding stub so this class keeps satisfying `StorageBackend` after the DELETE-operation
  // pass added `delete` to the seam — exercised directly by this file's "wire security: DELETE
  // ..." tests below (unlike the blob stubs' original note, which predates the blob routes
  // existing at all).
  delete(id: ConceptId, options?: DeleteOptions) {
    this.calls.push(`delete:${id}`);
    return this.inner.delete(id, options);
  }
  // Forwarding stubs so this class keeps satisfying `StorageBackend` after Part A added
  // the blob methods to the seam. Not exercised by any test in THIS file (no blob route
  // exists on the router yet — that's Part B); present only to keep the class compiling.
  readBlob(key: string) {
    this.calls.push(`readBlob:${key}`);
    return this.inner.readBlob(key);
  }
  writeBlob(key: string, bytes: Uint8Array, contentType?: string, options?: WriteOptions) {
    this.calls.push(`writeBlob:${key}`);
    return this.inner.writeBlob(key, bytes, contentType, options);
  }
  deleteBlob(key: string, options?: DeleteOptions) {
    this.calls.push(`deleteBlob:${key}`);
    return this.inner.deleteBlob(key, options);
  }
  existsBlob(key: string) {
    this.calls.push(`existsBlob:${key}`);
    return this.inner.existsBlob(key);
  }
  listBlobs(prefix?: string) {
    this.calls.push(`listBlobs:${prefix ?? ""}`);
    return this.inner.listBlobs(prefix);
  }
}

/** A fresh router over a `SpyBackend`-wrapped `MemoryBackend`, for the traversal tests. */
function freshSpiedRouter(): { router: (req: Request) => Promise<Response>; spy: SpyBackend } {
  const spy = new SpyBackend(new ServerMemoryBackend());
  const router = createBundleRouter({ root: "mem://wire-spy", backend: spy });
  return { router, spy };
}

/** Assert `res` is a 4xx with a structured `{ error: { code, message } }` envelope. */
async function assertUsageEnvelope(res: Response): Promise<void> {
  assert.ok(res.status >= 400 && res.status < 500, `expected a 4xx status, got ${res.status}`);
  const body = (await res.json()) as { error?: { code?: string; message?: string } };
  assert.ok(body.error, "expected a structured { error } envelope");
  assert.ok(typeof body.error?.code === "string" && body.error.code.length > 0);
  assert.ok(typeof body.error?.message === "string" && body.error.message.length > 0);
}

test("wire security: GET .../docs/../../etc/passwd never reaches the backend (URL dot-segments collapse away from the docs route; still 4xx)", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/../../etc/passwd"));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: GET .../docs/a/../../b never reaches the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/a/../../b"));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: an id that decodes to an absolute path ('/etc/passwd') is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  // %2F is an encoded '/', so this id-path-segment decodes (as a single segment, per
  // decodeId's per-segment decodeURIComponent) to the absolute string '/etc/passwd' —
  // the real vector: it survives URL dot-segment collapsing because there are no
  // literal '/' characters in the raw path segment for the URL parser to normalize.
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/%2Fetc%2Fpasswd"));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: an id containing a literal '..' segment (delivered via decodeId's per-segment decode) is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  // %2e%2e%2f%2e%2e%2f encodes "../../" with the slashes escaped too, so it arrives as
  // ONE raw path segment (no literal '/' for the URL parser to dot-collapse) and only
  // becomes multi-segment after decodeId's decodeURIComponent.
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs/%2e%2e%2f%2e%2e%2fetc%2fpasswd"),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: HEAD with an invalid id returns a bodiless 4xx and never touches the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs/%2Fetc%2Fpasswd", { method: "HEAD" }),
  );
  assert.ok(res.status >= 400 && res.status < 500);
  assert.equal(await res.text(), "");
  assert.deepEqual(spy.calls, []);
});

test("wire security: GET .../docs/{id}/versions with an invalid id is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs/%2Fetc%2Fpasswd/versions"),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: PUT a doc with an invalid id is rejected (via the engine's own guard) before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs/%2Fetc%2Fpasswd", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ frontmatter: { type: "T" }, body: "pwned" }),
    }),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: DELETE .../docs/%2Fetc%2Fpasswd (an id that decodes to an absolute path) never reaches the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs/%2Fetc%2Fpasswd", { method: "DELETE" }),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: DELETE canonical id /docs/index (the reserved index.md) is rejected 400 USAGE before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/index", { method: "DELETE" }));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: DELETE canonical id /docs/log (the reserved log.md) is rejected 400 USAGE before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/log", { method: "DELETE" }));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: POST /docs:read-many rejects the WHOLE batch when any id is a traversal payload, never touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs:read-many", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The traversal payload arrives verbatim in the JSON body — no URL encoding
      // involved, so this is the cleanest proof the id validation itself (not URL
      // parsing) is what rejects it.
      body: JSON.stringify({ ids: ["good", "../../etc/passwd"] }),
    }),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: GET /reserved/{name}?dir=../outside is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request(`http://wire.local/v0/bundles/test/reserved/log.md?dir=${encodeURIComponent("../outside")}`),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: PUT /reserved/{name}?dir=/absolute is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request(`http://wire.local/v0/bundles/test/reserved/log.md?dir=${encodeURIComponent("/absolute")}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "pwned" }),
    }),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire: raw DELETE /docs/{id} response shape is exactly { deleted } with a 200 status, no version headers", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-delete-shape", backend: serverBackend };
  const router = createBundleRouter(bundle);
  await writeDocVersioned(bundle, { id: "shape", frontmatter: { type: "T", timestamp: T_DOC }, body: "x" });

  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/shape", { method: "DELETE" }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { deleted: boolean };
  assert.deepEqual(body, { deleted: true });

  const absentRes = await router(new Request("http://wire.local/v0/bundles/test/docs/never-here", { method: "DELETE" }));
  assert.equal(absentRes.status, 200);
  assert.deepEqual((await absentRes.json()) as { deleted: boolean }, { deleted: false });
});

test("wire: direct DELETE in an unsupported edition leaves the readable document and head intact", async () => {
  const backend = new ServerMemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '9.9'\n---\n# Future\n");
  const id = "notes/future";
  const body = "Original\n";
  const version = await backend.write(id, { id, frontmatter: { type: "Note" }, body });
  const router = createBundleRouter({ root: "mem://future", backend });
  const url = "http://wire.local/v0/bundles/test/docs/notes/future";
  const response = await router(new Request(url, { method: "DELETE", headers: { "If-Match": `"${version}"` } }));
  assert.equal(response.status, 400);
  const { error } = await response.json() as { error: { code: string; message: string } };
  assert.equal(error.code, "USAGE");
  assert.match(error.message, /which this version of Superbee does not know/);
  const after = await backend.read(id);
  assert.equal(after.version, version);
  assert.equal(after.doc.body, body);
});

test("wire: GET /docs list endpoint carries count + type/tag filters + fields=frontmatter projection", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-list", backend: serverBackend };
  const router = createBundleRouter(bundle);
  const listUrl = "http://wire.local/v0/bundles/test/docs";

  await writeDocVersioned(bundle, { id: "a", frontmatter: { type: "Concept", title: "A", tags: ["x"], timestamp: T_DOC }, body: "" });
  await writeDocVersioned(bundle, { id: "b", frontmatter: { type: "Concept", title: "B", tags: ["y"], timestamp: T_DOC }, body: "" });
  await writeDocVersioned(bundle, { id: "c", frontmatter: { type: "Other", title: "C", timestamp: T_DOC }, body: "" });

  const all = await router(new Request(listUrl));
  const allBody = (await all.json()) as { count: number; docs: Array<{ id: string }> };
  assert.equal(allBody.count, 3);
  assert.deepEqual(allBody.docs.map((d) => d.id).sort(), ["a", "b", "c"]);

  const byType = await router(new Request(`${listUrl}?type=Concept`));
  const byTypeBody = (await byType.json()) as { count: number; docs: Array<{ id: string; type?: string }> };
  assert.equal(byTypeBody.count, 2);
  for (const row of byTypeBody.docs) assert.equal(row.type, "Concept");

  const byTag = await router(new Request(`${listUrl}?tag=y`));
  const byTagBody = (await byTag.json()) as { count: number; docs: Array<{ id: string }> };
  assert.deepEqual(byTagBody.docs.map((d) => d.id), ["b"]);

  const withFrontmatter = await router(new Request(`${listUrl}?fields=frontmatter`));
  const fmBody = (await withFrontmatter.json()) as { docs: Array<{ id: string; frontmatter?: Record<string, unknown> }> };
  assert.ok(fmBody.docs[0]?.frontmatter);
  assert.equal(typeof fmBody.docs[0]?.frontmatter?.type, "string");
});

test("wire: POST /docs:read-many reports 404 + { missing } when any id is absent", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-read-many", backend: serverBackend };
  const router = createBundleRouter(bundle);
  await writeDocVersioned(bundle, { id: "present", frontmatter: { type: "T", timestamp: T_DOC }, body: "" });

  const res = await router(
    new Request("http://wire.local/v0/bundles/test/docs:read-many", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: ["present", "absent"] }),
    }),
  );
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: { code: string; details?: { missing: string[] } } };
  assert.equal(body.error.code, "NOT_FOUND");
  assert.deepEqual(body.error.details?.missing, ["absent"]);
});

test("wire: GET /docs/{id}/versions returns [] for never-written, and the real chain for MemoryBackend", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-versions", backend: serverBackend };
  const router = createBundleRouter(bundle);

  const neverWritten = await router(new Request("http://wire.local/v0/bundles/test/docs/nope/versions"));
  assert.equal(neverWritten.status, 200);
  assert.deepEqual((await neverWritten.json()) as { versions: unknown[] }, { versions: [] });

  await writeDocVersioned(bundle, { id: "v", frontmatter: { type: "T", timestamp: T_DOC }, body: "one" }, { actor: "alice" });
  await writeDocVersioned(bundle, { id: "v", frontmatter: { type: "T", timestamp: T_DOC }, body: "two" }, { actor: "bob" });
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs/v/versions"));
  const body = (await res.json()) as { versions: Array<{ actor: string }> };
  assert.equal(body.versions.length, 2);
  assert.equal(body.versions[0]!.actor, "bob"); // newest-first
  assert.equal(body.versions[1]!.actor, "alice");
});

test("wire: X-Agent round-trips alongside X-Actor and is omitted when absent", async () => {
  const serverBackend = new ServerMemoryBackend();
  const router = createBundleRouter({ root: "mem://wire-agent", backend: serverBackend });

  const putRes = await router(
    new Request("http://wire.local/v0/bundles/test/docs/concepts/agented", {
      method: "PUT",
      headers: { "content-type": "application/json", "X-Actor": "root", "X-Agent": "collab-3" },
      body: JSON.stringify({ frontmatter: { type: "Concept", timestamp: T_DOC }, body: "one" }),
    }),
  );
  assert.equal(putRes.status, 200);

  // A control write with NO X-Agent header.
  const controlRes = await router(
    new Request("http://wire.local/v0/bundles/test/docs/concepts/unagented", {
      method: "PUT",
      headers: { "content-type": "application/json", "X-Actor": "root" },
      body: JSON.stringify({ frontmatter: { type: "Concept", timestamp: T_DOC }, body: "one" }),
    }),
  );
  assert.equal(controlRes.status, 200);

  // Raw wire JSON carries `agent` only for the agented write.
  const versionsRes = await router(new Request("http://wire.local/v0/bundles/test/docs/concepts/agented/versions"));
  const versionsBody = (await versionsRes.json()) as { versions: Array<{ actor: string; agent?: string }> };
  assert.equal(versionsBody.versions.length, 1);
  assert.equal(versionsBody.versions[0]!.actor, "root");
  assert.equal(versionsBody.versions[0]!.agent, "collab-3");

  const controlVersionsRes = await router(
    new Request("http://wire.local/v0/bundles/test/docs/concepts/unagented/versions"),
  );
  const controlVersionsBody = (await controlVersionsRes.json()) as { versions: Array<{ actor: string; agent?: string }> };
  assert.equal(controlVersionsBody.versions.length, 1);
  assert.ok(!("agent" in controlVersionsBody.versions[0]!), "no X-Agent sent -> no agent key in the wire JSON");
});

test("wire: GET /v0/capabilities reports the backend's real capabilities (MemoryBackend = the hard case)", async () => {
  const serverBackend = new ServerMemoryBackend();
  const router = createBundleRouter({ root: "mem://wire-caps", backend: serverBackend });
  const res = await router(new Request("http://wire.local/v0/capabilities"));
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(body, { history: true, enforced_cas: true, projections: true, backlinks: false, blobs: true, operations: true, heads: true, snapshot: true });
});

test("wire: error envelopes on 404 and 412 follow the { error: { code, message, details? } } shape", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-errors", backend: serverBackend };
  const router = createBundleRouter(bundle);

  const notFoundRes = await router(new Request("http://wire.local/v0/bundles/test/docs/nope"));
  assert.equal(notFoundRes.status, 404);
  const notFoundBody = (await notFoundRes.json()) as { error: { code: string; message: string } };
  assert.equal(notFoundBody.error.code, "NOT_FOUND");
  assert.ok(notFoundBody.error.message.length > 0);

  await writeDocVersioned(bundle, { id: "conflict-me", frontmatter: { type: "T", timestamp: T_DOC }, body: "v1" });
  const conflictRes = await router(
    new Request("http://wire.local/v0/bundles/test/docs/conflict-me", {
      method: "PUT",
      headers: { "content-type": "application/json", "If-Match": "sha256:" + "0".repeat(64) },
      body: JSON.stringify({ frontmatter: { type: "T", timestamp: T_DOC }, body: "v2" }),
    }),
  );
  assert.equal(conflictRes.status, 412);
  const conflictBody = (await conflictRes.json()) as { error: { code: string; details?: { expected: string; actual: string } } };
  assert.equal(conflictBody.error.code, "VERSION_CONFLICT");
  assert.ok(conflictBody.error.details?.expected);
  assert.ok(conflictBody.error.details?.actual);
});

test("wire: a loopback node:http listener round-trips one GET, then close()", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-smoke", backend: serverBackend };
  await writeDocVersioned(bundle, { id: "smoke", frontmatter: { type: "T", title: "Smoke", timestamp: T_DOC }, body: "hello" });

  const handle = await listen({ bundle, port: 0 });
  try {
    assert.equal(handle.host, "127.0.0.1");
    assert.ok(handle.port > 0);
    const res = await fetch(`http://${handle.host}:${handle.port}/v0/bundles/test/docs/smoke`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { id: string; body: string };
    assert.equal(body.id, "smoke");
    assert.equal(body.body, "hello\n");
    // Production repair (Stage-1 Unit 2b): the version now rides X-Version (bare, primary,
    // edge-proof) AND a properly RFC-7232-QUOTED ETag (secondary) — the original unquoted
    // bare-token ETag this pinned was itself the defect (Cloudflare's edge strips an invalid
    // ETag under Brotli compression; see router.ts's versionHeaders doc comment).
    assert.match(res.headers.get("x-version") ?? "", /^sha256:/);
    assert.match(res.headers.get("etag") ?? "", /^"sha256:[0-9a-f]{64}"$/);
  } finally {
    await handle.close();
  }
});

// ── blobs: opaque bytes served by content-type (wire-protocol v0.1) ──────────

const enc = (s: string) => new TextEncoder().encode(s);

test("wire: PUT /blobs/{key} returns 201 + {version} + ETag on expect-absent create, 200 on an ordinary write (I4)", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-blob-put", backend: serverBackend };
  const router = createBundleRouter(bundle);

  const createRes = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/artifacts/report.html", {
      method: "PUT",
      headers: { "content-type": "text/html; charset=utf-8", "If-None-Match": "*" },
      body: enc("<p>hi</p>"),
    }),
  );
  assert.equal(createRes.status, 201);
  const createBody = (await createRes.json()) as { version: string };
  assert.match(createBody.version, /^sha256:[0-9a-f]{64}$/);
  // Production repair (Stage-1 Unit 2b): X-Version carries the bare token (primary, edge-proof);
  // ETag now carries the RFC-7232-quoted form (this pinned the pre-fix bare ETag, itself the
  // defect Cloudflare's edge strips under Brotli — see router.ts's versionHeaders doc comment).
  assert.equal(createRes.headers.get("x-version"), createBody.version);
  assert.equal(createRes.headers.get("etag"), `"${createBody.version}"`);

  const overwriteRes = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/artifacts/report.html", {
      method: "PUT",
      headers: { "content-type": "text/html; charset=utf-8" },
      body: enc("<p>updated</p>"),
    }),
  );
  assert.equal(overwriteRes.status, 200);

  // A second expect-absent create against the now-present key is a 412 conflict.
  const conflictRes = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/artifacts/report.html", {
      method: "PUT",
      headers: { "content-type": "text/html; charset=utf-8", "If-None-Match": "*" },
      body: enc("<p>clobber attempt</p>"),
    }),
  );
  assert.equal(conflictRes.status, 412);
});

test("wire: GET /blobs list endpoint carries count + prefix filter + cursor pagination (B2, mirrors handleList)", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-blob-list", backend: serverBackend };
  const router = createBundleRouter(bundle);

  await writeBlob(bundle, "artifacts/a.bin", enc("a"));
  await writeBlob(bundle, "artifacts/b.bin", enc("b"));
  await writeBlob(bundle, "other/c.bin", enc("c"));

  const all = await router(new Request("http://wire.local/v0/bundles/test/blobs"));
  const allBody = (await all.json()) as { count: number; keys: string[]; next_cursor: string | null };
  assert.equal(allBody.count, 3);
  assert.deepEqual(allBody.keys.sort(), ["artifacts/a.bin", "artifacts/b.bin", "other/c.bin"]);
  assert.equal(allBody.next_cursor, null);

  const byPrefix = await router(new Request("http://wire.local/v0/bundles/test/blobs?prefix=artifacts/"));
  const byPrefixBody = (await byPrefix.json()) as { count: number; keys: string[] };
  assert.equal(byPrefixBody.count, 2);
  assert.deepEqual(byPrefixBody.keys, ["artifacts/a.bin", "artifacts/b.bin"]);

  const limited = await router(new Request("http://wire.local/v0/bundles/test/blobs?limit=1"));
  const limitedBody = (await limited.json()) as { count: number; keys: string[]; next_cursor: string | null };
  assert.equal(limitedBody.count, 3); // count is the TOTAL matched, not the page size
  assert.equal(limitedBody.keys.length, 1);
  assert.ok(limitedBody.next_cursor);
});

test("wire security: PUT /blobs/{key} with a traversal key ('%2Fetc%2Fpasswd') is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/%2Fetc%2Fpasswd", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([1, 2, 3]),
    }),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: DELETE /blobs/{key} with a traversal key ('%2Fetc%2Fpasswd') is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/%2Fetc%2Fpasswd", { method: "DELETE" }),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: DELETE /blobs/{key} with a .md-ending key (case-insensitive) is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/blobs/artifacts/report.MD", { method: "DELETE" }));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: GET /blobs/{key} with a .md-ending key (case-insensitive) is rejected before touching the backend (I1 — no accidental raw-doc channel)", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/blobs/artifacts/report.MD"));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire security: HEAD /blobs/{key} with a dot-prefixed segment returns a bodiless 4xx and never touches the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/.git/config", { method: "HEAD" }),
  );
  assert.ok(res.status >= 400 && res.status < 500);
  assert.equal(await res.text(), "");
  assert.deepEqual(spy.calls, []);
});

test("wire security: GET /blobs/{key} with a '..' segment delivered via decodeBlobKey's per-segment decode (survives URL dot-segment collapsing) is rejected before touching the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  // %2e%2e%2f%2e%2e%2f encodes "../../" with the slashes escaped too, so it arrives as
  // ONE raw path segment (no literal '/' for the URL parser to dot-collapse) and only
  // becomes multi-segment after decodeBlobKey's decodeURIComponent — mirrors the
  // analogous doc-route test above.
  const res = await router(
    new Request("http://wire.local/v0/bundles/test/blobs/%2e%2e%2f%2e%2e%2fetc%2fpasswd"),
  );
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

// ── D4: no bulk/reserved delete — DELETE on the collection or reserved-file routes 400s ──

test("wire: DELETE /docs (the collection route, bulk delete) is 400 USAGE — no bulk delete", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/docs", { method: "DELETE" }));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire: DELETE /blobs (the collection route, bulk delete) is 400 USAGE — no bulk delete", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/blobs", { method: "DELETE" }));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire: DELETE /reserved/log.md is 400 USAGE — reserved files have no delete route at all", async () => {
  const { router, spy } = freshSpiedRouter();
  const res = await router(new Request("http://wire.local/v0/bundles/test/reserved/log.md", { method: "DELETE" }));
  await assertUsageEnvelope(res);
  assert.deepEqual(spy.calls, []);
});

test("wire: socket blob route — a REAL socket GET returns EXACT bytes with the correct Content-Type header (served-by-content-type acceptance, plan DoD #2)", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-blob-smoke", backend: serverBackend };
  const htmlBytes = enc("<html><body>served by content-type</body></html>");
  await writeBlob(bundle, "artifacts/report.html", htmlBytes);

  const handle = await listen({ bundle, port: 0 });
  try {
    const res = await fetch(`http://${handle.host}:${handle.port}/v0/bundles/test/blobs/artifacts/report.html`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes], [...htmlBytes]);
    // Production repair (Stage-1 Unit 2b): X-Version (bare, primary, edge-proof) + a properly
    // RFC-7232-quoted ETag (secondary) — this pinned the pre-fix unquoted bare-token ETag,
    // itself the defect (Cloudflare's edge strips an invalid ETag under Brotli compression).
    assert.match(res.headers.get("x-version") ?? "", /^sha256:/);
    assert.match(res.headers.get("etag") ?? "", /^"sha256:[0-9a-f]{64}"$/);

    const headRes = await fetch(`http://${handle.host}:${handle.port}/v0/bundles/test/blobs/artifacts/report.html`, {
      method: "HEAD",
    });
    assert.equal(headRes.status, 200);
    assert.match(headRes.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(await headRes.text(), "");

    const missingRes = await fetch(`http://${handle.host}:${handle.port}/v0/bundles/test/blobs/artifacts/nope.bin`);
    assert.equal(missingRes.status, 404);
  } finally {
    await handle.close();
  }
});

// ── identified writes and outcome lookup (WIRE-PROOF-10) ─────────────────────

const DOCS_URL = "http://wire.local/v0/bundles/test/docs";
const OPERATIONS_URL = "http://wire.local/v0/bundles/test/operations";

function identifiedPut(id: string, body: string, headers: Record<string, string> = {}): Request {
  return new Request(`${DOCS_URL}/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ frontmatter: { type: "T", timestamp: T_DOC }, body }),
  });
}

function identifiedDelete(id: string, headers: Record<string, string> = {}): Request {
  return new Request(`${DOCS_URL}/${id}`, { method: "DELETE", headers });
}

function lookup(key: string): Request {
  return new Request(`${OPERATIONS_URL}/${encodeURIComponent(key)}`);
}

/** Everything a duplicate must reproduce: status, both version headers, and the exact body. */
async function answer(res: Response): Promise<{ status: number; version: string | null; etag: string | null; body: string }> {
  return { status: res.status, version: res.headers.get("x-version"), etag: res.headers.get("etag"), body: await res.text() };
}

async function outcomeAt(router: (req: Request) => Promise<Response>, key: string): Promise<{ status: number; body: unknown }> {
  const res = await router(lookup(key));
  return { status: res.status, body: await res.json() };
}

test("wire: identified PUT is applied once; the same Idempotency-Key replays the same status, X-Version and body, and the backend holds one revision", async () => {
  const serverBackend = new ServerMemoryBackend();
  const router = createBundleRouter({ root: "mem://wire-identified", backend: serverBackend });

  const first = await answer(await router(identifiedPut("concepts/once", "v1", { "Idempotency-Key": "req-1", "If-None-Match": "*" })));
  assert.equal(first.status, 201);
  assert.match(first.version ?? "", /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.etag, `"${first.version}"`);

  // A different payload under the same key, method and id is not inspected: the record replays.
  const again = await answer(await router(identifiedPut("concepts/once", "v1 resent with a different body", { "Idempotency-Key": "req-1", "If-None-Match": "*" })));
  assert.deepEqual(again, first);
  assert.equal((await serverBackend.versions("concepts/once")).length, 1);
  assert.equal((await serverBackend.read("concepts/once")).doc.body, "v1\n");
});

/** A backend whose writes take real time, so two submissions can overlap deterministically. */
class SlowWriteBackend extends ServerMemoryBackend {
  writes = 0;
  override async write(id: ConceptId, doc: OkfDocument, options?: WriteOptions) {
    this.writes += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return super.write(id, doc, options);
  }
}

test("wire: two concurrent submissions under one Idempotency-Key apply exactly once and both receive the same version", async () => {
  const backend = new SlowWriteBackend();
  const router = createBundleRouter({ root: "mem://wire-identified-race", backend });
  const [a, b] = await Promise.all([
    router(identifiedPut("concepts/race", "v1", { "Idempotency-Key": "race-1", "If-None-Match": "*" })),
    router(identifiedPut("concepts/race", "v1", { "Idempotency-Key": "race-1", "If-None-Match": "*" })),
  ]);
  const first = await answer(a);
  const second = await answer(b);
  assert.equal(first.status, 201);
  assert.deepEqual(second, first);
  assert.equal(backend.writes, 1, "the second submission waited for the first application instead of applying");
  assert.equal((await backend.versions("concepts/race")).length, 1);
});

test("wire: GET /operations/{key} returns committed after a PUT, 404 for an unknown key, and conflict after a stale If-Match PUT whose duplicate replays the 412", async () => {
  const serverBackend = new ServerMemoryBackend();
  const router = createBundleRouter({ root: "mem://wire-lookup", backend: serverBackend });

  const created = await answer(await router(identifiedPut("concepts/look", "v1", { "Idempotency-Key": "look-1", "If-None-Match": "*" })));
  assert.equal(created.status, 201);
  assert.deepEqual(await outcomeAt(router, "look-1"), { status: 200, body: { kind: "committed", version: created.version } });

  const unknown = await outcomeAt(router, "never-submitted");
  assert.equal(unknown.status, 404);
  assert.equal((unknown.body as { error: { code: string } }).error.code, "NOT_FOUND");

  const stale = await answer(await router(identifiedPut("concepts/look", "v2", { "Idempotency-Key": "look-2", "If-Match": "sha256:" + "0".repeat(64) })));
  assert.equal(stale.status, 412);
  assert.deepEqual(await outcomeAt(router, "look-2"), { status: 200, body: { kind: "conflict", actual: created.version } });
  const staleAgain = await answer(await router(identifiedPut("concepts/look", "v2", { "Idempotency-Key": "look-2", "If-Match": "sha256:" + "0".repeat(64) })));
  assert.deepEqual(staleAgain, stale);
  assert.equal((await serverBackend.versions("concepts/look")).length, 1);
});

test("wire: identified DELETE requires If-Match, applies once, replays deleted:true, and is looked up as committed at the deleted revision", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-identified-delete", backend: serverBackend };
  const router = createBundleRouter(bundle);
  const { version } = await writeDocVersioned(bundle, { id: "concepts/gone", frontmatter: { type: "T", timestamp: T_DOC }, body: "x" });

  const noPremise = await router(identifiedDelete("concepts/gone", { "Idempotency-Key": "del-1" }));
  assert.equal(noPremise.status, 400);
  assert.match(((await noPremise.json()) as { error: { message: string } }).error.message, /If-Match/);
  assert.equal(await serverBackend.exists("concepts/gone"), true);
  assert.equal((await outcomeAt(router, "del-1")).status, 404);

  // A premise that is not a content-addressed version is refused before the key is claimed:
  // nothing is recorded, so the key stays free and the lookup stays 404.
  for (const premise of ["hello", ""]) {
    const malformed = await router(identifiedDelete("concepts/gone", { "Idempotency-Key": "del-1", "If-Match": premise }));
    assert.equal(malformed.status, 400, `If-Match ${JSON.stringify(premise)}`);
    const body = (await malformed.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "USAGE");
    assert.match(body.error.message, /well-formed If-Match/);
    assert.equal(await serverBackend.exists("concepts/gone"), true);
    assert.equal((await outcomeAt(router, "del-1")).status, 404);
  }

  const deleted = await answer(await router(identifiedDelete("concepts/gone", { "Idempotency-Key": "del-1", "If-Match": version })));
  assert.equal(deleted.status, 200);
  assert.deepEqual(JSON.parse(deleted.body), { deleted: true });
  assert.equal(deleted.version, version);
  assert.equal(deleted.etag, `"${version}"`);
  assert.equal(await serverBackend.exists("concepts/gone"), false);

  // The duplicate replays the record: deleted:true, not the deleted:false a fresh delete would answer.
  const again = await answer(await router(identifiedDelete("concepts/gone", { "Idempotency-Key": "del-1", "If-Match": version })));
  assert.deepEqual(again, deleted);
  assert.deepEqual(await outcomeAt(router, "del-1"), { status: 200, body: { kind: "committed", version } });

  // A new identity on the now-absent target is the idempotent success, still named by its premise.
  const absent = await answer(await router(identifiedDelete("concepts/gone", { "Idempotency-Key": "del-2", "If-Match": version })));
  assert.equal(absent.status, 200);
  assert.deepEqual(JSON.parse(absent.body), { deleted: false });
  assert.equal(absent.version, version);
  assert.deepEqual(await outcomeAt(router, "del-2"), { status: 200, body: { kind: "committed", version } });

  // An unidentified, unconditional delete still carries no version headers.
  const plain = await answer(await router(identifiedDelete("concepts/gone")));
  assert.equal(plain.status, 200);
  assert.equal(plain.version, null);
});

test("wire: the same Idempotency-Key resubmitted for a different id or method is 400 USAGE with details.recorded, and nothing else is applied", async () => {
  const serverBackend = new ServerMemoryBackend();
  const router = createBundleRouter({ root: "mem://wire-identified-binding", backend: serverBackend });
  const created = await answer(await router(identifiedPut("concepts/a", "a", { "Idempotency-Key": "bind-1", "If-None-Match": "*" })));
  assert.equal(created.status, 201);

  for (const request of [
    identifiedPut("concepts/b", "b", { "Idempotency-Key": "bind-1", "If-None-Match": "*" }),
    identifiedDelete("concepts/a", { "Idempotency-Key": "bind-1", "If-Match": created.version! }),
  ]) {
    const res = await router(request);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string; details?: { recorded?: { method: string; id: string } } } };
    assert.equal(body.error.code, "USAGE");
    assert.deepEqual(body.error.details?.recorded, { method: "PUT", id: "concepts/a" });
  }
  assert.equal(await serverBackend.exists("concepts/b"), false);
  assert.equal(await serverBackend.exists("concepts/a"), true);
  assert.deepEqual(await outcomeAt(router, "bind-1"), { status: 200, body: { kind: "committed", version: created.version } });
});

test("wire: an invalid Idempotency-Key (empty, 129 characters, containing a space, '.' or '..') is 400 USAGE, records nothing, and never reaches the backend", async () => {
  const { router, spy } = freshSpiedRouter();
  for (const key of ["", "k".repeat(129), "has space", ".", ".."]) {
    const res = await router(identifiedPut("concepts/never", "x", { "Idempotency-Key": key, "If-None-Match": "*" }));
    assert.equal(res.status, 400, `key ${JSON.stringify(key)}`);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "USAGE");
  }
  assert.deepEqual(spy.calls, []);
  for (const key of ["k".repeat(129), "has space"]) {
    const res = await router(lookup(key));
    assert.equal(res.status, 400, `lookup ${JSON.stringify(key)}`);
  }
  const valid = await router(identifiedPut("concepts/never", "x", { "Idempotency-Key": "k".repeat(128), "If-None-Match": "*" }));
  assert.equal(valid.status, 201);
});

test("wire: a router without an outcome store refuses Idempotency-Key and the lookup route with 400 USAGE and reports operations:false; with a store, Idempotency-Key on any other endpoint is 400 USAGE", async () => {
  const bare = new SpyBackend(new ServerMemoryBackend());
  const withoutStore = createBackendRouter(bare, { outcomes: null });
  const caps = (await (await withoutStore(new Request("http://wire.local/v0/capabilities"))).json()) as { operations: boolean };
  assert.equal(caps.operations, false);
  const refused = await withoutStore(identifiedPut("concepts/x", "x", { "Idempotency-Key": "no-store", "If-None-Match": "*" }));
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: { message: string } }).error.message, /not supported by this host/);
  const refusedLookup = await withoutStore(lookup("no-store"));
  assert.equal(refusedLookup.status, 400);
  assert.deepEqual(bare.calls, []);
  // Without identity the same router still writes.
  assert.equal((await withoutStore(identifiedPut("concepts/x", "x", { "If-None-Match": "*" }))).status, 201);

  const { router, spy } = freshSpiedRouter();
  const withStoreCaps = (await (await router(new Request("http://wire.local/v0/capabilities"))).json()) as { operations: boolean };
  assert.equal(withStoreCaps.operations, true);
  const elsewhere = [
    new Request("http://wire.local/v0/bundles/test/reserved/log.md", { method: "PUT", headers: { "content-type": "application/json", "Idempotency-Key": "k1" }, body: JSON.stringify({ content: "log" }) }),
    new Request("http://wire.local/v0/bundles/test/blobs/assets/a.bin", { method: "PUT", headers: { "content-type": "application/octet-stream", "Idempotency-Key": "k2" }, body: "bytes" }),
    new Request("http://wire.local/v0/bundles/test/blobs/assets/a.bin", { method: "DELETE", headers: { "Idempotency-Key": "k3" } }),
    new Request("http://wire.local/v0/bundles/test/docs/concepts/x", { method: "GET", headers: { "Idempotency-Key": "k4" } }),
    new Request("http://wire.local/v0/capabilities", { headers: { "Idempotency-Key": "k5" } }),
  ];
  for (const request of elsewhere) {
    const res = await router(request);
    assert.equal(res.status, 400, `${request.method} ${new URL(request.url).pathname}`);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "USAGE");
  }
  assert.deepEqual(spy.calls, []);
});

test("wire: a recorded outcome expires after the retention window; a resubmission after expiry with the original If-Match answers 412 whose actual is the first application's version", async () => {
  let now = 1_000_000;
  const store = new MemoryOperationOutcomeStore({ retentionMs: 60_000, now: () => now });
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-retention", backend: serverBackend };
  const router = createBundleRouter(bundle, { outcomes: store });
  const { version: base } = await writeDocVersioned(bundle, { id: "concepts/ttl", frontmatter: { type: "T", timestamp: T_DOC }, body: "v1" });

  const committed = await answer(await router(identifiedPut("concepts/ttl", "v2", { "Idempotency-Key": "ttl-1", "If-Match": base })));
  assert.equal(committed.status, 200);
  assert.equal(store.size, 1);
  now += 59_999;
  assert.deepEqual(await outcomeAt(router, "ttl-1"), { status: 200, body: { kind: "committed", version: committed.version } });
  now += 1;
  assert.equal((await outcomeAt(router, "ttl-1")).status, 404);

  // Nothing was written since, so the resubmission conflicts with the write's own commit.
  const resubmitted = await router(identifiedPut("concepts/ttl", "v2", { "Idempotency-Key": "ttl-1", "If-Match": base }));
  assert.equal(resubmitted.status, 412);
  const conflict = (await resubmitted.json()) as { error: { details: { expected: string; actual: string } } };
  assert.equal(conflict.error.details.expected, base);
  assert.equal(conflict.error.details.actual, committed.version);
  assert.deepEqual(await outcomeAt(router, "ttl-1"), { status: 200, body: { kind: "conflict", actual: committed.version } });
  assert.equal((await serverBackend.versions("concepts/ttl")).length, 2);
  assert.equal(store.size, 1, "recording pruned the expired record");
});

test("wire: after expiry, a byte-identical revert to the premise's content lets a resubmission apply a second time", async () => {
  let now = 1_000_000;
  const store = new MemoryOperationOutcomeStore({ retentionMs: 60_000, now: () => now });
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-retention-aba", backend: serverBackend };
  const router = createBundleRouter(bundle, { outcomes: store });
  const { version: base } = await writeDocVersioned(bundle, { id: "concepts/aba", frontmatter: { type: "T", timestamp: T_DOC }, body: "v1" });

  const committed = await answer(await router(identifiedPut("concepts/aba", "v2", { "Idempotency-Key": "aba-1", "If-Match": base })));
  assert.equal(committed.status, 200);
  // A third party restores the exact base bytes; versions are content hashes, so the head is `base` again.
  const reverted = await answer(await router(identifiedPut("concepts/aba", "v1", { "If-Match": committed.version! })));
  assert.equal(reverted.status, 200);
  assert.equal(reverted.version, base);
  now += 60_000;
  assert.equal((await outcomeAt(router, "aba-1")).status, 404);

  // The premise holds again, so nothing distinguishes the resubmission from a first delivery.
  const resubmitted = await answer(await router(identifiedPut("concepts/aba", "v2", { "Idempotency-Key": "aba-1", "If-Match": base })));
  assert.equal(resubmitted.status, 200);
  assert.equal(resubmitted.version, committed.version);
  assert.equal((await serverBackend.read("concepts/aba")).version, committed.version, "the revert is overwritten");
  assert.equal((await serverBackend.versions("concepts/aba")).length, 4);
});

test("wire: MemoryOperationOutcomeStore releases the claim and settles waiters with null when the clock throws inside record", async () => {
  let clockFails = false;
  const store = new MemoryOperationOutcomeStore({
    now: () => {
      if (clockFails) throw new Error("clock exploded");
      return 1_000;
    },
  });
  const claimed = await store.claim("bundle", "clock-1");
  assert.equal(claimed.kind, "claimed");
  if (claimed.kind !== "claimed") return;
  const waiting = await store.claim("bundle", "clock-1");
  assert.equal(waiting.kind, "in_progress");
  const settled = waiting.kind === "in_progress" ? waiting.settled : Promise.resolve(undefined);

  const operation = { method: "PUT", id: "concepts/c", response: { status: 200, headers: [], body: "{}" }, outcome: { kind: "committed", version: "sha256:" + "0".repeat(64) } } as const;
  clockFails = true;
  assert.throws(() => claimed.record(operation), /clock exploded/);
  assert.equal(await settled, null, "the waiter is told the claim was released, not left hanging");
  assert.equal(store.size, 0);
  assert.equal(await store.lookup("bundle", "clock-1"), null);
  clockFails = false;
  assert.throws(() => claimed.record(operation), /already recorded or released/);

  // The key is free again: a fresh claim records once the clock behaves.
  const again = await store.claim("bundle", "clock-1");
  assert.equal(again.kind, "claimed");
  if (again.kind !== "claimed") return;
  assert.equal((await again.record(operation)).recordedAt, 1_000);
  assert.equal((await store.lookup("bundle", "clock-1"))?.outcome.kind, "committed");
});

// A performance row: with a monotonic clock the old full scan and the front-stop loop delete the
// same records, so this pins the observable outcome, not the loop shape.
test("wire: MemoryOperationOutcomeStore prunes expired records from the front and stops at the first live one", async () => {
  let clock = 0;
  const store = new MemoryOperationOutcomeStore({ retentionMs: 25, now: () => clock });
  const operation = { method: "PUT", id: "concepts/c", response: { status: 200, headers: [], body: "{}" }, outcome: { kind: "committed", version: "sha256:" + "0".repeat(64) } } as const;
  const record = async (key: string): Promise<void> => {
    const claimed = await store.claim("bundle", key);
    assert.equal(claimed.kind, "claimed");
    if (claimed.kind === "claimed") claimed.record(operation);
  };
  await record("k1");
  clock = 10;
  await record("k2");
  clock = 20;
  await record("k3");
  assert.equal(store.size, 3);
  // At 36 only k1 and k2 (recorded at 0 and 10) are past the 25 ms window; the scan stops at k3.
  clock = 36;
  await record("k4");
  assert.equal(store.size, 2);
  assert.equal(await store.lookup("bundle", "k1"), null);
  assert.equal(await store.lookup("bundle", "k2"), null);
  assert.equal((await store.lookup("bundle", "k3"))?.recordedAt, 20);
  assert.equal((await store.lookup("bundle", "k4"))?.recordedAt, 36);
  // Nothing expired: a record scans one live entry and keeps everything.
  clock = 37;
  await record("k5");
  assert.equal(store.size, 3);
  // A lookup drops an expired record on its own; the next record's scan starts at what is left.
  clock = 70;
  assert.equal(await store.lookup("bundle", "k3"), null);
  assert.equal(store.size, 2);
  await record("k6");
  assert.equal(store.size, 1);
});

/** A backend whose next `failures` writes reject with a runtime error after a tick, then behave. */
class FlakyWriteBackend extends ServerMemoryBackend {
  failures = 0;
  override async write(id: ConceptId, doc: OkfDocument, options?: WriteOptions) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("storage exploded");
    }
    return super.write(id, doc, options);
  }
}

test("wire: an identified PUT whose application throws records nothing and releases the key, so a later submission applies, including one that was waiting on the failed claim", async () => {
  const backend = new FlakyWriteBackend();
  const router = createBundleRouter({ root: "mem://wire-identified-release", backend });

  backend.failures = 1;
  const failed = await router(identifiedPut("concepts/flaky", "v1", { "Idempotency-Key": "flaky-1", "If-None-Match": "*" }));
  assert.equal(failed.status, 500);
  assert.equal((await outcomeAt(router, "flaky-1")).status, 404);
  const applied = await answer(await router(identifiedPut("concepts/flaky", "v1", { "Idempotency-Key": "flaky-1", "If-None-Match": "*" })));
  assert.equal(applied.status, 201);
  assert.deepEqual(await outcomeAt(router, "flaky-1"), { status: 200, body: { kind: "committed", version: applied.version } });

  // A waiter on a claim that is released re-claims and applies fresh rather than inheriting the failure.
  backend.failures = 1;
  const [first, second] = await Promise.all([
    router(identifiedPut("concepts/flaky-2", "v1", { "Idempotency-Key": "flaky-2", "If-None-Match": "*" })),
    router(identifiedPut("concepts/flaky-2", "v1", { "Idempotency-Key": "flaky-2", "If-None-Match": "*" })),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [201, 500]);
  const settled = await answer(first.status === 201 ? first : second);
  assert.deepEqual(await outcomeAt(router, "flaky-2"), { status: 200, body: { kind: "committed", version: settled.version } });
  assert.equal((await backend.versions("concepts/flaky-2")).length, 1);
});

// ── heads and snapshot (WIRE-PROOF-11, WIRE-PROOF-12) ────────────────────────

const HEADS_URL = "http://wire.local/v0/bundles/test/heads";
const SNAPSHOT_URL = "http://wire.local/v0/bundles/test/snapshot";

/** The wire's id order: UTF-16 code unit order, spelled out independently of `sortHeads`. */
function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The documented digest recipe, spelled out independently of `headsDigest` so the test pins the bytes, not the helper. */
function documentedDigest(heads: Array<{ id: string; version: string }>): string {
  const sorted = [...heads].sort((a, b) => codeUnitOrder(a.id, b.id));
  return `sha256:${sha256HexOfUtf8(sorted.map((head) => `${head.id}\n${head.version}\n`).join(""))}`;
}

async function seedDocs(bundle: Bundle, ids: string[]): Promise<void> {
  for (const id of ids) {
    await writeDocVersioned(bundle, { id, frontmatter: { type: "T", title: id, timestamp: T_DOC }, body: `body of ${id}` });
  }
}

/** Read a response body chunk by chunk, reporting how many reads it took, so buffering is distinguishable from streaming. */
async function readChunked(res: Response, onFirstChunk?: () => void): Promise<{ text: string; reads: number }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let reads = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (reads === 0) onFirstChunk?.();
    reads += 1;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { text, reads };
}

test("wire: GET /heads lists every id and version under the documented digest; If-None-Match answers a bodyless 304 in bare, quoted and weak form; a write and a delete each change the digest", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-heads", backend: serverBackend };
  const router = createBundleRouter(bundle);

  const empty = await router(new Request(HEADS_URL));
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { count: 0, digest: `sha256:${sha256HexOfUtf8("")}`, heads: [] });

  // Insertion order differs from id order; case also separates code-unit order from locale collation.
  await seedDocs(bundle, ["b", "B", "a/x", "c"]);
  const res = await router(new Request(HEADS_URL));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { count: number; digest: string; heads: Array<{ id: string; version: string }> };
  assert.deepEqual(body.heads.map((h) => h.id), ["B", "a/x", "b", "c"]);
  assert.equal(body.count, 4);
  for (const head of body.heads) {
    assert.equal(head.version, (await serverBackend.read(head.id)).version, `version of ${head.id} equals its read`);
  }
  assert.equal(body.digest, documentedDigest(body.heads));
  assert.equal(res.headers.get("etag"), `"${body.digest}"`);

  for (const form of [body.digest, `"${body.digest}"`, `W/"${body.digest}"`, `"sha256:${"0".repeat(64)}", "${body.digest}"`]) {
    const unchanged = await router(new Request(HEADS_URL, { headers: { "If-None-Match": form } }));
    assert.equal(unchanged.status, 304, `If-None-Match ${form}`);
    assert.equal(await unchanged.text(), "");
    assert.equal(unchanged.headers.get("etag"), `"${body.digest}"`);
  }
  const other = await router(new Request(HEADS_URL, { headers: { "If-None-Match": `"sha256:${"0".repeat(64)}"` } }));
  assert.equal(other.status, 200);

  await writeDocVersioned(bundle, { id: "c", frontmatter: { type: "T", title: "c", timestamp: T_DOC }, body: "changed" });
  const afterWrite = await router(new Request(HEADS_URL, { headers: { "If-None-Match": body.digest } }));
  assert.equal(afterWrite.status, 200, "a write invalidates the held digest");
  const written = (await afterWrite.json()) as { digest: string; heads: Array<{ id: string; version: string }> };
  assert.notEqual(written.digest, body.digest);
  assert.equal(written.digest, documentedDigest(written.heads));
  assert.notEqual(written.heads.find((h) => h.id === "c")?.version, body.heads.find((h) => h.id === "c")?.version);

  await serverBackend.delete("b");
  const afterDelete = await router(new Request(HEADS_URL, { headers: { "If-None-Match": written.digest } }));
  assert.equal(afterDelete.status, 200, "a delete invalidates the held digest");
  const deleted = (await afterDelete.json()) as { count: number; digest: string; heads: Array<{ id: string; version: string }> };
  assert.deepEqual(deleted.heads.map((h) => h.id), ["B", "a/x", "c"], "a deleted id is missing from heads");
  assert.equal(deleted.count, 3);
  assert.notEqual(deleted.digest, written.digest);
  assert.equal(deleted.digest, documentedDigest(deleted.heads));
});

test("wire: GET /docs with malformed=skip leaves a malformed document out and names it in skipped; without it, and on heads and snapshot, it fails naming the document", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wire-heads-malformed-"));
  try {
    await mkdir(path.join(root, "notes"), { recursive: true });
    await writeFile(path.join(root, "notes", "good.md"), "---\ntype: Concept\ntitle: Good\n---\nfine\n");
    await writeFile(path.join(root, "notes", "bad.md"), "---\ntype: [unclosed\ntitle: bad\n---\nbody\n");
    const router = createBundleRouter({ root, backend: new ServerFilesystemBackend(root) });

    // A client that cannot read `skipped` (no malformed=skip) still gets a failure, never a
    // listing that silently lost a document; the failure names it.
    const strict = await router(new Request("http://wire.local/v0/bundles/test/docs?fields=frontmatter"));
    assert.equal(strict.status, 500);
    assert.equal(((await strict.json()) as { error: { details: { malformed: { id: string } } } }).error.details.malformed.id, "notes/bad");

    const list = await router(new Request("http://wire.local/v0/bundles/test/docs?fields=frontmatter&malformed=skip"));
    assert.equal(list.status, 200, "one malformed document never fails the listing");
    const listBody = (await list.json()) as { count: number; docs: { id: string }[]; skipped: { id: string; reason: string }[] };
    assert.deepEqual(listBody.docs.map((row) => row.id), ["notes/good"]);
    assert.equal(listBody.count, 1);
    assert.deepEqual(listBody.skipped.map((row) => row.id), ["notes/bad"]);
    assert.match(listBody.skipped[0]!.reason, /flow collection|unexpected end/);

    // A missing id in heads means a deletion to a working copy, so heads cannot skip: it fails,
    // and now names the document instead of an opaque internal error.
    const heads = await router(new Request(HEADS_URL));
    const snapshot = await router(new Request(SNAPSHOT_URL));
    for (const response of [heads, snapshot]) {
      assert.equal(response.status, 500);
      const body = (await response.json()) as { error: { code: string; message: string; details: { malformed: { id: string } } } };
      assert.equal(body.error.code, "RUNTIME");
      assert.equal(body.error.details.malformed.id, "notes/bad");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wire: GET /snapshot streams header, docs in id order, and end over 120 documents; the body arrives in more than one chunk and the client iterable completes", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-snapshot", backend: serverBackend };
  const router = createBundleRouter(bundle);
  const ids = Array.from({ length: 120 }, (_, i) => `concepts/doc-${String(119 - i).padStart(3, "0")}`);
  await seedDocs(bundle, ids);
  const expectedIds = [...ids].sort(codeUnitOrder);
  const headsBody = (await (await router(new Request(HEADS_URL))).json()) as { digest: string };

  const res = await router(new Request(SNAPSHOT_URL));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(res.headers.get("etag"), `"${headsBody.digest}"`);
  const { text, reads } = await readChunked(res);
  assert.ok(reads >= 2, `a streamed body is read in more than one chunk, got ${reads}`);
  assert.ok(text.endsWith("\n"), "every line, including the last, is newline-terminated");
  const lines = text.slice(0, -1).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 122);
  assert.deepEqual(lines[0], { kind: "snapshot", count: 120, digest: headsBody.digest });
  assert.deepEqual(lines[121], { kind: "end", count: 120 });
  const docLines = lines.slice(1, 121) as Array<{ kind: string; id: string; version: string; frontmatter: Record<string, unknown>; body: string }>;
  assert.deepEqual(docLines.map((line) => line.id), expectedIds);
  for (const line of docLines) {
    assert.equal(line.kind, "doc");
    const read = await serverBackend.read(line.id);
    assert.equal(line.version, read.version);
    assert.equal(line.body, read.doc.body);
    assert.deepEqual(line.frontmatter, read.doc.frontmatter);
  }

  const snapshot = await readSnapshotStream((await router(new Request(SNAPSHOT_URL))).body!);
  assert.deepEqual(snapshot.header, { count: 120, digest: headsBody.digest });
  const received: string[] = [];
  for await (const doc of snapshot.docs) received.push(doc.id);
  assert.deepEqual(received, expectedIds, "iterating to completion is the completeness signal");
  assert.equal((await router(new Request(HEADS_URL, { headers: { "If-None-Match": snapshot.header.digest } }))).status, 304, "a heads check can start from the snapshot digest");
});

test("wire: a snapshot cut after 40 lines makes readSnapshotStream reject with SNAPSHOT_TRUNCATED after yielding the first documents; a mid-line cut, a wrong end count and a failing body reject the same way; a whole body under a digest its rows do not produce rejects with SNAPSHOT_DIGEST_MISMATCH", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-snapshot-cut", backend: serverBackend };
  const router = createBundleRouter(bundle);
  await seedDocs(bundle, Array.from({ length: 60 }, (_, i) => `concepts/doc-${String(i).padStart(2, "0")}`));

  const rewriting = (rewrite: (text: string) => string) => async (request: Request) => {
    const res = await router(request);
    if (new URL(request.url).pathname !== "/v0/bundles/test/snapshot") return res;
    return new Response(rewrite(await res.text()), { status: res.status, headers: res.headers });
  };
  const collect = async (fetchImpl: (request: Request) => Promise<Response>) => {
    const snapshot = await readSnapshotStream((await fetchImpl(new Request(SNAPSHOT_URL))).body!);
    const received: string[] = [];
    let failure: unknown;
    try {
      for await (const doc of snapshot.docs) received.push(doc.id);
    } catch (err) {
      failure = err;
    }
    return { header: snapshot.header, received, failure };
  };
  const isTruncated = (err: unknown): err is RemoteError => err instanceof RemoteError && err.code === "SNAPSHOT_TRUNCATED";

  const cut = await collect(rewriting((text) => `${text.split("\n").slice(0, 40).join("\n")}\n`));
  assert.equal(cut.header.count, 60);
  assert.equal(cut.received.length, 39, "the documents before the cut were yielded");
  assert.ok(isTruncated(cut.failure), `expected SNAPSHOT_TRUNCATED, got ${String(cut.failure)}`);

  const midLine = await collect(rewriting((text) => text.slice(0, Math.floor(text.length * 0.6))));
  assert.ok(midLine.received.length > 0 && midLine.received.length < 60);
  assert.ok(isTruncated(midLine.failure), "a partial trailing line is a cut, not a document");

  const wrongCount = await collect(rewriting((text) => text.replace(/\{"kind":"end","count":60\}\n$/, '{"kind":"end","count":59}\n')));
  assert.equal(wrongCount.received.length, 60);
  assert.ok(isTruncated(wrongCount.failure), "an end line whose count disagrees is truncation");

  const missingEnd = await collect(rewriting((text) => text.replace(/\{"kind":"end","count":60\}\n$/, "")));
  assert.equal(missingEnd.received.length, 60);
  assert.ok(isTruncated(missingEnd.failure), "all documents but no end line is truncation");

  const failing = await collect(async (request) => {
    const res = await router(request);
    const text = await res.text();
    const encoder = new TextEncoder();
    // The header and one document are delivered; the next read fails as a severed socket would.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(text.split("\n").slice(0, 2).join("\n") + "\n"));
      },
      pull(controller) {
        controller.error(new Error("socket reset"));
      },
    });
    return new Response(stream, { status: 200, headers: res.headers });
  });
  assert.equal(failing.received.length, 1);
  assert.ok(isTruncated(failing.failure) && (failing.failure.cause as Error).message === "socket reset", "a transport failure mid-body is truncation with its cause");

  // A whole body (all 60 documents, the end line with the right count) whose header names a
  // digest the rows do not produce: every document is yielded, then the iteration rejects with
  // the mismatch code, not truncation, so a consumer never records that digest as matched.
  const otherDigest = `sha256:${"e".repeat(64)}`;
  const mismatched = await collect(rewriting((text) => text.replace(/"digest":"sha256:[0-9a-f]{64}"/, `"digest":"${otherDigest}"`)));
  assert.equal(mismatched.header.digest, otherDigest);
  assert.equal(mismatched.received.length, 60, "the whole body was yielded before the check");
  assert.ok(
    mismatched.failure instanceof RemoteError && mismatched.failure.code === "SNAPSHOT_DIGEST_MISMATCH",
    `expected SNAPSHOT_DIGEST_MISMATCH, got ${String(mismatched.failure)}`,
  );
  // The same body with 59 of its 60 documents dropped and both counts rewritten to 59 is whole
  // by count and by terminator, and only the recipe tells it apart from the announced state.
  const shortened = await collect(
    rewriting((text) => {
      const lines = text.split("\n").filter((line) => line !== "");
      const kept = [lines[0]!.replace('"count":60', '"count":59'), ...lines.slice(1, 60), '{"kind":"end","count":59}'];
      return `${kept.join("\n")}\n`;
    }),
  );
  assert.equal(shortened.header.count, 59);
  assert.equal(shortened.received.length, 59);
  assert.ok(shortened.failure instanceof RemoteError && shortened.failure.code === "SNAPSHOT_DIGEST_MISMATCH", "a shortened listing under the real digest is a mismatch");

  // Complete bodies are not disturbed by the wrapper itself.
  const intact = await collect(rewriting((text) => text));
  assert.equal(intact.received.length, 60);
  assert.equal(intact.failure, undefined);
});

test("wire: document list, heads and snapshot agree on code-unit order; the heads digest is independent of input order", async () => {
  // en_US and sv_SE collate these five ids differently under localeCompare; code unit order is fixed.
  const ids = ["z", "ä", "a-b", "ab", "a/b"];
  const codeUnitSorted = ["a-b", "a/b", "ab", "z", "ä"];
  assert.deepEqual([...ids].sort(codeUnitOrder), codeUnitSorted, "the fixture is spelled in code unit order");
  const heads = ids.map((id, index) => ({ id, version: `v${index}` }));
  assert.deepEqual(sortHeads(heads).map((h) => h.id), codeUnitSorted);
  assert.deepEqual(sortHeads([...heads].reverse()).map((h) => h.id), codeUnitSorted);
  assert.equal(headsDigest(heads), headsDigest([...heads].reverse()), "the digest does not depend on input order");
  assert.equal(headsDigest(heads), documentedDigest(heads), "the digest bytes follow the documented recipe over code unit order");
  const expectedBytes = codeUnitSorted.map((id) => `${id}\n${heads.find((h) => h.id === id)!.version}\n`).join("");
  assert.equal(headsDigest(heads), `sha256:${sha256HexOfUtf8(expectedBytes)}`);

  // The router lists in the same order even though its backend's `list` collates with localeCompare.
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-heads-order", backend: serverBackend };
  const router = createBundleRouter(bundle);
  await seedDocs(bundle, ids);
  assert.notDeepEqual(await serverBackend.list(), codeUnitSorted, "the fixture separates the list collation from code unit order");
  const body = (await (await router(new Request(HEADS_URL))).json()) as { digest: string; heads: Array<{ id: string; version: string }> };
  assert.deepEqual(body.heads.map((h) => h.id), codeUnitSorted);
  const docs = (await (await router(new Request(DOCS_URL))).json()) as { docs: Array<{ id: string }> };
  assert.deepEqual(docs.docs.map(row => row.id), codeUnitSorted);
  assert.equal(body.digest, documentedDigest(body.heads));
  const snapshotText = await (await router(new Request(SNAPSHOT_URL))).text();
  const docLines = snapshotText.slice(0, -1).split("\n").map((line) => JSON.parse(line) as { kind: string; id?: string });
  assert.deepEqual(docLines.filter((line) => line.kind === "doc").map((line) => line.id), codeUnitSorted, "snapshot doc lines follow the same order");
});

test("wire: a document changed between the heads listing and its snapshot batch errors the stream, so the header digest always describes the emitted lines and the client sees SNAPSHOT_TRUNCATED", async () => {
  const inner = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-snapshot-changed", backend: inner };
  const ids = Array.from({ length: 60 }, (_, i) => `concepts/doc-${String(i).padStart(2, "0")}`);
  await seedDocs(bundle, ids);
  const listed = (await (await createBundleRouter(bundle)(new Request(HEADS_URL))).json()) as { digest: string; heads: Array<{ id: string; version: string }> };

  // The listing reads every batch first, then the body reads every batch again: the second read
  // of the first batch is the first body batch. The write lands after it, in the window between
  // the listing (which the header digest describes) and the last batch.
  let firstBatchReads = 0;
  let rewrittenVersion: string | undefined;
  const changing: StorageBackend = Object.assign(Object.create(inner) as StorageBackend, {
    async readMany(batch: ConceptId[]) {
      const results = await inner.readMany(batch);
      if (batch.includes(ids[0]!)) {
        firstBatchReads += 1;
        if (firstBatchReads === 2) {
          rewrittenVersion = (await writeDocVersioned(bundle, { id: ids[59]!, frontmatter: { type: "T", title: "changed", timestamp: T_DOC }, body: "changed" })).version;
        }
      }
      return results;
    },
  });
  const router = createBundleRouter({ root: bundle.root, backend: changing });
  const snapshot = await readSnapshotStream((await router(new Request(SNAPSHOT_URL))).body!);
  assert.equal(snapshot.header.digest, listed.digest, "the header describes the state as listed");
  const received: Array<{ id: string; version: string }> = [];
  let failure: unknown;
  try {
    for await (const doc of snapshot.docs) received.push({ id: doc.id, version: doc.version });
  } catch (err) {
    failure = err;
  }
  assert.ok(rewrittenVersion !== undefined, "the write happened during the stream");
  assert.notEqual(rewrittenVersion, listed.heads[59]!.version);
  assert.ok(failure instanceof RemoteError && failure.code === "SNAPSHOT_TRUNCATED", `expected SNAPSHOT_TRUNCATED, got ${String(failure)}`);
  assert.equal(received.length, 50, "the first batch was emitted; the batch holding the changed document was not");
  for (const doc of received) {
    assert.equal(doc.version, listed.heads.find((h) => h.id === doc.id)!.version, `${doc.id} was emitted at its listed version`);
  }
  assert.ok(!received.some((doc) => doc.id === ids[59]), "no line was emitted at a version the header digest does not describe");

  // The next heads check reports the change, and a fresh snapshot completes at the new state.
  const after = parseHeadsAnswer(await (await router(new Request(HEADS_URL, { headers: { "If-None-Match": listed.digest } }))).json());
  assert.ok(after.digest !== listed.digest);
  assert.equal(after.heads.find((h) => h.id === ids[59])!.version, rewrittenVersion);
  const again = await readSnapshotStream((await createBundleRouter(bundle)(new Request(SNAPSHOT_URL))).body!);
  let count = 0;
  for await (const _doc of again.docs) count += 1;
  assert.equal(count, 60);
});

test("wire: a backend whose readMany answers a different number of results than ids fails the heads listing and errors the snapshot stream instead of pairing results by index", async () => {
  const inner = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-snapshot-shape", backend: inner };
  await seedDocs(bundle, ["a", "b", "c"]);
  let dropResults = false;
  const short: StorageBackend = Object.assign(Object.create(inner) as StorageBackend, {
    async readMany(batch: ConceptId[]) {
      const results = await inner.readMany(batch);
      return dropResults ? results.slice(1) : results;
    },
  });
  const router = createBundleRouter({ root: bundle.root, backend: short });

  dropResults = true;
  const heads = await router(new Request(HEADS_URL));
  assert.equal(heads.status, 500, "the listing fails loudly rather than mispairing ids and versions");

  // Let the listing through, then drop a result from the body batch before the stream is pulled.
  dropResults = false;
  const res = await router(new Request(SNAPSHOT_URL));
  assert.equal(res.status, 200);
  dropResults = true;
  const snapshot = await readSnapshotStream(res.body!);
  assert.equal(snapshot.header.count, 3);
  let failure: unknown;
  try {
    for await (const _doc of snapshot.docs) { /* the only batch never arrives */ }
  } catch (err) {
    failure = err;
  }
  assert.ok(failure instanceof RemoteError && failure.code === "SNAPSHOT_TRUNCATED", `expected SNAPSHOT_TRUNCATED, got ${String(failure)}`);
});

test("wire: a 500-document snapshot streams over a real socket; the first line arrives before the last batch has been read from the backend", async () => {
  const inner = new ServerMemoryBackend();
  let batchesServed = 0;
  // Each batch read waits a little so the whole body cannot exist before the first byte leaves;
  // a buffering adapter would deliver the first chunk only after every batch was served.
  const delaying: StorageBackend = Object.assign(Object.create(inner) as StorageBackend, {
    async readMany(ids: ConceptId[]) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const results = await inner.readMany(ids);
      batchesServed += 1;
      return results;
    },
  });
  const bundle: Bundle = { root: "mem://wire-snapshot-socket", backend: inner };
  await seedDocs(bundle, Array.from({ length: 500 }, (_, i) => `concepts/doc-${String(i).padStart(3, "0")}`));
  // The heads listing reads every document once in ten batches of 50 (keeping only versions),
  // then the body streams in ten more batches of 50.
  const totalBatches = 20;

  const handle = await listen({ bundle: { root: bundle.root, backend: delaying }, port: 0 });
  try {
    const started = Date.now();
    let batchesAtFirstChunk = -1;
    let firstChunkAt = 0;
    const res = await fetch(`http://${handle.host}:${handle.port}/v0/bundles/test/snapshot`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/x-ndjson/);
    assert.match(res.headers.get("etag") ?? "", /^"sha256:[0-9a-f]{64}"$/);
    const { text, reads } = await readChunked(res, () => {
      batchesAtFirstChunk = batchesServed;
      firstChunkAt = Date.now();
    });
    const finishedAt = Date.now();
    assert.equal(batchesServed, totalBatches);
    assert.ok(reads >= 2, `socket delivery is chunked, got ${reads} read(s)`);
    assert.ok(
      batchesAtFirstChunk < totalBatches,
      `the first chunk arrived after ${batchesAtFirstChunk} of ${totalBatches} batches: the adapter did not buffer the body`,
    );
    assert.ok(firstChunkAt - started < finishedAt - started, "time to first line is below total time");
    const lines = text.slice(0, -1).split("\n");
    assert.equal(lines.length, 502);
    assert.deepEqual(JSON.parse(lines[501]!), { kind: "end", count: 500 });

    const origin = `http://${handle.host}:${handle.port}/v0/bundles/test`;
    const snapshot = await readSnapshotStream((await fetch(origin + "/snapshot")).body!);
    let count = 0;
    for await (const doc of snapshot.docs) {
      assert.equal(doc.id, `concepts/doc-${String(count).padStart(3, "0")}`);
      count += 1;
    }
    assert.equal(count, 500);
    assert.equal((await fetch(origin + "/heads", { headers: { "If-None-Match": snapshot.header.digest } })).status, 304);
  } finally {
    await handle.close();
  }
});

// ── control characters in document ids (heads QA F1) ────────────────────────

const CONTROL_ID_MESSAGE = "document ids cannot contain control characters";

/** Assert `res` is the router's `400 USAGE` refusal of a control character in a document id. */
async function assertControlIdRefused(res: Response, label: string): Promise<void> {
  assert.equal(res.status, 400, `${label}: status`);
  const body = (await res.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "USAGE", `${label}: code`);
  assert.equal(body.error.message, CONTROL_ID_MESSAGE, `${label}: message`);
}

test("wire security: PUT /docs/{id} with %0A, %00 or %7F in the id answers 400 USAGE before any backend access", async () => {
  for (const escape of ["%0A", "%00", "%7F"]) {
    const { router, spy } = freshSpiedRouter();
    const res = await router(
      new Request(`http://wire.local/v0/bundles/test/docs/wire${escape}made`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ frontmatter: { type: "T", title: "made", timestamp: T_DOC }, body: "" }),
      }),
    );
    await assertControlIdRefused(res, `PUT wire${escape}made`);
    assert.deepEqual(spy.calls, [], `PUT wire${escape}made never reaches the backend`);
  }
});

test("wire security: GET, HEAD, DELETE, versions and read-many with a control character in the id answer 400 before any backend access", async () => {
  const { router, spy } = freshSpiedRouter();
  const url = "http://wire.local/v0/bundles/test/docs/wire%0Amade";
  await assertControlIdRefused(await router(new Request(url)), "GET");
  await assertControlIdRefused(await router(new Request(`${url}/versions`)), "GET versions");
  await assertControlIdRefused(await router(new Request(url, { method: "DELETE" })), "DELETE");
  const head = await router(new Request(url, { method: "HEAD" }));
  assert.equal(head.status, 400, "HEAD: status");
  assert.equal(await head.text(), "", "HEAD: bodyless");
  for (const control of ["\n", "\u0000", "\u007f"]) {
    const readMany = await router(
      new Request("http://wire.local/v0/bundles/test/docs:read-many", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: ["fine", `wire${control}made`] }),
      }),
    );
    assert.equal(readMany.status, 400, "read-many: status");
    const readManyBody = (await readMany.json()) as { error: { code: string; message: string; details: { id: string } } };
    assert.equal(readManyBody.error.code, "USAGE");
    assert.equal(readManyBody.error.message, CONTROL_ID_MESSAGE);
    assert.equal(readManyBody.error.details.id, `wire${control}made`);
  }
  assert.deepEqual(spy.calls, [], "no route reached the backend");
});

test("wire: a bundle seeded outside the wire with a line feed in an id fails heads with 500 RUNTIME and fails the snapshot before its header, never SNAPSHOT_TRUNCATED", async () => {
  const serverBackend = new ServerMemoryBackend();
  const bundle: Bundle = { root: "mem://wire-unservable", backend: serverBackend };
  const router = createBundleRouter(bundle);
  await seedDocs(bundle, ["fine"]);
  // Model a legacy/nonconforming adapter listing without bypassing today's write guard.
  const unservable = "line\nbreak";
  const list = serverBackend.list.bind(serverBackend);
  serverBackend.list = async (prefix) => [...await list(prefix), unservable];

  const heads = await router(new Request(HEADS_URL));
  assert.equal(heads.status, 500);
  assert.deepEqual(await heads.json(), { error: { code: "RUNTIME", message: "bundle holds a document id the wire cannot serve" } });
  assert.equal(heads.headers.get("etag"), null, "no digest is minted over an unservable listing");

  const snapshot = await router(new Request(SNAPSHOT_URL));
  assert.equal(snapshot.status, 500, "the listing fails before any snapshot byte exists");
  assert.equal(snapshot.headers.get("content-type"), "application/json; charset=utf-8", "an error envelope, not a truncated NDJSON body");
  assert.deepEqual(await snapshot.json(), { error: { code: "RUNTIME", message: "bundle holds a document id the wire cannot serve" } });

  // Other routes still serve the documents the wire can address.
  assert.equal((await router(new Request("http://wire.local/v0/bundles/test/docs/fine"))).status, 200);
});

test("wire: the QA collision (two bundles, one digest) cannot be produced through the wire, and a directly seeded copy answers 500 rather than a 304 to the other bundle's digest", async () => {
  // Bundle A holds x and y. Row bytes: "x\n<Vx>\ny\n<Vy>\n".
  const backendA = new ServerMemoryBackend();
  const bundleA: Bundle = { root: "mem://wire-collide-a", backend: backendA };
  const routerA = createBundleRouter(bundleA);
  await seedDocs(bundleA, ["x", "y"]);
  const headsA = (await (await routerA(new Request(HEADS_URL))).json()) as { digest: string; heads: Array<{ id: string; version: string }> };
  const versionX = headsA.heads.find((head) => head.id === "x")!.version;
  const versionY = headsA.heads.find((head) => head.id === "y")!.version;
  const yDoc = (await backendA.read("y")).doc;
  // Bundle B would hold one document whose id embeds x's row and whose content is y's, so its
  // single row spells the same bytes as A's two rows. Versions are content-addressed and do
  // not cover the id, so the crafted document takes y's version.
  const craftedId = `x\n${versionX}\ny`;
  assert.equal(headsDigest([{ id: craftedId, version: versionY }]), headsA.digest, "the recipe alone cannot tell the two listings apart");

  // Through the wire the crafted id is refused, and B stays empty with the empty digest.
  const backendB = new ServerMemoryBackend();
  const routerB = createBundleRouter({ root: "mem://wire-collide-b", backend: backendB });
  const put = await routerB(
    new Request(`http://wire.local/v0/bundles/test/docs/${encodeURIComponent(craftedId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ frontmatter: yDoc.frontmatter, body: yDoc.body }),
    }),
  );
  await assertControlIdRefused(put, "PUT crafted id");
  assert.deepEqual(await backendB.list(), []);
  const emptyB = await routerB(new Request(HEADS_URL, { headers: { "If-None-Match": `"${headsA.digest}"` } }));
  assert.equal(emptyB.status, 200);
  assert.equal(((await emptyB.json()) as { digest: string }).digest, `sha256:${sha256HexOfUtf8("")}`);

  // Seeded outside the wire, B fails closed: no 304 to A's digest, no digest at all.
  backendB.list = async () => [craftedId];
  const seededB = await routerB(new Request(HEADS_URL, { headers: { "If-None-Match": `"${headsA.digest}"` } }));
  assert.equal(seededB.status, 500);
  assert.equal(seededB.headers.get("etag"), null);
  assert.equal(((await seededB.json()) as { error: { code: string } }).error.code, "RUNTIME");
});
