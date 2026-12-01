/**
 * The rules for adding one link to a document body: which targets and texts a link writer refuses,
 * and the href it writes. Pure and browser-safe. Each refusal is a {@link LinkAddRefusedError} with
 * a stable `reason` and the facts a caller needs to word its own error.
 */

import { InvalidInputError } from "./errors.js";
import { emitLinkHref } from "./link-emit.js";
import { extractMarkdownLinks, relativeHref, resolveConceptId } from "./links.js";
import { pathFromConceptId, isReservedFile } from "./paths.js";
import { isQualifiedHref, parseQualifiedHref } from "./qualified-links.js";
import type { ConceptId } from "./types.js";

export type LinkAddRefusal =
  /** The target is a reserved OKF file (index.md/log.md), never a concept document. */
  | { reason: "reserved_target"; to: ConceptId }
  /** The link text holds '[', ']', '\' or a line break, which the link scanner cannot round-trip. */
  | { reason: "text_not_writable"; text: string }
  /** The href to `to` does not read back from `from` as exactly that one link. */
  | { reason: "href_not_readable"; from: ConceptId; to: ConceptId; href: string }
  /** A cross-bundle target written as an `okf:` href that does not parse. */
  | { reason: "qualified_href_invalid"; target: string; detail: string }
  /** The alias given separately disagrees with the alias inside the `okf:` href. */
  | { reason: "alias_mismatch"; target: string; alias: string; hrefAlias: string }
  /** A cross-bundle link without an alias. */
  | { reason: "alias_missing" }
  /** The cross-bundle target cannot be written as an href that reads back to it. */
  | { reason: "qualified_target_invalid"; target: string; alias: string; detail: string };

export type LinkAddRefusalReason = LinkAddRefusal["reason"];

/** A link add the engine refuses. `refusal` carries the reason and its facts. */
export class LinkAddRefusedError extends InvalidInputError {
  readonly reason: LinkAddRefusalReason;
  readonly refusal: LinkAddRefusal;
  constructor(refusal: LinkAddRefusal) {
    super(linkAddRefusalMessage(refusal));
    this.name = "LinkAddRefusedError";
    this.reason = refusal.reason;
    this.refusal = refusal;
  }
}

function linkAddRefusalMessage(refusal: LinkAddRefusal): string {
  switch (refusal.reason) {
    case "reserved_target":
      return `'${refusal.to}' names a reserved OKF file (index.md/log.md), which cannot be a link target.`;
    case "text_not_writable":
      return "Link text must not contain '[', ']', '\\' or a line break.";
    case "href_not_readable":
      return `'${refusal.to}' cannot be written as a link from '${refusal.from}' that resolves back to it (href '${refusal.href}').`;
    case "qualified_href_invalid":
      return `'${refusal.target}' is not a valid cross-bundle target: ${refusal.detail}`;
    case "alias_mismatch":
      return `The alias '${refusal.alias}' disagrees with the alias '${refusal.hrefAlias}' in '${refusal.target}'.`;
    case "alias_missing":
      return "A cross-bundle link needs a non-empty bundle alias.";
    case "qualified_target_invalid":
      return `'${refusal.target}' in bundle '${refusal.alias}' is not a valid cross-bundle target: ${refusal.detail}`;
  }
}

/** Refuse link text the link scanner cannot read back verbatim: it honors no backslash escapes. */
export function assertLinkTextWritable(text: string): void {
  if (/[[\]\\\r\n]/.test(text)) throw new LinkAddRefusedError({ reason: "text_not_writable", text });
}

export interface LocalLinkAddPlan {
  href: string;
  /** The target as the link resolver reads the written href back. */
  normalizedTo: ConceptId;
}

/**
 * Check a link from `from` to `to` in the same bundle and return the href to write. Refuses a
 * reserved target, unwritable text, and a target whose href would not read back as this one edge
 * (for example one that reads as an external or in-page href, such as `mailto:`).
 */
export function planLocalLinkAdd(from: ConceptId, to: ConceptId, text: string): LocalLinkAddPlan {
  const href = relativeHref(from, to);
  const normalizedTo = resolveConceptId(from, href) ?? to;
  if (isReservedFile(pathFromConceptId(normalizedTo))) throw new LinkAddRefusedError({ reason: "reserved_target", to });
  assertLinkTextWritable(text);
  const readBack = extractMarkdownLinks(`[${text}](${href})`);
  if (readBack.length !== 1 || readBack[0]!.href !== href || resolveConceptId(from, href) !== to) {
    throw new LinkAddRefusedError({ reason: "href_not_readable", from, to, href });
  }
  return { href, normalizedTo };
}

export interface QualifiedLinkAddPlan {
  alias: string;
  id: ConceptId;
  href: string;
}

/**
 * Check a cross-bundle link target and return the `okf:` href to write. `target` is an id
 * (optionally ending `.md`) under `alias`, or a whole `okf://<alias>/<id>.md` href, in which case
 * `alias`, when given, must agree. Link text is checked separately by {@link assertLinkTextWritable}.
 */
export function planQualifiedLinkAdd(target: string, alias: string | undefined): QualifiedLinkAddPlan {
  let id = target.replace(/\.md$/, "");
  let fragment: string | undefined;
  if (isQualifiedHref(target)) {
    const parsed = parseQualifiedHref(target);
    if (!parsed.ok) throw new LinkAddRefusedError({ reason: "qualified_href_invalid", target, detail: parsed.detail });
    if (alias !== undefined && alias !== parsed.ref.alias) {
      throw new LinkAddRefusedError({ reason: "alias_mismatch", target, alias, hrefAlias: parsed.ref.alias });
    }
    alias = parsed.ref.alias;
    id = parsed.ref.id;
    fragment = parsed.fragment;
  }
  if (!alias) throw new LinkAddRefusedError({ reason: "alias_missing" });
  let href: string;
  try {
    href = emitLinkHref({ kind: "qualified", alias, id, ...(fragment === undefined ? {} : { fragment }) });
  } catch (err) {
    if (!(err instanceof InvalidInputError)) throw err;
    throw new LinkAddRefusedError({ reason: "qualified_target_invalid", target, alias, detail: err.message });
  }
  return { alias, id, href };
}
