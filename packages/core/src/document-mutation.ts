import { captureInventoryGuardRequest, type InventoryGuardRequest } from "./inventory-guard.js";
import { assertTypedListPatch, guardBodyReplace, type BodyReplacePosture } from "./body-replace-guards.js";
/**
 * CLI-neutral document mutation policy.
 *
 * This is the document-specific layer above {@link versionedMutation}: create-only,
 * overwrite, and patch postures share fresh-read/CAS coupling, kind validation,
 * timestamp ordering, semantic no-op detection, attribution, and final receipts.
 * Consumers own their transport and presentation errors; this module throws typed
 * core failures and never imports CLI or browser concerns.
 */

import { assertOrdinaryPatch, prepareDocumentAssignments, prepareDocumentFieldAction, type FieldAction, type FieldActionScope } from "./document-field-actions.js";
import { prepareKindFieldMutation, type KindFieldMutation } from "./kind-field-mutation.js";
import { appendVerificationEvent, verificationEvents, type AppendVerificationOptions } from "./verification.js";
import { okfValuesEqual } from "./okf-authored-values.js";
import { isRequestIdentity } from "./uncertain-write.js";
import { FilesystemIdentityAliasError, InvalidInputError, NonCanonicalDocumentIdError } from "./errors.js";
import { assertCanonicalNewDocumentId, nonCanonicalDocumentId, suggestCanonicalDocumentId } from "./paths.js";
import { kindDeprecationTransition } from "./kind-deprecation.js";
import { KindConformanceError } from "./kind-conformance-error.js";
import { undeclaredFieldWarnings } from "./kind-undeclared-fields.js";
import { assertAuthoredOkfStandardFields } from "./okf-standard-fields.js";
import { applyDocumentMutationMetadata } from "./document-write-policy.js";
import { assertFieldPreconditions } from "./document-precondition.js";
import { normalizeDocumentBodyForStorage } from "./frontmatter.js";
import { markdownSource, type MarkdownRevision } from "./markdown-syntax.js";
import { parseTimestamp } from "./freshness.js";
import { meaningfulChangeTimeValue } from "./meaningful-change-time.js";
import { persistMutationActor, SUPERBEE_UPDATED_BY_FIELD } from "./mutation-attribution.js";
import { supportsEdition, supportedEditionsText, assertOkfMutationVersion, type OkfAuthoringVersion, type OkfDocumentMutationMode } from "./okf-authoring.js";
import { assertWritableConceptDocument, persistDocForEdition } from "./document-persistence.js";
import { isOkfRecord } from "./okf-authored-values.js";
import {
  defaultTimestampAndValidateAgainstRegistry,
  kindValueGuidance,
  validateAgainstKind,
} from "./kinds.js";
import { versionedMutation } from "./mutation.js";
import { VersionConflict } from "./versioning.js";
import {
  backendFor,
  existsDoc,
  readBundleEdition,
  readDocVersioned,
} from "./bundle-ops.js";
import type { FieldPrecondition } from "./document-precondition.js";
import type { KindRegistry, KindValueGuidance, RegistryValidationResult } from "./kinds.js";
import type { ValidationWarning } from "./content-type.js";
import type {
  Bundle,
  ConceptId,
  Frontmatter,
  OkfDocument,
  Version,
  WriteOptions,
} from "./types.js";

const DEFAULT_MAX_ATTEMPTS = 5;

/** replace-document shares patch CAS and metadata preparation, but permits an explicit
 * whole-document replacement instead of ordinary assignment/list protection. */
export type DocumentMutationMode = OkfDocumentMutationMode;

/** The frontmatter and body a caller wants persisted; the service supplies the id. */
export interface DocumentMutationCandidate {
  frontmatter: Frontmatter;
  body: string;
}

/** Root-derived bundle facts supplied by the mutation authority to candidate construction. */
export interface DocumentMutationContext {
  okfVersion: OkfAuthoringVersion;
}

export { KindConformanceError };
/** A Kind field change whose Kind changed under it (another `governs`, another edition): reload it. */
export { KindFieldMutationConflict } from "./kind-field-mutation.js";
/** The edition's reading of a legacy `timestamp`, for a writer that checks an authored one. */
export { parseTimestamp };

/** Typed missing-document result for patch callers that require an existing target. */
export class DocumentNotFoundError extends Error {
  readonly id: ConceptId;

  constructor(id: ConceptId) {
    super(`no concept document at id '${id}'`);
    this.name = "DocumentNotFoundError";
    this.id = id;
  }
}

export type DocumentMutationInput =
  | { kind: "field-action"; action: FieldAction }
  /**
   * Several field actions applied in order to ONE fresh read and committed as one CAS write, with
   * one metadata, attribution and validation pass: for example scalar `set`s together with a
   * `sources` upsert. Each action keeps its single-action rules; the result reports `scopes`.
   */
  | { kind: "field-actions"; actions: readonly FieldAction[] }
  | { kind: "assign"; assignments: Record<string, unknown>; body?: string; refreshTimestamp?: boolean }
  | { kind: "verify"; event: AppendVerificationOptions }
  | { kind: "kind-field"; mutation: KindFieldMutation };

export interface MutateDocumentOptions {
  /** Identified create-only write; allocated and durably owned by the caller. */
  requestId?: string;
  /** Fixed data-only persistence premise; only hard-CAS existing replacement is supported. */
  inventoryGuard?: Pick<InventoryGuardRequest, "target" | "domain" | "inventory">;
  bundle: Bundle;
  id: ConceptId;
  mode: DocumentMutationMode;
  /** Loaded once by the trusted caller; the service never performs registry discovery implicitly. */
  registry: KindRegistry;
  /** The edition (`readBundleEdition`) the caller already read; a backend that checks
   * `expectedEdition` refuses the write if the root no longer declares it. Absent: read here. */
  okfVersion?: string;
  /** Reject rather than return a non-empty kind warning set. */
  strict: boolean;
  /** Recomputed against a detached copy of every fresh CAS attempt. */
  buildCandidate?: (
    existing: OkfDocument | undefined,
    context: DocumentMutationContext,
  ) => DocumentMutationCandidate | Promise<DocumentMutationCandidate>;
  /** Actual semantic intent, evaluated on each fresh read. Mutually exclusive with buildCandidate. */
  input?: DocumentMutationInput | ((existing: OkfDocument, context: DocumentMutationContext) => DocumentMutationInput | Promise<DocumentMutationInput>);
  /** Explicit acceptance of preview bodies or outbound link removal on a whole-body replacement. */
  bodyReplace?: BodyReplacePosture;
  /** Authoring policy for consumers that preserve every link's text as well as its target. */
  preserveLinkText?: boolean;
  /** Adapter invariants observe every fresh candidate, regardless of input route. */
  assertCandidate?: (existing: OkfDocument | undefined, candidate: DocumentMutationCandidate, context: DocumentMutationContext) => void | Promise<void>;
  /** Patch only: require an existing target or allow an expect-absent create. */
  onAbsent?: "fail" | "create";
  /** Retry budget for overwrite and ordinary patch. */
  maxAttempts?: number;
  /** Include the legacy timestamp in semantic no-op comparison. */
  compareTimestamp?: boolean;
  /** Advisory backend-history attribution, applied only when a write occurs. */
  actor?: string;
  /** OKF v0.2 content producer for generated.by, independent of advisory actor.
   * Defaults to actor when omitted; ignored by v0.1. Does not alter history or
   * persisted attribution, and a producer-only change is not a content edit. */
  producer?: string;
  /** Persist the advisory actor in edition-appropriate frontmatter when a write occurs.
   * Defaults to true when actor is supplied. Explicit false leaves candidate attribution alone.
   * Supplying actor alone never turns an otherwise unchanged candidate into a write. */
  persistActor?: boolean;
  /** Patch or replace-document only: a caller-supplied token makes a single-shot hard CAS.
   * Create-only and overwrite reject this option rather than silently ignoring it. */
  expectedVersion?: Version;
  /**
   * Read-based modes only: asserted facts about the observed document, ANDed and re-evaluated
   * against EVERY attempt's fresh read before any candidate is built. An unsatisfied assertion is
   * a terminal {@link PreconditionFailed} — never a retry — so the guard and the CAS write commit
   * or refuse together.
   */
  preconditions?: readonly FieldPrecondition[];
  /** Test seam for edition-specific clocks; production defaults to the current ISO instant. */
  now?: () => string;
  /**
   * Seed the v0.2 generation clock (`generated: {by, at}`) on creates that carry no usable
   * time value (default true). Definition installers (recipe application) pass false so the
   * installed definition's bytes stay comparable to the recipe source across reinstalls.
   */
  seedGenerationClock?: boolean;
}

export interface DocumentMutationResult {
  scope?: FieldActionScope;
  /** Per-action scopes of a `field-actions` input, in input order, from the deciding attempt. */
  scopes?: FieldActionScope[];
  doc: OkfDocument;
  changed: boolean;
  version: Version;
  warnings: ValidationWarning[];
  /** Advisory value descriptions for enum values this write set; empty when nothing changed. */
  guidance: KindValueGuidance[];
}

/** Guidance for a write that persists `after` over `before`; never consulted for a refused write. */
function writeGuidance(
  registry: KindRegistry,
  okfVersion: OkfAuthoringVersion,
  before: OkfDocument | undefined,
  after: { frontmatter: Frontmatter },
): KindValueGuidance[] {
  const kind = registry.kinds.get(String(after.frontmatter.type));
  return kindValueGuidance(okfVersion, kind, before?.frontmatter, after.frontmatter);
}

function withoutAutomaticMutationActor(
  frontmatter: Frontmatter,
  okfVersion: OkfAuthoringVersion,
  kindRequiresActor: boolean,
): Frontmatter {
  if (okfVersion === "0.1") {
    const { actor: _actor, ...rest } = frontmatter;
    return rest;
  }
  const { [SUPERBEE_UPDATED_BY_FIELD]: _updatedBy, ...rest } = frontmatter;
  if (!kindRequiresActor) return rest;
  const { actor: _actor, ...withoutActor } = rest;
  return withoutActor;
}

function withCanonicalComparableTimestamp(frontmatter: Frontmatter, okfVersion: string): Frontmatter {
  const timestamp = frontmatter.timestamp;
  if (typeof timestamp !== "string") return frontmatter;
  const instant = parseTimestamp(timestamp, okfVersion);
  if (instant === null) return frontmatter;
  const canonical = new Date(instant).toISOString();
  return canonical === timestamp ? frontmatter : { ...frontmatter, timestamp: canonical };
}

function isNoopMutation(
  existing: OkfDocument,
  candidate: DocumentMutationCandidate,
  compareTimestamp: boolean,
  okfVersion: OkfAuthoringVersion,
  ignoreAutomaticActor = false,
  kindRequiresActor = false,
): boolean {
  if (
    normalizeDocumentBodyForStorage(candidate.body)
    !== normalizeDocumentBodyForStorage(existing.body)
  ) {
    return false;
  }
  const existingFrontmatterWithActorPolicy = ignoreAutomaticActor
    ? withoutAutomaticMutationActor(existing.frontmatter, okfVersion, kindRequiresActor)
    : existing.frontmatter;
  const candidateFrontmatterWithActorPolicy = ignoreAutomaticActor
    ? withoutAutomaticMutationActor(candidate.frontmatter, okfVersion, kindRequiresActor)
    : candidate.frontmatter;
  const compareLegacyTimestamp = compareTimestamp && okfVersion !== "0.3";
  const existingFrontmatter = compareLegacyTimestamp
    ? withCanonicalComparableTimestamp(existingFrontmatterWithActorPolicy, okfVersion)
    : existingFrontmatterWithActorPolicy;
  const candidateFrontmatter = compareLegacyTimestamp
    ? withCanonicalComparableTimestamp(candidateFrontmatterWithActorPolicy, okfVersion)
    : candidateFrontmatterWithActorPolicy;
  if (okfVersion !== "0.1") {
    const withoutGeneratedAt = (frontmatter: Frontmatter): Frontmatter => {
      const generated = frontmatter.generated;
      if (generated === null || typeof generated !== "object" || Array.isArray(generated)) {
        return frontmatter;
      }
      const { at: _at, ...generatedRest } = generated as Record<string, unknown>;
      if (Object.keys(generatedRest).length === 0) {
        const { generated: _generated, ...withoutGenerated } = frontmatter;
        return withoutGenerated;
      }
      return { ...frontmatter, generated: generatedRest };
    };
    return okfValuesEqual(withoutGeneratedAt(existingFrontmatter), withoutGeneratedAt(candidateFrontmatter));
  }
  if (compareTimestamp) return okfValuesEqual(existingFrontmatter, candidateFrontmatter);
  const { timestamp: _existingTimestamp, ...existingRest } = existingFrontmatter;
  const { timestamp: _candidateTimestamp, ...candidateRest } = candidateFrontmatter;
  return okfValuesEqual(existingRest, candidateRest);
}

function attributeCandidate(
  candidate: DocumentMutationCandidate,
  actor: string | undefined,
  persistActor: boolean,
  okfVersion: OkfAuthoringVersion,
  registry: KindRegistry,
): DocumentMutationCandidate {
  if (!persistActor) return candidate;
  const kind = registry.kinds.get(String(candidate.frontmatter.type));
  return {
    ...candidate,
    frontmatter: persistMutationActor(candidate.frontmatter, {
      actor,
      okfVersion,
      kindRequiresActor: kind?.fields.required.includes("actor") ?? false,
    }),
  };
}

/**
 * Validate `candidate` against its own (possibly retyped) governing kind, defaulting its
 * timestamp first. Returns the kind alongside the warnings so overwrite's ratchet (below) can
 * reuse this ONE validation pass instead of re-deriving the candidate's kind separately.
 */
function assertDeprecation(id: ConceptId, candidate: DocumentMutationCandidate, registry: KindRegistry, existing?: OkfDocument): void {
  const violations = kindDeprecationTransition(existing, { id, ...candidate }, registry);
  if (violations.length) throw new KindConformanceError(id, String(candidate.frontmatter.type), violations);
}

function validateCandidate(
  id: ConceptId,
  candidate: DocumentMutationCandidate,
  registry: KindRegistry,
  strict: boolean,
  okfVersion: OkfAuthoringVersion,
  now: () => string,
  existing?: OkfDocument,
): RegistryValidationResult & { undeclared: ValidationWarning[] } {
  assertDeprecation(id, candidate, registry, existing);
  const result = defaultTimestampAndValidateAgainstRegistry(
    { id, ...candidate },
    registry,
    { okfVersion, now },
  );
  if (okfVersion !== "0.1") assertAuthoredOkfStandardFields(candidate.frontmatter, existing?.frontmatter, { okfVersion });
  if (strict && result.kind && result.warnings.length > 0) {
    throw new KindConformanceError(id, result.kind.governs, result.warnings, okfVersion);
  }
  // Undeclared keys are not conformance debt: they never feed the overwrite ratchet, and a
  // strict write refuses them only when the Kind opts in with `undeclared_fields: error`.
  const undeclared = result.kind
    ? undeclaredFieldWarnings(okfVersion, result.kind, candidate.frontmatter, existing?.frontmatter)
    : [];
  if (strict && result.kind?.undeclaredFields === "error" && undeclared.length > 0) {
    throw new KindConformanceError(id, result.kind.governs, undeclared, okfVersion);
  }
  return { ...result, undeclared };
}

/** Validate unchanged stored content without manufacturing clocks or attribution. */
function validateUnchangedDocument(
  existing: OkfDocument,
  registry: KindRegistry,
  strict: boolean,
  okfVersion: OkfAuthoringVersion,
): ValidationWarning[] {
  assertDeprecation(existing.id, existing, registry, existing);
  const kind = registry.kinds.get(String(existing.frontmatter.type));
  const warnings = kind ? validateAgainstKind(existing, kind) : [];
  if (strict && kind && warnings.length > 0) {
    throw new KindConformanceError(existing.id, kind.governs, warnings, okfVersion);
  }
  return warnings;
}

function withGenerationMetadata(
  id: ConceptId,
  candidate: DocumentMutationCandidate,
  existing: OkfDocument | undefined,
  okfVersion: OkfAuthoringVersion,
  registry: KindRegistry,
  now: () => string,
  seedGenerationClock: boolean,
  actor: string | undefined,
  compareTimestamp: boolean,
  producer: string | undefined,
  markdown?: MarkdownRevision,
): DocumentMutationCandidate {
  if (okfVersion === "0.1") return candidate;
  const kind = registry.kinds.get(String(candidate.frontmatter.type));
  const generated = candidate.frontmatter.generated;
  const clock = okfVersion === "0.3"
    ? isOkfRecord(generated) ? generated.at : undefined
    : meaningfulChangeTimeValue(candidate.frontmatter);
  return applyDocumentMutationMetadata({
    existing,
    candidate,
    meaningfulChangeAt: now(),
    actor,
    producer,
    kindRequiresActor: kind?.fields.required.includes("actor") ?? false,
    compareTimestamp,
    // A meaningful edit must invalidate current verification even when a recipe asked to avoid
    // creating provenance for an unverified definition.
    allowGeneratedProvenanceSeed: seedGenerationClock
      || (okfVersion === "0.3" && existing !== undefined && verificationEvents(existing.frontmatter).length > 0),
    // Every v0.2 create gets one standard clock unless a usable time already exists (an explicit
    // legacy `timestamp`, a declared `generated.at`) or its kind requires `timestamp` (that one
    // clock is defaulted instead when absent). Present unusable legacy values are preserved.
    // Ungoverned types are the point: accumulation evidence for
    // per-bundle modeling must not depend on a kind
    // already existing. Callers installing definitions opt out via `seedGenerationClock: false`.
    requireGenerationClock: existing === undefined
      && seedGenerationClock
      && (okfVersion === "0.3" || !(kind?.fields.required.includes("timestamp") ?? false)
        || Object.hasOwn(candidate.frontmatter, "timestamp"))
      && parseTimestamp(clock, okfVersion) === null,
  }, okfVersion === "0.3" ? { okfVersion, id, markdown } : { okfVersion });
}

/** One stable instant per CAS decision, shared by every clock a bundle Kind explicitly carries. */
function onceNow(now: () => string): () => string {
  let value: string | undefined;
  return () => (value ??= now());
}

export interface PrepareDocumentMutationOptions {
  /** Defaults to patch for existing preview callers. Overwrite retains its conformance ratchet
   * and compares after automatic attribution; create-only has no unchanged-document path. */
  mode?: DocumentMutationMode;
  id: ConceptId;
  registry: KindRegistry;
  strict: boolean;
  okfVersion: OkfAuthoringVersion;
  now?: () => string;
  actor?: string;
  /** Content producer for generated.by; defaults to actor when omitted. */
  producer?: string;
  /** Same default and explicit opt-out as MutateDocumentOptions.persistActor. */
  persistActor?: boolean;
  compareTimestamp?: boolean;
  seedGenerationClock?: boolean;
}

interface PreparedMutationCandidate {
  candidate: DocumentMutationCandidate;
  changed: boolean;
  warnings: ValidationWarning[];
  guidance: KindValueGuidance[];
}

/** Pure candidate preparation shared by every mutation mode and governed previews. */
export function prepareDocumentMutationCandidate(
  existing: OkfDocument | undefined,
  rawCandidate: DocumentMutationCandidate,
  opts: PrepareDocumentMutationOptions,
): PreparedMutationCandidate {
  return prepareCandidate(existing, structuredClone(rawCandidate), opts);
}

function prepareCandidate(
  existing: OkfDocument | undefined,
  rawCandidate: DocumentMutationCandidate,
  opts: PrepareDocumentMutationOptions,
  markdown?: MarkdownRevision,
): PreparedMutationCandidate {
  const persistActor = resolvePersistActor(opts);
  const mode = opts.mode ?? "patch";
  const decisionNow = onceNow(opts.now ?? (() => new Date().toISOString()));
  const withMetadata = withGenerationMetadata(opts.id, rawCandidate, existing, opts.okfVersion, opts.registry,
    decisionNow, opts.seedGenerationClock ?? true, opts.actor, opts.compareTimestamp ?? false, opts.producer, markdown);
  // Legacy patch actor edits are authored content. Overwrite compares its automatically
  // attributed replacement, while patch compares the caller's candidate before attribution.
  const comparison = mode === "overwrite"
    ? attributeCandidate(withMetadata, opts.actor, persistActor, opts.okfVersion, opts.registry)
    : withMetadata;
  if (mode !== "create-only") assertDeprecation(opts.id, comparison, opts.registry, existing);
  if (mode !== "create-only" && existing && isNoopMutation(existing, comparison, opts.compareTimestamp ?? false, opts.okfVersion,
    (mode === "overwrite" || opts.okfVersion !== "0.1") && persistActor && opts.actor !== undefined,
    opts.registry.kinds.get(String(comparison.frontmatter.type))?.fields.required.includes("actor") ?? false)) {
    return { candidate: { frontmatter: structuredClone(existing.frontmatter), body: existing.body }, changed: false, warnings: validateUnchangedDocument(existing, opts.registry, opts.strict, opts.okfVersion), guidance: [] };
  }
  const candidate = mode === "overwrite"
    ? comparison
    : attributeCandidate(comparison, opts.actor, persistActor, opts.okfVersion, opts.registry);
  const { warnings, kind, undeclared } = validateCandidate(opts.id, candidate, opts.registry, opts.strict, opts.okfVersion, decisionNow, existing);
  // Once a stored document conforms to its own Kind, a lenient overwrite cannot regress it.
  // Raw existing values decide eligibility; existing debt remains editable and an ungoverned
  // replacement carries no warnings, preserving the explicit retyping escape.
  if (mode === "overwrite" && !opts.strict && existing && warnings.length > 0 && conforms(existing, opts.registry)) {
    throw new KindConformanceError(opts.id, kind!.governs, warnings, opts.okfVersion);
  }
  return { candidate, changed: true, warnings: [...warnings, ...undeclared], guidance: writeGuidance(opts.registry, opts.okfVersion, existing, candidate) };
}

/**
 * True when `existing` already satisfies ITS OWN governing kind — the monotone ratchet's
 * precondition. Validates the RAW existing
 * frontmatter — no timestamp defaulting — because the existing doc IS its raw bytes; nothing
 * normalizes it unless written. This keeps the ratchet in agreement with `status`'s
 * `conformance_debt` (both call `validateAgainstKind` on the same unmodified frontmatter). `validateAgainstKind` only reads `doc.frontmatter`, so
 * passing `existing` directly is safe — no defensive clone needed.
 */
function conforms(existing: OkfDocument, registry: KindRegistry): boolean {
  const kind = registry.kinds.get(String(existing.frontmatter.type));
  if (!kind) return false;
  return validateAgainstKind(existing, kind).length === 0;
}

function resolvePersistActor(opts: { actor?: string; persistActor?: boolean }): boolean {
  return opts.persistActor ?? (opts.actor !== undefined);
}

export async function mutateDocument(opts: MutateDocumentOptions): Promise<DocumentMutationResult> {
  if (opts.requestId !== undefined && (opts.mode !== "create-only" || typeof opts.requestId !== "string" || !isRequestIdentity(opts.requestId))) {
    throw new InvalidInputError("requestId requires create-only mode and a valid request identity.");
  }
  if (opts.expectedVersion !== undefined && opts.mode !== "patch" && opts.mode !== "replace-document") {
    throw new InvalidInputError("expectedVersion requires patch or replace-document mode.");
  }
  opts = { ...opts, bundle: { ...opts.bundle, backend: backendFor(opts.bundle) } };
  if (opts.inventoryGuard !== undefined) {
    if (opts.mode !== "replace-document" || opts.onAbsent !== "fail" || typeof opts.expectedVersion !== "string" || (opts.maxAttempts !== undefined && opts.maxAttempts !== 1)) {
      throw new InvalidInputError("Inventory guard requires existing replace-document, exact target version and one attempt.");
    }
    const captured = captureInventoryGuardRequest({ ...opts.inventoryGuard, id: opts.id, expectedVersion: opts.expectedVersion,
      doc: { id: opts.id, frontmatter: { type: "Concept" }, body: "" } });
    opts.inventoryGuard = { target: captured.target, domain: captured.domain, inventory: captured.inventory };
  }

  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const onAbsent = opts.onAbsent ?? "fail";
  const compareTimestamp = opts.compareTimestamp ?? false;
  const persistActor = resolvePersistActor(opts);
  const seedClock = opts.seedGenerationClock ?? true;
  const okfVersion = opts.okfVersion ?? await readBundleEdition(opts.bundle);
  assertOkfMutationVersion(okfVersion, opts.mode, opts.expectedVersion);
  const now = opts.now ?? (() => new Date().toISOString());
  const context: DocumentMutationContext = { okfVersion };
  if ((opts.input === undefined) === (opts.buildCandidate === undefined)) throw new InvalidInputError("Supply exactly one semantic input or buildCandidate.");
  if (opts.input !== undefined && opts.mode !== "patch") throw new InvalidInputError("Semantic field/domain input requires patch mode.");
  let scope: FieldActionScope | undefined;
  let scopes: FieldActionScope[] | undefined;
  const build = async (existing: OkfDocument | undefined, decisionNow: () => string): Promise<DocumentMutationCandidate> => {
    scope = undefined;
    scopes = undefined;
    let candidate: DocumentMutationCandidate;
    const assertTypedAssignments = (fields: readonly string[]) => {
      const kind = existing && opts.registry.kinds.get(String(existing.frontmatter.type));
      if (kind) for (const field of fields) assertTypedListPatch(kind, field);
    };
    if (opts.input !== undefined) {
      if (!existing) throw new DocumentNotFoundError(opts.id);
      const input = typeof opts.input === "function" ? await opts.input(structuredClone(existing), context) : opts.input;
      if (input.kind === "field-action") {
        if ((input.action.action === "edit" || input.action.action === "replace-all") && opts.expectedVersion === undefined) throw new InvalidInputError("edit and replace-all require expectedVersion from an observed document.");
        const prepared = prepareDocumentFieldAction(existing, input.action, { registry: opts.registry, okfVersion, now: decisionNow });
        candidate = prepared.candidate;
        scope = prepared.scope;
      } else if (input.kind === "field-actions") {
        if (!Array.isArray(input.actions) || input.actions.length === 0) throw new InvalidInputError("field-actions requires a nonempty list of field actions.");
        if (input.actions.some(action => action?.action === "edit" || action?.action === "replace-all") && opts.expectedVersion === undefined) throw new InvalidInputError("edit and replace-all require expectedVersion from an observed document.");
        let working: OkfDocument = existing;
        const prepared: FieldActionScope[] = [];
        for (const action of input.actions) {
          const step = prepareDocumentFieldAction(working, action, { registry: opts.registry, okfVersion, now: decisionNow });
          working = { id: existing.id, ...step.candidate };
          prepared.push(step.scope);
        }
        candidate = { frontmatter: working.frontmatter, body: working.body };
        scopes = prepared;
      } else if (input.kind === "assign") {
        assertTypedAssignments(Object.keys(input.assignments));
        candidate = prepareDocumentAssignments(existing, input.assignments);
        if (input.body !== undefined) candidate.body = input.body;
        if (input.refreshTimestamp && okfVersion === "0.1") candidate.frontmatter.timestamp = decisionNow();
      } else if (input.kind === "verify") {
        if (!supportsEdition("verification", okfVersion)) throw new InvalidInputError(`Verification events require OKF ${supportedEditionsText("verification", "or", "v")}.`);
        candidate = { frontmatter: appendVerificationEvent(existing.frontmatter, input.event, okfVersion), body: existing.body };
      } else if (input.kind === "kind-field") candidate = prepareKindFieldMutation(existing, input.mutation, okfVersion);
      else throw new InvalidInputError("Unknown document mutation input.");
    } else {
      // From here on, the guard, any callback, and persistence must observe one owned proposal.
      candidate = structuredClone(await opts.buildCandidate!(existing === undefined ? undefined : structuredClone(existing), context));
      if (existing && opts.mode === "patch") {
        assertTypedAssignments(Object.keys(candidate.frontmatter).filter(field => !okfValuesEqual(existing.frontmatter[field], candidate.frontmatter[field])));
        assertOrdinaryPatch(existing.frontmatter, candidate.frontmatter);
      }
    }
    return candidate;
  };
  const prepare = async (existing: OkfDocument | undefined, decisionNow: () => string) => {
    // Every mode decides a create here with no existing document, so this is the one place a new
    // id meets the canonical-spelling rule; ids that already exist stay editable.
    const why = existing === undefined ? nonCanonicalDocumentId(opts.id) : null;
    if (why !== null) {
      const suggested = suggestCanonicalDocumentId(opts.id);
      let taken = false;
      try {
        taken = suggested !== undefined && await existsDoc(opts.bundle, suggested);
      } catch (error) {
        // The canonical spelling is itself an alias of an existing entry (a legacy NFD folder,
        // say), so it can never be created either: offer no suggestion rather than a dead one.
        if (!(error instanceof FilesystemIdentityAliasError)) throw error;
        throw new NonCanonicalDocumentIdError(opts.id, why, undefined);
      }
      assertCanonicalNewDocumentId(opts.id, () => taken);
    }
    const candidate = await build(existing, decisionNow);
    const markdown = okfVersion === "0.3" && existing && existing.body !== candidate.body
      ? { before: markdownSource(existing.body), after: markdownSource(candidate.body) } : undefined;
    if (existing) guardBodyReplace(
      opts.bundle, existing, candidate.body, opts.bodyReplace, okfVersion, markdown,
      opts.preserveLinkText === true ? "exact-edge" : "target",
    );
    await opts.assertCandidate?.(existing === undefined ? undefined : structuredClone(existing), structuredClone(candidate), context);
    return prepareCandidate(existing, candidate, {
      mode: opts.mode, id: opts.id, registry: opts.registry, strict: opts.strict, okfVersion, now: decisionNow,
      actor: opts.actor, producer: opts.producer, persistActor, compareTimestamp, seedGenerationClock: seedClock,
    }, markdown);
  };
  const persist = (next: OkfDocument, options: WriteOptions) =>
    persistDocForEdition(backendFor(opts.bundle), next, assertWritableConceptDocument(next), okfVersion, options, opts.inventoryGuard);

  if (opts.mode === "create-only") {
    // Fail closed: create-only issues NO read — its CAS basis is expect-absent — so there is no
    // observed state to evaluate an assertion against. Accepting the option and silently not
    // enforcing it would leave a caller believing an unenforced guard is enforced.
    if (opts.preconditions !== undefined && opts.preconditions.length > 0) {
      throw new InvalidInputError(
        "field preconditions require an observed document; 'create-only' performs no read "
          + "(use mode 'patch' with onAbsent: 'create')",
      );
    }
    const decisionNow = onceNow(now);
    const { candidate, warnings } = await prepare(undefined, decisionNow);
    const { doc, version } = await persist({ id: opts.id, ...candidate }, {
      expectedVersion: null,
      ...(opts.requestId !== undefined ? { requestId: opts.requestId } : {}),
      actor: opts.actor,
      bodyReplace: opts.bodyReplace,
    });
    return { doc, changed: true, version, warnings, guidance: writeGuidance(opts.registry, okfVersion, undefined, doc) };
  }

  // The version of the read the CURRENT attempt is deciding over. `versionedMutation` withholds
  // version tokens from `decide` so a decision can never be paired with a different read's token;
  // this records it for the one attempt in flight, and it is only ever REPORTED (the hard-CAS
  // comparison and a precondition refusal's `observedVersion`) — never used to build a candidate.
  let lastReadVersion: Version | null = null;
  const readExisting = async (): Promise<{ state: OkfDocument | undefined; version: Version | null }> => {
    try {
      const { doc, version } = await readDocVersioned(opts.bundle, opts.id);
      lastReadVersion = version;
      return { state: doc, version };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        lastReadVersion = null;
        return { state: undefined, version: null };
      }
      throw error;
    }
  };

  if (opts.mode === "overwrite") {
    let savedDoc: OkfDocument | undefined;
    let decidedExisting: OkfDocument | undefined;
    let warnings: ValidationWarning[] = [];
    const outcome = await versionedMutation<OkfDocument, { doc?: OkfDocument }>({
      read: readExisting,
      decide: async (existing) => {
        const decisionNow = onceNow(now);
        decidedExisting = existing;
        assertFieldPreconditions(opts.id, existing?.frontmatter, opts.preconditions, lastReadVersion);
        const prepared = await prepare(existing, decisionNow);
        const { candidate, changed } = prepared;
        warnings = prepared.warnings;
        if (!changed) {
          return { action: "done", result: { doc: existing } };
        }

        return { action: "write", next: { id: opts.id, ...candidate }, result: {} };
      },
      write: async (next, expectedVersion) => {
        const written = await persist(next, {
          expectedVersion,
          actor: opts.actor,
          bodyReplace: opts.bodyReplace,
        });
        savedDoc = written.doc;
        return written.version;
      },
      maxAttempts,
    });
    return outcome.wrote
      ? { doc: savedDoc!, changed: true, version: outcome.version!, warnings, guidance: writeGuidance(opts.registry, okfVersion, decidedExisting, savedDoc!) }
      : { doc: outcome.result.doc!, changed: false, version: outcome.version!, warnings, guidance: [] };
  }

  let savedDoc: OkfDocument | undefined;
  const hardCas = opts.expectedVersion !== undefined;
  const outcome = await versionedMutation<OkfDocument, { doc?: OkfDocument; warnings: ValidationWarning[]; guidance: KindValueGuidance[] }>({
    read: async () => {
      const read = await readExisting();
      if (read.state === undefined && onAbsent === "fail") throw new DocumentNotFoundError(opts.id);
      return read;
    },
    decide: async (existing) => {
      const decisionNow = onceNow(now);
      // Ahead of the version comparison on purpose: when both an asserted fact and the caller's
      // version token are stale, the domain answer is the true one and the terminal one. Reporting
      // a conflict instead would tell a refused caller its premise merely moved, and invite the
      // re-read-and-retry that overwrites whoever changed the field.
      assertFieldPreconditions(opts.id, existing?.frontmatter, opts.preconditions, lastReadVersion);
      if (hardCas && lastReadVersion !== opts.expectedVersion) {
        throw new VersionConflict(opts.id, opts.expectedVersion!, lastReadVersion);
      }

      const { candidate, changed, warnings, guidance } = await prepare(existing, decisionNow);
      if (!changed && opts.inventoryGuard) throw new InvalidInputError("Inventory-guarded replacement requires a meaningful change.");
      if (!changed) return { action: "done", result: { doc: existing, warnings, guidance } };
      return { action: "write", next: { id: opts.id, ...candidate }, result: { warnings, guidance } };
    },
    write: async (next, expectedVersion) => {
      const written = await persist(next, {
        expectedVersion: hardCas ? opts.expectedVersion! : expectedVersion,
        actor: opts.actor,
        bodyReplace: opts.bodyReplace,
      });
      savedDoc = written.doc;
      return written.version;
    },
    maxAttempts: hardCas ? 1 : maxAttempts,
  });

  const scoped = { ...(scope ? { scope } : {}), ...(scopes ? { scopes } : {}) };
  return outcome.wrote
    ? { doc: savedDoc!, changed: true, version: outcome.version!, warnings: outcome.result.warnings, guidance: outcome.result.guidance, ...scoped }
    : { doc: outcome.result.doc!, changed: false, version: outcome.version!, warnings: outcome.result.warnings, guidance: [], ...scoped };
}

/** The rule a document must meet to be saved as a concept document (a safe id, not a bundle's
 * own file, a type), as every mutation checks it before it writes. */
export { assertWritableConceptDocument };
export { TypedListPatchError, assertTypedListPatch, BodyReplaceError, bodyPreviewFinding, computeDroppedLinks, guardBodyReplace, guardTruncatedBodyPreview, guardDroppedLinks, droppedLinks } from "./body-replace-guards.js";
export type { BodyReplaceFinding, BodyPreviewFinding, BodyReplacePosture } from "./body-replace-guards.js";
