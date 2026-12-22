import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { build, fingerprint } from "@superbee/publisher";
import { createOriginProbe, ResponseLimitError, verifySite } from "@superbee/publisher/verify";
import { manual } from "./examples.mjs";

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

test("the final build supplies all expectations including home, nested routes and optional assets", async (t) => {
  const site = { ...manual(), home: "guide/start", audience: "public", capabilities: ["webmcp"] };
  const files = build(site, fingerprint(site));
  const paths = [];
  const origin = await serve(t, ({ url, method }, res) => {
    if (method === "HEAD") return res.writeHead(200, { "content-type": "text/html" }).end();
    paths.push(url);
    const path = url.slice(site.base.length) + (url.endsWith("/") ? "index.html" : "");
    const value = files.get(path);
    if (value === undefined) return res.writeHead(404).end();
    res.end(value);
  });
  const receipt = await verifySite(origin, files, { base: site.base });
  assert.equal(receipt.ok, true);
  assert.equal(paths.length, files.size);
  assert.ok(paths.includes("/manual/") && paths.includes("/manual/pages/guide/start/"));
  assert.ok(paths.includes("/manual/_agents/NOTICE.txt"));
  assert.ok(paths.includes("/manual/text/fruit/pear.md"));
  assert.ok(receipt.results.every((r) => r.expected.digest === r.observed.digest));
  const head = await createOriginProbe(origin).head("/manual/");
  assert.equal(head.contentType, "text/html");
  const changed = build(site, fingerprint(site), new Map(), ({ contentHtml }) => ({ mainHtml: contentHtml }));
  const mismatch = await verifySite(origin, changed, { base: site.base });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.results.some((r) => r.route === "/manual/" && r.outcome !== "match"));
});

test("reports status, byte and limit evidence without following redirects or returning bodies", async (t) => {
  const seen = [];
  const origin = await serve(t, ({ url }, res) => {
    seen.push(url);
    if (url === "/") return res.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync("é"));
    if (url === "/moved") return res.writeHead(302, { Location: "/other" }).end();
    if (url === "/missing") return res.writeHead(404).end();
    if (url === "/same") return res.end("wrong");
    if (url === "/extra") return res.end("extra");
    res.write("too");
    res.end("much");
  });
  const output = new Map([
    ["index.html", "é"], ["moved", ""], ["missing", ""], ["same", "right"], ["extra", ""], ["stream", "too"],
  ]);
  const pending = verifySite(origin, output);
  output.clear();
  const report = await pending;
  assert.equal(report.ok, false);
  assert.deepEqual(report.results.map(({ status, outcome }) => [status, outcome]), [
    [200, "match"], [302, "status"], [404, "status"], [200, "bytes"], [200, "limit"], [200, "limit"],
  ]);
  assert.equal(report.results[0].expected.size, 2);
  assert.deepEqual(report.results[4].limit, { kind: "advertised", bytes: "5" });
  assert.deepEqual(report.results[5].limit, { kind: "observed" });
  assert.ok(!seen.includes("/other"));
  assert.doesNotMatch(JSON.stringify(report), /wrong|right/);
});

test("origin and every output path must be safe before a request can start", async (t) => {
  let count = 0;
  const root = await serve(t, (_, res) => {
    count++;
    res.end();
  });
  for (const origin of ["http://example.org", "https://name@example.org", root + "/sub/", root + "?url"]) {
    assert.throws(() => createOriginProbe(origin), TypeError);
  }
  const probe = createOriginProbe(root);
  for (const path of ["//outside", "/\\outside", "/%2foutside", "/one/../two", "/a#hidden", "/a?b", "/%2e%2e/x"]) {
    await assert.rejects(probe.head(path), TypeError);
    await assert.rejects(probe.get(path, 8), TypeError);
  }
  for (const path of ["../two", "a//b", "a%2fb", "/absolute", "a?b", "a#b"]) {
    await assert.rejects(verifySite(root, new Map([["index.html", ""], [path, ""]])), TypeError);
  }
  await assert.rejects(verifySite(root, new Map()), /Missing site index/);
  await assert.rejects(verifySite(root, new Map([["index.html", ""]]), { base: "/../" }), TypeError);
  await assert.rejects(probe.get("/", -1), TypeError);
  for (const concurrency of [0, 1.1, 9, Infinity, "4"]) {
    await assert.rejects(verifySite(root, new Map([["index.html", ""]]), { concurrency }), TypeError);
  }
  assert.equal(count, 0);
});

test("a low advertised length never relaxes the stream cap, even for negotiated reads", async () => {
  let cancelled = false;
  const probe = createOriginProbe("https://example.org", {
    fetchImpl: async (_, init) => {
      assert.equal(init.headers.Accept, "text/markdown");
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "manual");
      return new Response(new ReadableStream({
        pull(control) { control.enqueue(Uint8Array.of(1, 2)); },
        cancel() { cancelled = true; },
      }), { headers: { "Content-Length": "1" } });
    },
  });
  await assert.rejects(probe.get("/page/", 3, "text/markdown"), (error) =>
    error instanceof ResponseLimitError && error.evidence.kind === "observed" && error.response.status === 200);
  assert.ok(cancelled);
});

test("another route's bytes cannot satisfy the requested route, and timeouts never pass", async (t) => {
  const origin = await serve(t, (req, res) => {
    if (req.url === "/elsewhere") return res.end("expected");
    res.writeHead(200).flushHeaders();
  });
  const probe = createOriginProbe(origin, { fetchImpl: () => fetch(origin + "/elsewhere") });
  await assert.rejects(probe.get("/", 8), /requested route/);
  const report = await verifySite(origin, new Map([["index.html", "expected"]]), { timeoutMs: 80 });
  assert.equal(report.ok, false);
  assert.equal(report.results[0].outcome, "unreachable");
});

test("the approved byte plan includes immutable copies of View entries and bundled scripts", async (t) => {
  const reviewed = Buffer.from([0xff, 0, 0xfe]);
  const origin = await serve(t, ({ url }, res) => res.end(url === "/" ? "site" : reviewed));
  const script = Buffer.from(reviewed);
  const files = new Map([["index.html", "site"], ["_view/app.js", script]]);
  const pending = verifySite(origin, files);
  script.fill(0);
  assert.equal((await pending).ok, true);
  const changed = await verifySite(origin, files);
  assert.equal(changed.results[1].outcome, "bytes");
});

test("verification overlaps requests within its limit and reports each route in plan order", async (t) => {
  const files = new Map([["index.html", "home"], ["second", "two"], ["third", "three"], ["fourth", "four"]]);
  let active = 0;
  let peak = 0;
  const pair = [];
  const origin = await serve(t, ({ url }, res) => {
    peak = Math.max(++active, peak);
    pair.push(() => {
      active--;
      res.end(url === "/" ? "home" : url === "/second" ? "bad" : files.get(url.slice(1)));
    });
    if (pair.length === 2) {
      const [first, second] = pair.splice(0);
      setTimeout(() => { second(); first(); }, 25);
    }
  });
  const report = await verifySite(origin, files, { concurrency: 2, timeoutMs: 2000 });
  assert.equal(peak, 2);
  assert.deepEqual(report.results.map(({ route, outcome }) => [route, outcome]), [
    ["/", "match"], ["/second", "bytes"], ["/third", "match"], ["/fourth", "match"],
  ]);
});
