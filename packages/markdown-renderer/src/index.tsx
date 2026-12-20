/**
 * The shared doc render pipeline — the SECURITY BOUNDARY: untrusted
 * bundle markdown renders in the SHELL ORIGIN. Three belts, each independently sufficient for its
 * class:
 *
 *  1. `mdast-util-from-markdown` (+gfm) parses with dangerous HTML OFF — a raw-HTML run in the
 *     body becomes an mdast `html` node, which this module renders as ESCAPED TEXT, never markup.
 *  2. CLOSED CONSTRUCTION: mdast nodes map DIRECTLY to React elements — there is no HTML-string
 *     intermediate, no DOM-parsing of content, and no direct HTML injection (React's dangerous
 *     inner-HTML prop is banned by the grep gate in markdown-render-gate.test.ts). The
 *     "allowlist" is the closed switch below; unknown node types render as their text content.
 *     React auto-escapes children and attributes.
 *  3. The shell's own asset CSP (`ui-server/src/assets.ts`, `script-src 'self'`) blocks inline
 *     script, event-handler attributes, and `javascript:` navigation even under a hypothetical
 *     bypass of belts 1–2.
 *
 * THE INVARIANT (pinned red by markdown.test.tsx + static.test.mjs + external-links.test.mjs): a
 * raw markdown href/src NEVER reaches a DOM attribute. An interactive resolved link gets a route
 * built from `resolveConceptId`; the inert profile gets only that normalized id in
 * `data-aslite-doc-id`. A same-page fragment of the strict anchor shape is named only by
 * `data-aslite-fragment` ({@link admitFragment}) on an otherwise inert span. An admitted external
 * link's href is the CANONICAL SERIALIZATION of a URL the host's {@link ExternalLinkPolicy} admitted
 * ({@link admitExternalLink}), never the raw string. Everything else the resolver rejects (external
 * URLs the policy refuses, `javascript:`/`data:`/any non-`https:` scheme, non-`.md`, reserved files)
 * renders as inert text.
 * Images are inert by default; a trusted inert/static host may admit exact local asset paths.
 *
 * RESOURCE BOUNDS: body bytes capped ({@link MAX_BODY_CHARS}, with an honest truncation notice —
 * the AXI `read` truncation's human analog), parsing limited ({@link parseWithinLimits}, a
 * document over the limit renders as source text) and the walk bounded ({@link MAX_NODES} nodes,
 * {@link MAX_DEPTH} depth) — a pathological doc degrades, never hangs the trusted tab.
 */
import type { MouseEvent, ReactNode } from "react";
import type { AlignType, Link, Node, Parent, Root, RootContent } from "mdast";
import { resolveConceptId } from "@superbee/core/links";
import { MAX_MARKDOWN_CHARS, parseWithinLimits, parseWithLinkPositions } from "@superbee/core/markdown-syntax";
import type { ExternalLinkPolicy } from "./external-link-policy.js";

export type { ExternalLinkPolicy } from "./external-link-policy.js";

/**
 * The renderer's one concept-link resolver. Any `okf:` href is a cross-bundle reference with no
 * renderer route yet, so it is never a local concept: `okf:beers/y.md` (no `//`) would otherwise
 * resolve as the relative path `okf:beers/y.md` and carry the raw scheme into an attribute.
 */
function renderableConceptId(fromId: string, raw: string, edition?: string): string | null {
  if (/^okf:/i.test(raw.trim())) return null;
  return resolveConceptId(fromId, raw, edition);
}

/** Body cap before parsing (chars ≈ bytes for the ASCII-dominant common case; honest notice on cut). */
export const MAX_BODY_CHARS = MAX_MARKDOWN_CHARS;
/** Maximum mdast nodes rendered before the walk stops with a notice. */
export const MAX_NODES = 20_000;
/** Maximum nesting depth rendered before a subtree collapses to text. */
export const MAX_DEPTH = 40;

export interface RenderedMarkdown {
  element: ReactNode;
  /** True when the body was cut at {@link MAX_BODY_CHARS}, the body was over the parse limit, or the walk hit {@link MAX_NODES}. */
  bounded: boolean;
  /**
   * The bounds this render actually applied, after defaulting and clamping. Reported so the
   * OMITTED-option path is pinnable without building a fixture at the production size: a test
   * asserts an unlimited call resolves to the constants. Without it, the production fallback could
   * be changed to `Infinity` with every bounds test still green (found in review).
   */
  limits: { maxBodyChars: number; maxNodes: number };
}

export interface RenderOptions {
  /** The doc whose body this is — the resolver's `fromId` basis for relative links. */
  fromId: string;
  /** Shell navigation for a RESOLVED doc link (the only thing a link can do). */
  onNavigateDoc: (id: string) => void;
  /** Trusted host route builder for a resolved concept ID. Return a same-origin root-relative,
   * query, or fragment URL. Used for normal links, including new-tab navigation. */
  hrefForDoc?: (id: string) => string;
  /** Interactive for the shell reader; inert for serialized fragments crossing into a View. */
  profile?: "interactive" | "inert";
  /**
   * Which external links render as real anchors. Absent or unknown means `none`, so every external
   * target stays inert. Only `https:` targets with no userinfo can ever be admitted. See
   * {@link ExternalLinkPolicy} and {@link admitExternalLink}; both profiles honor the option.
   */
  externalLinks?: ExternalLinkPolicy;
  /** Exact canonical /assets image paths admitted by a trusted static-presentation host.
   * Honored only by the inert profile. The host owns frozen bytes, MIME and serving policy;
   * this renderer performs no loading and never treats SVG bytes as inline markup. */
  imageAssets?: readonly string[];
  /** Resolve a concept id to its title, for the inline "verb → title" edge rows (falls back to the id). */
  titleFor?: (conceptId: string) => string | undefined;
  /**
   * Resource bounds, defaulting to {@link MAX_BODY_CHARS}/{@link MAX_NODES}. A TEST SEAM: degrading
   * at a budget is behavior independent of how big the budget is, so a test asserts it at a small
   * one instead of building a fixture sized off the production constant (20K nodes parsed + walked
   * ran ~1s locally and timed out against vitest's 5s default on a loaded runner). Production
   * callers omit these; that the omitted case really uses the constants is itself pinned.
   *
   * ONLY EVER TIGHTENS. This module is a resource-security boundary, so the seam cannot be used to
   * relax it: an override above the production maximum is clamped down to it, and a non-finite or
   * non-positive value ({@link resolveBound}) falls back to the maximum rather than disabling the
   * guard. NaN is the one that matters — `count >= NaN` is always false, so an unclamped NaN would
   * silently remove the walk bound entirely.
   */
  limits?: { maxBodyChars?: number; maxNodes?: number };
}

/**
 * Resolve one requested bound against its production maximum. FAIL CLOSED in every direction the
 * seam could weaken the boundary: absent, non-finite (NaN/Infinity), or non-positive all yield the
 * maximum, and a finite request is clamped down to it. So an override can only ever tighten.
 */
function resolveBound(requested: number | undefined, max: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested < 1) return max;
  return Math.min(Math.floor(requested), max);
}

const MAX_STATIC_IMAGE_ASSETS = 4_096;
const STATIC_IMAGE_PATH = /^\/assets\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|avif|svg)$/;

/** The lookup contains only caller-admitted canonical paths. A Markdown target may select an
 * exact entry but can never supply an alternate URL, query, fragment or traversal spelling. */
function staticImageLookup(options: RenderOptions): ReadonlyMap<string, string> {
  const lookup = new Map<string, string>();
  if (options.profile !== "inert" || options.imageAssets === undefined) return lookup;
  if (!Array.isArray(options.imageAssets) || options.imageAssets.length > MAX_STATIC_IMAGE_ASSETS) {
    throw new TypeError("static image asset inventory must be a bounded array");
  }
  for (const path of options.imageAssets) {
    if (typeof path !== "string" || path.length > 2_048 || path.trim() !== path || !STATIC_IMAGE_PATH.test(path)) {
      throw new TypeError("static image asset paths must be canonical local image paths");
    }
    lookup.set(path, path);
  }
  return lookup;
}

/** Flatten a node's text content — the inert fallback for unknown/rejected constructs. */
function textOf(root: Node, separator = ""): string {
  // Iterative because inline nesting can run far deeper than the walk's depth bound.
  const parts: string[] = [];
  const pending: Node[] = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "html") {
      parts.push((node as { value?: string }).value ?? "");
      continue;
    }
    const children = (node as Partial<Parent>).children;
    if (!Array.isArray(children)) continue;
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
  }
  return parts.join(separator);
}

/** Keep flattened AST semantics opaque to downstream text decorators. */
function renderTextFallback(node: Node, index: number): ReactNode {
  return <span key={index} className="doc-markdown-fallback">{textOf(node)}</span>;
}

/** A paragraph child with no visible content — inter-link whitespace or a soft/hard line break. */
function isBlankInline(node: Node): boolean {
  if (node.type === "break") return true;
  if (node.type === "text") return ((node as { value?: string }).value ?? "").trim() === "";
  return false;
}

/**
 * A "bare link block": a top-level paragraph whose ONLY content is CONCEPT links (plus inter-link
 * whitespace / breaks) — no prose. These are the doc's outbound edges authored as standalone
 * references; the reader renders them as an inline "verb → target-title" list ({@link renderEdgeList})
 * rather than as bare link words. Two guards keep the rendering faithful:
 *   - a link EMBEDDED in a sentence (any prose sibling) → NOT a bare block, renders as normal prose;
 *   - a link the resolver REJECTS (external URL, `#anchor`, non-`.md`) has no concept target to name,
 *     so its paragraph is NOT an edge block and renders unchanged.
 * Otherwise purely structural — it never reads the link text, so it needs no declared vocabulary
 * and handles undeclared verbs and plain concept citations alike. Pure — the unit-tested
 * discriminator.
 */
export function isBareLinkBlock(node: Node, fromId: string): boolean {
  if (node.type !== "paragraph") return false;
  let sawLink = false;
  for (const child of (node as Parent).children) {
    if (isBlankInline(child)) continue;
    if (child.type === "link" && renderableConceptId(fromId, (child as { url?: string }).url ?? "") !== null) {
      sawLink = true;
      continue;
    }
    // Prose text, an image, or a NON-concept link (external/anchor/non-.md — its only home is the
    // body) → not a bare concept-link block, leave the whole paragraph in place.
    return false;
  }
  return sawLink;
}

/** A fenced block's language, admitted only in a strictly-shaped class name (never arbitrary). */
function safeLanguageClass(lang: unknown): string | undefined {
  return typeof lang === "string" && /^[\w+-]{1,24}$/.test(lang) ? `doc-code-${lang}` : undefined;
}

/** WHATWG `URL` serializes every IPv4 form to dotted decimal and brackets every IPv6 host. */
function isIpLiteralHost(hostname: string): boolean {
  return hostname.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Normalize one allowlist entry through the same parser the link goes through, so the comparison
 * is between two `URL`-normalized host names. An entry that is not a bare host name (it carries a
 * scheme, port, path, query, userinfo, or an IP literal) admits nothing: the allowlist can only
 * name hosts, so a malformed entry fails closed instead of widening the match.
 */
function normalizeAllowedHost(entry: string): string | null {
  if (typeof entry !== "string" || entry === "" || /[\s/?#@:\\]/.test(entry)) return null;
  let url: URL;
  try {
    url = new URL(`https://${entry}/`);
  } catch {
    return null;
  }
  if (url.href !== `https://${url.hostname}/` || isIpLiteralHost(url.hostname)) return null;
  return url.hostname;
}

/**
 * The anchor-id shapes documentation adapters give body headings: generated slugs (which may start
 * with a digit, `_` or `-`) and authored ids. Nothing outside this character set is ever admitted.
 */
const SAFE_FRAGMENT = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]*$/;
const MAX_FRAGMENT_LENGTH = 200;
/** Every admitted character percent-encodes to at most three, so a longer raw target is refused undecoded. */
const MAX_RAW_FRAGMENT_LENGTH = 1 + 3 * MAX_FRAGMENT_LENGTH;

/**
 * THE ONLY PATH from a markdown link target to a same-page fragment. A fragment-only target
 * (`#some-heading`) has no concept to resolve, so it renders inert; when the decoded fragment has
 * the strict anchor-id shape, it is returned so the inert span can name it in
 * `data-aslite-fragment`, and an adapter that knows the page's heading anchors can link it. Any
 * other target, or a fragment outside that shape, returns null. The returned value is checked
 * against an allowlisted character set, so no markup, scheme, quote or whitespace can pass.
 */
export function admitFragment(raw: string): string | null {
  if (typeof raw !== "string" || !raw.startsWith("#") || raw.length > MAX_RAW_FRAGMENT_LENGTH) return null;
  let fragment: string;
  try {
    fragment = decodeURIComponent(raw.slice(1));
  } catch {
    return null;
  }
  return fragment.length <= MAX_FRAGMENT_LENGTH && SAFE_FRAGMENT.test(fragment) ? fragment : null;
}

/**
 * THE ONLY PATH from a markdown link target to an external href. Returns the canonical `URL`
 * serialization when the policy admits the target, else null (the caller renders inert text).
 * Any policy other than `"https"` or an object with a non-empty `hosts` array admits nothing.
 * Every admission requires that the raw string parses on its own (no base, so relative and
 * scheme-less targets fail), the scheme is `https:`, and there is no userinfo. `{ hosts }` also
 * requires the default port and a normalized host exactly equal to a normalized entry, so a
 * subdomain is refused and an IP literal cannot match, since no entry can name one. The returned
 * value is `url.href`, never the raw string, so the attribute always carries the parser's
 * serialization.
 */
export function admitExternalLink(raw: string, policy: ExternalLinkPolicy | undefined): string | null {
  const anyHost = policy === "https";
  const hosts = typeof policy === "object" && policy !== null ? policy.hosts : undefined;
  if (!anyHost && (!Array.isArray(hosts) || hosts.length === 0)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (anyHost) return url.href;
  if (url.port !== "") return null;
  for (const entry of hosts!) {
    if (normalizeAllowedHost(entry) === url.hostname) return url.href;
  }
  return null;
}

export function headingSlug(text: string): string {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "")
    .replace(/[^\w\s-]/g, "").trim().toLowerCase().replace(/[-\s]+/g, "-");
}

/** The shell supplies occupied names. Counters are scoped to a single body. */
export function headingIds(reserved: Iterable<string> = [], reservedPrefix?: string) {
  const taken = new Set(reserved);
  const next = new Map<string, number>();
  return (text: string, position: number) => {
    const slug = headingSlug(text) || "section-" + position;
    const base = reservedPrefix && slug.startsWith(reservedPrefix) ? "section-" + slug : slug;
    let id = base;
    let n = next.get(base) ?? 2;
    while (taken.has(id)) id = base + "-" + n++;
    if (reservedPrefix && id.startsWith(reservedPrefix)) throw new Error("Reserved heading ID");
    taken.add(id);
    next.set(base, n);
    return id;
  };
}

export interface PublicationOptions {
  fromId: string;
  edition: "0.2" | "0.3";
  hrefForDoc: (id: string, fragment?: string) => string;
  externalLinks?: ExternalLinkPolicy;
  limits?: RenderOptions["limits"];
  reservedIds?: readonly string[];
  reservedPrefix?: string;
}
/** Half-open UTF-16 offsets into the original body, excluding angle brackets and title. */
export interface PublicationLink {
  id: string;
  fragment?: string;
  start: number;
  end: number;
}

interface Publication {
  edition: PublicationOptions["edition"];
  hrefForDoc: PublicationOptions["hrefForDoc"];
  anchor: ReturnType<typeof headingIds>;
  headings: string[];
  links: PublicationLink[];
  positions: NonNullable<ReturnType<typeof parseWithLinkPositions>>["positions"];
}

function documentHref(id: string, state: WalkState, link?: Link): string {
  const { publication, options } = state;
  let href: string;
  if (publication) {
    const span = link && publication.positions.get(link);
    if (!link || !span || link.url.includes("?")) throw new Error("Unsupported link");
    const hash = link.url.indexOf("#");
    const fragment = hash < 0 ? undefined : admitFragment(link.url.slice(hash));
    if (fragment === null) throw new Error("Invalid section link");
    publication.links.push({ id, fragment, start: span[0], end: span[1] });
    href = publication.hrefForDoc(id, fragment);
  } else {
    href = options.hrefForDoc?.(id) ?? `?view=doc&id=${encodeURIComponent(id)}`;
  }
  const base = "https://renderer.invalid/";
  if (typeof href !== "string" || !/^[/?#]/.test(href) || href.startsWith("//")
    || /[\\\x00-\x20\x7f]/.test(href) || new URL(href, base).origin !== new URL(base).origin) {
    throw new Error("Document route must be a same-origin relative URL");
  }
  return href;
}

function navigateDoc(event: MouseEvent<HTMLAnchorElement>, id: string, options: RenderOptions): void {
  // Let the browser honor open-in-new-tab/window gestures using the host-supplied href.
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  options.onNavigateDoc(id);
}

interface WalkState {
  count: number;
  bounded: boolean;
  options: RenderOptions;
  publication?: Publication;
  imageAssets: ReadonlyMap<string, string>;
  maxNodes: number;
  insideLink: boolean;
}

function renderChildren(node: Parent, state: WalkState, depth: number): ReactNode[] {
  return node.children.map((child, index) => renderNode(child, state, depth + 1, index));
}

/** One table row of `th`/`td` cells with gfm alignment mapped to a class, never a style string. */
function renderTableRow(row: Parent, state: WalkState, depth: number, index: number, header: boolean, align: AlignType[]): ReactNode {
  return (
    <tr key={index}>
      {row.children.map((cell, cellIndex) => {
        const Tag = header ? "th" : "td";
        const alignment = align[cellIndex];
        return (
          <Tag key={cellIndex} className={alignment ? `doc-cell-${alignment}` : undefined}>
            {renderChildren(cell as Parent, state, depth + 1)}
          </Tag>
        );
      })}
    </tr>
  );
}

function renderNode(node: RootContent | Node, state: WalkState, depth: number, index: number): ReactNode {
  if (state.count >= state.maxNodes) {
    state.bounded = true;
    return null;
  }
  state.count++;
  if (depth > MAX_DEPTH) {
    state.bounded = true;
    return renderTextFallback(node, index);
  }

  const { publication } = state;
  switch (node.type) {
    case "text": {
      const text = (node as { value: string }).value;
      if (publication && text.includes("[[")) throw new Error("Unsupported wiki link");
      return text;
    }
    case "paragraph":
      return <p key={index}>{renderChildren(node as Parent, state, depth)}</p>;
    case "heading": {
      const id = publication?.anchor(textOf(node, " "), publication.headings.length + 1);
      if (id !== undefined) {
        if (admitFragment("#" + id) !== id) throw new Error("Invalid heading ID");
        publication?.headings.push(id);
      }
      const level = Math.min(Math.max((node as { depth: number }).depth, 1) + (publication ? 1 : 0), 6);
      const Tag = `h${level}` as "h1";
      return <Tag key={index} id={id}>{renderChildren(node as Parent, state, depth)}</Tag>;
    }
    case "emphasis":
      return <em key={index}>{renderChildren(node as Parent, state, depth)}</em>;
    case "strong":
      return <strong key={index}>{renderChildren(node as Parent, state, depth)}</strong>;
    case "delete":
      return <del key={index}>{renderChildren(node as Parent, state, depth)}</del>;
    case "inlineCode":
      return (
        <code key={index}>{(node as { value: string }).value}</code>
      );
    case "code": {
      const language = safeLanguageClass((node as { lang?: unknown }).lang);
      return (
        <pre key={index} className="doc-code">
          <code className={language}>{(node as { value: string }).value}</code>
        </pre>
      );
    }
    case "blockquote":
      return <blockquote key={index}>{renderChildren(node as Parent, state, depth)}</blockquote>;
    case "list": {
      const ordered = (node as { ordered?: boolean }).ordered === true;
      const start = (node as { start?: number }).start;
      return ordered ? (
        <ol key={index} start={typeof start === "number" ? start : undefined}>
          {renderChildren(node as Parent, state, depth)}
        </ol>
      ) : (
        <ul key={index}>{renderChildren(node as Parent, state, depth)}</ul>
      );
    }
    case "listItem": {
      const checked = (node as { checked?: boolean | null }).checked;
      return (
        <li key={index} className={typeof checked === "boolean" ? "doc-task-item" : undefined}>
          {typeof checked === "boolean" && (
            state.options.profile === "inert"
              ? <span className="doc-task-marker">{checked ? "☑" : "☐"}</span>
              : <input type="checkbox" disabled checked={checked} readOnly />
          )}
          {renderChildren(node as Parent, state, depth)}
        </li>
      );
    }
    case "thematicBreak":
      return <hr key={index} />;
    case "break":
      return <br key={index} />;
    case "link": {
      // THE INVARIANT: every href below is BUILT from the resolver's output or from the link
      // policy's canonical serialization. `node.url` (raw markdown) is consulted only as their
      // INPUT and never reaches an attribute. The resolver is asked first; the policy sees only
      // targets it rejects, so a concept link can never be rerouted off the bundle.
      const raw = (node as { url?: string }).url ?? "";
      const resolved = publication && raw.startsWith("#")
        ? state.options.fromId
        : renderableConceptId(state.options.fromId, raw, publication?.edition);
      const insideLink = state.insideLink;
      state.insideLink = true;
      const children = renderChildren(node as Parent, state, depth);
      state.insideLink = insideLink;
      if (resolved === null) {
        // A browser can't nest anchors, and an anchor with no words is a stop with no name.
        const hasContent = /\S/.test(textOf(node)) || (node as Parent).children.some((child) => child.type === "image");
        const external = admitExternalLink(raw, state.options.externalLinks);
        if (external !== null && !insideLink && hasContent) {
          return (
            <a key={index} href={external} rel="noopener noreferrer" target="_blank" className="doc-link-external">
              {children}
            </a>
          );
        }
        if (publication) throw new Error("Unsupported link");
        const fragment = admitFragment(raw);
        return (
          <span
            key={index}
            className="doc-link-inert"
            data-aslite-fragment={fragment ?? undefined}
            title={state.options.profile === "inert" ? undefined : "external or unresolved target"}
          >
            {children}
          </span>
        );
      }
      if (!publication && state.options.profile === "inert") {
        return (
          <span key={index} className="doc-link-inert" data-aslite-doc-id={resolved}>
            {children}
          </span>
        );
      }
      return (
        <a
          key={index}
          href={documentHref(resolved, state, node as Link)}
          onClick={publication ? undefined : (event) => navigateDoc(event, resolved, state.options)}
        >
          {children}
        </a>
      );
    }
    case "image": {
      if (publication) throw new Error("Unsupported Markdown: image");
      const source = state.imageAssets.get((node as { url?: string }).url ?? "");
      if (source !== undefined) {
        return <img key={index} src={source} alt={(node as { alt?: string }).alt ?? ""}
          loading="lazy" decoding="async" referrerPolicy="no-referrer" />;
      }
      return (
        <span
          key={index}
          className="doc-link-inert"
          title={state.options.profile === "inert" ? undefined : "images render in a later version"}
        >
          [image{(node as { alt?: string }).alt ? `: ${(node as { alt?: string }).alt}` : ""}]
        </span>
      );
    }
    case "table": {
      const align = ((node as { align?: (AlignType | null)[] }).align ?? []) as AlignType[];
      const rows = (node as Parent).children;
      return (
        <div key={index} className="doc-table-wrap">
          <table>
            {rows.length > 0 && <thead>{renderTableRow(rows[0] as Parent, state, depth, 0, true, align)}</thead>}
            <tbody>
              {rows.slice(1).map((row, rowIndex) => renderTableRow(row as Parent, state, depth, rowIndex + 1, false, align))}
            </tbody>
          </table>
        </div>
      );
    }
    case "html":
      if (publication) throw new Error("Unsupported Markdown: " + node.type);
      // Belt 1: raw HTML is DATA. Rendered as literal text (React escapes it), never parsed.
      return (
        <span key={index} className="doc-raw-html">
          {(node as { value: string }).value}
        </span>
      );
    default:
      if (publication) throw new Error("Unsupported Markdown: " + node.type);
      // Unknown/unmapped node type (footnotes, definitions, future extensions): inert text.
      return renderTextFallback(node, index);
  }
}

/**
 * Render a run of bare concept-link paragraphs as one inline "verb → target-title" edge list, IN
 * PLACE — the doc reader's outbound relationships. `links` are the concept links collected from a
 * consecutive run of {@link isBareLinkBlock} paragraphs (authors write one edge per line, so the
 * run merges into a single aligned list). Each row shows the link's authored text (the relationship
 * verb) → the target's title, and navigates to the target. The target's title comes from `titleFor`
 * (the reader's head projection); a target with no title falls back to its id.
 */
function renderEdgeList(links: Node[], state: WalkState, index: number): ReactNode {
  const { fromId, titleFor } = state.options;
  const rows: ReactNode[] = [];
  for (let i = 0; i < links.length; i++) {
    // Each row counts against the walk budget, like renderNode — a hostile all-edges body degrades
    // (bounded) instead of rendering unboundedly past MAX_NODES.
    if (state.count >= state.maxNodes) {
      state.bounded = true;
      break;
    }
    state.count++;
    const to = renderableConceptId(fromId, (links[i] as { url?: string }).url ?? "");
    if (to === null) continue; // isBareLinkBlock guarantees resolvability; defensive
    const verb = textOf(links[i]!).trim();
    const target = titleFor?.(to) ?? to;
    if (state.options.profile === "inert") {
      rows.push(
        <span key={i} className="doc-edge-row" data-aslite-doc-id={to}>
          <span className="doc-edge-verb doc-markdown-fallback">{verb}</span>
          <span className="doc-edge-arrow" aria-hidden="true">→</span>
          <span className="doc-edge-target">{target}</span>
        </span>,
      );
      continue;
    }
    rows.push(
      <a
        key={i}
        className="doc-edge-row"
        href={documentHref(to, state)}
        onClick={(event) => navigateDoc(event, to, state.options)}
      >
        <span className="doc-edge-verb doc-markdown-fallback">{verb}</span>
        <span className="doc-edge-arrow" aria-hidden="true">→</span>
        <span className="doc-edge-target">{target}</span>
      </a>,
    );
  }
  return (
    <div key={index} className="doc-edge-list">
      {rows}
    </div>
  );
}

/** Use the same bounded parse for the page and its source edits. Never return a partial publication. */
export function renderPublication(body: string, options: PublicationOptions) {
  const { fromId, edition, hrefForDoc, externalLinks, limits, reservedIds, reservedPrefix } = options;
  if (edition !== "0.2" && edition !== "0.3") throw new Error("Unsupported publication edition");
  const bounds = renderBounds(limits);
  const parsed = body.length <= bounds.maxBodyChars ? parseWithLinkPositions(body) : null;
  if (!parsed) throw new Error("Publication exceeds limits");
  const publication: Publication = {
    edition, hrefForDoc, positions: parsed.positions, anchor: headingIds(reservedIds, reservedPrefix),
    headings: [], links: [],
  };
  const rendered = renderTree(parsed.root, {
    fromId, externalLinks, profile: "inert", onNavigateDoc: () => {},
  }, bounds, publication);
  if (rendered.bounded) throw new Error("Publication exceeds limits");
  return { element: rendered.element, headings: publication.headings, links: publication.links };
}

/** Parse + render a doc body to React elements under the module's bounds. Pure aside from the callbacks. */
export function renderMarkdown(body: string, options: RenderOptions): RenderedMarkdown {
  const limits = renderBounds(options.limits);
  const source = body.slice(0, limits.maxBodyChars);
  const tree = parseWithinLimits(source);
  if (!tree) {
    return {
      element: (
        <pre className="doc-code doc-markdown-fallback">
          <code>{source}</code>
        </pre>
      ),
      bounded: true,
      limits,
    };
  }
  const result = renderTree(tree, options, limits);
  return { ...result, bounded: result.bounded || source.length < body.length };
}

function renderBounds(limits: RenderOptions["limits"]) {
  return {
    maxBodyChars: resolveBound(limits?.maxBodyChars, MAX_BODY_CHARS),
    maxNodes: resolveBound(limits?.maxNodes, MAX_NODES),
  };
}

function renderTree(tree: Root, options: RenderOptions, limits: RenderedMarkdown["limits"],
                    publication?: Publication): RenderedMarkdown {
  const state: WalkState = {
    publication, count: 0, bounded: false, insideLink: false, options,
    maxNodes: limits.maxNodes, imageAssets: staticImageLookup(options),
  };
  // Render a run of bare concept-link paragraphs inline as one "verb → target" edge list (authors
  // write one edge per line, so merge the consecutive run). Non-bare paragraphs and inline links
  // render normally through renderNode.
  const children = tree.children;
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < children.length) {
    if (!publication && isBareLinkBlock(children[i]!, options.fromId)) {
      const links: Node[] = [];
      let j = i;
      while (j < children.length && isBareLinkBlock(children[j]!, options.fromId)) {
        for (const c of (children[j] as Parent).children) if (c.type === "link") links.push(c);
        j++;
      }
      nodes.push(renderEdgeList(links, state, i));
      i = j;
    } else {
      nodes.push(renderNode(children[i]!, state, 1, i));
      i++;
    }
  }
  return { element: <>{nodes}</>, bounded: state.bounded, limits };
}
