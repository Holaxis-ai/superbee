import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { manual, town } from "./examples.mjs";
import { build, fingerprint } from "@superbee/publisher";
const compile = (site) => build(site, fingerprint(site));
test("two targets on one page, duplicate headings, self link and code", () => {
  const site = manual();
  site.pages[0].body =
    '[Start](../fruit/pear.md#a-gentle-lift "Pears")\n\n[Again](../fruit/pear.md#a-gentle-lift-2)\n\n`[sample](./absent.md)`';
  site.pages[1].body += "\n\n## A gentle lift\n\n[Top](#a-gentle-lift)";
  const out = compile(site);
  const page = out.get("pages/guide/start/index.html");
  assert.ok(
    page.includes('href="/manual/pages/fruit/pear/#a-gentle-lift"') &&
      page.includes('href="/manual/pages/fruit/pear/#a-gentle-lift-2"'),
  );
  assert.match(out.get("text/guide/start.md"), /pear.md#a-gentle-lift "Pears"/);
  assert.match(page, /<code>\[sample\]\(\.\/absent.md\)<\/code>/);
  const dest = out.get("pages/fruit/pear/index.html");
  assert.ok(
    dest.includes('id="a-gentle-lift-2"') &&
      dest.includes('href="/manual/pages/fruit/pear/#a-gentle-lift"'),
  );
  site.pages[1].body = "## Renamed";
  assert.throws(() => compile(site), /Missing section/);
});
test("composed page has no private fields, dish route or secret data", () => {
  const site = town(),
    before = compile(site);
  assert.equal(before.size, 5);
  site.pages[0].draft = "INTERNAL";
  assert.deepEqual(before, compile(site));
  assert.doesNotMatch(
    [...before].flat().join(" "),
    /INTERNAL|PRIVATE-COST|DRAFT|d1\.|d2\./,
  );
  assert.match(before.get("pages/market/index.html"), /Pear tart/);
});
test("review includes routes, order, group, listing and figures. Only referenced bytes enter output", () => {
  const site = manual(),
    bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const svg = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  site.pages[0].figures = [{ title: "Fruit", description: "Two pears", svg }];
  const token = fingerprint(site);
  const assets = new Map([
    [svg, bytes],
    ["unused", Buffer.from("UNUSED")],
  ]);
  const before = build(site, token, assets);
  assert.match(
    before.get("pages/guide/start/index.html"),
    /data:image\/svg\+xml;base64,/,
  );
  assert.doesNotMatch([...before].flat().join(" "), /<svg|UNUSED/);
  assert.throws(() => build(site, token), /Missing figure/);
  for (const change of [
    (s) => (s.htmlDir = "other"),
    (s) => s.pages.reverse(),
    (s) => (s.pages[0].group = "Added"),
    (s) => (s.pages[0].listed = false),
    (s) => (s.pages[0].figures[0].title = "Other"),
  ]) {
    const copy = structuredClone(site);
    change(copy);
    assert.throws(() => build(copy, token, assets), /changed since review/);
  }
  bytes[0] = 0;
  assert.throws(() => build(site, token, assets), /Changed figure/);
});
test("invalid routes, unsupported markup and hidden sources fail before an output is returned", () => {
  const clash = manual();
  clash.pages.push({ ...clash.pages[1], id: clash.pages[1].id + "/index.html" });
  assert.throws(() => compile(clash), /Invalid or duplicate id/);
  for (const body of [
    "[secret](../draft.md)",
    "[broken](#bad%00)",
    "<script>x</script>",
    "![text](photo.png)",
    "[x][a]\n\n[a]: ../fruit/pear.md",
  ]) {
    const site = manual();
    site.pages[0].body = body;
    assert.throws(() => compile(site));
  }
  assert.throws(() => compile({ ...town(), htmlDir: "../private" }));
});
test("only the parser's exact source ranges change, including repeated and bracketed links", () => {
  const site = manual();
  site.pages[0].body =
    '☀️ [A](<../fruit/pear.md#a-gentle-lift> "label") [B](../fruit/pear.md#a-gentle-lift)\n\n```\n[C](../fruit/pear.md)\n```';
  assert.equal(
    compile(site).get("text/guide/start.md"),
    '☀️ [A](</manual/text/fruit/pear.md#a-gentle-lift> "label") [B](/manual/text/fruit/pear.md#a-gentle-lift)\n\n```\n[C](../fruit/pear.md)\n```',
  );
});
