// Shared by static sites and browser consumers. Keep this entry free of I/O and runtime imports.
/** One link row: `- [title](url): description`. */
export interface LlmsTxtItemV1 {
  readonly title: string;
  /** `https://` URL or a same-origin path starting with one `/`. */
  readonly url: string;
  readonly description?: string;
}

/** One `## title` section. A section with no Markdown and no items is omitted. */
export interface LlmsTxtSectionV1 {
  readonly title: string;
  /**
   * Caller-owned Markdown emitted verbatim under the heading, before any items. Headings (ATX or
   * setext), thematic breaks, code fences, and HTML blocks are refused, so it cannot swallow or
   * restructure later sections. Inline links inside it are not checked; they are the caller's.
   */
  readonly markdown?: string;
  readonly items?: readonly LlmsTxtItemV1[];
  /** Emit this section only in the full variant (llms-full.txt), not in llms.txt. */
  readonly fullOnly?: boolean;
}

export interface LlmsTxtV1 {
  readonly title: string;
  /** The `> summary` blockquote. */
  readonly summary?: string;
  /** RFC 3339 date or date-time the content describes, emitted as `As of <value>.` */
  readonly asOf?: string;
  /** One-line paragraphs emitted after the summary and before the sections. */
  readonly details?: readonly string[];
  readonly sections: readonly LlmsTxtSectionV1[];
}

export interface LlmsTxtRenderOptionsV1 {
  /** Render llms-full.txt: include `fullOnly` sections. Default: llms.txt without them. */
  readonly full?: boolean;
  /** Also admit explicit ./ links for a directory deployed at an unknown base path. */
  readonly relativePaths?: boolean;
}

export interface AgentDiscoveryLinksV1 {
  /** The page's Markdown alternate, for example `/bundle/<id>.md`. */
  readonly markdownHref?: string;
  /** The site's llms.txt, advertised with `rel="describedby"`. */
  readonly llmsTxtHref?: string;
}

const encoder = new TextEncoder();
/* C0 controls other than tab, line feed, vertical tab, form feed, and carriage return (which are
 * whitespace and collapse), plus DEL. */
const CONTROL = /[\u0000-\u0008\u000E-\u001F\u007F]/u;
/* Any numeric reference, with or without `;` (an HTML attribute decodes `&#47` too, and some
 * Markdown renderers copy the destination into `href` unescaped), and any named reference. */
const ENTITY = /&(?:#|[A-Za-z][A-Za-z0-9]*;)/u;
const URL_CONTROL = /[\u0000-\u001F\u007F-\u009F]/u;
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2})))?$/u;
/* Block shapes that would let caller Markdown restructure the file: ATX and setext headings, code
 * fences (an unclosed one swallows every later section), and HTML blocks (`<!--`, `<script>`, ...). */
const STRUCTURAL_MARKDOWN: ReadonlyArray<{ pattern: RegExp; shape: string }> = [
  { pattern: /^ {0,3}#{1,6}(?:[ \t]|$)/mu, shape: "a heading" },
  { pattern: /^ {0,3}(?:=+|-+)[ \t]*$/mu, shape: "a setext heading underline or thematic break" },
  { pattern: /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/mu, shape: "a thematic break" },
  { pattern: /^ {0,3}(?:`{3,}|~{3,})/mu, shape: "a code fence" },
  { pattern: /^ {0,3}</mu, shape: "an HTML block" },
];

function fail(message: string): never {
  throw new TypeError(message);
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string") fail(`${field} must be a string`);
  if (CONTROL.test(value)) fail(`${field} contains a control character`);
  return value;
}

/** Collapse a display string onto one line; llms.txt rows are line oriented. */
function text(value: unknown, field: string): string {
  return string(value, field)
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Section links allow inline Markdown. Flat directory titles are literal text. */
function label(value: unknown, field: string): string {
  return text(value, field).replace(/[\\[\]]/gu, (c) => "\\" + c);
}

function literal(value: unknown, field: string): string {
  return label(value, field).replace(/[<>]/gu, (c) => "\\" + c);
}

function required(value: string, field: string): string {
  if (!value) fail(`${field} must be a non-empty string`);
  return value;
}

/**
 * Admit an `https://` URL or a same-origin path. A path must start with exactly one `/`, so
 * `//host` and `/\host` (which browsers treat as another origin) are refused.
 */
function url(value: unknown, field: string, relativePaths = false): string {
  if (typeof value !== "string" || !value) fail(`${field} must be a non-empty string`);
  if (URL_CONTROL.test(value)) fail(`${field} contains a control character`);
  // WHATWG URL reads `\` as `/`, while Markdown reads it as an escape, so the two would disagree on
  // the host. Refuse it rather than pick one reading.
  if (value.includes("\\")) fail(`${field} must not contain a backslash`);
  // Markdown decodes entity references in a link destination (`/&#47;host` reads as `//host`), and
  // a browser decodes `&#47` in an attribute, so entity-shaped sequences are refused. A bare `&`, as
  // in a query string, is kept as written.
  if (ENTITY.test(value)) fail(`${field} must not contain an entity reference`);
  if (relativePaths && value.startsWith("./")) return value;
  if (value.startsWith("/")) {
    if (value[1] === "/" || value[1] === "\\") fail(`${field} must be an https URL or a same-origin path`);
    return value;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail(`${field} must be an https URL or a same-origin path`);
  }
  if (!/^https:\/\//iu.test(value) || parsed.protocol !== "https:" || !parsed.hostname) {
    fail(`${field} must be an https URL or a same-origin path`);
  }
  if (parsed.username || parsed.password) fail(`${field} must not carry credentials`);
  return value;
}

/** Characters that would end or break a Markdown link destination are percent-encoded. */
function linkDestination(value: unknown, field: string, relativePaths: boolean): string {
  return url(value, field, relativePaths).replace(
    /[ ()<>]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * A paragraph must stay a paragraph: a leading block-start character (heading, quote, list, rule,
 * setext underline, fence, HTML, table, link reference definition) is backslash-escaped, and an ordered-list marker has its
 * `.` or `)` escaped.
 */
function paragraph(value: string): string {
  if (/^[#>+*\-=`~<|_]/u.test(value) || /^\[[^\]]*\]:/u.test(value)) return `\\${value}`;
  return value.replace(/^(\d+)([.)])/u, "$1\\$2");
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** RFC 3339 `full-date` or `date-time` (seconds required, offset required), with range checks. */
function rfc3339(value: string): boolean {
  const match = RFC3339.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, offsetHour, offsetMinute] = match.map(Number);
  if (month! < 1 || month! > 12 || day! < 1 || day! > DAYS_IN_MONTH[month! - 1]!) return false;
  if (month === 2 && day === 29 && !(year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0)))
    return false;
  if (match[4] !== undefined && (hour! > 23 || minute! > 59 || second! > 60)) return false;
  if (match[7] !== undefined && (offsetHour! > 23 || offsetMinute! > 59)) return false;
  return true;
}

function markdownBlock(value: unknown, field: string): string {
  const markdown = string(value, field);
  if (markdown.includes("\r")) fail(`${field} must use line feeds`);
  for (const { pattern, shape } of STRUCTURAL_MARKDOWN) {
    if (pattern.test(markdown)) fail(`${field} must not contain ${shape}`);
  }
  return markdown.replace(/^(?:[ \t]*\n)+/u, "").trimEnd();
}

function list<T>(value: unknown, field: string): readonly T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  return value as readonly T[];
}

function linkRows(items: unknown, field: string, format = label, relativePaths = false): string[] {
  return list<LlmsTxtItemV1>(items, field).map((item, itemIndex) => {
    const itemField = `${field}[${itemIndex}]`;
    if (item === null || typeof item !== "object") fail(`${itemField} must be an object`);
    const itemTitle = required(format(item.title, `${itemField}.title`), `${itemField}.title`);
    const destination = linkDestination(item.url, `${itemField}.url`, relativePaths);
    const description =
      item.description === undefined ? "" : text(item.description, `${itemField}.description`);
    return `- [${itemTitle}](${destination})${description ? `: ${description}` : ""}`;
  });
}

/** Plain page titles in selection order, without section headings. */
export function renderPageDirectory(title: string, items: readonly LlmsTxtItemV1[]): string {
  const rows = linkRows(items, "items", literal);
  return [`# ${required(literal(title, "title"), "title")}`, "", ...rows, ""].join("\n");
}

/**
 * Render llms.txt, or with `{ full: true }` llms-full.txt, as exact UTF-8 bytes.
 *
 * Layout: `# title`, then `> summary`, `As of ...`, and the detail paragraphs, then each non-empty
 * section as `## title` followed by its Markdown and its `- [title](url): description` rows. Blocks
 * are separated by one blank line and the file ends with one line feed. Titles, summaries,
 * descriptions, and details are collapsed onto one line; link titles are escaped. Deterministic: the
 * same input always produces the same bytes.
 *
 * The full variant is the same document with the `fullOnly` sections included. The index usually
 * links the full file from an `Optional` section.
 */
export function renderLlmsTxtV1(input: LlmsTxtV1, options: LlmsTxtRenderOptionsV1 = {}): Uint8Array {
  if (input === null || typeof input !== "object") fail("llms.txt input must be an object");
  if (options === null || typeof options !== "object") fail("llms.txt options must be an object");
  if (options.full !== undefined && typeof options.full !== "boolean") fail("full must be a boolean");
  if (options.relativePaths !== undefined && typeof options.relativePaths !== "boolean") fail("relativePaths must be a boolean");
  const lines = [`# ${required(text(input.title, "title"), "title")}`];
  if (input.summary !== undefined) {
    const summary = text(input.summary, "summary");
    if (summary) lines.push("", `> ${summary}`);
  }
  if (input.asOf !== undefined) {
    const asOf = string(input.asOf, "asOf");
    if (!rfc3339(asOf)) fail("asOf must be an RFC 3339 date, or date-time with seconds and an offset");
    lines.push("", `As of ${asOf}.`);
  }
  list<string>(input.details, "details").forEach((detail, index) => {
    lines.push("", paragraph(required(text(detail, `details[${index}]`), `details[${index}]`)));
  });
  if (!Array.isArray(input.sections)) fail("sections must be an array");
  list<LlmsTxtSectionV1>(input.sections, "sections").forEach((section, index) => {
    const field = `sections[${index}]`;
    if (section === null || typeof section !== "object") fail(`${field} must be an object`);
    const title = required(text(section.title, `${field}.title`), `${field}.title`);
    if (section.fullOnly !== undefined && typeof section.fullOnly !== "boolean")
      fail(`${field}.fullOnly must be a boolean`);
    const markdown =
      section.markdown === undefined ? "" : markdownBlock(section.markdown, `${field}.markdown`);
    const rows = linkRows(section.items, `${field}.items`, label, options.relativePaths === true);
    if (section.fullOnly && !options.full) return;
    if (!markdown && !rows.length) return;
    lines.push("", `## ${title}`);
    if (markdown) lines.push("", markdown);
    if (rows.length) lines.push("", ...rows);
  });
  return encoder.encode(`${lines.join("\n")}\n`);
}

function escapeAttribute(value: string): string {
  return value.replace(
    /[&<>"']/gu,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );
}

/**
 * The page-head links that point an agent at this page's Markdown and at the site's llms.txt:
 * `<link rel="alternate" type="text/markdown" href="...">` then `<link rel="describedby" href="...">`.
 * Either may be omitted; with neither the result is `""`. Values are escaped for an attribute.
 */
export function renderAgentDiscoveryLinksV1(links: AgentDiscoveryLinksV1): string {
  if (links === null || typeof links !== "object") fail("agent discovery links must be an object");
  let html = "";
  if (links.markdownHref !== undefined) {
    html += `<link rel="alternate" type="text/markdown" href="${escapeAttribute(url(links.markdownHref, "markdownHref"))}">`;
  }
  if (links.llmsTxtHref !== undefined) {
    html += `<link rel="describedby" href="${escapeAttribute(url(links.llmsTxtHref, "llmsTxtHref"))}">`;
  }
  return html;
}
