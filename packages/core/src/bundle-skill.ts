import { InvalidInputError } from "./errors.js";
import { classifyConceptLink, extractMarkdownLinkSpans } from "./links.js";
import { readCommonMarkLinks } from "./markdown-syntax.js";
import { assertSafeConceptId } from "./paths.js";
import type { OkfDocument } from "./types.js";

/** One stable name for the record, the exported skill and offline removal. */
export function bundleSkillName(id: string): string {
  assertSafeConceptId(id);
  const name = id.slice("skills/".length);
  if (!id.startsWith("skills/") || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new InvalidInputError("Use skills/<name> with 1–64 lowercase letters, digits and single hyphens.");
  }
  return name;
}

/** Resolve the authored checklist once, independently of transport and target client.
 * Keep prose intact. The caller decides how to present a reference to a live document. */
export function parseBundleSkill(doc: OkfDocument, edition: string | undefined) {
  const name = bundleSkillName(doc.id);
  const { type, title, description } = doc.frontmatter;
  if (type !== "Skill" || doc.frontmatter.name !== name || typeof title !== "string" || !title.trim()) {
    throw new InvalidInputError("Expected a Skill with a title and a name matching its document ID.");
  }
  if (typeof description !== "string" || !description.trim() || description.length > 1024 || !doc.body.trim()) {
    throw new InvalidInputError("A Skill needs a description (1–1024 characters) and instructions.");
  }
  const links = edition === "0.3"
    ? readCommonMarkLinks(doc.body)
    : extractMarkdownLinkSpans(doc.body, { skipCode: true }).filter(link => !link.image);
  if (!links) throw new InvalidInputError("Skill exceeds Markdown parser limits.");
  const parts: (string | { text: string; documentId: string })[] = [];
  let offset = 0;
  for (const link of links) {
    if (/^(https?:\/\/|mailto:|#)/i.test(link.href)) continue;
    const target = classifyConceptLink(doc.id, link.href, edition);
    if (target.kind !== "concept" || link.start < offset) {
      throw new InvalidInputError("Use same-bundle Markdown document links in a Skill.");
    }
    parts.push(doc.body.slice(offset, link.start), { text: link.text, documentId: target.id });
    offset = link.end;
  }
  parts.push(doc.body.slice(offset));
  return { name, description, parts };
}
