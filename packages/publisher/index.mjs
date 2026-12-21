import { renderLlmsTxtV1 } from "./dist/discovery.js";
import { parseBundleSkill } from "@superbee/core";
import { agentAssets, declaration, sha, skillFile } from "./agents.mjs";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { renderPublication } from "@superbee/markdown-renderer";
import { shell } from "./reader.mjs";
const safe = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const required = (value) => {
  if (typeof value !== "string" || !value.trim() || /[\0\r\n]/.test(value)) throw Error("Invalid title");
  return value;
};

// Bind only the public values, in their published order, including composed pages.
function normalize(site) {
  const { title, pages, base = "/", edition, home, htmlDir = "pages", markdownDir = "text" } = site;
  const profile = declaration(site);
  if (
    base !== "/" &&
    !(typeof base === "string" && base.startsWith("/") && base.endsWith("/") && safe.test(base.slice(1, -1)))
  )
    throw Error("Invalid base");
  if (!["0.2", "0.3"].includes(edition) || !Array.isArray(pages) || !pages.length)
    throw Error("Invalid publication");
  const ids = new Set();
  const selected = Array.from(pages, ({ id, title, body, listed = true, group, skill, figures = [] }) => {
    if (
      typeof id !== "string" ||
      !/^(?:[a-z0-9][a-z0-9_-]*\/)*[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/.test(id) ||
      id.endsWith("/index.html") ||
      ids.has(id)
    )
      throw Error("Invalid or duplicate id");
    if (typeof body !== "string") throw Error("Missing page body");
    if (typeof listed !== "boolean") throw Error("Invalid page visibility");
    ids.add(id);
    if (!Array.isArray(figures)) throw Error("Invalid figures");
    let metadata;
    if (profile.skills?.includes(id)) {
      const { type, name, description } = skill ?? {};
      metadata = { type, name, description };
      parseBundleSkill({ id, body, frontmatter: { ...metadata, title } }, edition);
    }
    return {
      id,
      ...(metadata && { skill: metadata }),
      title: required(title),
      body,
      listed,
      group: group === undefined ? undefined : required(group),
      figures: Array.from(figures, ({ title, description, svg }) => {
        if (typeof svg !== "string" || !/^sha256:[a-f0-9]{64}$/.test(svg))
          throw Error("Invalid figure digest");
        return {
          title: required(title),
          description: required(description),
          svg,
        };
      }),
    };
  });
  if (home !== undefined && !ids.has(home)) throw Error("Unknown home");
  if (
    htmlDir === markdownDir ||
    ![htmlDir, markdownDir].every((x) => typeof x === "string" && /^[a-z][a-z0-9-]*$/.test(x))
  )
    throw Error("Invalid route roots");
  if (profile.skills?.some((id) => !ids.has(id))) throw Error("Excluded Skill");
  return { ...profile, title: required(title), base, edition, pages: selected, home, htmlDir, markdownDir };
}
const digest = (input) => sha(JSON.stringify(input));
export const fingerprint = (site) => digest(normalize(site));

function figure({ title, description, svg }, assets) {
  const source = assets.get(svg);
  if (!(source instanceof Uint8Array)) throw Error("Missing figure");
  const bytes = Buffer.from(source);
  if (sha(bytes) !== svg) throw Error("Changed figure");
  // Only trusted, already-qualified static images. Never inline SVG markup or emit a standalone SVG route.
  return html(
    h(
      "figure",
      null,
      h("img", {
        src: "data:image/svg+xml;base64," + bytes.toString("base64"),
        alt: description,
        decoding: "async",
      }),
      h("figcaption", null, title),
    ),
  );
}

function render({ id, body, skill }, edition, route, headings, origin) {
  const result = renderPublication(body, {
    fromId: id,
    edition,
    externalLinks: "https",
    hrefForDoc: (id, fragment) => route(id, "html", fragment),
  });
  for (const name of result.headings) headings.add(name);
  const instructions = [];
  const chunks = [];
  let offset = 0;
  for (const link of result.links) {
    if (link.start < offset) throw Error("Overlapping links on " + id);
    if (skill)
      instructions.push(
        body.slice(offset, link.start),
        origin + route(link.id, link.fragment ? "html" : "md", link.fragment),
      );
    chunks.push(body.slice(offset, link.start), route(link.id, "md", link.fragment));
    offset = link.end;
  }
  chunks.push(body.slice(offset));
  if (skill) instructions.push(body.slice(offset));
  return { markdown: chunks.join(""), article: html(result.element), instructions: instructions.join("") };
}

export function build(site, reviewed, assets = new Map(), layout) {
  const input = normalize(site);
  if (digest(input) !== reviewed) throw Error("Publication changed since review");
  const { pages, base, htmlDir, markdownDir, home, title, edition } = input;
  const headings = new Map(pages.map((p) => [p.id, new Set()]));
  const sections = new Map();
  function route(id, kind, fragment) {
    if (!headings.has(id)) throw Error("Excluded or missing page " + id);
    if (fragment) sections.set(id + "#" + fragment, [id, fragment]);
    const path = kind === "html" ? htmlDir + "/" + id + "/" : markdownDir + "/" + id + ".md";
    return base + path + (fragment ? "#" + fragment : "");
  }
  const files = new Map();
  const catalog = pages.map(({ id, title, group, listed }) => ({
    title,
    group,
    listed,
    url: route(id, "html"),
    md: route(id, "md"),
  }));
  const visible = catalog.filter((p) => p.listed);
  const skills = new Map();
  const articles = pages.map((p, i) => {
    const { article, markdown, instructions } = render(p, edition, route, headings.get(p.id), input.origin);
    files.set(catalog[i].md.slice(base.length), markdown);
    if (p.skill) {
      const { name, description } = p.skill;
      const { body, entry } = skillFile(name, description, instructions);
      const path = ".well-known/agent-skills/" + entry.url;
      files.set(path, body);
      skills.set(p.id, entry);
      catalog[i].skill = { name, description, download: base + path };
    }
    return p.figures.map((f) => figure(f, assets)).join("") + "<article>" + article + "</article>";
  });
  for (const [key, [id, fragment]] of sections) {
    if (!headings.get(id).has(fragment)) throw Error("Missing section " + key);
  }
  if (skills.size)
    files.set(
      ".well-known/agent-skills/index.json",
      JSON.stringify({
        $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        skills: input.skills.map((id) => skills.get(id)),
      }),
    );
  const script = input.capabilities?.includes("webmcp") && agentAssets(files, pages, catalog, base);
  // Only expose prepared public values to the site. Keep the search catalog private to the build.
  if (layout !== undefined && typeof layout !== "function") throw TypeError("Expected a layout function");
  const links =
    layout &&
    catalog.map(({ url, title, group }, i) =>
      Object.freeze({ id: pages[i].id, url, titleHtml: html(title), groupHtml: html(group ?? "") }),
    );
  const navigation = layout && Object.freeze(links.filter((_, i) => catalog[i].listed));
  const pageShell = (i) =>
    shell({
      base,
      title,
      visible,
      row: catalog[i],
      content: articles[i],
      script,
      layout,
      context: layout && { page: links[i] ?? null, navigation, isHome: pages[i]?.id === home },
    });
  for (const [i, p] of pages.entries()) {
    const page = pageShell(i);
    files.set(catalog[i].url.slice(base.length) + "index.html", page);
    if (home === p.id) files.set("index.html", page);
  }
  if (!home) files.set("index.html", pageShell());
  files.set("search.json", JSON.stringify(catalog));
  const directory = renderLlmsTxtV1({
    title,
    items: catalog.map((p) => ({ title: p.title, url: p.md })),
    sections: [],
  });
  files.set("llms.txt", new TextDecoder().decode(directory));
  return files;
}
