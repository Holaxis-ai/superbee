import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { cp, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { capturePublicationSnapshot, PUBLICATION_SNAPSHOT_V1 } from "@superbee/publication";
import { build, fingerprint, prepareSite } from "@superbee/publisher";
import { previewSite, writeSite } from "@superbee/publisher/node";
import { JSDOM } from "jsdom";
import { installSearch } from "../browser/reader-search.mjs";
import { open } from "../browser/engine.mjs";
import { manual } from "./examples.mjs";
const local = (site) => build(site, fingerprint(site));
test("one route map serves native links and machine-readable files under a subpath", () => {
  const files = local(manual());
  assert.match(files.get("pages/guide/start/index.html"), /href="\/manual\/pages\/fruit\/pear\/"/);
  assert.match(files.get("text/guide/start.md"), /\(\/manual\/text\/fruit\/pear.md "Pears"\)/);
  for (const { url, md } of JSON.parse(files.get("search.json"))) {
    assert.ok(files.has(url.slice(8) + "index.html") && files.has(md.slice(8)));
    assert.ok(files.get("index.html").includes(url) && files.get("llms.txt").includes(md));
  }
});
test("one home directory serves nested pages without changing their other routes", () => {
  const site = { ...manual(), pageNavigation: true, audience: "public", capabilities: ["search", "webmcp"] };
  site.pages[0].title = "A <winter> guide";
  site.pages[1].group = "Fruit & trees";
  site.pages.push({ id: "appendix", title: "Appendix", listed: false, body: "Other notes" });
  assert.throws(() => fingerprint({ ...site, contents: true }), /Invalid contents/);
  assert.deepEqual(local({ ...site, contents: "menu" }), local(site));
  for (const home of [undefined, "guide/start"]) {
    const original = { ...site, home };
    const shared = { ...original, contents: "home" };
    const layout = home ? ({ contentHtml }) => ({ mainHtml: contentHtml }) : undefined;
    const reviewed = fingerprint(original);
    assert.throws(() => build(shared, reviewed), /changed since review/);
    const files = build(shared, fingerprint(shared), undefined, layout);
    const before = build(original, reviewed, undefined, layout);
    assert.deepEqual([...files.keys()], [...before.keys()]);
    const root = files.get("index.html");
    if (home) assert.equal(root, files.get("pages/guide/start/index.html"));
    const document = new JSDOM(root).window.document;
    const directory = document.getElementById("contents/");
    assert.deepEqual([...directory.querySelectorAll("a")].map(a => a.textContent), ["A <winter> guide", "Picking pears"]);
    assert.equal(directory.querySelector("strong").textContent, "Fruit & trees");
    assert.equal(directory.querySelector("[aria-current]")?.textContent, home && site.pages[0].title);
    for (const [path, body] of files) {
      if (!path.endsWith(".html")) assert.equal(body, before.get(path));
      else if (body !== root) {
        const doc = new JSDOM(body).window.document;
        const contents = doc.querySelector('nav a[href="/manual/#contents/"]');
        assert.equal(contents.textContent, "Contents");
        assert.equal(doc.querySelectorAll("nav a").length, 2);
        const old = new JSDOM(before.get(path)).window.document;
        assert.equal(doc.querySelector("footer").innerHTML, old.querySelector("footer").innerHTML);
        assert.equal(doc.querySelector("main").innerHTML, old.querySelector("main").innerHTML);
      }
    }
  }
});
test("approved digest binds content and order. Failed builds leave prior output unchanged", () => {
  const site = manual(),
    digest = fingerprint(site),
    files = build(site, digest);
  for (const edit of [
    (s) => s.pages.reverse(),
    (s) => (s.pages[0].body += "New"),
    (s) => (s.title = "Other"),
    (s) => (s.pages[1].title = "Other"),
  ]) {
    const next = manual();
    edit(next);
    assert.throws(() => build(next, digest), /changed/);
  }
  assert.deepEqual(files, local(manual()));
  assert.ok(!local({ ...site, pages: site.pages.slice(1) }).has("pages/guide/start/index.html"));
});
test("a reviewed directory contains exactly the preview and cannot be reused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "published-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = manual();
  const expected = local(site);
  const preview = await previewSite(site, join(root, "preview"));
  const out = join(root, "dist");
  const changed = { ...site, title: "Changed" };
  await assert.rejects(writeSite(changed, out, preview.digest), /changed since review/);
  const result = await writeSite(site, out, preview.digest);
  assert.deepEqual(result, { directory: out, digest: fingerprint(site), fileCount: expected.size });
  await assert.rejects(writeSite(changed, out, fingerprint(changed)), /Move the previous/);
  for (const dir of [preview.directory, out]) {
    for (const [name, body] of expected) assert.equal(await readFile(join(dir, name), "utf8"), body);
  }
});

test("unselected bodies, source metadata and raw snapshots never reach files", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "public-input-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index.md"), "---\nokf_version: '0.3'\n---\n");
  const capture = async (privateField, privateBody) => {
    await writeFile(
      join(root, "welcome.md"),
      "---\ntype: Note\ntitle: Welcome\nprivate: " + privateField + "\n---\nFirst steps.\n",
    );
    await writeFile(join(root, "extra.md"), "---\ntype: Note\ntitle: Unselected\n---\n" + privateBody);
    const snapshot = await capturePublicationSnapshot({
      schema: PUBLICATION_SNAPSHOT_V1,
      source: { kind: "filesystem", root },
    });
    try {
      const { id, body, frontmatter } = snapshot.manifest.documents.find((d) => d.id === "welcome");
      return {
        title: "Manual",
        edition: snapshot.manifest.source.okfEdition,
        pages: [{ id, body, title: frontmatter.title }],
      };
    } finally {
      await snapshot.close();
    }
  };
  const first = await capture("SECRET", "NOTE");
  const digest = fingerprint(first);
  const files = build(first, digest);
  assert.doesNotMatch([...files].flat().join(" "), /SECRET|NOTE|Unselected|private:/);
  for (const fields of [
    ["CHANGE", "NOTE"],
    ["SECRET", "OTHER"],
  ])
    assert.deepEqual(build(await capture(...fields), digest), files);
});
test("reject unsupported links, raw HTML, assets, embeds, route collisions and unsafe paths", () => {
  const site = manual();
  for (const body of [
    '[x](private.md "label")',
    "[x][a]\n\n[a]: private.md",
    "[a](../fruit/pear.md#one) [b](../fruit/pear.md#two)",
    "![x](image.png)",
    "[x](/assets/x.png)",
    "![[embed]]",
    "<script>alert(1)</script>",
    "[x](javascript:alert)",
    "a".repeat(262145),
  ])
    assert.throws(
      () => local({ ...site, pages: [{ ...site.pages[0], body }, site.pages[1]] }),
      undefined,
      body.slice(0, 60),
    );
  assert.doesNotThrow(() => local({ ...site, pages: [{ ...site.pages[0], body: "`[code](private.md)`" }] }));
  for (const id of ["../a", "A", "a%2fb", "a//b", "/tmp/z", "fruit/pear"])
    assert.throws(() => local({ ...site, pages: [{ ...site.pages[0], id }, site.pages[1]] }));
  for (const base of ["//bad/", "/../", "../", "file:", "/bad//"])
    assert.throws(() => local({ ...site, base }));
});

function orchard() {
  const site = manual();
  site.pages.push({
    id: "skills/plan-a-visit",
    title: "Plan a visit",
    skill: { type: "Skill", name: "plan-a-visit", description: "Plan a visit.", private: "SITE-CANARY" },
    body: 'Check [hours](../fruit/pear.md#a-gentle-lift "Sunday") and [guide](../guide/start.md).',
  });
  return {
    ...site,
    audience: "public",
    origin: "https://orchard.example",
    capabilities: ["webmcp"],
    skills: ["skills/plan-a-visit"],
  };
}

test("Skill discovery binds exactly the selected instructions, destinations and visible page", async () => {
  const { createHash } = await import("node:crypto");
  const site = orchard(),
    files = local(site);
  const root = ".well-known/agent-skills/";
  const { skills } = JSON.parse(files.get(root + "index.json"));
  assert.equal(skills.length, 1);
  const [entry] = skills;
  const skill = files.get(root + entry.url);
  assert.equal(entry.digest, "sha256:" + createHash("sha256").update(skill).digest("hex"));
  assert.ok(skill.includes('https://orchard.example/manual/pages/fruit/pear/#a-gentle-lift "Sunday"'));
  assert.ok(skill.includes("https://orchard.example/manual/text/guide/start.md"));
  const html = files.get("pages/skills/plan-a-visit/index.html");
  assert.ok(html.includes("/manual/" + root + entry.url) && html.includes('type="text/markdown"'));
  assert.ok([...files.values()].every((value) => !value.includes("SITE-CANARY")));
  assert.ok(!local({ ...site, skills: [] }).has(root + "index.json"));
  for (const change of [
    (s) => (s.pages.at(-1).skill.description = "Other"),
    (s) => (s.origin = "https://other.example"),
    (s) => (s.skills = []),
    (s) => (s.capabilities = []),
  ]) {
    const changed = orchard();
    change(changed);
    assert.throws(() => build(changed, fingerprint(site)), /changed/);
  }
});

test("public capabilities require an explicit audience, valid Skills and reachable tool pages", () => {
  for (const change of [
    (s) => (s.audience = "restricted"),
    (s) => delete s.audience,
    (s) => (s.capabilities = ["ask-superbee"]),
    (s) => (s.capabilities = ["webmcp", "webmcp"]),
    (s) => (s.capabilities = ["search", "search"]),
    (s) => (s.capabilities = ["search", "ask"]),
    (s) => (s.origin = "https://user:pass@host.example"),
    (s) => (s.origin = "http://host.example"),
    (s) => (s.origin = "https://a).org"),
    (s) => (s.skills = ["skills/missing"]),
    (s) => s.skills.push(s.skills[0]),
    (s) => delete s.pages.at(-1).skill,
    (s) => (s.pages.at(-1).skill.type = "Page"),
    (s) => (s.pages.at(-1).body = "[Secret](../draft.md)"),
    (s) => s.pages.push({ id: "nested/index", title: "Reserved", body: "secret" }),
    (s) => s.pages.push({ id: "a".repeat(513), title: "Too long", body: "text" }),
    (s) => s.pages.push({ id: "too-long", title: "Many terms", body: "x ".repeat(65537) }),
  ]) {
    const site = orchard();
    change(site);
    assert.throws(() => local(site), String(change));
  }
});

test("every search result resolves through the same reviewed Markdown, including unlisted pages", async () => {
  const site = orchard();
  site.pages[1].listed = false;
  const { files, readPage } = prepareSite(site, fingerprint(site));
  const notice = files.get("_agents/NOTICE.txt");
  assert.match(notice, /Apache License/);
  assert.match(notice, /zod\s+MIT License/);
  const rows = JSON.parse([...files].find(([key]) => key.startsWith("_agents/") && key.endsWith(".json"))[1]);
  const { run } = open(rows, "publication");
  const signal = new AbortController().signal;
  for (const page of site.pages) {
    const { data } = await run("documents.search.v1", { query: page.title }, signal);
    const hit = data.hits.find((h) => h.id === page.id);
    assert.ok(hit);
    const result = await run("documents.read.v1", { documentId: hit.id }, signal);
    const { doc, version } = readPage(hit.id);
    assert.deepEqual(doc, result.data.document);
    assert.equal(version, hit.version);
    assert.equal(result.data.version, hit.version);
    assert.equal(result.data.document.body, files.get("text/" + hit.id + ".md"));
    assert.equal(result.data.document.frontmatter.url, site.base + "pages/" + hit.id + "/");
  }
  assert.throws(() => readPage("draft"), /Excluded/);
  const withheld = await run("documents.read.v1", { documentId: "draft" }, signal);
  assert.equal(withheld.error.code, "document_not_found");
  assert.equal((await run("documents.search.v1", { query: "SITE-CANARY" }, signal)).data.total, 0);
});

test("reader search uses the same ranked public pages with or without WebMCP", async () => {
  const site = orchard();
  site.pages[1].listed = false;
  site.pages[1].title = "Pear <strong>notes</strong>";
  site.htmlDir = "visit";
  const reviewed = fingerprint(site);
  const stock = local(site);
  assert.doesNotMatch(stock.get("index.html"), /role="search"/);
  for (const capabilities of [["search"], ["webmcp", "search"]]) {
    site.capabilities = capabilities;
    assert.throws(() => build(site, reviewed), /changed since review/);
    const files = local(site);
    const data = [...files.keys()].filter((key) => key.startsWith("_agents/") && key.endsWith(".json"));
    assert.equal(data.length, 1);
    assert.equal(files.get(data[0]), stock.get(data[0]));
    const rows = JSON.parse(files.get(data[0]));
    const engine = open(rows, "publication");
    const { document } = new JSDOM(files.get("index.html")).window;
    const form = document.querySelector('form[role="search"]');
    assert.ok(form.hidden);
    let loaded = false;
    installSearch(form, () => {
      loaded = true;
      return engine;
    });
    assert.ok(!form.hidden && !loaded);
    const submit = async (query) => {
      form.querySelector("input").value = query;
      form.requestSubmit();
      await new Promise(setImmediate);
    };
    await submit("pear");
    const { data: answer } = await engine.run("documents.search.v1", { query: "pear" }, new AbortController().signal);
    assert.deepEqual(
      [...form.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent]),
      answer.hits.map(({ id, title }) => [`/manual/visit/${id}/`, title]),
    );
    assert.ok(form.textContent.includes(site.pages[1].title) && !form.querySelector("strong"));
    await submit("notes");
    assert.equal(form.querySelector("li").textContent, site.pages[1].title);
    await submit("SITE-CANARY");
    assert.ok(!form.querySelector("a"));
    assert.match(form.textContent, /No matching pages/);
    await submit("pear goji");
    assert.match(form.textContent, /Partial matches/);
  }
});

test("reader excerpts keep literal text and matches in published link destinations", async () => {
  const site = { ...manual(), audience: "public", capabilities: ["search"] };
  site.pages[0].body = [
    "Pick when firm.",
    "## Buying fruit",
    'See [price list](../fruit/pear.md "Market"). Pay $3.50 + $2 at stall # 4. C# and x_y [sic].',
    "Use `<b>` for bold. Try `write [ref](target.md)`.",
    "```sh\n# Keep this comment\necho '[debug](abc.md)'\n```",
  ].join("\n\n");
  site.pages[1].body = "    # Indented example\n    echo '[key](value)'";
  const files = local(site);
  const rows = JSON.parse([...files].find(([key]) => key.startsWith("_agents/") && key.endsWith(".json"))[1]);
  const { document } = new JSDOM(files.get("index.html")).window;
  const form = document.querySelector("form");
  const engine = open(rows, "publication");
  installSearch(form, () => engine);
  const result = async (query) => {
    form.querySelector("input").value = query;
    form.requestSubmit();
    await new Promise(setImmediate);
    return form.querySelector("li").textContent;
  };
  for (const query of ["firm", "price"]) {
    assert.equal(
      await result(query),
      "First harvest — Pick when firm. Buying fruit See price list. Pay $3.50 + $2 at stall # 4. C# and x_y [sic]. " +
        "Use `<b>` for bold. Try `write [ref](target.md)`. ```sh # Keep this comment echo '[debug](abc.md)' ```",
    );
    assert.equal(form.querySelectorAll("a").length, 1);
    assert.ok(!form.querySelector("b"));
  }
  assert.match(await result("firm pear"), /pear\.md/);
  assert.equal(await result("indented"), "Picking pears — # Indented example echo '[key](value)'");
});

test("clearing an in-flight search suppresses stale results and failures leave navigation usable", async () => {
  const site = { ...manual(), audience: "public", capabilities: ["search"] };
  const { document } = new JSDOM(local(site).get("index.html")).window;
  const form = document.querySelector("form");
  const pending = Promise.withResolvers();
  installSearch(form, () => pending.promise);
  const input = form.querySelector("input");
  input.value = "pear";
  form.requestSubmit();
  input.value = "";
  input.dispatchEvent(new document.defaultView.InputEvent("input", { bubbles: true }));
  pending.reject(Error("Asset unavailable"));
  await new Promise(setImmediate);
  assert.equal(form.querySelector('[role="status"]').textContent, "");
  input.value = "pear";
  form.requestSubmit();
  await new Promise(setImmediate);
  assert.match(form.textContent, /Search is unavailable.*reload the page/i);
  assert.ok(document.querySelector('main a[href="/manual/pages/fruit/pear/"]'));
});

test("the browser receives one registration with the discovery metadata its API requires", async () => {
  const { registrationHost } = await import("../browser/host.mjs");
  const metadata = { title: "Read", description: "Get the page", inputSchema: { type: "object" } };
  const outputSchema = { type: "object" };
  const descriptors = [{ name: "read_document", implementationId: "documents.read.v1", outputSchema }];
  for (const draft of [false, true]) {
    const offered = [];
    const host = {
      registerTool(tool, opts) {
        offered.push({ tool, opts });
      },
      waitForToolsUntil(p) {
        this.ready = p;
      },
    };
    const page = {
      document: {
        modelContext: draft
          ? {
              registerTool() {
                assert.fail("registered twice");
              },
            }
          : host,
      },
      navigator: {},
    };
    if (draft) page.toolManager = host;
    const adapter = registrationHost(page, descriptors);
    const options = { signal: new AbortController().signal };
    const execute = async () => ({ ok: false, error: { code: "cancelled" } });
    await adapter.registerTool({ ...metadata, name: "read_document", execute }, options);
    adapter.wait(Promise.resolve());
    assert.ok(host.ready);
    if (draft) {
      host.waitForToolsUntil = () => { throw new Error("Readiness window closed"); };
      adapter.wait(Promise.resolve());
    }
    const [{ tool, opts }] = offered;
    assert.equal(opts.signal, options.signal);
    const fields = draft ? tool.naturalLanguageProperties : tool;
    assert.deepEqual(fields.inputSchema, metadata.inputSchema);
    assert.deepEqual(fields.outputSchema, outputSchema);
    assert.equal(fields.description, metadata.description);
    assert.equal((await tool.execute({})).operationId, "documents.read.v1");
  }
});

test("public site starter publishes only the reviewed selection into a fresh directory", async (t) => {
  const fixture = fileURLToPath(new URL("../../../examples/public-site/", import.meta.url));
  const cwd = await mkdtemp(join(tmpdir(), "public-site-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const name of ["bundle", "site.json", "reviewed.sha256"]) {
    await cp(join(fixture, name), join(cwd, name), { recursive: true });
  }
  const run = (...args) => promisify(execFile)(process.execPath, [join(fixture, "build.mjs"), ...args], { cwd });
  const output = async () => {
    const dir = join(cwd, "dist");
    const files = await readdir(dir, { recursive: true, withFileTypes: true });
    return Promise.all(files.filter(f => f.isFile()).map(f => readFile(join(f.parentPath, f.name), "utf8")));
  };

  await run();
  const published = (await output()).join("\n");
  assert.doesNotMatch(published, /INTERNAL-DRAFT-42|STAFF-ONLY-42|Unannounced orchard plans/);
  assert.match(published, /href="\/pages\/guide\/pears\/#a-gentle-lift"/);
  assert.match(published, /https:\/\/orchard\.example\/text\/guide\/visit.md/);
  assert.match(published, /"id":"guide\/visit"/);

  const configPath = join(cwd, "site.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.contents = "home";
  config.searchSource = "indexed";
  config.pages = config.pages.filter(page => page.id !== "skills/harvest");
  delete config.skills;
  delete config.origin;
  await writeFile(configPath, JSON.stringify(config));
  await assert.rejects(run(), /Publication changed since review/);
  const { stdout } = await run("--review");
  const [digest] = stdout.match(/sha256:[a-f0-9]{64}/);
  await writeFile(join(cwd, "reviewed.sha256"), digest);
  await assert.rejects(run(), /Move the previous dist folder/);
  await rename(join(cwd, "dist"), join(cwd, "previous"));
  await run();
  const smaller = (await output()).join("\n");
  assert.match(smaller, /Picking pears/);
  assert.match(await readFile(join(cwd, "dist/pages/guide/pears/index.html"), "utf8"), /href="\/#contents\/"/);
  assert.doesNotMatch(smaller, /Harvest checklist|skills\/harvest|plan an orchard visit/i);

  delete config.searchSource;
  await writeFile(configPath, JSON.stringify(config));
  await assert.rejects(run(), /Publication changed since review/);
});

test("a layout can present a grouped home without taking over routing or agent files", async (t) => {
  const site = manual();
  site.home = "guide/start";
  site.audience = "public";
  site.capabilities = ["webmcp"];
  site.pages[0].group = "First <steps>";
  site.pages[1].title = "Pears & apples";
  site.pages.unshift({ id: "extra", title: "Appendix", body: "Review", listed: false });
  const stock = local(site);
  const root = await mkdtemp(join(tmpdir(), "layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = ({ page, isHome, navigation, contentHtml }) => {
    assert.deepEqual(
      navigation.map((link) => link.id),
      ["guide/start", "fruit/pear"],
    );
    const next = navigation[1];
    const card = isHome ? `<a href="${next.url}">${next.titleHtml}</a>` : "";
    return { css: "main{color:navy}", mainHtml: page.groupHtml + contentHtml + card };
  };
  const preview = await previewSite(site, join(root, "preview"), undefined, layout);
  const built = await writeSite(site, join(root, "dist"), preview.digest, undefined, layout);
  const files = build(site, preview.digest, undefined, layout);
  assert.deepEqual([...files.keys()], [...stock.keys()]);
  for (const [path, text] of files) {
    if (!path.endsWith(".html")) assert.equal(text, stock.get(path));
    for (const { directory } of [preview, built])
      assert.equal(await readFile(join(directory, path), "utf8"), text);
  }
  const home = files.get("index.html");
  assert.equal(home, files.get("pages/guide/start/index.html"));
  assert.ok(home.includes("<main>First &lt;steps&gt;<h1>First harvest</h1>"));
  assert.ok(home.includes('<a href="/manual/pages/fruit/pear/">Pears &amp; apples</a></main>'));
  assert.match(home, /<article>.*href="\/manual\/pages\/fruit\/pear\//s);
  assert.ok(home.includes("<style>main{color:navy}</style>") && home.includes('<script type="module"'));
});

test("only validated links reach layouts, including the automatic contents page", () => {
  const site = manual();
  const seen = [];
  function layout({ page, isHome, contentHtml }) {
    seen.push([page?.id, isHome]);
    return { mainHtml: contentHtml };
  }
  site.pages[0].body = "[Pears](../fruit/pear.md#wrong)";
  const render = () => build(site, fingerprint(site), undefined, layout);
  assert.throws(render, /Missing section/);
  assert.deepEqual(seen, []);
  site.pages[0].body = "[Pears](../fruit/pear.md#a-gentle-lift)";
  assert.match(render().get("index.html"), /First harvest/);
  assert.deepEqual(seen, [
    ["guide/start", false],
    ["fruit/pear", false],
    [undefined, true],
  ]);
  assert.throws(() => build(site, fingerprint(site), undefined, () => ({})), /mainHtml/);
});

test("section links use rendered heading IDs and incoming links follow the listed sources", () => {
  const site = manual();
  site.home = "fruit/pear";
  site.htmlDir = "visit";
  site.pages[0].title = "A <winter> guide";
  site.pages[0].body = "[First](../fruit/pear.md#cafe) [Again](../fruit/pear.md#cafe-2) [Once more](../fruit/pear.md#cafe)";
  site.pages[1].body = "# Café\n\n## Cafe\n\n# 👋\n\n[Top](#cafe)\n\n### A & B `<label>`";
  site.pages.push(
    { id: "other", title: "Other", body: "[Pick](fruit/pear.md)", listed: false },
    { id: "code", title: "Examples", body: "`[Pick](fruit/pear.md)`" },
    { id: "last", title: "Last", body: "[Pick](fruit/pear.md)" },
  );
  const before = local(site);
  assert.deepEqual(local({ ...site, pageNavigation: false }), before);
  assert.throws(() => local({ ...site, pageNavigation: "false" }), /Invalid page navigation/);
  const enabled = { ...site, pageNavigation: true };
  assert.throws(() => build(enabled, fingerprint(site)), /changed since review/);
  const files = local(enabled);
  assert.equal(files.get("index.html"), files.get("visit/fruit/pear/index.html"));
  const { document } = new JSDOM(files.get("index.html")).window;
  const links = (selector) => [...document.querySelectorAll(selector)].map((a) => [a.getAttribute("href"), a.textContent]);
  assert.deepEqual(links("main details a"), [...document.querySelectorAll("article [id]")].map(h => ["#" + h.id, h.textContent]));
  assert.deepEqual(links("aside a"), [
    ["/manual/visit/guide/start/", "A <winter> guide"],
    ["/manual/visit/last/", "Last"],
  ]);
  assert.equal(document.querySelector("label,winter,script"), null);
  assert.deepEqual(links("nav [aria-current]"), [["/manual/visit/fruit/pear/", "Picking pears"]]);
  assert.equal(document.querySelector("footer [rel=next]").getAttribute("href"), "/manual/visit/code/");
  for (const [path, text] of before) if (!path.endsWith(".html")) assert.equal(files.get(path), text);
  assert.match(files.get("visit/guide/start/index.html"), /href="\/manual\/visit\/fruit\/pear\/#cafe-2"/);
});

test("layouts receive immutable section labels and distinct referenced fragments after validation", () => {
  const site = { ...manual(), pageNavigation: true, audience: "public", capabilities: ["search"] };
  site.pages[0].body = "[A](../fruit/pear.md#care) [B](../fruit/pear.md#care) [C](../fruit/pear.md#care-2)";
  site.pages[1].body = "## Care\n\n## Care\n\n###### `<label>`";
  const seen = [];
  const layout = ({ page, outline, backlinks, contentHtml }) => {
    seen.push(page?.id);
    if (page?.id === "fruit/pear") {
      assert.deepEqual(outline.map(h => [h.url, h.level, h.titleHtml]), [
        ["#care", 3, "Care"], ["#care-2", 3, "Care"], ["#label", 6, "&lt;label&gt;"],
      ]);
      assert.deepEqual(backlinks.map(b => [b.id, b.fragments]), [["guide/start", ["care", "care-2"]]]);
      assert.throws(() => backlinks[0].fragments.push("changed"), TypeError);
      return { mainHtml: '<a href="' + outline[2].url + '">' + outline[2].titleHtml + "</a>" + contentHtml };
    }
    assert.deepEqual([outline, backlinks], [[], []]);
    return { mainHtml: contentHtml };
  };
  const render = () => build(site, fingerprint(site), undefined, layout);
  const files = render();
  assert.match(files.get("pages/fruit/pear/index.html"), /<a href="#label">&lt;label&gt;<\/a>/);
  assert.deepEqual(seen, ["guide/start", "fruit/pear", undefined]);
  seen.length = 0;
  site.pages[1].body = "## Care";
  assert.throws(render, /Missing section/);
  assert.deepEqual(seen, []);
});

test("prepared reads keep only reviewed public values even when a layout author changes the output", () => {
  const site = manual();
  site.pages[0].internal = "private";
  const { files, readPage } = prepareSite(site, fingerprint(site));
  const markdown = files.get("text/guide/start.md");
  site.pages[0].title = "private";
  files.set("text/guide/start.md", "private");
  const { doc } = readPage("guide/start");
  assert.deepEqual(doc, {
    id: "guide/start", body: markdown,
    frontmatter: { title: "First harvest", url: "/manual/pages/guide/start/" },
  });
  assert.throws(() => { doc.frontmatter.url = "/private"; }, TypeError);
});
async function publishedSearch(site, t) {
  const files = local(site);
  const script = [...files.values()].find((value) => value.startsWith("const SITE_CONFIG="));
  const config = JSON.parse(script.slice(script.indexOf("=") + 1, script.indexOf(";\n")));
  const file = (url) => files.get(url.slice(site.base.length));
  const bundle = await import("data:text/javascript;base64," + Buffer.from(file(config.engine)).toString("base64"));
  const start = () => bundle.open(JSON.parse(file(config.data)), config.identity);
  const requests = [];
  const network = t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, ...options });
    return files.has(url.slice(site.base.length)) ? new Response(file(url)) : new Response(null, { status: 404 });
  });
  return { files, start, requests, network, identity: config.identity };
}

test("prebuilt public search agrees with memory through paging, filters, fallback and direct reads", async (t) => {
  // A browser with AbortController but without the static signal combinator.
  t.mock.method(AbortSignal, "any", () => { throw Error("unsupported"); });
  const site = { ...manual(), contents: "home", audience: "public", capabilities: ["search", "webmcp"],
    markdownDir: "sources", htmlDir: "visit" };
  site.pages.push({ id: "guide/pear.en", title: 'Pear "pear" 🍐', listed: false,
    body: "Café ﬁne " + "pear ".repeat(35) + "constructor" });
  const indexed = { ...site, searchSource: "indexed" };
  assert.throws(() => build(indexed, fingerprint(site)), /changed since review/);
  assert.throws(() => fingerprint({ ...indexed, capabilities: [] }));
  assert.throws(() => fingerprint({ ...indexed, searchSource: "plugin" }));
  const { readPage } = prepareSite(site, fingerprint(site));
  const rows = site.pages.map(({ id }) => {
    const { doc, version } = readPage(id);
    return { ...doc, version };
  });
  const { sha } = await import("../agents.mjs");
  const { start, requests, identity } = await publishedSearch(indexed, t);
  assert.equal(identity, sha(JSON.stringify(rows)));
  const reference = open(rows, identity);
  const engine = start();
  async function compare(id, input) {
    const expected = await reference.run(id, input);
    const pages = new Map();
    const actual = await engine.run(id, input, undefined, id === "documents.search.v1" ? pages : undefined);
    assert.deepEqual(actual, expected);
    for (const hit of actual.data?.hits ?? []) assert.deepEqual(pages.get(hit.id), readPage(hit.id).doc);
    return actual.data;
  }
  await compare("documents.read.v1", { documentId: "guide/pear.en" });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "/manual/sources/guide/pear.en.md");
  requests.length = 0;
  await compare("documents.read.v1", { documentId: "absent" });
  assert.ok(!requests.some(({ url }) => url.endsWith(".md")));
  const search = (input) => compare("documents.search.v1", input);
  const first = await search({ query: "pear", limit: 1 });
  assert.ok(first.nextCursor);
  assert.equal(requests.filter(({ url }) => url.endsWith(".md")).length, 1);
  await search({ query: "pear", limit: 1, cursor: first.nextCursor });
  assert.equal((await search({ query: "CAFÉ fine" })).hits[0].id, "guide/pear.en");
  for (const query of ["pear", "pear nowhere", "constructor", "pear lift", "unknown"])
    await search({ query });
  for (const filter of [{ prefix: "fruit/" }, { type: "Guide" }, { tag: "fruit" }, { facets: ["type", "tags"] }])
    await search({ query: "pear", ...filter });
  for (const request of requests) {
    assert.equal(request.mode, "same-origin");
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
    if (request.url.endsWith(".md")) assert.equal(request.cache, "no-cache");
  }
});

test("an old tab refuses mixed releases, retries after repair and cancels independently", async (t) => {
  const site = { ...manual(), audience: "public", capabilities: ["webmcp"], searchSource: "indexed" };
  const { files, start, requests, network } = await publishedSearch(site, t);
  const engine = start();
  const read = (signal) => engine.run("documents.read.v1", { documentId: "fruit/pear" }, signal);
  const query = () => engine.run("documents.search.v1", { query: "stem" });
  const path = "text/fruit/pear.md";
  const original = files.get(path);
  files.set(path, original.replace("stem", "leaf"));
  await assert.rejects(query(), /Unavailable publication/);
  files.set(path, original + "!");
  await assert.rejects(read(), /Unavailable publication/);
  files.set(path, original);
  assert.equal((await query()).data.total, 1);
  const shard = requests[0].url.slice(site.base.length);
  const saved = files.get(shard);
  files.set(shard, " ".repeat(Buffer.byteLength(saved)));
  const fresh = start();
  await assert.rejects(fresh.run("documents.search.v1", { query: "stem" }), /Unavailable publication/);
  files.set(shard, saved);
  assert.equal((await fresh.run("documents.search.v1", { query: "stem" })).data.total, 1);
  const cancel = new AbortController();
  const waiting = Promise.withResolvers();
  network.mock.mockImplementationOnce((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    waiting.resolve();
  }));
  const pending = read(cancel.signal);
  await waiting.promise;
  cancel.abort();
  assert.equal((await pending).ok, false);
  assert.equal((await read()).data.document.body, original);
});
