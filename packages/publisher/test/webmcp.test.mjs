import test from "node:test";
import assert from "node:assert/strict";
import { registerForwardedTools, registerLocalTools, resolveWebMcpHost } from "@superbee/publisher/webmcp";

const descriptor = {
  name: "read_document", description: "Read a page",
  inputSchema: { type: "object" }, annotations: { readOnlyHint: true, privateInputHint: true },
};

test("forwarding waits for a call, sends private input in a same-origin POST and stops on disposal", async t => {
  let tool;
  const sent = [];
  const options = {
    host: resolveWebMcpHost({ toolManager: { registerTool(value) { tool = value; } } }),
    owner: "reader", tools: [descriptor], endpoint: "/guide/mcp",
    async fetch(url, init) {
      sent.push({ url, init });
      return Response.json({ result: { structuredContent: { ok: true, data: "page" } } });
    },
  };
  for (const endpoint of ["//example.org", "/mcp?x", "https://example.org"]) {
    assert.throws(() => registerForwardedTools({ ...options, endpoint }), TypeError);
  }
  const handle = registerForwardedTools(options);
  t.after(() => handle.dispose());
  await handle.settled;
  assert.equal(tool.naturalLanguageProperties.annotations.privateInputHint, true);
  assert.equal(sent.length, 0);
  assert.deepEqual(await tool.execute({ id: "welcome" }), { ok: true, data: "page" });
  const [{ url, init }] = sent;
  assert.equal(url, options.endpoint);
  assert.equal(init.method, "POST");
  assert.equal(init.mode, "same-origin");
  assert.equal(init.redirect, "error");
  assert.deepEqual(JSON.parse(init.body).params, { name: descriptor.name, arguments: { id: "welcome" } });
  handle.dispose();
  assert.equal((await tool.execute({})).error.code, "cancelled");
  assert.equal(sent.length, 1);
});

test("disposal fences an outstanding local read even when the handler ignores cancellation", async t => {
  let read;
  const options = {
    host: { registerTool(tool) { read = tool.execute; } },
    owner: "reader", identity: "first",
    tools: [{ ...descriptor, implementationId: "read", execute: () => new Promise(() => {}) }],
  };
  const handle = registerLocalTools(options);
  t.after(() => handle.dispose());
  await handle.settled;
  const pending = read({});
  await Promise.resolve();
  assert.throws(() => registerLocalTools({ ...options, identity: "second" }), /registered/);
  handle.dispose();
  assert.equal((await pending).error.code, "cancelled");
  const replacement = registerLocalTools({ ...options, identity: "second" });
  await replacement.settled;
  replacement.dispose();
});
