import { readBundleEdition, readDoc } from "@superbee/core/engine";

function only(input, allowed) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw Error("Unknown field " + key);
  }
}

// Exact IDs only. The renderer receives no store, filesystem paths or raw metadata.
export async function select(store, config) {
  only(config, ["audience", "title", "home", "pages", "capabilities", "pageNavigation", "contents", "searchSource", "origin", "skills"]);
  if (config.audience !== "public") throw Error("Expected an explicit public selection");
  if (!Array.isArray(config.pages)) throw Error("Expected an ordered list of pages");
  const edition = await readBundleEdition(store);
  const pages = [];
  for (const entry of config.pages) {
    only(entry, ["id", "group"]);
    const { id, group } = entry;
    const { frontmatter, body } = await readDoc(store, id);
    const { title, type, name, description } = frontmatter;
    const skill = config.skills?.includes(id) ? { type, name, description } : undefined;
    pages.push({ id, title, body, group, skill });
  }
  return { ...config, edition, pages };
}
