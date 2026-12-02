import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend, type Bundle } from "@superbee/core";
import { createBundleRouter } from "../src/bundle-router.js";
import { bootUiServer } from "../src/server.js";

async function launcherViews(listViews?: () => Promise<readonly unknown[]>): Promise<{ status: number; body: unknown }> {
  const bundle: Bundle = { root: "mem://ui-view-catalog", backend: new MemoryBackend() };
  const secret = "view-catalog-secret";
  const server = await bootUiServer({
    mode: "dir",
    bundle,
    router: createBundleRouter(bundle),
    sessionSecret: secret,
    renderDocument: ({ body }) => ({ html: body, bounded: false }),
    serveAsset: () => ({
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: new Uint8Array(),
    }),
    ...(listViews ? { listViews } : {}),
  });
  try {
    const response = await fetch(`http://${server.host}:${server.port}/__ui/views`, {
      headers: { cookie: `aslite_ui_session=${secret}` },
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await server.close();
  }
}

test("the web launcher endpoint answers the consumer's View rows as given", async () => {
  const rows = [{ registryId: "views-registry/board", version: `sha256:${"0".repeat(64)}`, title: "Board", access: "bundle-propose" }];
  assert.deepEqual(await launcherViews(async () => rows), { status: 200, body: { views: rows } });
});

test("without a consumer's View list the launcher lists none, and a failed list is a runtime error", async () => {
  assert.deepEqual(await launcherViews(), { status: 200, body: { views: [] } });
  const failed = await launcherViews(async () => {
    throw new Error("store unavailable");
  });
  assert.equal(failed.status, 502);
});
