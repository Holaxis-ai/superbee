/**
 * Document transfer: copy chosen documents from one bundle into another with ids remapped, links
 * rewritten, provenance extended and a Promotion record of the act.
 *
 * Plan and apply share one computation. A plan reads every source document, every governing
 * convention, the target's `docs/dependencies` and the existence of every target id once, and
 * binds all of it into a plan token; apply recomputes the plan from fresh reads and refuses
 * unless the token is equal, so what applies is exactly what was shown.
 *
 * There is no multi-document transaction on any local backend, so apply never claims
 * all-or-nothing. It writes the Promotion record first (`promotion_state: applying`, with the
 * whole mapping) as the journal, then creates every document with an expect-absent write, then
 * marks the record `applied`. A failed write stops the apply and leaves the record at `applying`;
 * {@link resumeDocumentTransfer} is the one recovery path. Nothing here deletes a document, and only a
 * refresh replaces one.
 *
 * A record journals every document in its frontmatter, which has a size limit, so a selection too
 * large for one record is journaled by several: the entries in target order, split into runs, each
 * record naming all of them in `parts.records`. It is still one import. Links are decided against
 * the whole selection, every record is written before any document, a resume of any one record
 * finishes them all, and a resume or refresh reads the other records to keep those links local.
 *
 * A refresh ({@link planDocumentRefresh}, {@link applyDocumentRefresh}) brings the copies an
 * applied record names up to date with their sources. The record's `source_version` and
 * `target_version` per entry are the baseline: a changed source is an update, and a copy whose
 * version differs from `target_version` was edited in the target and is a conflict unless the
 * caller names it to overwrite or skip. The record is the journal again (`promotion_state:
 * refreshing` with the pending rows), every copy is replaced under a hard compare-and-swap on the
 * version the plan saw, and {@link resumeDocumentTransfer} finishes an interrupted refresh. A
 * refresh never creates, deletes or picks up documents the record does not already name.
 *
 * v1 caveats: resume writes the remaining documents even if the target has since dropped a Kind
 * that governed them. In OKF 0.3 a referenced destination is rewritten once. Earlier editions
 * report reference definitions and leave them unchanged.
 *
 * Storage-neutral: the source is a {@link BundleBinding} (any backend), the target is written
 * through the shared document mutation policy, and no Node module is imported.
 */

import { supportsEdition, supportedEditionsText, type OkfFeatureEdition } from "./okf-authoring.js";
import { droppedLinks } from "./body-replace-guards.js";
import { backendFor, readBundleEdition, readBundleOkfVersion, readDocVersioned } from "./bundle-ops.js";
import type { BundleBinding, CommitPin } from "./cross-bundle.js";
import {
  BUNDLE_NAME_DOC_ID,
  declaredBundleId,
  DEPENDENCIES_DOC_ID,
  parseDependencies,
  type ParsedDependencies,
} from "./dependencies.js";
import { DocumentNotFoundError, mutateDocument, prepareDocumentMutationCandidate, type DocumentMutationCandidate } from "./document-mutation.js";
import { readManyExisting } from "./engine.js";
import { FilesystemIdentityAliasError, FrontmatterRefusedError, InvalidInputError, OkfActorError } from "./errors.js";
import { FRONTMATTER_LIMITS } from "./bounded-yaml.js";
import { stringifyFrontmatter } from "./frontmatter.js";
import { foldPath } from "./path-fold.js";
import { loadKinds } from "./kinds-load.js";
import { CONVENTIONS_PREFIX, type KindRegistry } from "./kinds.js";
import { emitLinkHref } from "./link-emit.js";
import { classifyConceptLink, extractMarkdownLinkSpans, maskMarkdownCode, parsePathFieldLinks, resolveConceptId, rewriteMarkdownLinks } from "./links.js";
import { markdownDestinations, type Destination } from "./markdown-syntax.js";
import { authoredOkfActorForms, isOkfActor } from "./okf-actor.js";
import { isOkfRecord, okfRows } from "./okf-authored-values.js";
import { SUPERBEE_UPDATED_BY_FIELD } from "./mutation-attribution.js";
import { assertCanonicalNewDocumentId } from "./new-document-id.js";
import { assertSafeConceptId, compareStorageKeys, isReservedFile, pathFromConceptId, trimTrailingSlashes } from "./paths.js";
import { isQualifiedHref, parseQualifiedHref, qualifiedHref } from "./qualified-links.js";
import { sha256HexOfUtf8 } from "./sha256.js";
import { OWNED_LOCATIONS, PROMOTION_TYPE, PROMOTIONS_PREFIX, sectionOf } from "./system-documents.js";
import type { ValidationWarning } from "./validation.js";
import { VersionConflict } from "./versioning.js";
import type { Bundle, ConceptId, Frontmatter, OkfDocument, ReadResult, Version } from "./types.js";

export const DOCUMENT_TRANSFER_CONTRACT = "document-transfer/v1";
// The `type` of the record each transfer writes (not the `promote` command, which copies one file), and where it lives.
export { PROMOTION_TYPE, PROMOTIONS_PREFIX };

/** The source documents to copy: the union of explicit ids, every doc of a type, every doc under a prefix. */
export interface TransferSelection {
  ids?: readonly ConceptId[];
  types?: readonly string[];
  prefixes?: readonly string[];
}

export interface TransferSource {
  /** The alias the target's `docs/dependencies` declares for the source bundle. */
  alias: string;
  binding: BundleBinding;
  /** How the source is named in the Promotion record (default: the binding's label). */
  label?: string;
}

export interface TransferRequest {
  /** A local bundle or git board. */
  target: Bundle;
  from: TransferSource;
  select: TransferSelection;
  /** Target id is `${prefix}/${sourceId}`; without it the source id is kept. */
  prefix?: string;
  /** Accept a selected type that the source governs and the target does not. */
  allowUngoverned?: boolean;
  /** The Promotion record id (default: `promotions/<alias>-<12 hex of the selection>`). */
  recordId?: ConceptId;
  actor?: string;
  now?: () => string;
}

export type TransferConflictCode =
  | "alias_undeclared"
  | "alias_identity"
  | "selection_empty"
  | "source_missing"
  | "source_malformed"
  | "link_remap"
  | "target_exists"
  | "duplicate_target"
  | "unsafe_target_id"
  | "case_collision"
  | "kind_missing"
  | "qualified_alias_mismatch"
  | "record_exists"
  /** The Promotion record that would journal this many documents cannot be stored. */
  | "record_too_large"
  /** Refresh: the copy was changed in the target since the record last wrote it. */
  | "target_edited"
  /** Refresh: the source changed but the copy is gone; a refresh never recreates it. */
  | "target_missing"
  /** Refresh: the record is not applied, or names a row a refresh cannot use. */
  | "record_state"
  /** Refresh: an overwrite or skip names no entry of the record. */
  | "not_in_record";

export interface TransferConflict {
  code: TransferConflictCode;
  source?: ConceptId;
  target?: ConceptId;
  detail: string;
  /** target_exists: the Promotion record whose copy already sits at the target; a refresh of it updates the copy. */
  record?: ConceptId;
}

export type LinkRewriteKind = "local" | "qualified" | "dequalified" | "unchanged";
export type LinkUntouchedReason =
  | "external"
  | "anchor"
  | "in_code"
  | "non_document"
  | "image"
  | "escapes_source_root"
  | "has_query"
  | "not_qualifiable"
  | "invalid_qualified"
  | "already_qualified"
  /** A reference-style definition (`[x]: ../f.md`): copied as written, so it may not resolve in the target. */
  | "reference_definition"
  /** Names a source id only under case or Unicode normalization folding, so no exact document. */
  | "case_variant";

export interface LinkRewrite {
  /** The href's start offset in the source body. */
  offset: number;
  from_href: string;
  /** Equal to `from_href` when unchanged. */
  to_href: string;
  kind: LinkRewriteKind;
  /** Present when `kind` is "unchanged". */
  reason?: LinkUntouchedReason;
  /** The resolved source id, when the href names one. */
  source_target?: ConceptId;
  /** False: the link already dangled in the source. */
  target_present_in_source?: boolean;
}

export type TransferKindState = "governed_both" | "governed_target" | "ungoverned_both" | "allowed_ungoverned" | "missing";

export interface TransferEntry {
  source: ConceptId;
  source_version: Version;
  target: ConceptId;
  type: string;
  rewrites: LinkRewrite[];
  rewrite_counts: Record<LinkRewriteKind, number>;
  /** Frontmatter string values equal to a selected source id; reported, never changed. */
  frontmatter_id_mentions: string[];
  kind_state: TransferKindState;
  /** The Promotion record that journals this entry; present only when the import needs several. */
  record?: ConceptId;
  /** Against the target registry, as `doc write` reports them. */
  validation_warnings: ValidationWarning[];
}

export interface TransferCounts {
  documents: number;
  local: number;
  qualified: number;
  dequalified: number;
  unchanged: number;
  dangling_in_source: number;
}

export interface TransferPlan {
  contract: typeof DOCUMENT_TRANSFER_CONTRACT;
  from: { alias: string; bundle_id: string; label: string; pin?: CommitPin };
  target: { okf_version: TransferEdition; bundle_id?: string; dependencies_version: Version | null };
  /** Ordered by target id. */
  entries: TransferEntry[];
  /** The Promotion record; the first of {@link TransferPlan.records} when the import needs several. */
  record: { id: ConceptId; frontmatter: Frontmatter; body: string };
  /**
   * Present only when the selection is too large for one record: every record of the import, in
   * order. Each journals its own share of the entries and names the others in `parts.records`.
   */
  records?: Array<{ id: ConceptId; frontmatter: Frontmatter; body: string }>;
  /** Source document counts by type that were not selected. */
  left_behind: Record<string, number>;
  counts: TransferCounts;
  conflicts: TransferConflict[];
  ready: boolean;
  /** Present only when ready. */
  plan_token?: string;
}

export interface TransferWritten {
  source: ConceptId;
  target: ConceptId;
  version: Version;
}

export interface TransferResult {
  record: { id: ConceptId; version: Version; state: "applied" };
  /** Present only for an import that spans several records: every one of them, in order. */
  records?: Array<{ id: ConceptId; version: Version; state: "applied" | "refreshing" }>;
  /** Every document the import's records name, with its version. */
  written: TransferWritten[];
  /** False when the record was already applied and this call wrote nothing. */
  changed: boolean;
  /**
   * Resume of a refresh only: pending copies it left as they are because the copy or its source
   * moved since the refresh was planned. The record keeps their old baseline, so the next refresh
   * plan reports them again.
   */
  left?: Array<{ source: ConceptId; target: ConceptId; detail: string }>;
}

// ── Typed failures ─────────────────────────────────────────────────────────

/** Apply was asked for a plan that has conflicts. Nothing was written. */
export class TransferConflictError extends Error {
  readonly conflicts: TransferConflict[];
  constructor(conflicts: TransferConflict[]) {
    const first = conflicts[0];
    super(`the import plan has ${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"}${first ? `; first: ${first.code}: ${first.detail}` : ""}. Nothing was written.`);
    this.name = "TransferConflictError";
    this.conflicts = conflicts;
  }
}

/** The plan recomputed at apply differs from the token the caller presented. Nothing was written. */
export class TransferPlanChanged extends Error {
  readonly expected: string;
  readonly current: string;
  constructor(expected: string, current: string) {
    super(`the import plan changed since it was shown (expected ${expected}, current ${current}). Nothing was written; inspect a fresh plan.`);
    this.name = "TransferPlanChanged";
    this.expected = expected;
    this.current = current;
  }
}

/**
 * A write failed after the Promotion record was created. The record stays at `applying`; the
 * listed documents were written and the pending ones were not. Resume the record to finish.
 */
export class TransferInterrupted extends Error {
  readonly recordId: ConceptId;
  readonly written: TransferWritten[];
  readonly pending: Array<{ source: ConceptId; target: ConceptId }>;
  /** The state the record was left in: `applying` for an import, `refreshing` for a refresh. */
  readonly state: "applying" | "refreshing";
  /**
   * Present when an import over several records stopped before all of them were written: the
   * records that were. No document exists yet; those records are deleted and the import planned again.
   */
  readonly recordsWritten?: ConceptId[];
  override readonly cause: unknown;
  constructor(
    recordId: ConceptId,
    written: TransferWritten[],
    pending: Array<{ source: ConceptId; target: ConceptId }>,
    cause: unknown,
    state: "applying" | "refreshing" = "applying",
    recordsWritten?: { written: ConceptId[]; of: number },
  ) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(recordsWritten !== undefined
      ? `the import stopped while writing its records (${recordsWritten.written.length} of ${recordsWritten.of} written, no document yet): ${why}. ` +
        `Delete ${recordsWritten.written.length === 0 ? "nothing: plan again" : `${recordsWritten.written.map((id) => `'${id}'`).join(", ")} and plan again`}.`
      :
      `the ${state === "applying" ? "import" : "refresh"} stopped after writing ${written.length} document${written.length === 1 ? "" : "s"}` +
        `${pending.length > 0 ? ` (${pending.length} not written, first '${pending[0]!.target}')` : ""}: ${why}. ` +
        `'${recordId}' stays at promotion_state ${state}; resume it to finish.`,
    );
    this.name = "TransferInterrupted";
    this.recordId = recordId;
    this.written = written;
    this.pending = pending;
    this.state = state;
    if (recordsWritten !== undefined) this.recordsWritten = recordsWritten.written;
    this.cause = cause;
  }
}

/** Resume met a record, source or target it cannot finish safely. Nothing further was written. */
export class TransferResumeConflict extends Error {
  readonly recordId: ConceptId;
  readonly id?: ConceptId;
  readonly written: TransferWritten[];
  /** A record of the same import that does not exist, so there is nothing a resume could finish. */
  readonly missingRecord?: ConceptId;
  constructor(recordId: ConceptId, detail: string, options: { id?: ConceptId; written?: TransferWritten[]; verb?: "resume" | "refresh"; missingRecord?: ConceptId } = {}) {
    super(`cannot ${options.verb ?? "resume"} '${recordId}': ${detail}`);
    this.name = "TransferResumeConflict";
    this.recordId = recordId;
    if (options.id !== undefined) this.id = options.id;
    this.written = options.written ?? [];
    if (options.missingRecord !== undefined) this.missingRecord = options.missingRecord;
  }
}

// ── Snapshots ──────────────────────────────────────────────────────────────

/** Documents that describe the source bundle itself (the owned records at exact ids); they never transfer. */
const SOURCE_SELF_DOCS = new Set<ConceptId>(OWNED_LOCATIONS.flatMap((owned) => owned.id === undefined ? [] : [owned.id]));

/** Only people's documents transfer; Superbee's own records stay behind. */
function transfersAsDocument(id: ConceptId, doc: OkfDocument): boolean {
  return sectionOf({ id, frontmatter: doc.frontmatter }) === "documents";
}

interface SourceSnapshot {
  ids: Set<ConceptId>;
  /** Identity fold of every source id, to spot links that only a case- or normalization-insensitive host resolves. */
  folds: Set<string>;
  docs: Map<ConceptId, ReadResult>;
  malformed: Map<ConceptId, string>;
  dependencies: ParsedDependencies;
  registry: KindRegistry;
  bundle: Bundle;
  /** The source's declared edition: its links are read by that edition's rules. */
  okfVersion: string | undefined;
}

/** The editions a transfer writes. Every write goes through the target edition's own mutation rules. */
type TransferEdition = OkfFeatureEdition<"import">;

interface TargetSnapshot {
  okfVersion: TransferEdition;
  bundleId?: string;
  dependencies: ParsedDependencies;
  dependenciesVersion: Version | null;
  ids: Set<ConceptId>;
  registry: KindRegistry;
}

function isAbsent(error: unknown): boolean {
  return (error as { code?: unknown })?.code === "ENOENT";
}

async function readOptional(bundle: Bundle, id: ConceptId): Promise<ReadResult | null> {
  try {
    return await readDocVersioned(bundle, id);
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
}

async function readSource(binding: BundleBinding): Promise<SourceSnapshot> {
  const bundle: Bundle = { root: binding.label, backend: binding.backend };
  const listed = await binding.backend.list();
  const malformed = new Map<ConceptId, string>();
  const results = await readManyExisting(binding.backend, listed, (skip) => malformed.set(skip.id, skip.reason));
  const docs = new Map(results.map((result) => [result.doc.id, result]));
  const ids = new Set<ConceptId>([...docs.keys(), ...malformed.keys()]);
  const dependencies = parseDependencies(docs.get(DEPENDENCIES_DOC_ID)?.doc ?? null, { selfBundleId: binding.identity });
  const folds = new Set([...ids].map(foldPath));
  return { ids, folds, docs, malformed, dependencies, registry: await loadKinds(bundle), bundle, okfVersion: await readBundleOkfVersion(bundle) };
}

async function readTarget(target: Bundle): Promise<TargetSnapshot> {
  const edition = await readBundleEdition(target);
  if (!supportsEdition("import", edition)) {
    throw new InvalidInputError(`Unsupported OKF version '${edition}' in the target bundle. This build can write ${supportedEditionsText("import", "and")} bundles.`);
  }
  const named = await readOptional(target, BUNDLE_NAME_DOC_ID);
  const bundleId = declaredBundleId(named?.doc);
  const deps = await readOptional(target, DEPENDENCIES_DOC_ID);
  const ids = new Set(await backendFor(target).list());
  const snapshot: TargetSnapshot = {
    okfVersion: edition,
    dependencies: parseDependencies(deps?.doc ?? null, { selfBundleId: bundleId }),
    dependenciesVersion: deps?.version ?? null,
    ids,
    registry: await loadKinds(target, { okfVersion: edition }),
  };
  if (bundleId !== undefined) snapshot.bundleId = bundleId;
  return snapshot;
}

// ── Link rewrite ───────────────────────────────────────────────────────────

const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

interface RewriteContext {
  alias: string;
  source: SourceSnapshot;
  target: TargetSnapshot;
  /** Selected source id -> target id. */
  mapping: ReadonlyMap<ConceptId, ConceptId>;
}

function targetAliasFor(dependencies: ParsedDependencies, bundleId: string): string | undefined {
  for (const entry of dependencies.dependencies.values()) if (entry.bundle_id === bundleId) return entry.alias;
  return undefined;
}

/** Decide one link of `sourceId` (written at `targetId`). Pushes a conflict when the link cannot be carried. */
function planLink(
  ctx: RewriteContext,
  sourceId: ConceptId,
  targetId: ConceptId,
  span: Destination,
  conflicts: TransferConflict[],
): LinkRewrite {
  const href = span.url;
  const base = { offset: span.hrefStart, from_href: href };
  const keep = (reason: LinkUntouchedReason, extra: Partial<LinkRewrite> = {}): LinkRewrite =>
    ({ ...base, to_href: href, kind: "unchanged", reason, ...extra });

  if (span.usage === "in_code" || span.usage === "reference_definition") return keep(span.usage);
  if (isQualifiedHref(href)) {
    if (span.usage === "image") return keep("image");
    const parsed = parseQualifiedHref(href);
    if (!parsed.ok) return keep("invalid_qualified");
    const declared = ctx.source.dependencies.dependencies.get(parsed.ref.alias);
    if (!declared) {
      conflicts.push({ code: "qualified_alias_mismatch", source: sourceId, target: targetId, detail: `'${href}' uses alias '${parsed.ref.alias}', which the source bundle does not declare` });
      return keep("already_qualified");
    }
    if (ctx.target.bundleId !== undefined && declared.bundle_id === ctx.target.bundleId) {
      try {
        const to = emitLinkHref({ kind: "local", from: targetId, to: parsed.ref.id, ...(parsed.fragment === undefined ? {} : { fragment: parsed.fragment }) });
        return { ...base, to_href: to, kind: "dequalified" };
      } catch (error) {
        if (!(error instanceof InvalidInputError)) throw error;
        return keep("not_qualifiable");
      }
    }
    const alias = targetAliasFor(ctx.target.dependencies, declared.bundle_id);
    if (alias === undefined) {
      conflicts.push({ code: "qualified_alias_mismatch", source: sourceId, target: targetId, detail: `'${href}' points into '${declared.bundle_id}', which the target bundle does not declare` });
      return keep("already_qualified");
    }
    if (alias === parsed.ref.alias) return keep("already_qualified");
    const to = emitLinkHref({ kind: "qualified", alias, id: parsed.ref.id, ...(parsed.fragment === undefined ? {} : { fragment: parsed.fragment }) });
    return { ...base, to_href: to, kind: "qualified" };
  }
  if (ANY_SCHEME.test(href) || href.startsWith("//")) return keep("external");
  if (href.startsWith("#")) return keep("anchor");
  if (span.usage === "image") return keep("image");

  const hash = href.indexOf("#");
  const pathPart = hash < 0 ? href : href.slice(0, hash);
  const fragment = hash < 0 ? undefined : href.slice(hash + 1);
  if (pathPart.includes("?")) return keep("has_query");
  const target = classifyConceptLink(sourceId, pathPart, ctx.source.okfVersion);
  if (target.kind !== "concept") return keep(target.kind === "outside_bundle" ? "escapes_source_root" : "non_document");
  const resolved = target.id;

  const present = ctx.source.ids.has(resolved);
  // A spelling variant of a source id names no document under the exact-identity rule; qualifying
  // it would send a reader to an id the source bundle refuses to serve.
  if (!present && ctx.source.folds.has(foldPath(resolved))) return keep("case_variant", { source_target: resolved });
  const withFragment = fragment === undefined ? {} : { fragment };
  const mapped = ctx.mapping.get(resolved);
  if (mapped !== undefined) {
    try {
      const to = emitLinkHref({ kind: "local", from: targetId, to: mapped, ...withFragment });
      return { ...base, to_href: to, kind: "local", source_target: resolved, target_present_in_source: true };
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      return keep("not_qualifiable", { source_target: resolved, target_present_in_source: true });
    }
  }
  try {
    const to = emitLinkHref({ kind: "qualified", alias: ctx.alias, id: resolved, ...withFragment });
    return { ...base, to_href: to, kind: "qualified", source_target: resolved, target_present_in_source: present };
  } catch (error) {
    if (!(error instanceof InvalidInputError)) throw error;
    return keep("not_qualifiable", { source_target: resolved, target_present_in_source: present });
  }
}

const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*<?([^\s>]+)/gm;

/** Reference-style link definitions outside code, which v1 copies unchanged and only reports. */
function referenceDefinitions(body: string): Array<{ offset: number; href: string }> {
  const masked = maskMarkdownCode(body);
  const out: Array<{ offset: number; href: string }> = [];
  for (const match of masked.matchAll(REFERENCE_DEFINITION)) {
    const href = match[1]!;
    const offset = match.index! + match[0].length - href.length;
    out.push({ offset, href: body.slice(offset, offset + href.length) });
  }
  return out;
}

function legacyDestinations(body: string): Destination[] {
  const live = new Set(extractMarkdownLinkSpans(body, { skipCode: true }).map(span => span.hrefStart));
  const spans = extractMarkdownLinkSpans(body).map((span): Destination => ({
    ...span, url: span.href, usage: !live.has(span.hrefStart) ? "in_code" : span.image ? "image" : "link",
  }));
  for (const { offset, href } of referenceDefinitions(body)) {
    spans.push({ hrefStart: offset, hrefEnd: offset + href.length, href, url: href, usage: "reference_definition" });
  }
  return spans;
}

function rewriteTransferBody(
  ctx: RewriteContext,
  doc: OkfDocument,
  targetId: ConceptId,
  conflicts: TransferConflict[],
): { body: string; rewrites: LinkRewrite[] } {
  const { body, id } = doc;
  const current = ctx.source.okfVersion === "0.3";
  const spans = current ? markdownDestinations(body) : legacyDestinations(body);
  const block = (detail: string) => conflicts.push({ code: "link_remap", source: id, target: targetId, detail });
  if (!spans) {
    block("Markdown exceeds parser limits. Split the document before importing it.");
    return { body, rewrites: [] };
  }
  // Only allow a copied path to bind to the corresponding copy. Missing path fields can describe assets.
  const changesTarget = (href: string, to: ConceptId) => {
    const copied = resolveConceptId(targetId, href, "0.3");
    return ctx.mapping.get(to) !== copied && (ctx.source.ids.has(to) || (copied !== null && ctx.target.ids.has(copied)));
  };
  if (current) {
    for (const { href, to, text } of parsePathFieldLinks(doc)) {
      if (changesTarget(href, to)) {
        block(`'${text}' path '${href}' would change target. Import its target alongside it or make the reference explicit.`);
      }
    }
  }
  const rewrites: LinkRewrite[] = [];
  const next = rewriteMarkdownLinks(body, spans, (span) => {
    // A fragment is opaque to remapping. It may include punctuation the legacy emitter rejects.
    const hash = current && ctx.target.okfVersion === "0.3" ? span.url.indexOf("#") : -1;
    const pathOnly = hash > 0 ? { ...span, url: span.url.slice(0, hash) } : span;
    const rewrite = planLink(ctx, id, targetId, pathOnly, conflicts);
    if (hash > 0) {
      rewrite.from_href = span.url;
      rewrite.to_href += span.url.slice(hash);
    }
    rewrites.push(rewrite);
    if (rewrite.kind === "unchanged") {
      if (current && (rewrite.reason === "has_query" || rewrite.reason === "not_qualifiable" || rewrite.reason === "case_variant")) {
        const to = resolveConceptId(id, span.url, "0.3");
        if (to && changesTarget(span.url, to)) block(`Cannot preserve the target of '${span.href}' (${rewrite.reason}).`);
      }
      return;
    }
    if (rewrite.to_href === span.url) return;
    if (span.usage === "autolink") {
      block(`Use an explicit Markdown link for autolink '${span.href}' before changing its alias.`);
      return;
    }
    if (span.usage === "shared") {
      block(`'${span.href}' is shared by a link and an image. Give them separate definitions before importing.`);
      return;
    }
    // A resolved URL can contain literal Markdown punctuation decoded from an entity.
    return current && ctx.target.okfVersion === "0.3"
      ? rewrite.to_href.replace(/[&<>()|\\\s]/g, char => `&#${char.charCodeAt(0)};`)
      : rewrite.to_href;
  });
  rewrites.reverse(); // rewriteMarkdownLinks visits destination offsets in descending order.
  return { body: next, rewrites };
}

// ── Plan computation ───────────────────────────────────────────────────────

interface Computed {
  plan: TransferPlan;
  candidates: Map<ConceptId, DocumentMutationCandidate>;
}

function emptyRewriteCounts(): Record<LinkRewriteKind, number> {
  return { local: 0, qualified: 0, dequalified: 0, unchanged: 0 };
}

function idMentions(value: unknown, selected: ReadonlySet<ConceptId>, out: Set<string>): void {
  if (typeof value === "string") {
    if (selected.has(value)) out.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) idMentions(item, selected, out);
  } else if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    for (const item of Object.values(value as Record<string, unknown>)) idMentions(item, selected, out);
  }
}

function sourcesEntryTitle(bundleId: string, version: Version): string {
  return `Imported from ${bundleId} at ${version}`;
}

function hashOf(value: unknown): string {
  return sha256HexOfUtf8(JSON.stringify(value));
}

function defaultRecordId(alias: string, bundleId: string, prefix: string | undefined, ids: readonly ConceptId[]): ConceptId {
  const digest = hashOf({ bundle_id: bundleId, prefix: prefix ?? null, ids: [...ids].sort(compareStorageKeys) }).slice(0, 12);
  return `${PROMOTIONS_PREFIX}${alias}-${digest}`;
}

function normalizePrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined) return undefined;
  const trimmed = trimTrailingSlashes(prefix.trim());
  return trimmed === "" ? undefined : trimmed;
}

/** Every planned id must be safe, absent, unique and distinct under `foldPath`. */
const PROTECTED_TARGET_FOLDS = new Set([...SOURCE_SELF_DOCS].map(foldPath));
const folderFold = (prefix: string): string => `${foldPath(prefix.replace(/\/$/, ""))}/`;
/**
 * Folders that hold only Superbee's own files whatever their type (entries with no marker type),
 * folded. Elsewhere a document is Superbee's only under its marker, which the source and target
 * section checks decide, so a person's document in, say, `references/` still copies.
 */
const OWNED_TARGET_FOLDS: ReadonlyMap<string, string> = new Map(OWNED_LOCATIONS.flatMap((owned) =>
  owned.prefix === undefined || owned.type !== undefined ? [] : [[folderFold(owned.prefix), owned.prefix] as const]));
const CONVENTIONS_FOLD = folderFold(CONVENTIONS_PREFIX);

/**
 * Throw {@link InvalidInputError} unless an import may create `id`: a safe, unreserved concept id
 * that is not the target's own identity or dependency declaration, not a Kind convention
 * (installing Kinds is not part of v1) and not under a folder that holds only Superbee's own
 * files. Compared under `foldPath`, so a case or normalization variant of a protected id is
 * refused too.
 */
function assertImportableTargetId(id: ConceptId, newTarget?: { exists: (candidate: ConceptId) => boolean }): void {
  assertSafeConceptId(id);
  // Only a planned target is a create; a stored record's targets may predate the canonical-id rule,
  // and any create its resume still performs meets the rule in mutateDocument.
  if (newTarget) assertCanonicalNewDocumentId(id, newTarget.exists);
  if (isReservedFile(pathFromConceptId(id))) throw new InvalidInputError("index.md and log.md are reserved files, not documents");
  const fold = foldPath(id);
  if (PROTECTED_TARGET_FOLDS.has(fold)) throw new InvalidInputError("it is the bundle's own identity or dependency declaration");
  if (fold.startsWith(CONVENTIONS_FOLD)) throw new InvalidInputError("an import never installs a Kind convention");
  for (const [ownedFold, prefix] of OWNED_TARGET_FOLDS) {
    if (fold.startsWith(ownedFold)) throw new InvalidInputError(`it is under Superbee's own '${prefix}' folder`);
  }
}

function checkTargetIds(
  planned: ReadonlyArray<{ source?: ConceptId; target: ConceptId; record?: true }>,
  existing: ReadonlySet<ConceptId>,
  conflicts: TransferConflict[],
): void {
  const folds = new Map<string, string>();
  const remember = (id: ConceptId): Array<[string, string]> => {
    const keys: Array<[string, string]> = [[`${foldPath(id)}.md`, `${id}.md`]];
    const segments = id.split("/");
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      keys.push([`${foldPath(dir)}/`, `${dir}/`]);
    }
    return keys;
  };
  for (const id of existing) for (const [fold, exact] of remember(id)) if (!folds.has(fold)) folds.set(fold, exact);
  const seen = new Set<ConceptId>();
  for (const row of planned) {
    const where = { ...(row.source === undefined ? {} : { source: row.source }), target: row.target };
    try {
      assertImportableTargetId(row.target, { exists: (candidate) => existing.has(candidate) });
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      conflicts.push({ code: "unsafe_target_id", ...where, detail: `'${row.target}' is not a usable document id: ${error.message}` });
      continue;
    }
    if (existing.has(row.target)) {
      conflicts.push(row.record
        ? { code: "record_exists", target: row.target, detail: `the Promotion record '${row.target}' already exists` }
        : { code: "target_exists", ...where, detail: `'${row.target}' already exists in the target bundle; import never overwrites` });
      continue;
    }
    if (seen.has(row.target)) {
      conflicts.push({ code: "duplicate_target", ...where, detail: `two documents map to '${row.target}'` });
      continue;
    }
    seen.add(row.target);
    let collided = false;
    for (const [fold, exact] of remember(row.target)) {
      const prior = folds.get(fold);
      if (prior !== undefined && prior !== exact && !collided) {
        conflicts.push({ code: "case_collision", ...where, detail: `'${exact}' and '${prior}' name one file on a case- or normalization-insensitive filesystem` });
        collided = true;
      }
      if (prior === undefined) folds.set(fold, exact);
    }
  }
}

// Document versions alone cannot detect a changed link grammar after an interruption.
function assertSourceEdition(id: ConceptId, doc: OkfDocument, edition: string | undefined): void {
  const expected = doc.frontmatter.source_edition;
  const actual = edition ?? "unset";
  // Older journals did not record the source edition.
  if (expected !== undefined && expected !== actual) {
    throw new TransferResumeConflict(id, `the source edition changed (expected ${expected}, found ${actual}). Restore the original source edition before resuming.`);
  }
}

function recordFrontmatter(
  plan: Pick<TransferPlan, "from" | "counts" | "left_behind" | "entries">,
  sourceEdition: string,
  prefix: string | undefined,
  state: "applying" | "applied",
  token: string | undefined,
  targetVersions: ReadonlyMap<ConceptId, Version>,
  parts?: RecordParts,
): Frontmatter {
  const n = plan.entries.length;
  const frontmatter: Frontmatter = {
    type: PROMOTION_TYPE,
    title: `Import of ${n} document${n === 1 ? "" : "s"} from ${plan.from.alias}`,
    description: `${n} document${n === 1 ? "" : "s"} from ${plan.from.bundle_id} into ${prefix ?? "the same ids"}, ${plan.counts.qualified} link${plan.counts.qualified === 1 ? "" : "s"} qualified.`,
    promotion_state: state,
    source_edition: sourceEdition,
    from_alias: plan.from.alias,
    from_bundle_id: plan.from.bundle_id,
    from_label: plan.from.label,
  };
  if (plan.from.pin) frontmatter.from_pin = plan.from.pin.value;
  if (prefix !== undefined) frontmatter.target_prefix = prefix;
  if (token !== undefined) frontmatter.plan_token = token;
  if (parts !== undefined) frontmatter.parts = { index: parts.index, of: parts.records.length, records: [...parts.records] };
  frontmatter.counts = { ...plan.counts };
  frontmatter.left_behind = { ...plan.left_behind };
  frontmatter.entries = plan.entries.map((entry) => {
    const row: Record<string, string> = { source: entry.source, source_version: entry.source_version, target: entry.target };
    const version = targetVersions.get(entry.target);
    if (version !== undefined) row.target_version = version;
    return row;
  });
  return frontmatter;
}

/** Where one record sits among the records of an import that needs several. `index` counts from 1. */
interface RecordParts {
  index: number;
  records: ConceptId[];
}

/** The id of record `index` (from 1) of an import whose first record is `recordId`. */
function partRecordId(recordId: ConceptId, index: number): ConceptId {
  return index === 1 ? recordId : `${recordId}-part-${index}`;
}

interface JournalRow {
  source: ConceptId;
  source_version: Version;
  target: ConceptId;
}

/** Share of the frontmatter limit a record may plan to use; the rest absorbs counts and labels. */
const RECORD_FILL = 0.85;

/**
 * True when a record journaling `rows` stays storable in every state it can reach: applied with a
 * version and an edited mark on every copy, and refreshing with a pending row for every copy.
 */
function journalFits(rows: readonly JournalRow[], header: Frontmatter): boolean {
  const version = (row: JournalRow): Version => row.source_version;
  const frontmatter: Frontmatter = {
    ...header,
    entries: rows.map((row) => ({ source: row.source, source_version: row.source_version, target: row.target, target_version: version(row), target_edited: true })),
    refresh: {
      plan_token: header.plan_token,
      entries: rows.map((row) => ({ source: row.source, source_version: row.source_version, target: row.target, replaces_version: version(row) })),
    },
  };
  try {
    return stringifyFrontmatter(frontmatter).length <= FRONTMATTER_LIMITS.sourceChars * RECORD_FILL;
  } catch (error) {
    if (error instanceof FrontmatterRefusedError && error.code === "FRONTMATTER_TOO_LARGE") return false;
    throw error;
  }
}

/**
 * Split the journal into as few records as store it. One record when it fits, which is every
 * import of ordinary size; otherwise runs of rows in target order, all but the last the same
 * length. `undefined` when even one row cannot be journaled.
 */
function partitionJournal(rows: readonly JournalRow[], recordId: ConceptId, header: (parts: RecordParts | undefined) => Frontmatter): JournalRow[][] | undefined {
  if (journalFits(rows, header(undefined))) return [[...rows]];
  const split = (size: number): JournalRow[][] => {
    const groups: JournalRow[][] = [];
    for (let start = 0; start < rows.length; start += size) groups.push(rows.slice(start, start + size));
    return groups;
  };
  // Every record names every other, so the list of ids is part of what must fit.
  const fits = (groups: JournalRow[][]): boolean => {
    const records = groups.map((_, index) => partRecordId(recordId, index + 1));
    return groups.every((group, index) => journalFits(group, header({ index: index + 1, records })));
  };
  // The longest run that fits: fewer, fuller records. Rows differ in length, so a run length is
  // only taken once every record cut at it has been measured.
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const size = Math.ceil((low + high) / 2);
    if (fits(split(size))) low = size;
    else high = size - 1;
  }
  return low === 0 ? undefined : split(low);
}

function recordBody(recordId: ConceptId, plan: Pick<TransferPlan, "from" | "entries">): string {
  const lines = [
    `Imported ${plan.entries.length} document${plan.entries.length === 1 ? "" : "s"} from the bundle ` +
      `\`${plan.from.bundle_id}\` (alias \`${plan.from.alias}\`). This record is the journal of the import: ` +
      "`promotion_state` stays `applying` until every document is written, and resuming this record " +
      "finishes an interrupted import. Each line links the imported document and its origin.",
    "",
  ];
  for (const entry of plan.entries) {
    const parts: string[] = [];
    try {
      parts.push(`[imported](${emitLinkHref({ kind: "local", from: recordId, to: entry.target })})`);
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
    }
    try {
      parts.push(`[from](${emitLinkHref({ kind: "qualified", alias: plan.from.alias, id: entry.source })})`);
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
    }
    lines.push(`- \`${entry.source}\` ${parts.join(" ")}`.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}

interface BuiltEntry {
  entry: TransferEntry;
  candidate: DocumentMutationCandidate;
}

/** Rewrite, provenance and validation for one selected document. Shared by plan and resume. */
function buildEntry(
  ctx: RewriteContext,
  fromBundleId: string,
  recordId: ConceptId,
  read: ReadResult,
  targetId: ConceptId,
  selected: ReadonlySet<ConceptId>,
  allowUngoverned: boolean,
  actor: string | undefined,
  now: () => string,
  conflicts: TransferConflict[],
): BuiltEntry {
  const { doc, version } = read;
  const type = String(doc.frontmatter.type ?? "");
  const { body, rewrites } = rewriteTransferBody(ctx, doc, targetId, conflicts);
  const counts = emptyRewriteCounts();
  for (const rewrite of rewrites) counts[rewrite.kind]++;
  const mentions = new Set<string>();
  idMentions(doc.frontmatter, selected, mentions);

  const frontmatter = structuredClone(doc.frontmatter);
  let resource: string;
  try {
    resource = qualifiedHref({ alias: ctx.alias, id: doc.id });
  } catch (error) {
    if (!(error instanceof InvalidInputError)) throw error;
    resource = `okf://${ctx.alias}/${doc.id}.md`;
    conflicts.push({ code: "source_malformed", source: doc.id, target: targetId, detail: `'${doc.id}' cannot be named by a cross-bundle href: ${error.message}` });
  }
  const provenance = { resource, id: recordId, title: sourcesEntryTitle(fromBundleId, version) };
  // OKF 0.3 also writes one source as a bare mapping, which means a list of one: the copy carries
  // the list, which every edition reads the same way.
  if (frontmatter.sources === undefined) frontmatter.sources = [provenance];
  else if (Array.isArray(frontmatter.sources)) frontmatter.sources = [...frontmatter.sources, provenance];
  else if (isOkfRecord(frontmatter.sources)) frontmatter.sources = [frontmatter.sources, provenance];
  else conflicts.push({ code: "source_malformed", source: doc.id, target: targetId, detail: "its sources field is neither a list nor one source mapping, so no provenance entry can be added" });

  const sourceGoverned = ctx.source.registry.kinds.has(type);
  const targetGoverned = ctx.target.registry.kinds.has(type);
  const kindState: TransferKindState = targetGoverned
    ? sourceGoverned ? "governed_both" : "governed_target"
    : sourceGoverned ? allowUngoverned ? "allowed_ungoverned" : "missing" : "ungoverned_both";

  const candidate: DocumentMutationCandidate = { frontmatter, body };
  let warnings: ValidationWarning[] = [];
  try {
    warnings = prepareDocumentMutationCandidate(undefined, structuredClone(candidate), {
      id: targetId,
      registry: ctx.target.registry,
      strict: false,
      okfVersion: ctx.target.okfVersion,
      actor,
      now,
      seedGenerationClock: false,
    }).warnings;
  } catch (error) {
    if (error instanceof OkfActorError) throw error;
    conflicts.push({ code: "source_malformed", source: doc.id, target: targetId, detail: `the target would refuse this document: ${error instanceof Error ? error.message : String(error)}` });
  }

  return {
    entry: {
      source: doc.id,
      source_version: version,
      target: targetId,
      type,
      rewrites,
      rewrite_counts: counts,
      frontmatter_id_mentions: [...mentions].sort(compareStorageKeys),
      kind_state: kindState,
      validation_warnings: warnings,
    },
    candidate,
  };
}

async function sourceIdentity(
  from: TransferSource,
  target: TargetSnapshot,
  conflicts: TransferConflict[],
): Promise<{ bundleId: string; pin?: CommitPin }> {
  const { alias, binding } = from;
  const declared = target.dependencies.dependencies.get(alias);
  const bundleId = declared?.bundle_id ?? binding.identity ?? "";
  if (!declared) {
    const rejected = target.dependencies.rejected.get(alias);
    conflicts.push({ code: "alias_undeclared", detail: rejected === undefined
      ? `alias '${alias}' is not declared in the target's docs/dependencies`
      : `alias '${alias}' is declared in the target's docs/dependencies but rejected (${rejected})` });
    return { bundleId };
  }
  if (binding.identity === undefined) {
    conflicts.push({ code: "alias_identity", detail: `${binding.label} declares no bundle_id; '${alias}' expects '${declared.bundle_id}'` });
  } else if (binding.identity !== declared.bundle_id) {
    conflicts.push({ code: "alias_identity", detail: `${binding.label} is '${binding.identity}', not '${declared.bundle_id}' as '${alias}' declares` });
  }
  const pin = declared.pin;
  if (pin === undefined) return { bundleId };
  if (pin.kind === "digest") {
    conflicts.push({ code: "alias_identity", detail: "a digest pin is verified only by a hosted resolver" });
    return { bundleId };
  }
  const commit: CommitPin = { kind: "commit", value: pin.value };
  if (!binding.pin) {
    conflicts.push({ code: "alias_identity", detail: `no pin check is available for ${binding.label}` });
  } else {
    const verdict = await binding.pin(commit).catch((error: unknown) => ({ ok: false as const, detail: `pin check failed: ${error instanceof Error ? error.message : String(error)}` }));
    if (!verdict.ok) conflicts.push({ code: "alias_identity", detail: verdict.detail });
  }
  return { bundleId, pin: commit };
}

function assertActor(actor: string | undefined, okfVersion: TransferEdition): void {
  if (actor !== undefined && okfVersion !== "0.1" && !isOkfActor(actor, okfVersion)) {
    throw new OkfActorError(actor, `OKF v${okfVersion} mutation actor '${actor}' must be ${authoredOkfActorForms(okfVersion)}`, okfVersion);
  }
}

async function computeTransfer(request: TransferRequest): Promise<Computed> {
  const conflicts: TransferConflict[] = [];
  const now = request.now ?? (() => new Date().toISOString());
  const target = await readTarget(request.target);
  assertActor(request.actor, target.okfVersion);
  const { bundleId, pin } = await sourceIdentity(request.from, target, conflicts);
  const source = await readSource(request.from.binding);
  const sourceEdition = source.okfVersion ?? "unset";
  const prefix = normalizePrefix(request.prefix);

  // Selection: the union of ids, types and prefixes. Reserved files are never listed.
  const selected = new Set<ConceptId>();
  for (const id of request.select.ids ?? []) {
    if (SOURCE_SELF_DOCS.has(id)) {
      conflicts.push({ code: "source_missing", source: id, detail: `'${id}' describes the source bundle itself and never transfers` });
    } else if (source.malformed.has(id)) {
      conflicts.push({ code: "source_malformed", source: id, detail: `'${id}' is malformed in the source: ${source.malformed.get(id)}` });
    } else if (!source.docs.has(id)) {
      conflicts.push({ code: "source_missing", source: id, detail: `'${id}' is not in ${request.from.binding.label}` });
    } else if (!transfersAsDocument(id, source.docs.get(id)!.doc)) {
      conflicts.push({ code: "source_missing", source: id, detail: `'${id}' is Superbee's own record, not a document, and never transfers` });
    } else {
      selected.add(id);
    }
  }
  const types = new Set(request.select.types ?? []);
  const prefixes = (request.select.prefixes ?? []).map((p) => trimTrailingSlashes(p.trim())).filter((p) => p !== "");
  const underPrefix = (id: ConceptId): boolean => prefixes.some((p) => id === p || id.startsWith(`${p}/`));
  for (const [id, { doc }] of source.docs) {
    if (SOURCE_SELF_DOCS.has(id) || !transfersAsDocument(id, doc)) continue;
    if (types.has(String(doc.frontmatter.type)) || underPrefix(id)) selected.add(id);
  }
  // An unreadable document's type is unknowable, so a type selection cannot rule it out: report it
  // rather than let the copy look complete. Ids already reported above are not repeated.
  const namedIds = new Set(request.select.ids ?? []);
  for (const [id, reason] of source.malformed) {
    if (!SOURCE_SELF_DOCS.has(id) && (underPrefix(id) || (types.size > 0 && !namedIds.has(id)))) {
      conflicts.push({ code: "source_malformed", source: id, detail: `'${id}' is malformed in the source: ${reason}` });
    }
  }
  if (selected.size === 0 && conflicts.every((c) => c.code !== "source_missing" && c.code !== "source_malformed")) {
    conflicts.push({ code: "selection_empty", detail: "the selection matches no source document" });
  }

  const selectedIds = [...selected].sort(compareStorageKeys);
  const mapping = new Map<ConceptId, ConceptId>(selectedIds.map((id) => [id, prefix === undefined ? id : `${prefix}/${id}`]));
  const recordId = request.recordId?.trim() || defaultRecordId(request.from.alias, bundleId, prefix, selectedIds);

  const leftBehind: Record<string, number> = {};
  for (const [id, { doc }] of [...source.docs].sort(([a], [b]) => compareStorageKeys(a, b))) {
    if (selected.has(id) || SOURCE_SELF_DOCS.has(id)) continue;
    const type = String(doc.frontmatter.type);
    leftBehind[type] = (leftBehind[type] ?? 0) + 1;
  }
  const from: TransferPlan["from"] = { alias: request.from.alias, bundle_id: bundleId, label: request.from.label ?? request.from.binding.label };
  if (pin) from.pin = pin;

  // The journal is split before anything is built: each copy names the record that journals it.
  const journal: JournalRow[] = selectedIds
    .map((id) => ({ source: id, source_version: source.docs.get(id)!.version, target: mapping.get(id)! }))
    .sort((a, b) => compareStorageKeys(a.target, b.target));
  const widest: TransferCounts = { documents: Number.MAX_SAFE_INTEGER, local: Number.MAX_SAFE_INTEGER, qualified: Number.MAX_SAFE_INTEGER, dequalified: Number.MAX_SAFE_INTEGER, unchanged: Number.MAX_SAFE_INTEGER, dangling_in_source: Number.MAX_SAFE_INTEGER };
  const groups = partitionJournal(journal, recordId, (parts) =>
    recordFrontmatter({ from, counts: widest, left_behind: leftBehind, entries: [] }, sourceEdition, prefix, "applying", `${DOCUMENT_TRANSFER_CONTRACT}:sha256:${"0".repeat(64)}`, new Map(), parts));
  if (groups === undefined) {
    conflicts.push({ code: "record_too_large", target: recordId, detail: `a Promotion record cannot journal even one of these documents within the ${FRONTMATTER_LIMITS.sourceChars} characters frontmatter allows; shorten the record id, the prefix or the document ids` });
  }
  const journalGroups = groups ?? [journal];
  const recordIds = journalGroups.map((_, index) => partRecordId(recordId, index + 1));
  const several = recordIds.length > 1;
  const recordOf = new Map<ConceptId, ConceptId>();
  journalGroups.forEach((group, index) => { for (const row of group) recordOf.set(row.source, recordIds[index]!); });

  checkTargetIds(
    [...[...mapping].map(([s, t]) => ({ source: s, target: t })), ...recordIds.map((id) => ({ target: id, record: true as const }))],
    target.ids,
    conflicts,
  );
  // A document copied under a new prefix must stay a document there: its type at the target id
  // must not turn it into one of Superbee's own records (a Connector copied under connectors/).
  for (const [sourceId, targetId] of mapping) {
    if (sectionOf({ id: targetId, frontmatter: source.docs.get(sourceId)!.doc.frontmatter }) === "documents") continue;
    conflicts.push({ code: "unsafe_target_id", source: sourceId, target: targetId, detail: `'${targetId}' is not a usable document id: at that id its type makes it Superbee's own record` });
  }
  await annotatePromotedCopies(request.target, request.from.alias, conflicts);

  // Links are decided against the whole selection, whichever record journals each end.
  const ctx: RewriteContext = { alias: request.from.alias, source, target, mapping };
  const built: BuiltEntry[] = [];
  for (const id of selectedIds) {
    const entry = buildEntry(ctx, bundleId, recordOf.get(id)!, source.docs.get(id)!, mapping.get(id)!, selected, request.allowUngoverned === true, request.actor, now, conflicts);
    if (several) entry.entry.record = recordOf.get(id)!;
    built.push(entry);
  }
  built.sort((a, b) => compareStorageKeys(a.entry.target, b.entry.target));

  const missingKinds = new Map<string, number>();
  for (const { entry } of built) if (entry.kind_state === "missing") missingKinds.set(entry.type, (missingKinds.get(entry.type) ?? 0) + 1);
  for (const [type, count] of missingKinds) {
    conflicts.push({ code: "kind_missing", detail: `'${type}' is governed in the source but not in the target (${count} selected document${count === 1 ? "" : "s"}); declare the Kind in the target or allow ungoverned documents` });
  }

  const countsOf = (list: readonly TransferEntry[]): TransferCounts => {
    const counts: TransferCounts = { documents: list.length, local: 0, qualified: 0, dequalified: 0, unchanged: 0, dangling_in_source: 0 };
    for (const entry of list) {
      for (const rewrite of entry.rewrites) {
        counts[rewrite.kind]++;
        if (rewrite.kind === "qualified" && rewrite.target_present_in_source === false) counts.dangling_in_source++;
      }
    }
    return counts;
  };
  const entries = built.map((b) => b.entry);
  const counts = countsOf(entries);

  const targetFacts: TransferPlan["target"] = { okf_version: target.okfVersion, dependencies_version: target.dependenciesVersion };
  if (target.bundleId !== undefined) targetFacts.bundle_id = target.bundleId;

  // Every governing convention the selection's types touch, on both sides.
  const conventionVersions: Array<{ type: string; source: Version | null; target: Version | null }> = [];
  for (const type of [...new Set(built.map((b) => b.entry.type))].sort(compareStorageKeys)) {
    const sourceKind = source.registry.kinds.get(type);
    const targetKind = target.registry.kinds.get(type);
    conventionVersions.push({
      type,
      source: sourceKind ? (source.docs.get(sourceKind.id)?.version ?? null) : null,
      target: targetKind ? ((await readOptional(request.target, targetKind.id))?.version ?? null) : null,
    });
  }

  const ready = conflicts.length === 0;
  let token: string | undefined;
  if (ready) {
    token = `${DOCUMENT_TRANSFER_CONTRACT}:sha256:${hashOf({
      contract: DOCUMENT_TRANSFER_CONTRACT,
      sourceEdition,
      from: { bundle_id: bundleId, pin: pin?.value ?? null },
      target: { okf_version: target.okfVersion, bundle_id: target.bundleId ?? null, dependencies_version: target.dependenciesVersion },
      record: recordId,
      // Which record journals which entry is part of what was shown; one record adds nothing.
      ...(several ? { records: recordIds } : {}),
      prefix: prefix ?? null,
      allow_ungoverned: request.allowUngoverned === true,
      conventions: conventionVersions,
      entries: built.map((b) => ({ source: b.entry.source, source_version: b.entry.source_version, target: b.entry.target, candidate: hashOf(b.candidate), ...(several ? { record: b.entry.record } : {}) })),
    })}`;
  }
  const bySource = new Map(entries.map((entry) => [entry.source, entry]));
  const records = journalGroups.map((group, index) => {
    const own = group.map((row) => bySource.get(row.source)!);
    const part = { from, counts: several ? countsOf(own) : counts, left_behind: leftBehind, entries: own };
    const id = recordIds[index]!;
    return { id, frontmatter: recordFrontmatter(part, sourceEdition, prefix, "applying", token, new Map(), several ? { index: index + 1, records: recordIds } : undefined), body: recordBody(id, part) };
  });
  const plan: TransferPlan = {
    contract: DOCUMENT_TRANSFER_CONTRACT,
    from,
    target: targetFacts,
    entries,
    record: records[0]!,
    ...(several ? { records } : {}),
    left_behind: leftBehind,
    counts,
    conflicts,
    ready,
  };
  if (token !== undefined) plan.plan_token = token;
  return { plan, candidates: new Map(built.map((b) => [b.entry.source, b.candidate])) };
}

/** Read-only: compute what an import would write, its conflicts and, when it has none, its plan token. */
export async function planDocumentTransfer(request: TransferRequest): Promise<TransferPlan> {
  return (await computeTransfer(request)).plan;
}

// ── Writes ─────────────────────────────────────────────────────────────────

/** A single target edition governs all copies and journal updates in this attempt. */
function transferWrites(
  bundle: Bundle,
  { okfVersion, registry }: Pick<TargetSnapshot, "okfVersion" | "registry">,
  { actor, now }: Pick<TransferRequest, "actor" | "now">,
) {
  return { bundle, okfVersion, registry, strict: false, actor, now };
}

type TransferWrites = ReturnType<typeof transferWrites>;

async function writeRecordState(
  writes: TransferWrites,
  recordId: ConceptId,
  expectedVersion: Version,
  state: "applying" | "applied",
  versions: ReadonlyMap<ConceptId, Version>,
  edited: ReadonlySet<ConceptId> = new Set(),
): Promise<Version> {
  const result = await mutateDocument({
    ...writes,
    id: recordId,
    mode: "replace-document",
    onAbsent: "fail",
    expectedVersion,
    buildCandidate: (existing) => {
      const frontmatter = structuredClone(existing!.frontmatter);
      frontmatter.promotion_state = state;
      if (state === "applied") delete frontmatter.source_edition;
      if (Array.isArray(frontmatter.entries)) {
        frontmatter.entries = frontmatter.entries.map((row: unknown) => {
          if (row === null || typeof row !== "object") return row;
          const entry = { ...(row as Record<string, unknown>) };
          const version = versions.get(String(entry.target));
          if (version !== undefined) entry.target_version = version;
          if (edited.has(String(entry.target))) entry.target_edited = true;
          return entry;
        });
      }
      return { frontmatter, body: existing!.body };
    },
  });
  return result.version;
}

/** Include origin and counts from this attempt's fresh plan, even on a no-op replay. */
export function applyDocumentTransfer(
  request: TransferRequest, planToken: string, options: { includeReceipt: true },
): Promise<TransferResult & Pick<TransferPlan, "from" | "counts">>;
/**
 * Recompute the plan from fresh reads, refuse unless it is ready and its token equals
 * `planToken`, then write: the record (`applying`), each document create-only in plan order, and
 * the record again (`applied`). A failed document write throws {@link TransferInterrupted} and
 * leaves the record at `applying`; nothing is deleted or overwritten.
 */
export function applyDocumentTransfer(request: TransferRequest, planToken: string): Promise<TransferResult>;
export async function applyDocumentTransfer(
  request: TransferRequest, planToken: string, options?: { includeReceipt: true },
): Promise<TransferResult> {
  const { plan, candidates } = await computeTransfer(request);
  const receipt = options?.includeReceipt ? { from: plan.from, counts: plan.counts } : {};
  const planned = plan.records ?? [plan.record];
  const token = planToken.trim();
  const recordVersions = new Map<ConceptId, Version>();
  if (!plan.ready) {
    // What is on disk decides, not a fresh split: the source may have moved since the import.
    const first = plan.conflicts.some((c) => c.code === "record_exists") ? await readOptional(request.target, plan.record.id) : null;
    if (!first || first.doc.frontmatter.type !== PROMOTION_TYPE || first.doc.frontmatter.plan_token !== token) throw new TransferConflictError(plan.conflicts);
    const record = parseRecord(plan.record.id, first.doc);
    const ids = record.family ?? [plan.record.id];
    const members: Array<{ id: ConceptId; read: ReadResult; record: ParsedRecord }> = [];
    for (const id of ids) {
      const read = id === plan.record.id ? first : await readOptional(request.target, id);
      if (!read) continue;
      if (read.doc.frontmatter.type !== PROMOTION_TYPE || read.doc.frontmatter.plan_token !== token) {
        throw new TransferConflictError([{ code: "record_exists", target: id, detail: `'${id}' exists and is not a record of this plan` }]);
      }
      try {
        members.push({ id, read, record: parseRecord(id, read.doc) });
      } catch (error) {
        // An apply refuses as an apply does: there is nothing here for a resume to finish.
        if (!(error instanceof TransferResumeConflict)) throw error;
        throw new TransferConflictError([{ code: "record_exists", target: id, detail: `'${id}' carries this plan's token but is not a record it could have written: ${error.message}` }]);
      }
    }
    if (members.length === ids.length) {
      // Idempotence: the same token applied again after it completed is a no-op success.
      const open = members.find((member) => member.record.state !== "applied");
      if (open) throw new TransferConflictError([{ code: "record_exists", target: open.id, detail: `'${open.id}' from this plan is still ${open.record.state}; resume it to finish` }]);
      const results = members.map((member) => appliedResult(member.id, member.read.version, member.record.entries, false));
      return {
        record: results[0]!.record,
        ...(results.length > 1 ? { records: results.map((r) => r.record) } : {}),
        written: results.flatMap((r) => r.written),
        changed: false,
        ...receipt,
      };
    }
    // Some records are missing: the apply stopped while writing them, before any document.
    const left = members.map((member) => `'${member.id}'`).join(", ");
    throw new TransferConflictError([{
      code: "record_exists",
      target: plan.record.id,
      detail: `an earlier apply of this token stopped after writing ${left} of ${ids.length} records; delete ${members.length === 1 ? "that record" : "those records"} and plan again`,
    }]);
  } else if (plan.plan_token !== token) {
    throw new TransferPlanChanged(token, plan.plan_token!);
  }

  const okfVersion = plan.target.okf_version;
  const registry = await loadKinds(request.target, { okfVersion });
  const writes = transferWrites(request.target, { okfVersion, registry }, request);
  const bySource = new Map(plan.entries.map((entry) => [entry.source, entry]));
  const entriesOf = (record: { frontmatter: Frontmatter }): TransferEntry[] => (record.frontmatter.entries as Array<{ source: ConceptId }>).map((row) => bySource.get(row.source)!);
  const pendingFrom = (part: number): Array<{ source: ConceptId; target: ConceptId }> => planned.slice(part).flatMap(entriesOf).map((e) => ({ source: e.source, target: e.target }));
  // Every record is written before any document, so the whole import is journaled from the start
  // and a resume of any one record can finish all of them.
  for (const record of planned) {
    try {
      recordVersions.set(record.id, (await mutateDocument({
        ...writes,
        id: record.id,
        mode: "create-only",
        buildCandidate: () => ({ frontmatter: structuredClone(record.frontmatter), body: record.body }),
      })).version);
    } catch (error) {
      const left = [...recordVersions.keys()];
      if (error instanceof VersionConflict) {
        throw new TransferConflictError([{
          code: "record_exists",
          target: record.id,
          detail: `the Promotion record '${record.id}' was created by another writer` +
            (left.length > 0 ? `; ${left.map((id) => `'${id}'`).join(", ")} ${left.length === 1 ? "was" : "were"} already written for this import and stay${left.length === 1 ? "s" : ""} applying with no documents` : ""),
        }]);
      }
      // With one record nothing was written. With several, the ones written are named for removal.
      if (planned.length === 1) throw error;
      throw new TransferInterrupted(planned[0]!.id, [], pendingFrom(0), error, "applying", { written: left, of: planned.length });
    }
  }

  const written: TransferWritten[] = [];
  const closed: Array<{ id: ConceptId; version: Version; state: "applied" }> = [];
  for (let part = 0; part < planned.length; part++) {
    const record = planned[part]!;
    const own = entriesOf(record);
    const versions = new Map<ConceptId, Version>();
    for (let index = 0; index < own.length; index++) {
      const entry = own[index]!;
      try {
        const result = await mutateDocument({
          ...writes,
          id: entry.target,
          mode: "create-only",
          seedGenerationClock: false,
          buildCandidate: () => structuredClone(candidates.get(entry.source)!),
        });
        written.push({ source: entry.source, target: entry.target, version: result.version });
        versions.set(entry.target, result.version);
      } catch (cause) {
        // Best effort: record the versions written so far; the record stays `applying` either way.
        await writeRecordState(writes, record.id, recordVersions.get(record.id)!, "applying", versions).catch(() => undefined);
        throw new TransferInterrupted(record.id, written, [...own.slice(index).map((e) => ({ source: e.source, target: e.target })), ...pendingFrom(part + 1)], cause);
      }
    }
    try {
      closed.push({ id: record.id, version: await writeRecordState(writes, record.id, recordVersions.get(record.id)!, "applied", versions), state: "applied" });
    } catch (cause) {
      throw new TransferInterrupted(record.id, written, pendingFrom(part + 1), cause);
    }
  }
  return { record: closed[0]!, ...(closed.length > 1 ? { records: closed } : {}), written, changed: true, ...receipt };
}

interface RecordEntry {
  source: ConceptId;
  source_version: Version;
  target: ConceptId;
  target_version?: Version;
  /** The copy at `target_version` is not known to be what the import wrote (it was edited before a resume adopted it). */
  target_edited?: true;
}

type RecordState = "applying" | "applied" | "refreshing";

/** One pending row of a refresh: the copy at `target`, at `replaces_version`, becomes the source at `source_version`. */
interface RefreshJournalEntry {
  source: ConceptId;
  source_version: Version;
  target: ConceptId;
  replaces_version: Version;
}

interface ParsedRecord {
  state: RecordState;
  alias: string;
  bundleId: string;
  prefix?: string;
  entries: RecordEntry[];
  /** Present only while `refreshing`. */
  refresh?: RefreshJournalEntry[];
  /** Present only on a record of an import that spans several: every record of it, this one included, in order. */
  family?: ConceptId[];
}

function parseRecord(recordId: ConceptId, doc: OkfDocument, verb: "resume" | "refresh" = "resume"): ParsedRecord {
  const fm = doc.frontmatter;
  const refuse = (detail: string): never => { throw new TransferResumeConflict(recordId, detail, { verb }); };
  if (String(fm.type).trim() !== PROMOTION_TYPE) refuse(`it is not a ${PROMOTION_TYPE} record (type '${String(fm.type)}')`);
  const state = fm.promotion_state;
  if (state !== "applying" && state !== "applied" && state !== "refreshing") refuse("promotion_state must be applying, applied or refreshing");
  if (typeof fm.from_alias !== "string" || typeof fm.from_bundle_id !== "string") refuse("from_alias and from_bundle_id are required");
  if (!Array.isArray(fm.entries)) refuse("entries must be a list");
  if (fm.target_prefix !== undefined && typeof fm.target_prefix !== "string") refuse("target_prefix must be a string");
  const prefix = normalizePrefix(fm.target_prefix as string | undefined);
  const entries: RecordEntry[] = [];
  for (const row of fm.entries as unknown[]) {
    const r = row as Record<string, unknown> | null;
    if (!r || typeof r.source !== "string" || typeof r.source_version !== "string" || typeof r.target !== "string") {
      refuse("every entry needs source, source_version and target");
    }
    const entry: RecordEntry = { source: r!.source as string, source_version: r!.source_version as string, target: r!.target as string };
    if (typeof r!.target_version === "string") entry.target_version = r!.target_version;
    if (r!.target_edited === true) entry.target_edited = true;
    // The record is a document anyone can edit: every target is recomputed from its source and
    // the record's prefix, and must pass the same rule a plan applies, before resume trusts it.
    if (SOURCE_SELF_DOCS.has(entry.source)) refuse(`'${entry.source}' describes the source bundle itself and never transfers`);
    const expected = prefix === undefined ? entry.source : `${prefix}/${entry.source}`;
    if (entry.target !== expected) refuse(`entry '${entry.source}' targets '${entry.target}', not '${expected}' as the record's prefix requires`);
    try {
      assertSafeConceptId(entry.source);
      assertImportableTargetId(entry.target);
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      refuse(`'${entry.target}' is not a target an import may write: ${error.message}`);
    }
    entries.push(entry);
  }
  const parsed: ParsedRecord = { state: state as RecordState, alias: fm.from_alias as string, bundleId: fm.from_bundle_id as string, ...(prefix === undefined ? {} : { prefix }), entries };
  if (fm.parts !== undefined) {
    const parts = fm.parts as Record<string, unknown> | null;
    const records = parts && typeof parts === "object" ? parts.records : undefined;
    if (!Array.isArray(records) || records.length < 2 || records.some((id) => typeof id !== "string")) refuse("parts.records must list every record of the import");
    const family = records as string[];
    if (new Set(family).size !== family.length) refuse("parts.records names a record twice");
    if (!Number.isInteger(parts!.index) || parts!.of !== family.length || family[(parts!.index as number) - 1] !== recordId) {
      refuse("parts.index and parts.of must place this record in parts.records");
    }
    // The list is a document anyone can edit: each record is read back and checked before it is trusted.
    family.forEach((id, index) => { if (id !== partRecordId(family[0]!, index + 1)) refuse(`parts.records names '${id}', which is not record ${index + 1} of '${family[0]}'`); });
    parsed.family = family;
  }
  if (state === "refreshing") {
    const journal = fm.refresh as Record<string, unknown> | null | undefined;
    if (!journal || typeof journal !== "object" || !Array.isArray(journal.entries)) refuse("a refreshing record needs refresh.entries");
    const byTarget = new Map(entries.map((e) => [e.target, e]));
    parsed.refresh = [];
    for (const row of journal!.entries as unknown[]) {
      const r = row as Record<string, unknown> | null;
      if (!r || typeof r.source !== "string" || typeof r.source_version !== "string" || typeof r.target !== "string" || typeof r.replaces_version !== "string") {
        refuse("every refresh entry needs source, source_version, target and replaces_version");
      }
      // A pending row may only name an entry the record already holds, with the same source.
      if (byTarget.get(r!.target as string)?.source !== r!.source) refuse(`refresh entry '${String(r!.target)}' is not an entry of this record`);
      parsed.refresh.push({ source: r!.source as string, source_version: r!.source_version as string, target: r!.target as string, replaces_version: r!.replaces_version as string });
    }
  }
  return parsed;
}

/** The result an already-applied record stands for: nothing is written again. */
function appliedResult(recordId: ConceptId, version: Version, entries: readonly RecordEntry[], changed: boolean): TransferResult {
  const written: TransferWritten[] = [];
  for (const entry of entries) {
    if (entry.target_version === undefined) throw new TransferResumeConflict(recordId, `it is applied but '${entry.target}' has no target_version`);
    written.push({ source: entry.source, target: entry.target, version: entry.target_version });
  }
  return { record: { id: recordId, version, state: "applied" }, written, changed };
}

function provenanceEntries(doc: OkfDocument): Array<Record<string, unknown>> {
  return okfRows(doc.frontmatter.sources, true).filter(isOkfRecord);
}

/**
 * True when `doc` is what writing `candidate` over it would leave: the mutation service's own no-op
 * test, attributed to whichever actor the copy names (the writer may not be the resuming actor).
 */
function isWrittenCopy(doc: OkfDocument, candidate: DocumentMutationCandidate, registry: KindRegistry, okfVersion: TransferEdition): boolean {
  const attributed = doc.frontmatter[okfVersion === "0.1" ? "actor" : SUPERBEE_UPDATED_BY_FIELD];
  try {
    // Overwrite mode compares after attribution, so a v0.1 `actor` the writer stamped matches too.
    return !prepareDocumentMutationCandidate(doc, structuredClone(candidate), {
      mode: "overwrite",
      id: doc.id,
      registry,
      strict: false,
      okfVersion,
      ...(typeof attributed === "string" ? { actor: attributed } : {}),
      seedGenerationClock: false,
    }).changed;
  } catch {
    return false;
  }
}

function hasProvenance(doc: OkfDocument, recordId: ConceptId): boolean {
  return provenanceEntries(doc).some((s) => s.id === recordId);
}

/** Many copies name one record. Share only its type check for this plan's conflict hints. */
async function annotatePromotedCopies(target: Bundle, alias: string, conflicts: TransferConflict[]): Promise<void> {
  const promotions = new Map<ConceptId, boolean>();
  for (const conflict of conflicts) {
    if (conflict.code !== "target_exists" || conflict.target === undefined) continue;
    const read = await readOptional(target, conflict.target).catch(() => null);
    if (!read) continue;
    for (const entry of provenanceEntries(read.doc)) {
      const id = entry.id;
      if (typeof id !== "string" || !id.startsWith(PROMOTIONS_PREFIX)) continue;
      if (typeof entry.resource !== "string" || !entry.resource.startsWith(`okf://${alias}/`)) continue;
      if (!promotions.has(id)) {
        const record = await readOptional(target, id).catch(() => undefined);
        if (record === undefined) continue; // A failed read is not evidence of absence.
        promotions.set(id, record !== null && String(record.doc.frontmatter.type).trim() === PROMOTION_TYPE);
      }
      if (!promotions.get(id)) continue;
      conflict.record = id;
      conflict.detail += `; it is a copy promoted by '${id}', which a refresh of that record updates`;
      break;
    }
  }
}

/**
 * Finish an `applying` Promotion record, and with it every other record of the same import that is
 * still `applying`. For each entry: an absent target is created from the
 * source at the recorded source version (a changed source refuses); a present target carrying a
 * `sources` entry with this record's id is already done; anything else refuses. When every entry
 * is done the record becomes `applied`. Running it again on an `applied` record is a no-op.
 * A `refreshing` record is finished the same way by {@link finishRefresh}.
 */
export async function resumeDocumentTransfer(
  target: Bundle,
  recordId: ConceptId,
  from: TransferSource,
  options: { actor?: string; now?: () => string } = {},
): Promise<TransferResult> {
  const read = await readOptional(target, recordId);
  if (!read) throw new DocumentNotFoundError(recordId);
  const record = parseRecord(recordId, read.doc);
  if (record.alias !== from.alias) throw new TransferResumeConflict(recordId, `it was written for alias '${record.alias}', not '${from.alias}'`);
  if (from.binding.identity !== record.bundleId) {
    throw new TransferResumeConflict(recordId, `${from.binding.label} is '${from.binding.identity ?? "undeclared"}', not '${record.bundleId}'`);
  }
  if (record.state === "refreshing") return finishRefresh(target, recordId, read, record, from, options);
  const family = await readFamily(target, recordId, read, record, "resume");
  // An import that spans several records is finished as a whole, whichever record is named.
  if (family.every((member) => member.record.state !== "applying")) {
    const results = family.map((member) => appliedResult(member.id, member.read.version, member.record.entries, false));
    const own = results[family.findIndex((member) => member.id === recordId)]!;
    const records = results.map((r, index) => ({ ...r.record, state: family[index]!.record.state as "applied" | "refreshing" }));
    return { record: own.record, ...(family.length > 1 ? { records } : {}), written: results.flatMap((r) => r.written), changed: false };
  }

  const snapshot = await readTarget(target);
  assertActor(options.actor, snapshot.okfVersion);
  // The same alias and identity check a plan runs: the target's declaration may have moved since.
  const identity: TransferConflict[] = [];
  await sourceIdentity(from, snapshot, identity);
  if (identity.length > 0) throw new TransferResumeConflict(recordId, `${identity[0]!.code}: ${identity[0]!.detail}`);
  const source = await readSource(from.binding);
  for (const member of family) {
    if (member.record.state === "applying") assertSourceEdition(member.id, member.read.doc, source.okfVersion);
  }
  const mapping = familyMapping(recordId, family, "resume");
  const selected = new Set(mapping.keys());
  const ctx: RewriteContext = { alias: from.alias, source, target: snapshot, mapping };
  const now = options.now ?? (() => new Date().toISOString());
  const writes = transferWrites(target, snapshot, options);

  const written: TransferWritten[] = [];
  const closed: Array<{ id: ConceptId; version: Version; state: "applied" | "refreshing" }> = [];
  for (const member of family) {
    if (member.record.state !== "applying") {
      const done = appliedResult(member.id, member.read.version, member.record.entries, false);
      written.push(...done.written);
      closed.push({ ...done.record, state: member.record.state });
      continue;
    }
    const versions = new Map<ConceptId, Version>();
    const edited = new Set<ConceptId>();
    for (const entry of member.record.entries) {
      let existing: ReadResult | null;
      try {
        existing = await readOptional(target, entry.target);
      } catch (error) {
        if (error instanceof FilesystemIdentityAliasError) {
          throw new TransferResumeConflict(member.id, `'${entry.target}' is spelled differently on disk: ${error.message}`, { id: entry.target, written });
        }
        throw error;
      }
      if (existing) {
        if (!hasProvenance(existing.doc, member.id)) {
          throw new TransferResumeConflict(member.id, `'${entry.target}' exists and was not written by this import`, { id: entry.target, written });
        }
        written.push({ source: entry.source, target: entry.target, version: existing.version });
        versions.set(entry.target, existing.version);
        // A copy edited after the interrupted write still carries the provenance; it is adopted, but
        // flagged so a refresh treats it as edited instead of as the import's own baseline.
        const sourceRead = source.docs.get(entry.source);
        const conflicts: TransferConflict[] = [];
        const built = sourceRead?.version === entry.source_version
          ? buildEntry(ctx, record.bundleId, member.id, sourceRead, entry.target, selected, true, options.actor, now, conflicts)
          : undefined;
        if (!built || conflicts.length > 0 || !isWrittenCopy(existing.doc, built.candidate, snapshot.registry, snapshot.okfVersion)) edited.add(entry.target);
        continue;
      }
      const sourceDoc = source.docs.get(entry.source);
      if (!sourceDoc || sourceDoc.version !== entry.source_version) {
        throw new TransferResumeConflict(member.id, `the source '${entry.source}' is ${sourceDoc ? "changed" : "missing"} since the import was planned`, { id: entry.target, written });
      }
      const conflicts: TransferConflict[] = [];
      const built = buildEntry(ctx, record.bundleId, member.id, sourceDoc, entry.target, selected, true, options.actor, now, conflicts);
      if (conflicts.length > 0) throw new TransferResumeConflict(member.id, `${conflicts[0]!.code}: ${conflicts[0]!.detail}`, { id: entry.target, written });
      try {
        const result = await mutateDocument({
          ...writes,
          id: entry.target,
          mode: "create-only",
          seedGenerationClock: false,
          buildCandidate: () => built.candidate,
        });
        written.push({ source: entry.source, target: entry.target, version: result.version });
        versions.set(entry.target, result.version);
      } catch (error) {
        if (error instanceof VersionConflict) {
          throw new TransferResumeConflict(member.id, `'${entry.target}' was created by another writer during the resume`, { id: entry.target, written });
        }
        if (error instanceof FilesystemIdentityAliasError) {
          throw new TransferResumeConflict(member.id, `'${entry.target}' is spelled differently on disk: ${error.message}`, { id: entry.target, written });
        }
        throw error;
      }
    }
    closed.push({ id: member.id, version: await writeRecordState(writes, member.id, member.read.version, "applied", versions, edited), state: "applied" });
  }
  const own = closed.find((entry) => entry.id === recordId)!;
  return { record: { id: own.id, version: own.version, state: "applied" }, ...(closed.length > 1 ? { records: closed } : {}), written, changed: true };
}

interface FamilyMember {
  id: ConceptId;
  read: ReadResult;
  record: ParsedRecord;
}

/**
 * Every record of the import `record` belongs to, in order: itself alone for an import of one
 * record. Each other record is read back and must name the same source, prefix and records.
 */
async function readFamily(target: Bundle, recordId: ConceptId, read: ReadResult, record: ParsedRecord, verb: "resume" | "refresh"): Promise<FamilyMember[]> {
  if (!record.family) return [{ id: recordId, read, record }];
  const members: FamilyMember[] = [];
  for (const id of record.family) {
    if (id === recordId) {
      members.push({ id, read, record });
      continue;
    }
    const other = await readOptional(target, id);
    if (!other) {
      throw new TransferResumeConflict(recordId, `'${id}', another record of the same import, is missing; restore it, or if no document of the import was written yet, delete the records it did write and plan again`, { verb, missingRecord: id });
    }
    const parsed = parseRecord(id, other.doc, verb);
    const same = parsed.alias === record.alias && parsed.bundleId === record.bundleId && parsed.prefix === record.prefix
      && parsed.family !== undefined && parsed.family.length === record.family.length && parsed.family.every((member, index) => member === record.family![index]);
    if (!same) throw new TransferResumeConflict(recordId, `'${id}' does not describe the same import as '${recordId}'`, { verb });
    members.push({ id, read: other, record: parsed });
  }
  return members;
}

/** Source id to target id across every record of an import, so a link between two of its copies stays local. */
function familyMapping(recordId: ConceptId, family: readonly FamilyMember[], verb: "resume" | "refresh"): Map<ConceptId, ConceptId> {
  const mapping = new Map<ConceptId, ConceptId>();
  for (const member of family) {
    for (const entry of member.record.entries) {
      if (mapping.has(entry.source)) throw new TransferResumeConflict(recordId, `'${entry.source}' is journaled by more than one record of the import`, { verb });
      mapping.set(entry.source, entry.target);
    }
  }
  return mapping;
}

// ── Refresh ────────────────────────────────────────────────────────────────

export const DOCUMENT_REFRESH_TOKEN_PREFIX = `${DOCUMENT_TRANSFER_CONTRACT}:refresh`;

/**
 * What a refresh does to one entry of the record: `update` replaces a copy whose source changed;
 * `overwrite` replaces a locally edited copy the caller named; `unchanged` and `skip` write
 * nothing; `conflict` blocks the plan (see the plan's conflicts).
 */
export type RefreshAction = "update" | "overwrite" | "unchanged" | "skip" | "conflict";

export interface RefreshRequest {
  /** A local bundle or git board holding the record. */
  target: Bundle;
  /** The applied Promotion record whose copies to refresh. */
  recordId: ConceptId;
  from: TransferSource;
  /** Copies (target or source ids) to replace even though they were edited in the target. */
  overwrite?: readonly ConceptId[];
  /** Copies (target or source ids) to leave as they are in this refresh. */
  skip?: readonly ConceptId[];
  actor?: string;
  now?: () => string;
}

export interface RefreshEntry {
  source: ConceptId;
  target: ConceptId;
  action: RefreshAction;
  /** The source version the record holds. */
  recorded_source_version: Version;
  /** The source version now, when the source document is present. */
  source_version?: Version;
  /** The copy's version the record holds. */
  recorded_target_version?: Version;
  /** The copy's version now; null when the copy is gone. */
  target_version: Version | null;
  /** True when the copy differs from the version the record last wrote. */
  edited: boolean;
  /** Outbound links of the copy that the new body no longer carries (update and overwrite only). */
  dropped_links: number;
  detail?: string;
}

export interface RefreshPlan {
  contract: typeof DOCUMENT_TRANSFER_CONTRACT;
  record: { id: ConceptId; version: Version; state: RecordState };
  from: { alias: string; bundle_id: string; label: string; pin?: CommitPin };
  /** In record order. */
  entries: RefreshEntry[];
  counts: Record<RefreshAction, number>;
  conflicts: TransferConflict[];
  /** No conflicts. A ready plan with no update or overwrite has nothing to write and no token. */
  ready: boolean;
  /** Present only when ready and something would be written. */
  plan_token?: string;
}

interface ComputedRefresh {
  sourceEdition: string;
  okfVersion: TransferEdition;
  plan: RefreshPlan;
  candidates: Map<ConceptId, DocumentMutationCandidate>;
  read: ReadResult;
}

function matchesEntry(names: ReadonlySet<string>, entry: RecordEntry): boolean {
  return names.has(entry.target) || names.has(entry.source);
}

async function computeRefresh(request: RefreshRequest): Promise<ComputedRefresh> {
  const conflicts: TransferConflict[] = [];
  const now = request.now ?? (() => new Date().toISOString());
  const read = await readOptional(request.target, request.recordId);
  if (!read) throw new DocumentNotFoundError(request.recordId);
  const record = parseRecord(request.recordId, read.doc, "refresh");
  const target = await readTarget(request.target);
  assertActor(request.actor, target.okfVersion);

  if (record.alias !== request.from.alias) {
    conflicts.push({ code: "alias_identity", detail: `'${request.recordId}' was written for alias '${record.alias}', not '${request.from.alias}'` });
  }
  const identity = await sourceIdentity(request.from, target, conflicts);
  if (identity.bundleId !== record.bundleId) {
    conflicts.push({ code: "alias_identity", detail: `'${request.recordId}' imported from '${record.bundleId}', but '${request.from.alias}' is '${identity.bundleId}'` });
  }
  if (record.state !== "applied") {
    conflicts.push({ code: "record_state", detail: `'${request.recordId}' is ${record.state}; resume it before a refresh` });
  }

  const overwrite = new Set(request.overwrite ?? []);
  const skip = new Set(request.skip ?? []);
  for (const name of [...overwrite, ...skip]) {
    if (!record.entries.some((e) => e.target === name || e.source === name)) {
      conflicts.push({ code: "not_in_record", target: name, detail: `'${name}' is not a copy '${request.recordId}' names` });
    }
  }
  for (const name of overwrite) {
    if (skip.has(name)) conflicts.push({ code: "not_in_record", target: name, detail: `'${name}' is named both to overwrite and to skip` });
  }

  const source = await readSource(request.from.binding);
  const sourceEdition = source.okfVersion ?? "unset";
  // A copy's links to copies another record of the same import journals stay local.
  const family = await readFamily(request.target, request.recordId, read, record, "refresh");
  for (const member of family) {
    if (member.id === request.recordId || member.record.state !== "applying") continue;
    conflicts.push({ code: "record_state", target: member.id, detail: `'${member.id}', another record of the same import, is applying; resume it before a refresh` });
  }
  const mapping = familyMapping(request.recordId, family, "refresh");
  const selected = new Set(mapping.keys());
  const ctx: RewriteContext = { alias: request.from.alias, source, target, mapping };
  const candidates = new Map<ConceptId, DocumentMutationCandidate>();
  const entries: RefreshEntry[] = [];

  for (const entry of record.entries) {
    let current: ReadResult | null;
    try {
      current = await readOptional(request.target, entry.target);
    } catch (error) {
      if (!(error instanceof FilesystemIdentityAliasError)) throw error;
      current = null;
      conflicts.push({ code: "case_collision", source: entry.source, target: entry.target, detail: `'${entry.target}' is spelled differently on disk: ${error.message}` });
    }
    const sourceRead = source.docs.get(entry.source);
    const row: RefreshEntry = {
      source: entry.source,
      target: entry.target,
      action: "unchanged",
      recorded_source_version: entry.source_version,
      target_version: current?.version ?? null,
      edited: current !== null && (current.version !== entry.target_version || entry.target_edited === true),
      dropped_links: 0,
    };
    if (entry.target_version !== undefined) row.recorded_target_version = entry.target_version;
    if (sourceRead) row.source_version = sourceRead.version;
    entries.push(row);
    const where = { source: entry.source, target: entry.target };
    const block = (code: TransferConflictCode, detail: string): void => {
      row.action = "conflict";
      row.detail = detail;
      conflicts.push({ code, ...where, detail });
    };

    if (matchesEntry(skip, entry)) {
      row.action = "skip";
      continue;
    }
    if (entry.target_version === undefined) {
      block("record_state", `the record holds no target_version for '${entry.target}', so a local edit cannot be told apart`);
      continue;
    }
    if (source.malformed.has(entry.source)) {
      block("source_malformed", `'${entry.source}' is malformed in the source: ${source.malformed.get(entry.source)}`);
      continue;
    }
    const sourceChanged = sourceRead?.version !== entry.source_version;
    if (!sourceRead) {
      block("source_missing", `'${entry.source}' is no longer in ${request.from.binding.label}; a refresh never deletes the copy`);
      continue;
    }
    if (current === null) {
      if (sourceChanged) block("target_missing", `'${entry.target}' is gone from the target; a refresh never recreates it`);
      else row.detail = "the copy is gone from the target; its source has not changed";
      continue;
    }
    const overwriting = row.edited && matchesEntry(overwrite, entry);
    if (!sourceChanged && !overwriting) {
      if (row.edited) row.detail = "the copy was edited in the target; its source has not changed";
      continue;
    }
    if (row.edited && !overwriting) {
      block("target_edited", `'${entry.target}' was edited in the target since '${request.recordId}' wrote it; overwrite or skip it explicitly`);
      continue;
    }
    const problems: TransferConflict[] = [];
    const built = buildEntry(ctx, record.bundleId, request.recordId, sourceRead, entry.target, selected, true, request.actor, now, problems);
    if (problems.length) {
      for (const problem of problems) block(problem.code, problem.detail);
      continue;
    }
    candidates.set(entry.source, built.candidate);
    row.action = overwriting ? "overwrite" : "update";
    row.dropped_links = droppedLinks(request.target, current.doc, built.candidate.body, ctx.target.okfVersion).length;
  }

  const counts: Record<RefreshAction, number> = { update: 0, overwrite: 0, unchanged: 0, skip: 0, conflict: 0 };
  for (const row of entries) counts[row.action]++;
  const from: RefreshPlan["from"] = { alias: request.from.alias, bundle_id: identity.bundleId, label: request.from.label ?? request.from.binding.label };
  if (identity.pin) from.pin = identity.pin;
  const ready = conflicts.length === 0;
  const plan: RefreshPlan = {
    contract: DOCUMENT_TRANSFER_CONTRACT,
    record: { id: request.recordId, version: read.version, state: record.state },
    from,
    entries,
    counts,
    conflicts,
    ready,
  };
  if (ready && counts.update + counts.overwrite > 0) {
    plan.plan_token = `${DOCUMENT_REFRESH_TOKEN_PREFIX}:sha256:${hashOf({
      contract: DOCUMENT_REFRESH_TOKEN_PREFIX,
      sourceEdition,
      record: { id: request.recordId, version: read.version },
      from: { bundle_id: identity.bundleId, pin: identity.pin?.value ?? null },
      target: { okf_version: target.okfVersion, bundle_id: target.bundleId ?? null, dependencies_version: target.dependenciesVersion },
      entries: entries.map((row) => ({
        source: row.source,
        target: row.target,
        action: row.action,
        source_version: row.source_version ?? null,
        target_version: row.target_version,
        candidate: candidates.has(row.source) ? hashOf(candidates.get(row.source)) : null,
      })),
    })}`;
  }
  return { plan, candidates, read, sourceEdition, okfVersion: target.okfVersion };
}

/** Read-only: compute what a refresh of an applied Promotion record would write, and its conflicts. */
export async function planDocumentRefresh(request: RefreshRequest): Promise<RefreshPlan> {
  return (await computeRefresh(request)).plan;
}

/** The record as applied, with each refreshed row's versions moved forward and the journal removed. */
async function closeRefresh(
  writes: TransferWrites,
  recordId: ConceptId,
  expectedVersion: Version,
  done: ReadonlyMap<ConceptId, { source_version: Version; target_version: Version }>,
  token: string | undefined,
  pin: CommitPin | undefined,
): Promise<Version> {
  const result = await mutateDocument({
    ...writes,
    id: recordId,
    mode: "replace-document",
    onAbsent: "fail",
    expectedVersion,
    buildCandidate: (existing) => {
      const frontmatter = structuredClone(existing!.frontmatter);
      frontmatter.promotion_state = "applied";
      delete frontmatter.refresh;
      delete frontmatter.source_edition;
      if (token !== undefined) frontmatter.refresh_token = token;
      if (pin) frontmatter.from_pin = pin.value;
      frontmatter.entries = (frontmatter.entries as unknown[]).map((row) => {
        const entry = { ...(row as Record<string, unknown>) };
        const moved = done.get(String(entry.target));
        if (moved) {
          Object.assign(entry, moved);
          delete entry.target_edited;
        }
        return entry;
      });
      return { frontmatter, body: existing!.body };
    },
  });
  return result.version;
}

function refreshedResult(recordId: ConceptId, version: Version, written: TransferWritten[], changed: boolean): TransferResult {
  return { record: { id: recordId, version, state: "applied" }, written, changed };
}

/** Include the origin from this attempt's fresh plan, even on a no-op replay. */
export function applyDocumentRefresh(
  request: RefreshRequest, planToken: string, options: { includeReceipt: true },
): Promise<TransferResult & Pick<RefreshPlan, "from">>;
/**
 * Recompute the refresh plan from fresh reads, refuse unless it is ready and its token equals
 * `planToken`, then write: the record (`refreshing`, with the pending rows), each copy replaced
 * under a hard compare-and-swap on the version the plan saw, and the record again (`applied`, its
 * rows moved forward). A failed write throws {@link TransferInterrupted} with state `refreshing`;
 * {@link resumeDocumentTransfer} finishes it. The same token applied again after it completed is
 * a no-op success.
 */
export function applyDocumentRefresh(request: RefreshRequest, planToken: string): Promise<TransferResult>;
export async function applyDocumentRefresh(
  request: RefreshRequest, planToken: string, options?: { includeReceipt: true },
): Promise<TransferResult> {
  const token = planToken.trim();
  const { plan, candidates, read, sourceEdition, okfVersion } = await computeRefresh(request);
  const receipt = options?.includeReceipt ? { from: plan.from } : {};
  if (!plan.ready) throw new TransferConflictError(plan.conflicts);
  if (plan.plan_token === undefined && read.doc.frontmatter.refresh_token === token) {
    return { ...refreshedResult(request.recordId, read.version, [], false), ...receipt };
  }
  if (plan.plan_token !== token) throw new TransferPlanChanged(token, plan.plan_token ?? "(nothing to refresh)");

  const registry = await loadKinds(request.target, { okfVersion });
  const writes = transferWrites(request.target, { okfVersion, registry }, request);
  const pending = plan.entries.filter((row) => row.action === "update" || row.action === "overwrite");
  const journal: RefreshJournalEntry[] = pending.map((row) => ({
    source: row.source,
    source_version: row.source_version!,
    target: row.target,
    replaces_version: row.target_version!,
  }));
  let recordVersion: Version;
  try {
    recordVersion = (await mutateDocument({
      ...writes,
      id: request.recordId,
      mode: "replace-document",
      onAbsent: "fail",
      expectedVersion: read.version,
      buildCandidate: (existing) => {
        const frontmatter = structuredClone(existing!.frontmatter);
        frontmatter.promotion_state = "refreshing";
        frontmatter.source_edition = sourceEdition;
        frontmatter.refresh = { plan_token: token, entries: journal.map((row) => ({ ...row })) };
        return { frontmatter, body: existing!.body };
      },
    })).version;
  } catch (error) {
    if (error instanceof VersionConflict) throw new TransferPlanChanged(token, `'${request.recordId}' changed during the refresh`);
    throw error;
  }

  const written: TransferWritten[] = [];
  const done = new Map<ConceptId, { source_version: Version; target_version: Version }>();
  for (let index = 0; index < journal.length; index++) {
    const row = journal[index]!;
    try {
      const result = await replaceCopy(writes, row, candidates.get(row.source)!);
      written.push({ source: row.source, target: row.target, version: result });
      done.set(row.target, { source_version: row.source_version, target_version: result });
    } catch (cause) {
      throw new TransferInterrupted(request.recordId, written, journal.slice(index).map((e) => ({ source: e.source, target: e.target })), cause, "refreshing");
    }
  }
  try {
    recordVersion = await closeRefresh(writes, request.recordId, recordVersion, done, token, plan.from.pin);
  } catch (cause) {
    throw new TransferInterrupted(request.recordId, written, [], cause, "refreshing");
  }
  return { ...refreshedResult(request.recordId, recordVersion, written, true), ...receipt };
}

/** Replace one copy, only if it is still exactly the version the refresh planned against. */
async function replaceCopy(
  writes: TransferWrites,
  row: RefreshJournalEntry,
  candidate: DocumentMutationCandidate,
): Promise<Version> {
  const result = await mutateDocument({
    ...writes,
    id: row.target,
    mode: "replace-document",
    onAbsent: "fail",
    expectedVersion: row.replaces_version,
    seedGenerationClock: false,
    // The source is the authority for a promoted copy's body; the plan reported the links it drops.
    bodyReplace: { replaceLinks: true },
    buildCandidate: () => structuredClone(candidate),
  });
  return result.version;
}

/**
 * Finish a `refreshing` record. For each pending row: a copy whose provenance already names this
 * record at the row's source version is done; a copy still at `replaces_version` whose source is
 * still at the row's `source_version` is replaced; any other row (the copy was deleted or edited,
 * or the source moved on) is left as it is, keeps its old baseline in the record, and is reported,
 * so the record always closes without overwriting anything the plan did not show.
 */
async function finishRefresh(
  target: Bundle,
  recordId: ConceptId,
  read: ReadResult,
  record: ParsedRecord,
  from: TransferSource,
  options: { actor?: string; now?: () => string },
): Promise<TransferResult> {
  const snapshot = await readTarget(target);
  assertActor(options.actor, snapshot.okfVersion);
  const identity: TransferConflict[] = [];
  const { pin } = await sourceIdentity(from, snapshot, identity);
  if (identity.length > 0) throw new TransferResumeConflict(recordId, `${identity[0]!.code}: ${identity[0]!.detail}`);
  const source = await readSource(from.binding);
  assertSourceEdition(recordId, read.doc, source.okfVersion);
  const mapping = familyMapping(recordId, await readFamily(target, recordId, read, record, "resume"), "resume");
  const ctx: RewriteContext = { alias: from.alias, source, target: snapshot, mapping };
  const now = options.now ?? (() => new Date().toISOString());
  const writes = transferWrites(target, snapshot, options);
  const token = (read.doc.frontmatter.refresh as Record<string, unknown>).plan_token;

  const written: TransferWritten[] = [];
  const left: NonNullable<TransferResult["left"]> = [];
  const done = new Map<ConceptId, { source_version: Version; target_version: Version }>();
  for (const row of record.refresh!) {
    const leave = (detail: string): void => { left.push({ source: row.source, target: row.target, detail }); };
    let current: ReadResult | null;
    try {
      current = await readOptional(target, row.target);
    } catch (error) {
      if (!(error instanceof FilesystemIdentityAliasError)) throw error;
      leave(`'${row.target}' is spelled differently on disk: ${error.message}`);
      continue;
    }
    if (!current) {
      leave(`'${row.target}' was deleted during the refresh`);
      continue;
    }
    const sourceDoc = source.docs.get(row.source);
    if (!sourceDoc || sourceDoc.version !== row.source_version) {
      leave(`the source '${row.source}' is ${sourceDoc ? "changed" : "missing"} since the refresh was planned`);
      continue;
    }
    const conflicts: TransferConflict[] = [];
    const built = buildEntry(ctx, record.bundleId, recordId, sourceDoc, row.target, new Set(mapping.keys()), true, options.actor, now, conflicts);
    if (conflicts.length > 0) {
      leave(`${conflicts[0]!.code}: ${conflicts[0]!.detail}`);
      continue;
    }
    if (current.version !== row.replaces_version) {
      // Done only when the copy is exactly what this refresh writes; provenance alone would also
      // match a copy edited after the write, and adopting it would make that edit the baseline.
      if (isWrittenCopy(current.doc, built.candidate, snapshot.registry, snapshot.okfVersion)) {
        written.push({ source: row.source, target: row.target, version: current.version });
        done.set(row.target, { source_version: row.source_version, target_version: current.version });
      } else {
        leave(`'${row.target}' was changed by another writer during the refresh`);
      }
      continue;
    }
    try {
      const version = await replaceCopy(writes, row, built.candidate);
      written.push({ source: row.source, target: row.target, version });
      done.set(row.target, { source_version: row.source_version, target_version: version });
    } catch (error) {
      if (!(error instanceof VersionConflict)) throw error;
      leave(`'${row.target}' was changed by another writer during the resume`);
    }
  }
  const version = await closeRefresh(writes, recordId, read.version, done, typeof token === "string" ? token : undefined, pin);
  return { ...refreshedResult(recordId, version, written, true), ...(left.length > 0 ? { left } : {}) };
}
