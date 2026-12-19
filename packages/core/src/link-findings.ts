/**
 * Link findings: what a document's body links do, and which of them will not register.
 *
 * Core produces each finding once, as a {@link ValidationWarning} with a fixed `message` per code
 * and the facts in `details`; every surface (CLI, MCP, apps) words its own next step from those.
 * The edge rule itself is `links.ts` ({@link resolveConceptId}); this module only reports on it.
 *
 * Codes:
 *   - `LINK_NOT_RECOGNIZED`: written like a link to a document but not a graph edge
 *     (a `[[wikilink]]`, a target without `.md`, a reserved file, an invalid id).
 *   - `LINK_TARGET_ABSENT`: an edge whose target has no document yet (still legal).
 *   - `LINK_TYPE_VIOLATION`: an edge whose target does not conform to its exact source Kind's
 *     declaration.
 *   - `LINK_TYPE_CASE_VARIANT`: an edge whose text differs only in case from a label declared by
 *     its exact source Kind.
 *
 * Pure apart from the caller-supplied target reader, so it stays backend- and browser-neutral.
 */
import { collectLinkDeclarations, localEdgeQualifiedDeclaration, localEdgeViolation, type LinkTypeDeclaration } from "./link-types.js";
import { extractMarkdownLinkSpans, isExternalHref, maskMarkdownCode, resolveConceptId } from "./links.js";
import { InvalidInputError } from "./errors.js";
import { readCommonMarkLinks } from "./markdown-syntax.js";
import { isReservedFile } from "./paths.js";
import { isQualifiedHref, parseQualifiedKindTarget } from "./qualified-links.js";
import type { KindRegistry } from "./kinds.js";
import type { ValidationWarning } from "./validation.js";
import type { ConceptId, Link, OkfDocument } from "./types.js";

/** The link-type declarations and the cross-bundle check, for a writer that lints a link it added. */
export { collectLinkDeclarations, qualifiedEdgeViolation } from "./link-types.js";

export const LINK_NOT_RECOGNIZED = "LINK_NOT_RECOGNIZED";
export const LINK_TARGET_ABSENT = "LINK_TARGET_ABSENT";
export const LINK_TYPE_VIOLATION = "LINK_TYPE_VIOLATION";
export const LINK_TYPE_CASE_VARIANT = "LINK_TYPE_CASE_VARIANT";

/** Why a link-shaped piece of body text is not a graph edge. */
export type LinkNotRecognizedReason =
  /** `[[target]]` or `[[target|text]]`: wikilinks are plain text in OKF. */
  | "wikilink"
  /** A bundle-path-like target whose last segment has no extension. */
  | "missing-md-extension"
  /** A `.md` target naming `index.md` or `log.md`, which are never documents. */
  | "reserved-target"
  /** A `.md` target that does not resolve to a valid document id. */
  | "invalid-target";

/**
 * Offsets of the link in the document body, `[start, end)`, in UTF-16 code units (JavaScript
 * string indices), so `body.slice(start, end)` is the link as written. Not bytes or code points.
 */
export type LinkFindingLocation = {
  start: number;
  end: number;
};

export type LinkNotRecognizedDetails = LinkFindingLocation & {
  reason: LinkNotRecognizedReason;
  text: string;
  /** The target as written (for a wikilink, the part before any `|`). */
  href: string;
  /** A target that would register, when one can be derived. */
  suggestedHref?: string;
  /** The document {@link suggestedHref} resolves to. */
  suggestedTo?: ConceptId;
};

export type LinkTargetAbsentDetails = Partial<LinkFindingLocation> & {
  to: ConceptId;
  href?: string;
  text?: string;
  /**
   * For a bare relative target (no `/`, `./` or `../`) whose bundle-root reading names an
   * existing document: that root-absolute target.
   */
  suggestedHref?: string;
  suggestedTo?: ConceptId;
};

export type LinkTypeViolationDetails = Partial<LinkFindingLocation> & {
  text: string;
  to: ConceptId;
  /** The Kind whose `links` entry declares this text. */
  declaredBy: string;
  /** That entry's target: a Kind name, or `<alias>:<Kind>` for a cross-bundle declaration. */
  declaredTarget: string;
  sourceType: string;
  /** The target document's type; `""` when untyped, null when it has no document. */
  targetType: string | null;
  /** Set when the declaration names a target in another bundle: that bundle's alias. */
  targetAlias?: string;
};

export type LinkTypeCaseVariantDetails = Partial<LinkFindingLocation> & {
  text: string;
  to: ConceptId;
  /** The declared spelling this text matches only case-insensitively. */
  declaredText: string;
};

export interface LinkNotRecognizedFinding extends ValidationWarning {
  code: typeof LINK_NOT_RECOGNIZED;
  details: LinkNotRecognizedDetails;
}
export interface LinkTargetAbsentFinding extends ValidationWarning {
  code: typeof LINK_TARGET_ABSENT;
  details: LinkTargetAbsentDetails;
}
export interface LinkTypeViolationFinding extends ValidationWarning {
  code: typeof LINK_TYPE_VIOLATION;
  details: LinkTypeViolationDetails;
}
export interface LinkTypeCaseVariantFinding extends ValidationWarning {
  code: typeof LINK_TYPE_CASE_VARIANT;
  details: LinkTypeCaseVariantDetails;
}
export type LinkTypeFinding = LinkTypeViolationFinding | LinkTypeCaseVariantFinding;
export type LinkFinding = LinkNotRecognizedFinding | LinkTargetAbsentFinding | LinkTypeFinding;

/** Reads a link target: the document, or undefined when none exists. Other failures throw. */
export type LinkTargetReader = (id: ConceptId) => Promise<OkfDocument | undefined>;

/** A document's registered edges and the findings about its links, in body order. */
export interface DocumentLinkReport {
  /** Resolved body links, including targets that are missing. */
  links: Link[];
  findings: LinkFinding[];
}

const NOT_RECOGNIZED_MESSAGES: Record<LinkNotRecognizedReason, string> = {
  wikilink: "A [[wikilink]] is plain text, not a link; write a markdown link whose target ends in .md.",
  "missing-md-extension": "This link's target does not end in .md, so it is not a link to a document.",
  "reserved-target": "This link's target is a reserved file (index.md or log.md), which is never a document.",
  "invalid-target": "This link's target is not a valid document id, so it is not a link to a document.",
};
const TARGET_ABSENT_MESSAGE = "No document exists at this link's target yet; the link is kept as a forward declaration.";
const TYPE_VIOLATION_MESSAGE = "This link's text is a declared link type, but its target is not the declared kind.";
const TYPE_QUALIFIED_MESSAGE = "This link's text is declared as a link into another bundle, but it points inside this bundle.";
const TYPE_CASE_VARIANT_MESSAGE = "This link's text differs only in case from a declared link type.";

const WIKILINK = /\[\[([^[\]\n]+)\]\]/g;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function docType(doc: OkfDocument | undefined): string {
  return typeof doc?.frontmatter.type === "string" ? doc.frontmatter.type : "";
}

/** The path part of an href: anchor and query dropped, trimmed. */
function hrefPath(href: string): string {
  return (href.split("#")[0] ?? "").split("?")[0]?.trim() ?? "";
}

/** Characters a markdown link target cannot carry unescaped, so a suggestion with one would not register either. */
const UNREGISTRABLE = /[\s()<>[\]]/;

/** Return the suggestion only if it would actually register a document link. */
function suggestion(fromId: ConceptId, href: string, okfVersion?: string): { suggestedHref: string; suggestedTo: ConceptId } | Record<string, never> {
  if (UNREGISTRABLE.test(href)) return {};
  const suggestedTo = resolveConceptId(fromId, href, okfVersion);
  return suggestedTo === null ? {} : { suggestedHref: href, suggestedTo };
}

/** True for a relative target written without `/`, `./` or `../`. */
function isBareRelative(path: string): boolean {
  return !path.startsWith("/") && !path.startsWith("./") && !path.startsWith("../");
}

function notRecognized(
  reason: LinkNotRecognizedReason,
  fields: Omit<LinkNotRecognizedDetails, "reason">,
): LinkNotRecognizedFinding {
  return {
    code: LINK_NOT_RECOGNIZED,
    message: NOT_RECOGNIZED_MESSAGES[reason],
    field: "body",
    severity: "warning",
    details: { reason, ...fields },
  };
}

/** Why a markdown link that {@link resolveConceptId} drops still looks meant for a document, if it does. */
function classifyUnresolved(fromId: ConceptId, text: string, href: string, at: LinkFindingLocation, okfVersion?: string): LinkNotRecognizedFinding | undefined {
  if (isQualifiedHref(href)) return undefined; // cross-bundle links have their own grammar and lint
  const path = hrefPath(href);
  if (path === "" || isExternalHref(path) || ANY_SCHEME.test(path)) return undefined;
  if (path.endsWith(".md")) {
    const resolved = path.startsWith("/") ? path.slice(1) : path;
    return notRecognized(isReservedFile(resolved.replace(/^(\.\.?\/)+/, "")) ? "reserved-target" : "invalid-target", { text, href, ...at });
  }
  const last = path.slice(path.lastIndexOf("/") + 1);
  // A last segment with its own extension is an asset link (a PDF, an image), not a near miss.
  if (last === "" || last.includes(".")) return undefined;
  return notRecognized("missing-md-extension", { text, href, ...at, ...suggestion(fromId, `${path}.md`, okfVersion) });
}

function wikilinkFindings(doc: OkfDocument, okfVersion?: string): LinkNotRecognizedFinding[] {
  if (!doc.body.includes("[[")) return [];
  const masked = maskMarkdownCode(doc.body);
  const out: LinkNotRecognizedFinding[] = [];
  for (const match of masked.matchAll(WIKILINK)) {
    const start = match.index;
    const end = start + match[0].length;
    const inner = doc.body.slice(start + 2, end - 2);
    const bar = inner.indexOf("|");
    const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
    const text = (bar >= 0 ? inner.slice(bar + 1) : inner).trim();
    const path = hrefPath(target).replace(/^\/+/, "");
    out.push(notRecognized("wikilink", {
      text,
      href: target,
      start,
      end,
      ...(path === "" ? {} : suggestion(doc.id, `/${path.endsWith(".md") ? path : `${path}.md`}`, okfVersion)),
    }));
  }
  return out;
}

/** Keep each resolved link paired with the occurrence that produced it, including references. */
function inspectBody(doc: OkfDocument, okfVersion?: string) {
  const current = okfVersion === "0.3";
  const spans = current ? readCommonMarkLinks(doc.body) : extractMarkdownLinkSpans(doc.body).filter(span => !span.image);
  if (!spans) throw new InvalidInputError(`Cannot check links for '${doc.id}': Markdown exceeds parser limits.`);
  const outsideCode = current ? undefined : new Set(extractMarkdownLinkSpans(doc.body, { skipCode: true }).map(span => span.start));
  const occurrences: { link: Link; where: LinkFindingLocation }[] = [];
  const findings: LinkFinding[] = [];
  for (const { text, href, start, end } of spans) {
    const to = resolveConceptId(doc.id, href, okfVersion);
    if (to !== null) {
      occurrences.push({ link: { from: doc.id, to, text, href }, where: { start, end } });
    } else if (!outsideCode || outsideCode.has(start)) {
      const finding = classifyUnresolved(doc.id, text, href, { start, end }, okfVersion);
      if (finding) findings.push(finding);
    }
  }
  findings.push(...wikilinkFindings(doc, okfVersion));
  return { occurrences, findings };
}

/** Pure body inspection. Omit the edition for the legacy scanner, which includes links in code. */
export function inspectDocumentLinks(doc: OkfDocument, okfVersion?: string): DocumentLinkReport {
  const { occurrences, findings } = inspectBody(doc, okfVersion);
  findings.sort((a, b) => (a.details.start ?? 0) - (b.details.start ?? 0));
  return { links: occurrences.map(o => o.link), findings };
}

/**
 * The finding for an edge whose target has no document, or undefined when it has one. The link
 * itself stays legal: dangling links are forward declarations.
 */
export async function linkTargetAbsentFinding(
  link: { to: ConceptId; href?: string; text?: string } & Partial<LinkFindingLocation>,
  readTarget: LinkTargetReader,
): Promise<LinkTargetAbsentFinding | undefined> {
  if ((await readTarget(link.to)) !== undefined) return undefined;
  return { code: LINK_TARGET_ABSENT, message: TARGET_ABSENT_MESSAGE, field: "body", severity: "warning", details: { ...link } };
}

async function typeFinding(
  declarations: Map<string, LinkTypeDeclaration[]>,
  link: { sourceType: string; text: string; to: ConceptId } & Partial<LinkFindingLocation>,
  readTarget: LinkTargetReader,
): Promise<LinkTypeFinding | undefined> {
  if (declarations.size === 0) return undefined;
  const { sourceType, ...where } = link;
  const exact = declarations.get(link.text);
  if (exact?.some(d => d.governs === sourceType)) {
    // Only an exact match needs the target's actual type; a near miss never pays for the read.
    const target = await readTarget(link.to);
    const targetType = target === undefined ? null : docType(target);
    const qualified = localEdgeQualifiedDeclaration(exact, sourceType);
    if (qualified) {
      return {
        code: LINK_TYPE_VIOLATION,
        message: TYPE_QUALIFIED_MESSAGE,
        field: "body",
        severity: "warning",
        details: {
          ...where,
          declaredBy: qualified.governs,
          declaredTarget: qualified.target,
          sourceType,
          targetType,
          targetAlias: parseQualifiedKindTarget(qualified.target)!.alias,
        },
      };
    }
    const violated = localEdgeViolation(exact, sourceType, targetType ?? undefined);
    if (!violated) return undefined;
    return {
      code: LINK_TYPE_VIOLATION,
      message: TYPE_VIOLATION_MESSAGE,
      field: "body",
      severity: "warning",
      details: { ...where, declaredBy: violated.governs, declaredTarget: violated.target, sourceType, targetType },
    };
  }
  const lower = link.text.toLowerCase();
  for (const [declaredText, declared] of declarations) {
    if (declaredText.toLowerCase() === lower && declared.some(d => d.governs === sourceType)) {
      return {
        code: LINK_TYPE_CASE_VARIANT,
        message: TYPE_CASE_VARIANT_MESSAGE,
        field: "body",
        severity: "warning",
        details: { ...where, declaredText },
      };
    }
  }
  return undefined;
}

/**
 * Type-conformance finding for one local edge. When `text` exactly matches a link type declared by
 * the source's exact Kind, the target's actual Kind is checked (`LINK_TYPE_VIOLATION`; a
 * missing target remains unchecked). When `text` matches a declared type only
 * case-insensitively within that source Kind, `LINK_TYPE_CASE_VARIANT` names the declared spelling. Untyped text, or a
 * registry with no `links` declarations, yields undefined without reading anything.
 */
export function linkTypeFinding(
  registry: KindRegistry,
  link: { sourceType: string; text: string; to: ConceptId },
  readTarget: LinkTargetReader,
): Promise<LinkTypeFinding | undefined> {
  return typeFinding(collectLinkDeclarations(registry), link, readTarget);
}

/**
 * Everything {@link inspectDocumentLinks} reports, plus, per registered edge: an absent target
 * (with a root-absolute suggestion for a bare relative href) and, when `registry` is given, link
 * type conformance. Each distinct target is read at most once. A missing-`.md` suggestion is
 * re-pointed at the bundle-root reading when only that one names an existing document.
 */
export async function documentLinkReport(
  doc: OkfDocument,
  opts: { readTarget: LinkTargetReader; registry?: KindRegistry; okfVersion?: string },
): Promise<DocumentLinkReport> {
  const { occurrences, findings } = inspectBody(doc, opts.okfVersion);
  const cache = new Map<ConceptId, Promise<OkfDocument | undefined>>();
  const read: LinkTargetReader = (id) => {
    let pending = cache.get(id);
    if (!pending) {
      pending = opts.readTarget(id);
      cache.set(id, pending);
    }
    return pending;
  };
  const exists = async (id: ConceptId) => (await read(id)) !== undefined;
  const rootReading = (path: string): ConceptId | null => (isBareRelative(path) ? resolveConceptId(doc.id, `/${path}`, opts.okfVersion) : null);

  for (const finding of findings) {
    if (finding.code !== LINK_NOT_RECOGNIZED || finding.details.reason !== "missing-md-extension") continue;
    const relative = finding.details.suggestedTo;
    if (relative !== undefined && (await exists(relative))) continue;
    const path = `${hrefPath(finding.details.href)}.md`;
    const root = rootReading(path);
    if (root !== null && root !== relative && !UNREGISTRABLE.test(path) && (await exists(root))) {
      finding.details.suggestedHref = `/${path}`;
      finding.details.suggestedTo = root;
    }
  }

  const declarations = opts.registry ? collectLinkDeclarations(opts.registry) : new Map<string, LinkTypeDeclaration[]>();
  const sourceType = docType(doc);
  for (const { link, where } of occurrences) {
    if (isQualifiedHref(link.href)) continue;
    const absent = await linkTargetAbsentFinding({ to: link.to, href: link.href, text: link.text, ...where }, read);
    if (absent) {
      const path = hrefPath(link.href);
      const root = rootReading(path);
      if (root !== null && root !== link.to && (await exists(root))) {
        absent.details.suggestedHref = `/${path}`;
        absent.details.suggestedTo = root;
      }
      findings.push(absent);
    }
    const typed = await typeFinding(declarations, { sourceType, text: link.text, to: link.to, ...where }, read);
    if (typed) findings.push(typed);
  }
  findings.sort((a, b) => (a.details.start ?? 0) - (b.details.start ?? 0));
  return { links: occurrences.map(o => o.link), findings };
}
