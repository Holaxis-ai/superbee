/**
 * The parser checks a linear pre-scan budget before building the tree. The scan uses source counts
 * rather than a clock, so the same document meets the same budget on every machine.
 */
import { fromMarkdown, type Handle } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import type { Definition, Image, Link, LinkReference, Root, RootContent } from "mdast";
import { extractMarkdownLinkSpans, resolveConceptId, type RawLink } from "./links.js";
import { okfValuesEqual } from "./okf-authored-values.js";
import type { ConceptId } from "./types.js";

export const MAX_MARKDOWN_CHARS = 262_144;

/** Sum over blank-line blocks of (ASCII punctuation + 2 per line, `]` counting twice) squared. Real files peak near 3.8e8. */
export const MAX_BLOCK_SCORE = 4.4e8;
/** Emphasis markers in one block, which bounds inline nesting. */
export const MAX_BLOCK_EMPHASIS = 4_000;
/** Sum over blocks of emphasis markers squared. */
export const MAX_EMPHASIS_SCORE = 1e8;
/** Document totals. */
export const MAX_PIPES = 25_000;
export const MAX_LINE_MARKERS = 14_000;
export const MAX_TABLES = 2_500;
/** Container markers on one line, and the characters before the last of them. */
export const MAX_LINE_NESTING = 64;
export const MAX_LINE_PREFIX = 512;

/** One block quote, list or footnote marker at the current position of a line. */
const CONTAINER_MARKER = />|[-+*](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)|\[\^[^[\]\s]+\]:/my;

function withinParseLimits(source: string): boolean {
  let emphasisSum = 0, score = 0, block = 0, emphasis = 0, pipes = 0, markers = 0, tables = 0;
  let lineStart = 0, linePipes = 0, lineDashes = 0, blank = true, delimiterRow = true;
  for (let i = 0; i <= source.length; i++) {
    const code = i < source.length ? source.charCodeAt(i) : 10;
    if (code === 13 && source.charCodeAt(i + 1) === 10) continue;
    if (code === 10 || code === 13) {
      let nesting = 0, prefix = 0, position = lineStart;
      for (;;) {
        while (source.charCodeAt(position) === 32 || source.charCodeAt(position) === 9) position++;
        CONTAINER_MARKER.lastIndex = position;
        if (!CONTAINER_MARKER.test(source)) break;
        position = CONTAINER_MARKER.lastIndex;
        prefix = position - lineStart;
        nesting++;
      }
      if (nesting > MAX_LINE_NESTING || prefix > MAX_LINE_PREFIX) return false;
      markers += nesting;
      if (delimiterRow && linePipes > 0 && lineDashes > 0) tables++;
      if (blank) {
        score += block * block;
        emphasisSum += emphasis * emphasis;
        block = 0;
        emphasis = 0;
      } else {
        block += 2;
      }
      lineStart = i + 1;
      linePipes = lineDashes = 0;
      blank = delimiterRow = true;
      continue;
    }
    if (code === 32 || code === 9) continue;
    blank = false;
    if (code === 124) linePipes++, pipes++;
    else if (code === 45) lineDashes++;
    else if (code !== 58 && code !== 62) delimiterRow = false;
    const alphanumeric = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code >= 128;
    if (!alphanumeric) block += code === 93 ? 2 : 1;
    if ((code === 42 || code === 95 || code === 126) && ++emphasis > MAX_BLOCK_EMPHASIS) return false;
  }
  // One combined check, so a document can't sit just under every limit at once.
  return (emphasisSum + emphasis * emphasis) / MAX_EMPHASIS_SCORE + (score + block * block) / MAX_BLOCK_SCORE
    + (markers / MAX_LINE_MARKERS) ** 2 + (tables / MAX_TABLES) ** 2 + (pipes / MAX_PIPES) ** 2 <= 1;
}

/** Whether an error means the call stack ran out, as each engine reports it. */
export function isCallStackExhausted(error: unknown): boolean {
  return error instanceof Error
    && (error.name === "RangeError" || error.name === "InternalError")
    && /call stack|recursion/i.test(error.message);
}

/** The parse tree, or null when the document is over the limit. */
export function parseWithinLimits(source: string): Root | null {
  return parseMarkdownTree(source);
}

// Micromark consumes a leading BOM before counting offsets. Keep all returned offsets
// in the original JS string, including the token ranges captured during parsing.
function sourceOrigin(source: string): number {
  return source.charCodeAt(0) === 0xfeff ? 1 : 0;
}

function parseMarkdownTree(source: string, destination?: Handle): Root | null {
  if (source.length > MAX_MARKDOWN_CHARS || !withinParseLimits(source)) return null;
  try {
    const syntax = gfmFromMarkdown();
    // Capture the authored range before the parser discards spelling and delimiters.
    if (destination) syntax.push({ exit: { resourceDestination: destination, definitionDestination: destination } });
    const root = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [syntax] });
    const origin = sourceOrigin(source);
    if (origin) {
      for (const { node } of markdownNodes(root)) {
        const pos = node.position;
        if (!pos) continue;
        node.position = {
          start: { ...pos.start, offset: pos.start.offset! + origin },
          end: { ...pos.end, offset: pos.end.offset! + origin },
        };
      }
    }
    return root;
  } catch (error) {
    // A constrained host degrades the same way. Any other error is a defect and stays visible.
    if (isCallStackExhausted(error)) return null;
    throw error;
  }
}

type MarkdownNode = Root | RootContent;

function* markdownNodes(root: Root): Generator<{ node: MarkdownNode; depth: number }> {
  const pending = [{ node: root as MarkdownNode, depth: 0 }];
  while (pending.length > 0) {
    const row = pending.pop()!;
    yield row;
    const { node, depth } = row;
    if ("children" in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push({ node: node.children[i]!, depth: depth + 1 });
    }
  }
}

function rememberDefinition(definitions: Map<string, Definition>, node: MarkdownNode): void {
  if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
}

export interface MarkdownSource {
  readonly text: string;
  parse(): Root | null;
}

export interface MarkdownRevision {
  before: MarkdownSource;
  after: MarkdownSource;
}

/** Reuse one bounded parse when inspecting links and meaning for a candidate. */
export function markdownSource(text: string): MarkdownSource {
  let parsed: Root | null | undefined;
  return {
    text,
    parse: () => {
      if (parsed === undefined) parsed = parseWithinLimits(text);
      return parsed;
    },
  };
}

/** A reference has one occurrence per use but only its first definition owns the URL. */
function authoredLinks(root: Root) {
  const definitions = new Map<string, Definition>();
  const links: Array<Link | LinkReference> = [];
  for (const { node } of markdownNodes(root)) {
    rememberDefinition(definitions, node);
    if (node.type === "link" || node.type === "linkReference") links.push(node);
  }
  return { links, owner: (link: Link | LinkReference) => link.type === "link" ? link : definitions.get(link.identifier) };
}

export interface Destination {
  hrefStart: number;
  hrefEnd: number;
  /** Original spelling for the splice, decoded URL for resolution. */
  href: string;
  url: string;
  usage: "link" | "image" | "autolink" | "shared" | "reference_definition" | "in_code";
}

/** A single bounded parse, retaining exact destination spans for source-preserving edits. */
export function parseWithLinkPositions(body: string) {
  const positions = new Map<Link | Image | Definition, [number, number]>();
  const origin = sourceOrigin(body);
  const root = parseMarkdownTree(body, function(token) {
    const node = this.stack.at(-1);
    if (node?.type !== "link" && node?.type !== "image" && node?.type !== "definition") return;
    const start = origin + token.start.offset;
    const inset = body[start] === "<" ? 1 : 0;
    positions.set(node, [start + inset, origin + token.end.offset - inset]);
  });
  return root ? { root, positions } : null;
}

/** One editable destination per inline link or definition, even with repeated references. */
export function markdownDestinations(body: string): Destination[] | null {
  if (!body.includes("[") && !/<okf:/i.test(body)) return [];
  const destinations: Destination[] = [];
  const parsed = parseWithLinkPositions(body);
  if (!parsed) return null;
  const { root, positions } = parsed;
  const { links, owner } = authoredLinks(root);
  const used = new Set(links.map(owner));
  const images = new Set<string>();
  for (const { node } of markdownNodes(root)) {
    if (node.type === "imageReference") images.add(node.identifier);
    if (node.type === "link" && !positions.has(node) && /^okf:/i.test(node.url)) {
      const hrefStart = node.position!.start.offset! + 1, hrefEnd = node.position!.end.offset! - 1;
      destinations.push({ hrefStart, hrefEnd, href: body.slice(hrefStart, hrefEnd), url: node.url, usage: "autolink" });
    }
    if (node.type === "code" || node.type === "inlineCode") {
      // Keep reporting literal examples in the receipt. They are never edit candidates.
      const start = node.position!.start.offset!;
      for (const span of extractMarkdownLinkSpans(body.slice(start, node.position!.end.offset))) {
        destinations.push({ href: span.href, url: span.href, hrefStart: start + span.hrefStart, hrefEnd: start + span.hrefEnd, usage: "in_code" });
      }
    }
  }
  for (const [node, [hrefStart, hrefEnd]] of positions) {
    // The parser can discard inline syntax, e.g. links inside an image description.
    if (node.type === "link" && !used.has(node)) continue;
    let usage: Destination["usage"] = "link";
    if (node.type === "image") usage = "image";
    if (node.type === "definition") {
      if (!used.has(node)) usage = "reference_definition";
      else if (images.has(node.identifier)) usage = "shared";
    }
    destinations.push({ hrefStart, hrefEnd, href: body.slice(hrefStart, hrefEnd), url: node.url, usage });
  }
  return destinations;
}

/** Read authored inline and reference links, excluding images, code and unused definitions. */
export function readCommonMarkLinks(source: string | MarkdownSource): Array<RawLink & { start: number; end: number }> | null {
  const markdown = typeof source === "string" ? markdownSource(source) : source;
  if (!markdown.text.includes("[")) return [];
  const root = markdown.parse();
  if (!root) return null;
  const { links, owner } = authoredLinks(root);
  return links.flatMap((link) => {
    const href = owner(link)?.url;
    if (href === undefined) return [];
    const start = link.position?.start.offset;
    const end = link.position?.end.offset;
    if (start === undefined || end === undefined) throw new Error("Markdown link has no source position.");
    const textStart = link.children[0]?.position?.start.offset;
    const textEnd = link.children.at(-1)?.position?.end.offset;
    return [{ href, start, end, text: textStart === undefined || textEnd === undefined ? "" : markdown.text.slice(textStart, textEnd) }];
  });
}

function linkDestination(id: ConceptId, href: string): string | { id: ConceptId; suffix: string } {
  const target = resolveConceptId(id, href, "0.3");
  if (target === null) return href;
  return { id: target, suffix: href.match(/[?#][\s\S]*$/)?.[0] ?? "" };
}

function nodeMeaning(
  id: ConceptId, node: MarkdownNode, definitions: ReadonlyMap<string, Definition>,
): Record<string, unknown> {
  if (node.type === "link" || node.type === "image") {
    return { type: node.type, url: linkDestination(id, node.url), title: node.title ?? null,
      ...(node.type === "image" ? { alt: node.alt ?? null } : {}) };
  }
  if (node.type === "linkReference" || node.type === "imageReference") {
    const reference = definitions.get(node.identifier);
    if (reference) {
      return { type: node.type === "linkReference" ? "link" : "image",
        url: linkDestination(id, reference.url), title: reference.title ?? null,
        ...(node.type === "imageReference" ? { alt: node.alt ?? null } : {}) };
    }
  }
  if (node.type === "text") return { type: node.type, value: node.value.replace(/[\t\r\n ]+/g, " ") };
  const properties: Record<string, unknown> = { ...node };
  delete properties.position;
  delete properties.children;
  return properties;
}

function markdownMeaning(id: ConceptId, root: Root): Generator<readonly [number, Record<string, unknown>]> | null {
  const definitions = new Map<string, Definition>();
  for (const { node } of markdownNodes(root)) {
    // Inline HTML can change how adjacent Markdown text interprets whitespace, such as in <pre>.
    if (node.type === "html") return null;
    rememberDefinition(definitions, node);
  }
  return (function* () {
    for (const { node, depth } of markdownNodes(root)) {
      if (node.type !== "definition") yield [depth, nodeMeaning(id, node, definitions)] as const;
    }
  })();
}

/** A repaired spelling can keep trust only when both bodies have demonstrably equal meaning. */
export function sameMarkdownMeaning(id: ConceptId, before: MarkdownSource, after: MarkdownSource): boolean {
  const previous = before.parse();
  const candidate = after.parse();
  if (!previous || !candidate) return false;
  const prior = markdownMeaning(id, previous);
  const next = markdownMeaning(id, candidate);
  if (!prior || !next) return false;
  for (const node of prior) {
    if (!okfValuesEqual(node, next.next().value)) return false;
  }
  return next.next().done === true;
}
