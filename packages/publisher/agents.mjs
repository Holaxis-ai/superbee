import { createHash } from "node:crypto";
import { engine, start, reader, both, notices } from "./dist/assets.js";
import { assertReadableConceptId } from "@superbee/core/engine";
import { documentSourceBytes, SEARCH_LIMITS, tokenize } from "@superbee/core/search";
import { documentsRead, seal } from "@superbee/operations";

export const sha = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export function declaration({ audience, capabilities = [], skills = [], origin }) {
  if (audience !== undefined && audience !== "public") throw Error("Static sites require public pages");
  if (
    !Array.isArray(capabilities) ||
    capabilities.length > 2 ||
    new Set(capabilities).size !== capabilities.length ||
    Array.from(capabilities).some((name) => name !== "search" && name !== "webmcp")
  )
    throw Error("Unsupported capability");
  if (
    !Array.isArray(skills) ||
    new Set(skills).size !== skills.length ||
    skills.some((id) => typeof id !== "string")
  )
    throw Error("Invalid Skill list");
  if (!capabilities.length && !skills.length) return {};
  if (audience !== "public") throw Error("Declare public audience for search or agent access");
  if (
    skills.length &&
    (typeof origin !== "string" ||
      !/^https:\/\/[a-z0-9.\[\]:-]+$/.test(origin) ||
      new URL(origin).origin !== origin)
  )
    throw Error("Skills require a canonical HTTPS origin");
  return { audience, capabilities: [...capabilities], skills: [...skills], ...(skills.length && { origin }) };
}

export function skillFile(name, description, instructions) {
  const body = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}`;
  const url = `${name}/SKILL.md`;
  return { body, entry: { name, description, type: "skill-md", url, digest: sha(body) } };
}

// Only the final public Markdown and page labels enter this static search corpus.
export function browserAssets(files, { pages, base, capabilities }, catalog) {
  if (pages.length > SEARCH_LIMITS.maxIndexDocuments) throw Error("Too many search pages");
  let bytes = 0;
  const rows = pages.map(({ id, title }, i) => {
    const { url, md } = catalog[i];
    const document = { id, frontmatter: { title, url }, body: files.get(md.slice(base.length)) };
    const version = sha(JSON.stringify(document));
    assertReadableConceptId(id);
    documentsRead.input.parse({ documentId: id });
    if (!seal(documentsRead, { document, version }).ok) throw Error("Unreadable page " + id);
    const row = { ...document, version };
    bytes += documentSourceBytes(row);
    if (
      bytes > SEARCH_LIMITS.maxIndexSourceBytes ||
      tokenize(row.body).length > SEARCH_LIMITS.maxTermsPerDocument
    )
      throw Error("Search limit exceeded at " + id);
    return row;
  });
  const put = (bytes, extension) => {
    const path = "_agents/" + sha(bytes).slice(7) + extension;
    files.set(path, bytes);
    return base + path;
  };
  files.set("_agents/NOTICE.txt", notices);
  const corpus = JSON.stringify(rows);
  const config = {
    identity: sha(corpus),
    engine: put(engine, ".js"),
    data: put(corpus, ".json"),
    integrity: "sha256-" + createHash("sha256").update(corpus).digest("base64"),
  };
  const script = capabilities.length === 2 ? both : capabilities.includes("search") ? reader : start;
  return put("const SITE_CONFIG=" + JSON.stringify(config) + ";\n" + script, ".js");
}
