/**
 * End-to-end pins for the CURRENT `access:` registry field (no legacy `bridge:` anywhere in these
 * fixtures) across every security call site that resolves it: mint capability derivation, nonce
 * serve-time revalidation (via launchIsCurrent), and the
 * bundle-propose action gate. Discarding `access` at any one of those sites must turn at least one
 * of these tests red — the legacy-field fixtures elsewhere cannot see that mutation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";

import { MemoryBackend, readDocVersioned, writeBlob, writeDoc, type Bundle } from "@superbee/core";
import { createBundleRouter } from "../src/bundle-router.js";
import { bootUiServer, type UiServerHandle } from "../src/server.js";

const SECRET = "access-field-secret";
const renderDocument = ({ body }: { body: string }) => ({ html: body, bounded: false });
const COOKIE = `aslite_ui_session=${SECRET}`;
const T = "2026-07-23T00:00:00.000Z";
const HTML = "<!doctype html><button>done</button>";
const JSON_HEADERS = {
  cookie: COOKIE,
  "content-type": "application/json",
  "x-requested-with": "agentstate-lite-ui",
};
const PREAUTHORIZED_VIEWS = {
  async isAuthorized() { return true; },
  async authorize() {},
};

interface ProbeResponse {
  status: number;
  body: { error?: { message?: unknown }; status?: unknown; launchId?: unknown; approvalToken?: unknown; url?: unknown; delivered?: unknown };
}

async function post(server: UiServerHandle, pathname: string, body: unknown): Promise<ProbeResponse> {
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: server.host,
        port: server.port,
        path: pathname,
        method: "POST",
        headers: { "content-length": String(Buffer.byteLength(text)), ...JSON_HEADERS },
      },
      (res) => {
        let responseText = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (responseText += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(responseText) as ProbeResponse["body"] });
          } catch (error) {
            reject(new Error(`response was not JSON: ${responseText} (${String(error)})`));
          }
        });
      },
    );
    req.once("error", reject);
    req.end(text);
  });
}

async function mintLaunch(server: UiServerHandle, registryId: string): Promise<{ url: string; launchId: string }> {
  const mint = await post(server, "/__page/mint", { registryId });
  assert.equal(mint.status, 200, String(mint.body.error?.message ?? ""));
  assert.equal(typeof mint.body.url, "string");
  assert.equal(typeof mint.body.launchId, "string");
  return { url: mint.body.url as string, launchId: mint.body.launchId as string };
}

async function fetchPage(server: UiServerHandle, url: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://${server.host}:${server.port}${url}`, {
    headers: { cookie: COOKIE, "x-requested-with": "superbee-ui" },
  });
  return { status: res.status, text: await res.text() };
}

test("access-only registry docs (dir mode): mint derives the capability from `access`, the nonce serves, and the bundle-propose action gate opens/closes on it", async () => {
  const bundle: Bundle = { root: "mem://access-field", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "conventions/task",
    frontmatter: {
      type: "Convention",
      title: "Task",
      governs: "Task",
      path: "tasks/",
      fields: { required: ["title", "status"], optional: [], values: { status: ["todo", "done"] } },
      timestamp: T,
    },
    body: "",
  });
  await writeDoc(bundle, {
    id: "tasks/alpha",
    frontmatter: { type: "Task", title: "Alpha", status: "todo", timestamp: T },
    body: "",
  });
  await writeDoc(bundle, {
    id: "views-registry/propose",
    frontmatter: { type: "View", title: "Propose", entry: "views/propose.html", access: "bundle-propose", timestamp: T },
    body: "",
  });
  await writeDoc(bundle, {
    id: "views-registry/read",
    frontmatter: { type: "View", title: "Read", entry: "views/read.html", access: "bundle-read", timestamp: T },
    body: "",
  });
  await writeBlob(bundle, "views/propose.html", new TextEncoder().encode(HTML), "text/html; charset=utf-8");
  await writeBlob(bundle, "views/read.html", new TextEncoder().encode(HTML), "text/html; charset=utf-8");

  const server = await bootUiServer({
    mode: "dir",
    listViews: async () => [],
    bundle,
    router: createBundleRouter(bundle),
    sessionSecret: SECRET,
    renderDocument,
    actor: "mike/test",
    viewAuthorization: PREAUTHORIZED_VIEWS,
    serveAsset: () => ({ status: 404, headers: { "content-type": "text/plain; charset=utf-8" }, body: new Uint8Array() }),
  });
  try {
    // Mint + serve: the launch derived from `access:` must survive serve-time revalidation.
    const propose = await mintLaunch(server, "views-registry/propose");
    const proposeServed = await fetchPage(server, propose.url);
    assert.equal(proposeServed.status, 200, "serve revalidation must resolve the SAME capability the mint derived");
    assert.equal(proposeServed.text, HTML);

    // The bundle-propose gate OPENS for access: bundle-propose (proves mint resolved `access`,
    // and prepare's launchIsCurrent revalidation resolves it identically).
    const target = await readDocVersioned(bundle, "tasks/alpha");
    const action = { kind: "document.set-field", docId: "tasks/alpha", field: "status", value: "done", expectedVersion: target.version };
    const prepared = await post(server, "/__ui/actions/prepare", { launchId: propose.launchId, action });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.body.status, "prepared", String(prepared.body.error?.message ?? prepared.body.status));
    const cancelled = await post(server, "/__ui/actions/cancel", { approvalToken: prepared.body.approvalToken as string });
    assert.equal(cancelled.body.status, "cancelled");

    // The gate CLOSES for access: bundle-read — capability distinction rides the new field.
    const read = await mintLaunch(server, "views-registry/read");
    assert.equal((await fetchPage(server, read.url)).status, 200);
    const refused = await post(server, "/__ui/actions/prepare", { launchId: read.launchId, action });
    assert.equal(refused.status, 200);
    assert.equal(refused.body.status, "revoked", "a non-propose access value must not open the action gate");
    assert.equal((await readDocVersioned(bundle, "tasks/alpha")).doc.frontmatter.status, "todo");
  } finally {
    await server.close();
  }
});

test("REJECTION PIN (dir mode): a legacy bridge-only registry doc resolves access NONE end to end — it mints and serves as a content view, but the action gate never opens", async () => {
  // tasks/remove-legacy-page-bridge-support: the legacy `bridge:` spelling is no longer read.
  // The doc still REGISTERS (registration never depended on the capability field), so the pin is
  // the DOWNGRADE: mint derives `none`, and a propose attempt is refused. Restoring the bridge
  // fallback in core's declaredAccessValue turns this red.
  const bundle: Bundle = { root: "mem://bridge-only-denial", backend: new MemoryBackend() };
  await writeDoc(bundle, {
    id: "tasks/alpha",
    frontmatter: { type: "Task", title: "Alpha", status: "todo", timestamp: T },
    body: "",
  });
  await writeDoc(bundle, {
    id: "views-registry/legacy-propose",
    frontmatter: { type: "View", title: "Legacy propose", entry: "views/legacy-propose.html", bridge: "bundle-propose", timestamp: T },
    body: "",
  });
  await writeBlob(bundle, "views/legacy-propose.html", new TextEncoder().encode(HTML), "text/html; charset=utf-8");

  const server = await bootUiServer({
    mode: "dir",
    listViews: async () => [],
    bundle,
    router: createBundleRouter(bundle),
    sessionSecret: SECRET,
    renderDocument,
    actor: "mike/test",
    viewAuthorization: PREAUTHORIZED_VIEWS,
    serveAsset: () => ({ status: 404, headers: { "content-type": "text/plain; charset=utf-8" }, body: new Uint8Array() }),
  });
  try {
    const launch = await mintLaunch(server, "views-registry/legacy-propose");
    const served = await fetchPage(server, launch.url);
    assert.equal(served.status, 200, "the doc still registers — only its capability is downgraded");
    assert.equal(served.text, HTML, "transport readiness does not rewrite the authored HTML");
    assert.doesNotMatch(served.text, new RegExp(launch.launchId));
    const firstDelivery = await post(server, "/__ui/views/delivered", { launchId: launch.launchId });
    assert.equal(firstDelivery.status, 200);
    assert.equal(firstDelivery.body.delivered, true);
    const repeatedDelivery = await post(server, "/__ui/views/delivered", { launchId: launch.launchId });
    assert.equal(repeatedDelivery.status, 200);
    assert.equal(repeatedDelivery.body.delivered, true, "the host receipt is idempotent");

    const target = await readDocVersioned(bundle, "tasks/alpha");
    const action = { kind: "document.set-field", docId: "tasks/alpha", field: "status", value: "done", expectedVersion: target.version };
    const refused = await post(server, "/__ui/actions/prepare", { launchId: launch.launchId, action });
    assert.equal(refused.status, 200);
    assert.equal(refused.body.status, "revoked", "bridge: bundle-propose must not open the action gate");
    assert.equal((await readDocVersioned(bundle, "tasks/alpha")).doc.frontmatter.status, "todo", "no write happened");
  } finally {
    await server.close();
  }
});
