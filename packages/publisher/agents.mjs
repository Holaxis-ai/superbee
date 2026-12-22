import { createHash } from "node:crypto";
import { searchIndex } from "./search-index.mjs";
import { indexed, engine, start, reader, both, notices } from "./dist/assets.js";
import { assertReadableConceptId } from "@superbee/core/engine";
import { documentSourceBytes, SEARCH_LIMITS, tokenize } from "@superbee/core/search";
import { documentsRead, seal } from "@superbee/operations";

export const sha = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export function declaration({ audience, capabilities = [], skills = [], origin, searchSource }) {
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
  if (searchSource !== undefined && (searchSource !== "indexed" || !capabilities.length))
    throw Error("Indexed search requires public search or WebMCP");
  if (!capabilities.length && !skills.length) return {};
  if (audience !== "public") throw Error("Declare public audience for search or agent access");
  if (
    skills.length &&
    (typeof origin !== "string" ||
      !/^https:\/\/[a-z0-9.\[\]:-]+$/.test(origin) ||
      new URL(origin).origin !== origin)
  )
    throw Error("Skills require a canonical HTTPS origin");
  return {
    audience,
    capabilities: [...capabilities],
    skills: [...skills],
    ...(skills.length && { origin }),
    ...(searchSource && { searchSource }),
  };
}

export function skillFile(name, description, instructions) {
  const body = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}`;
  const url = `${name}/SKILL.md`;
  return { body, entry: { name, description, type: "skill-md", url, digest: sha(body) } };
}

// Project only the actual published Markdown and labels. Never read back a mutable output map.
export function pageReader(documents) {
  return (id) => {
    const doc = documents.get(id);
    if (!doc) throw Error("Excluded or missing page " + id);
    assertReadableConceptId(id);
    documentsRead.input.parse({ documentId: id });
    const version = sha(JSON.stringify(doc));
    if (!seal(documentsRead, { document: doc, version }).ok) throw Error("Unreadable page " + id);
    return { doc, version };
  };
}

// Match the in-memory site's JSON array byte for byte without retaining it alongside the index.
function corpusIdentity(rows) {
  const hash = createHash("sha256").update("[");
  for (const [i, row] of rows.entries()) {
    if (i) hash.update(",");
    hash.update(JSON.stringify(row));
  }
  return "sha256:" + hash.update("]").digest("hex");
}

export function browserAssets(files, { pages, base, capabilities, searchSource }, readPage, catalog) {
  if (pages.length > SEARCH_LIMITS.maxIndexDocuments) throw Error("Too many search pages");
  let bytes = 0;
  const rows = pages.map(({ id }) => {
    const { doc, version } = readPage(id);
    const row = { ...doc, version };
    bytes += documentSourceBytes(row);
    if (
      bytes > SEARCH_LIMITS.maxIndexSourceBytes ||
      (!searchSource && tokenize(row.body).length > SEARCH_LIMITS.maxTermsPerDocument)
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
  const data = JSON.stringify(searchSource ? searchIndex(rows, catalog, sha, put) : rows);
  const config = {
    identity: searchSource ? corpusIdentity(rows) : sha(data),
    engine: put(searchSource ? indexed : engine, ".js"),
    data: put(data, ".json"),
    integrity: "sha256-" + createHash("sha256").update(data).digest("base64"),
  };
  const script = capabilities.length === 2 ? both : capabilities.includes("search") ? reader : start;
  return put("const SITE_CONFIG=" + JSON.stringify(config) + ";\n" + script, ".js");
}
