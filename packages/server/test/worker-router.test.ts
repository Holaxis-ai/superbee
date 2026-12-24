import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { FilesystemBackend, MemoryBackend, type WriteOptions } from "@superbee/core";

import {
  WIRE_ENDPOINTS,
  WireRequestResolutionError,
  createRouter,
  resolveWireRequest,
  type ResolvedBundleWireRoute,
} from "../src/router.js";

const BUNDLE_A = "bnd_00112233445566778899aabbccddeeff";
const BUNDLE_B = "bnd_ffeeddccbbaa99887766554433221100";
const CAPABILITIES = {
  enforced_cas: true,
  blobs: true,
  projections: true,
  backlinks: false,
};

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://worker.example${path}`, init);
}

function assertResolutionError(path: string, status = 400): void {
  assert.throws(
    () => resolveWireRequest(request(path)),
    (error) => error instanceof WireRequestResolutionError && error.status === status,
  );
}

test("resolver returns discriminated deployment and canonical bundle routes with decoded resources", () => {
  const deployment = resolveWireRequest(request("/v0/capabilities"));
  assert.deepEqual(
    {
      scope: deployment.scope,
      endpointId: deployment.endpointId,
      accessClass: deployment.accessClass,
      resource: deployment.resource,
      hasBundle: "bundleId" in deployment,
    },
    {
      scope: "deployment",
      endpointId: "capabilities",
      accessClass: "public",
      resource: { kind: "capabilities" },
      hasBundle: false,
    },
  );

  const bundle = resolveWireRequest(request(`/v0/bundles/${BUNDLE_A}/docs/concepts/caf%C3%A9%2Fproof`));
  assert.equal(bundle.scope, "bundle");
  assert.equal(bundle.bundleId, BUNDLE_A);
  assert.equal(bundle.endpointId, "doc-read");
  assert.equal(bundle.accessClass, "read");
  assert.deepEqual(bundle.resource, { kind: "doc", id: "concepts/café/proof" });
});

test("registry is the endpoint, method, template, and access-class authority", () => {
  assert.equal(new Set(WIRE_ENDPOINTS.map((endpoint) => `${endpoint.method} ${endpoint.path}`)).size, WIRE_ENDPOINTS.length);
  assert.deepEqual(
    WIRE_ENDPOINTS.filter((endpoint) => endpoint.id === "docs-read-many").map((endpoint) => endpoint.accessClass),
    ["read"],
  );
  assert.deepEqual(
    WIRE_ENDPOINTS.filter((endpoint) => endpoint.method === "PUT" || endpoint.method === "DELETE").map(
      (endpoint) => endpoint.accessClass,
    ),
    ["write", "write", "write", "write", "write"],
  );
});

test("resolver rejects aliases, uppercase ids, percent escapes, encoded slash, and malformed segments", () => {
  for (const path of [
    "/v0/bundles/default/docs",
    "/v0/bundles/human-readable-alias/docs",
    "/v0/bundles/bnd_00112233445566778899AABBCCDDEEFF/docs",
    "/v0/bundles/bnd_00112233445566778899aabbccddee%66f/docs",
    "/v0/bundles/bnd_00112233445566778899aabbccdd%2Feeff/docs",
    "/v0/bundles/bnd_00112233445566778899aabbccdd%5Ceeff/docs",
    "/v0/bundles//docs",
    `/v0/bundles/${BUNDLE_A}//docs`,
  ]) {
    assertResolutionError(path, path === `/v0/bundles/${BUNDLE_A}//docs` ? 404 : 400);
  }
});

test("resolveWireRequest governs the normalized Fetch path while encoded separators remain rejectable", () => {
  const normalized = request(`/v0/bundles/${BUNDLE_A}\\docs`);
  assert.equal(new URL(normalized.url).pathname, `/v0/bundles/${BUNDLE_A}/docs`);
  assert.equal(resolveWireRequest(normalized).endpointId, "docs-list");
  assertResolutionError("/v0/bundles/bnd_00112233445566778899aabbccdd%2Feeff/docs");
  assertResolutionError("/v0/bundles/bnd_00112233445566778899aabbccdd%5Ceeff/docs");
});

test("route rejection fails before context or backend resolution", async () => {
  let contextCalls = 0;
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: () => {
      contextCalls++;
      throw new Error("must not run");
    },
  });

  for (const path of [
    "/v0/bundles/default/docs",
    "/v0/bundles/bnd_00112233445566778899aabbccdd%2Feeff/docs",
    `/v0/bundles/${BUNDLE_A}/docs/../escape`,
    `/v0/bundles/${BUNDLE_A}/reserved/other.md`,
  ]) {
    const response = await router(request(path));
    assert.ok(response.status === 400 || response.status === 404, path);
  }
  assert.equal(contextCalls, 0);
});

test("bundle dispatch resolves one trusted context exactly once and public headers cannot forge attribution", async () => {
  class CapturingBackend extends MemoryBackend {
    writes: WriteOptions[] = [];

    override async write(...args: Parameters<MemoryBackend["write"]>): ReturnType<MemoryBackend["write"]> {
      this.writes.push(args[2] ?? {});
      return super.write(...args);
    }
  }

  const backend = new CapturingBackend();
  let contextCalls = 0;
  let observedRoute: ResolvedBundleWireRoute | undefined;
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: (_request, route) => {
      contextCalls++;
      observedRoute = route;
      return { backend, attribution: { actor: "principal_7", agent: "verified-agent" } };
    },
  });

  const response = await router(
    request(`/v0/bundles/${BUNDLE_B}/docs/concepts/attribution`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-actor": "forged-actor",
        "x-agent": "forged-agent",
      },
      body: JSON.stringify({ frontmatter: { type: "Concept" }, body: "trusted" }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(contextCalls, 1);
  assert.equal(observedRoute?.bundleId, BUNDLE_B);
  assert.equal(observedRoute?.endpointId, "doc-write");
  // The write also names the edition its rules came from; this bundle declares none, which reads as 0.1.
  assert.deepEqual(backend.writes.at(-1), { actor: "principal_7", agent: "verified-agent", expectedVersion: null, expectedEdition: "0.1" });
});

test("deployment capabilities bypass context and backend resolution", async () => {
  let contextCalls = 0;
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: () => {
      contextCalls++;
      throw new Error("must not run");
    },
  });
  const response = await router(request("/v0/capabilities"));
  assert.equal(response.status, 200);
  assert.equal(contextCalls, 0);
  assert.deepEqual(await response.json(), { history: true, ...CAPABILITIES, operations: false, heads: true, snapshot: true });
});

test("HEAD resolution failures are bodyless and retain the shaped error status and headers", async () => {
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: () => {
      throw new Error("must not run");
    },
  });
  const response = await router(
    request("/v0/bundles/bnd_00112233445566778899aabbccdd%2Feeff/docs/concepts/a", { method: "HEAD" }),
  );
  assert.equal(response.status, 400);
  assert.equal(response.statusText, "");
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(await response.text(), "");
});

test("HEAD context denials are bodyless while preserving host status, status text, and headers", async () => {
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: () =>
      new Response("private denial detail", {
        status: 404,
        statusText: "Bundle Hidden",
        headers: { "content-type": "application/problem+json", "x-denial-class": "hidden" },
      }),
  });
  const response = await router(request(`/v0/bundles/${BUNDLE_A}/docs/concepts/a`, { method: "HEAD" }));
  assert.equal(response.status, 404);
  assert.equal(response.statusText, "Bundle Hidden");
  assert.equal(response.headers.get("content-type"), "application/problem+json");
  assert.equal(response.headers.get("x-denial-class"), "hidden");
  assert.equal(await response.text(), "");
});

test("HEAD backend/runtime failures are bodyless for document and blob routes", async () => {
  class FailingBackend extends MemoryBackend {
    override async read(..._args: Parameters<MemoryBackend["read"]>): ReturnType<MemoryBackend["read"]> {
      throw new Error("document storage unavailable");
    }

    override async readBlob(..._args: Parameters<MemoryBackend["readBlob"]>): ReturnType<MemoryBackend["readBlob"]> {
      throw new Error("blob storage unavailable");
    }
  }

  const backend = new FailingBackend();
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: () => ({ backend, attribution: { actor: "principal_7" } }),
  });
  for (const path of [
    `/v0/bundles/${BUNDLE_A}/docs/concepts/a`,
    `/v0/bundles/${BUNDLE_A}/blobs/assets/a.bin`,
  ]) {
    const response = await router(request(path, { method: "HEAD" }));
    assert.equal(response.status, 500, path);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/, path);
    assert.equal(await response.text(), "", path);
  }
});

test("successful and missing document/blob HEAD responses remain bodyless with their headers", async () => {
  const backend = new MemoryBackend();
  const docVersion = await backend.write("concepts/present", {
    id: "concepts/present",
    frontmatter: { type: "Concept" },
    body: "present",
  });
  const blobVersion = await backend.writeBlob(
    "assets/present.bin",
    new Uint8Array([1, 2, 3]),
    "application/octet-stream",
  );
  const router = createRouter({
    capabilities: CAPABILITIES,
    resolveContext: () => ({ backend, attribution: { actor: "principal_7" } }),
  });

  const cases = [
    {
      path: `/v0/bundles/${BUNDLE_A}/docs/concepts/present`,
      status: 200,
      version: docVersion,
      contentType: undefined,
    },
    {
      path: `/v0/bundles/${BUNDLE_A}/docs/concepts/missing`,
      status: 404,
      version: undefined,
      contentType: undefined,
    },
    {
      path: `/v0/bundles/${BUNDLE_A}/blobs/assets/present.bin`,
      status: 200,
      version: blobVersion,
      contentType: "application/octet-stream",
    },
    {
      path: `/v0/bundles/${BUNDLE_A}/blobs/assets/missing.bin`,
      status: 404,
      version: undefined,
      contentType: undefined,
    },
  ];
  for (const expected of cases) {
    const response = await router(request(expected.path, { method: "HEAD" }));
    assert.equal(response.status, expected.status, expected.path);
    assert.equal(await response.text(), "", expected.path);
    assert.equal(response.headers.get("x-version") ?? undefined, expected.version, expected.path);
    assert.equal(response.headers.get("content-type") ?? undefined, expected.contentType, expected.path);
  }
});

test("GET /docs with malformed=skip names a file no document can be called, and serves the rest", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wire-docs-names-"));
  try {
    await mkdir(path.join(root, "notes", "spec.md"), { recursive: true });
    for (const file of ["good.md", "spec.md/part.md"]) await writeFile(path.join(root, "notes", file), "---\ntype: Concept\n---\nfine\n");
    const router = createRouter({ capabilities: CAPABILITIES, resolveContext: () => ({ backend: new FilesystemBackend(root), attribution: { actor: "test" } }) });
    const list = await router(request(`/v0/bundles/${BUNDLE_A}/docs?malformed=skip`));
    assert.equal(list.status, 200);
    const body = (await list.json()) as { docs: Array<{ id: string }>; skipped: Array<{ id: string; reason: string }> };
    assert.deepEqual([body.docs.map((row) => row.id), body.skipped.map((row) => row.id)], [["notes/good"], ["notes/spec.md/part"]]);
    assert.match(body.skipped[0]!.reason, /rename the file/);
    assert.ok((await router(request(`/v0/bundles/${BUNDLE_A}/docs`))).status >= 400, "a client that did not opt in is not given a short listing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("GET /docs with malformed=skip names a document it may not read in skipped; without it the listing still fails", {
  // chmod cannot deny a read to root, and Windows ignores the mode.
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wire-docs-denied-"));
  const denied = path.join(root, "notes", "denied.md");
  try {
    await mkdir(path.join(root, "notes"), { recursive: true });
    await writeFile(path.join(root, "notes", "good.md"), "---\ntype: Concept\ntitle: Good\n---\nfine\n");
    await writeFile(denied, "---\ntype: Concept\ntitle: Denied\n---\nhidden\n");
    await chmod(denied, 0o000);
    const backend = new FilesystemBackend(root);
    const router = createRouter({ capabilities: CAPABILITIES, resolveContext: () => ({ backend, attribution: { actor: "test" } }) });

    const strict = await router(request(`/v0/bundles/${BUNDLE_A}/docs?fields=frontmatter`));
    assert.equal(strict.status, 500, "a client that did not opt in never gets a listing that silently lost a document");

    const list = await router(request(`/v0/bundles/${BUNDLE_A}/docs?fields=frontmatter&malformed=skip`));
    assert.equal(list.status, 200);
    const body = (await list.json()) as { count: number; docs: Array<{ id: string }>; skipped: Array<{ id: string; reason: string }> };
    assert.deepEqual(body.docs.map((row) => row.id), ["notes/good"]);
    assert.equal(body.count, 1);
    assert.deepEqual(body.skipped, [{ id: "notes/denied", reason: "permission denied (EACCES)" }]);
    assert.doesNotMatch(JSON.stringify(body), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "no host path leaves the server");
  } finally {
    await chmod(denied, 0o644).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
