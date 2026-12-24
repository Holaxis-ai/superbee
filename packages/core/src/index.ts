/**
 * `@superbee/core` — the OKF store engine.
 *
 * An **Open Knowledge Format (OKF v0.1 or v0.2)** *Knowledge Bundle* is a
 * directory tree of UTF-8 markdown files, each carrying a YAML frontmatter block
 * (delimited by `---` lines) plus a markdown body. Every non-reserved `.md` file
 * is a *Concept*; its *Concept ID* is the file path minus `.md`
 * (e.g. `tables/users.md` -> `tables/users`).
 *
 * The FILESYSTEM is the source of truth by default, but storage is routed through
 * a pluggable {@link StorageBackend} (default: {@link FilesystemBackend}). This
 * module implements bundle I/O, standard-markdown cross-links (never wikilinks),
 * derived backlinks, freshness derived from the edition's meaningful-change clock, and reserved-file
 * (`index.md`/`log.md`) handling. Human-facing bundle Pages consume this engine through the
 * reference server's narrow browser bridge (read-only v0 plus shell-confirmed local proposals).
 *
 * The public function signatures below are contract-stable; everything past the
 * "extensions" line is additive (pure helpers, reserved-file accessors, and the
 * ported content_type utilities).
 *
 * @see OKF spec — GoogleCloudPlatform/open-knowledge-format, `SPEC.md`
 * @packageDocumentation
 */

// ── Contract types (re-exported verbatim from `types.ts`) ─────────────────────
export type {
  ConceptId,
  Frontmatter,
  OkfDocument,
  Bundle,
  InitBundleOptions,
  QueryFilter,
  SourceIdentity,
  Link,
  EdgeFilter,
  FreshnessVerdict,
  FreshnessOptions,
  FreshnessResult,
  ReservedFilename,
  StorageBackend,
  StorageCapabilities,
  Version,
  ReadResult,
  ReservedReadResult,
  VersionInfo,
  WriteOptions,
  DeleteOptions,
} from "./types.js";

export type { OkfAuthoringVersion, OkfFeatureEdition } from "./okf-authoring.js";
export { EditionUnsupportedFieldError } from "./okf-authoring.js";

// ── Contract functions ────────────────────────────────────────────────────────
export {
  initBundle,
  readBundleEdition,
  readBundleOkfVersion,
  resolveOkfAuthoringVersion,
  resolveOkfEdition,
  DEFAULT_OKF_AUTHORING_VERSION,
  SUPPORTED_OKF_AUTHORING_VERSIONS,
  editionSupport,
  supportedEditionsText,
  supportsEdition,
  writeDoc,
  readDoc,
  existsDoc,
  query,
  parseLinks,
  backlinks,
  queryEdges,
} from "./bundle.js";

// Version-surfacing engine API (additive; the seam's hard-case capabilities threaded
// through the engine): `writeDocVersioned` returns the write's version token; `readDocVersioned`
// returns a document with its version; `docVersions` exposes attributed history. The plain
// `writeDoc`/`readDoc` above keep their historical `OkfDocument` returns unchanged.
export { writeDocVersioned, readDocVersioned, docVersions } from "./bundle.js";
export type { WriteResult } from "./bundle.js";

// Delete (additive; the DELETE-operation pass): hard-delete, non-cascading, reserved files
// stay non-deletable (guarded at the SAME engine layer writeDocVersioned's reserved-file
// check lives at), idempotent (absent -> false, never an error). `deleteDoc` carries the
// engine's id-safety/reserved-file guard; `deleteBlob` is a pure pass-through, mirroring
// the blob wrappers above.
export { deleteDoc, deleteBlob } from "./bundle.js";

// Blob storage engine wrappers: opaque bytes + a
// content-type, addressed by a bundle-relative key DISJOINT from the concept-document
// namespace, versioned by a raw-byte content hash, CAS-able, actor-attributed — reusing
// the doc seam's version/CAS/actor machinery. Future consumers (the CLI's `promote`/
// `pull`) route through ONLY these, never a backend directly.
export { readBlob, writeBlob, existsBlob, listBlobs } from "./bundle.js";
export type { BlobKey, ReadBlobResult } from "./types.js";

export { freshness, staleAfterInstant } from "./freshness.js";
export { escapeHostJson, stripHostControls, stripHostData, stripHostText } from "./host-text.js";
// The one equality for OKF frontmatter values: what the write policy treats as unchanged.
export { okfValuesEqual } from "./okf-authored-values.js";

// OKF trust: the one actor grammar and the one `verified` read/append policy every surface
// (CLI receipts, status counts, list projection, the UI header) derives the trust tier through.
export { OKF_ACTOR_FORMS, assertDoorProducer, isOkfActor, isHumanActor, suggestOkfActor } from "./okf-actor.js";
export type { OkfActorSuggestion } from "./okf-actor.js";
export {
  TRUST_TIERS,
  TRUST_TIER_FIELD,
  appendVerificationEvent,
  bundleTrustTierCounts,
  latestVerifiedAt,
  parseIsoInstant,
  storedInstant,
  trustTier,
  trustTierCounts,
  verificationEvents,
} from "./verification.js";
export type { AppendVerificationOptions, TrustTier, TrustTierCounts, VerificationEvent } from "./verification.js";

// Pluggable storage: the seam is `StorageBackend` (types.ts). `FilesystemBackend` is
// the DEGENERATE default adapter (the engine falls back to it for a `{ root }` bundle);
// `MemoryBackend` implements the SAME contract for the hard case (real version chain,
// enforced compare-and-swap, per-write actor) and proves the engine is backend-neutral.
export { FilesystemBackend, probeFilesystemPath } from "./backend.js";
export { identityTempName, isIdentityTempName } from "./filesystem-temp-name.js";
export { createFilesystemRuntime } from "./filesystem.js";
export type { FilesystemRuntime } from "./filesystem.js";
export type { FilesystemBackendOptions, FilesystemHostPolicy } from "./filesystem-host.js";
export { MemoryBackend } from "./memory-backend.js";
// The journaled-backend seam (`journaled-backend.ts`): what an adapter adds to `StorageBackend`
// so a browser-local working copy's sync runtime can journal intents through it. The IndexedDB
// adapter implements it behind the `indexeddb-backend` subpath.
export { IntentHoldConflict, IntentStateConflict, JournalGuardConflict, captureJournalGuard } from "./journaled-backend.js";
export type {
  IntentPatch,
  IntentRecord,
  IntentUpdateOptions,
  JournalGuard,
  MetaExpectation,
  MetaWriteOptions,
  JournaledBackend,
  JournaledDeleteOptions,
  JournaledDeleteResult,
  JournaledReadResult,
  JournaledWriteOptions,
  MetaRecord,
  NewIntentRecord,
  RetireAcknowledgedOptions,
} from "./journaled-backend.js";

// Internal-workspace filesystem arbitration authority. CLI create-only policy reuses this
// external same-user lock rather than defining a second lock protocol or writing claims into a
// portable bundle tree.
export {
  withFilesystemMutationLock,
  FilesystemMutationLockError,
  filesystemMutationLockPath,
} from "./filesystem-lock.js";
export type {
  FilesystemMutationLockOptions,
  FilesystemMutationLockOwner,
} from "./filesystem-lock.js";

// The wire protocol's answer shapes, parsers and typed rejection, for a host that serves or reads
// the same grammar (docs/WIRE-PROTOCOL.md). The in-repo test client stays internal.
export { RemoteError, MalformedAnswer, MALFORMED_ANSWER, isMalformedAnswer } from "./remote-error.js";
export { SNAPSHOT_DIGEST_MISMATCH, SNAPSHOT_TRUNCATED, parseHeadsAnswer, readSnapshotStream } from "./remote-parsers.js";
export type { HeadsOptions, HeadsResult, ReadSnapshotStreamOptions, RemoteSnapshot, SnapshotDocument, SnapshotHeader, WireCapabilities } from "./remote-parsers.js";
export { headsDigest, isHeadsDigest, sortHeads } from "./heads-digest.js";
export type { DocumentHead } from "./heads-digest.js";

// Versioning / attribution primitives shared by every adapter: the content-addressed
// version token, a default actor, and the typed compare-and-swap conflict error.
// `blobVersion` is the raw-bytes sibling of `contentVersion`/`versionOfBytes` (blobs
// are hashed directly, never routed through a string/UTF-8 step).
export {
  contentVersion,
  versionOfBytes,
  blobVersion,
  defaultActor,
  VersionConflict,
  isContentVersion,
  stripETagWrapper,
} from "./versioning.js";

// The ONE versioned-mutation boundary: a shared read-decide-CAS-retry
// primitive consumed by document, link, and index mutation policies instead of
// independently hand-rolled loops.
export { versionedMutation } from "./mutation.js";
export type { MutationDecision, VersionedMutationOptions, VersionedMutationOutcome } from "./mutation.js";

// Shared document mutation policy below any transport or presentation boundary. CLI and
// future trusted consumers reuse create/overwrite/patch semantics without importing CLI code.
export {
  mutateDocument,
  DocumentNotFoundError,
  KindConformanceError,
} from "./document-mutation.js";
export type {
  DocumentMutationCandidate,
  DocumentMutationContext,
  DocumentMutationMode,
  DocumentMutationResult,
  MutateDocumentOptions,
} from "./document-mutation.js";

// Field preconditions: the domain-invariant guard `mutateDocument` evaluates against each
// attempt's fresh read, inside the same decision the CAS write is paired with. `PreconditionFailed`
// is terminal — consumers branch on the type and map it to their own conflict shape.
export { PreconditionFailed, assertFieldPreconditions } from "./document-precondition.js";
export type { FieldExpectation, FieldPrecondition } from "./document-precondition.js";

// ── Extensions (additive; do not break the contract) ──────────────────────────

// `list` is an alias of `query` (the `list/query` API surface).
export { list } from "./bundle.js";
export type { QueryOptions, SkippedDoc } from "./bundle.js";
export { isPermissionDeniedSkip } from "./skip-reasons.js";

// Head-projection scan + its canonical filter predicate — contracts documented at the
// definition sites (bundle.ts/types.ts). The delete-tolerant batch read they share
// (`readManyExisting`) is exported from the `engine` subpath, for the cross-bundle resolver.
export { queryHeads, classifyChangedPath } from "./bundle.js";
export { matchesFilter, matchesSourceIdentity, hasSourceIdentity } from "./query-filter.js";
export { applyQuerySelectionFilters } from "./query-selection.js";
export type { QuerySelectionParams } from "./query-selection.js";
export type { HeadResult } from "./types.js";

// Portable, ownership-governed `index.md` projection. Raw reserved-file interop stays on the backend seam.
export {
  GENERATED_INDEX_MARKER,
  IndexProjectionWriteError,
  planIndexProjection,
  prepareIndexProjection,
  applyIndexProjection,
} from "./index-projection.js";
export type {
  PlannedIndex,
  IndexProjectionPlan,
  IndexProjectionDisposition,
  PreparedIndexTarget,
  ReadyIndexProjection,
  RefusedIndexProjection,
  IndexProjectionPreparation,
  AppliedIndexTarget,
  IndexProjectionApplyResult,
} from "./index-projection.js";

// Pure, unit-testable path / link / note / freshness helpers.
export {
  RESERVED_FILENAMES,
  classifyBundlePath,
  isReservedFile,
  conceptIdFromPath,
  pathFromConceptId,
  assertSafeConceptId,
  assertSafeReservedDir,
  assertSafeReservedFilename,
  compareStorageKeys,
  assertSafeBlobKey,
  toPosix,
  nonCanonicalSpelling,
} from "./paths.js";
export { nonCanonicalDocumentId } from "./new-document-id.js";
export type { BundlePath, NonCanonicalDocumentId, WalkPathClass } from "./paths.js";

export {
  extractMarkdownLinks,
  extractMarkdownLinkSpans,
  rewriteMarkdownLinks,
  resolveConceptId,
  relativeHref,
  parseLinksFromDoc,
  isExternalHref,
} from "./links.js";
export type { RawLink, MarkdownLinkSpan } from "./links.js";
export { emitLinkHref } from "./link-emit.js";
export type { LinkHrefTarget } from "./link-emit.js";
// Link-add rules: the targets and texts a link writer refuses, as typed refusals.
export { LinkAddRefusedError, assertLinkTextWritable, planLocalLinkAdd, planQualifiedLinkAdd } from "./link-add.js";
export type { LinkAddRefusal, LinkAddRefusalReason, LocalLinkAddPlan, QualifiedLinkAddPlan } from "./link-add.js";
export { appendedLinkBody, type AppendedLinkTarget } from "./engine.js";
// Whole-document replace rules, as typed refusals.
export { DocumentReplaceRefusedError, assertWholeDocumentReplace } from "./document-replace-rules.js";
export type { DocumentReplaceRefusal, WholeDocumentReplaceIntent } from "./document-replace-rules.js";

// Document transfer: plan, apply and resume an import of chosen documents from a bound bundle.
export {
  DOCUMENT_TRANSFER_CONTRACT,
  PROMOTION_TYPE,
  PROMOTIONS_PREFIX,
  planDocumentTransfer,
  applyDocumentTransfer,
  resumeDocumentTransfer,
  DOCUMENT_REFRESH_TOKEN_PREFIX,
  planDocumentRefresh,
  applyDocumentRefresh,
  TransferConflictError,
  TransferPlanChanged,
  TransferInterrupted,
  TransferResumeConflict,
} from "./document-transfer.js";
export type {
  RefreshAction,
  RefreshRequest,
  RefreshEntry,
  RefreshPlan,
  TransferSelection,
  TransferSource,
  TransferRequest,
  TransferConflictCode,
  TransferConflict,
  LinkRewriteKind,
  LinkUntouchedReason,
  LinkRewrite,
  TransferKindState,
  TransferEntry,
  TransferCounts,
  TransferPlan,
  TransferWritten,
  TransferResult,
} from "./document-transfer.js";

// Cross-bundle links (`okf://<alias>/<path>.md`): the qualified-href grammar, the
// `docs/dependencies` declaration with bundle identity, and the resolver interface.
export {
  QUALIFIED_HREF_PREFIX,
  isQualifiedHref,
  parseQualifiedHref,
  qualifiedHref,
  parseQualifiedLinks,
  qualifiedLinkEdge,
  parseQualifiedKindTarget,
} from "./qualified-links.js";
export type { QualifiedRef, QualifiedLink, ParsedQualifiedHref } from "./qualified-links.js";
// The typed-edge vocabulary: `link-type text -> declaring kind(s)` over a loaded registry, and the
// qualified-target checks `link`, `status` and recipe evolution share.
export { collectLinkDeclarations, localEdgeQualifiedDeclaration, localEdgeViolation, qualifiedEdgeViolation } from "./link-types.js";
export type { LinkTypeDeclaration } from "./link-types.js";
// Link findings: the edges a body registers and the link-shaped text that will not register.
export {
  LINK_NOT_RECOGNIZED,
  LINK_TARGET_ABSENT,
  LINK_TYPE_VIOLATION,
  LINK_TYPE_CASE_VARIANT,
  inspectDocumentLinks,
  documentLinkReport,
  linkTargetAbsentFinding,
  linkTypeFinding,
} from "./link-findings.js";
export type {
  LinkNotRecognizedReason,
  LinkFindingLocation,
  LinkNotRecognizedDetails,
  LinkTargetAbsentDetails,
  LinkTypeViolationDetails,
  LinkTypeCaseVariantDetails,
  LinkNotRecognizedFinding,
  LinkTargetAbsentFinding,
  LinkTypeViolationFinding,
  LinkTypeCaseVariantFinding,
  LinkTypeFinding,
  LinkFinding,
  LinkTargetReader,
  DocumentLinkReport,
} from "./link-findings.js";
export {
  isHostedBundleId,
  BUNDLE_NAME_DOC_ID,
  BUNDLE_NAME_DOC_TYPE,
  declaredBundleId,
  DEPENDENCIES_DOC_ID,
  DEPENDENCIES_DOC_TYPE,
  BUNDLE_ALIAS,
  isBundleAlias,
  isNonPortableDependencyPath,
  parseDependencies,
  BundleIdRefusedError,
  bundleIdDeclaration,
  assertBundleNameDocument,
  DependencyDeclarationRefusedError,
  assertDependencyEntry,
  addDependencyDeclaration,
  assertDependencyDocument,
  removeDependencyDeclaration,
} from "./dependencies.js";
export type {
  BundleIdRefusal,
  DependencyDeclarationRefusal,
  DependencyDeclarationResult,
  DependencyPin,
  DependencyEntry,
  DependencyMap,
  DependencyProblemCode,
  DependencyProblem,
  ParsedDependencies,
  ParseDependenciesOptions,
} from "./dependencies.js";
export {
  UNRESOLVED_REASONS,
  RECORD_REASONS,
  isRecordReason,
  NOT_AUTHORIZED_DETAIL,
  createLocalResolver,
  resolveQualifiedLinks,
} from "./cross-bundle.js";
export type {
  UnresolvedReason,
  Resolution,
  CrossBacklink,
  BundleResolver,
  CommitPin,
  PinCheck,
  BundleBinding,
  LocalResolverOptions,
  QualifiedLinkResolution,
} from "./cross-bundle.js";

export { parseTimestamp, invalidLegacyTimestamp } from "./freshness.js";

export {
  SUPERBEE_UPDATED_BY_FIELD,
  mutationActorFromFrontmatter,
  persistMutationActor,
} from "./mutation-attribution.js";
export type { PersistMutationActorOptions } from "./mutation-attribution.js";

export {
  parseMarkdown,
  stringifyDoc,
  stringifyWithData,
  normalizeDocumentBodyForStorage,
  isUsableTimestamp,
  MalformedDocumentError,
} from "./frontmatter.js";

export type { ParseDocumentOptions } from "./frontmatter.js";
export { FRONTMATTER_LIMITS, loadBoundedYaml } from "./bounded-yaml.js";
export { assertStorableFrontmatter } from "./portable-frontmatter.js";
export type { BoundedYamlOptions } from "./bounded-yaml.js";
export { FrontmatterLimitError } from "./frontmatter-contract.js";
export type { FrontmatterLimitCode, MalformedDocumentCode } from "./frontmatter-contract.js";

// Typed input-validation rejection — consumer boundaries branch on the TYPE (CLI: USAGE/exit 2),
// never on message prose. `FilesystemIdentityAliasError` is the alias verdict of the filesystem
// adapter (a subclass, so it maps through the same branch); `ConcurrentReplacementError` is its
// bounded-retry runtime condition.
export { InvalidInputError, FrontmatterRefusedError, NonCanonicalDocumentIdError, OkfActorError, OkfTimestampRefusedError, FilesystemIdentityAliasError, ConcurrentReplacementError } from "./errors.js";
export { applyV02MutationMetadata } from "./document-write-policy.js";

// Kind conventions: a bundle-declared, opt-in document-kind
// registry — validation + per-kind freshness horizons, read from `Convention` docs under
// `conventions/`. THE mechanism is core (one implementation, consumed by CLI/server/future
// MCP); usage is opt-in per bundle. A conventions-free bundle is byte-for-byte unaffected.
export {
  CONVENTIONS_PREFIX,
  CONVENTION_TYPE,
  isConventionId,
  isConventionRecord,
  PROGRESS_STATUS_FIELD,
  SUPERBEE_PROGRESS_STATUS_FIELD,
  RESERVED_KIND_FIELD_NAMES,
  progressStatusStorageField,
  progressStatusCoordinate,
  resolveKindFieldCoordinate,
  claimCoordinates,
  kindInputFieldNames,
  readKindField,
  projectLogicalKindFields,
  projectKindForAuthoring,
  projectKindValidationWarnings,
  kindValueGuidance,
  isKindFieldValidationWarning,
  validateAgainstKind,
  isPresent,
  defaultTimestampAndValidateAgainstRegistry,
  freshnessHorizonMs,
  kindConventionDoc,
  parseConventionDoc,
  buildKindRegistry,
  compareReadingOrder,
  splitSections,
  isTerminal,
  KIND_FIELD_TYPES,
  KIND_FIELD_TYPE_DESCRIPTIONS,
  isKindFieldType,
  kindFieldTypeProblem,
  kindFieldInputValue,
  isKindListField,
  UNDECLARED_FIELDS_POLICIES,
} from "./kinds.js";
export { loadKinds } from "./kinds-load.js";
export { compareCodePoints } from "./code-point-order.js";
export { compareCodeUnits } from "./code-unit-order.js";
export { foldPath } from "./path-fold.js";
export type {
  KindClaimCoordinates,
  KindClaimPolicy,
  KindConvention,
  KindFieldCoordinate,
  KindFields,
  KindFieldType,
  KindRegistry,
  KindValueGuidance,
  RegistryValidationResult,
  UndeclaredFieldsPolicy,
} from "./kinds.js";

// Ported MIME utilities.
// `resolveContentType` is the ONE place a blob's content-type is resolved (explicit
// override > inferred from key extension > `DEFAULT_BLOB_CONTENT_TYPE`) — every
// backend's blob methods route through it.
export {
  EXTENSION_CONTENT_TYPES,
  extensionOfDocKey,
  inferContentTypeFromDocKey,
  inferContentTypeForNewBlob,
  resolveContentType,
  DEFAULT_BLOB_CONTENT_TYPE,
} from "./content-type.js";
export type { ContentTypeInference, ValidationWarning } from "./content-type.js";

export { invalidOkfTimestamps, assertAuthoredOkfTimestamps, type InvalidOkfTimestamp } from "./okf-timestamps.js";

export { isOkfLifecycleStatus, OKF_LIFECYCLE_STATUSES } from "./okf-lifecycle.js";

export { prepareDocumentFieldAction, isStandardDocumentSetField, FieldActionError, type FieldActionErrorDetails, type SourceCandidateIdentity, type FieldAction, type SourceEntry, type SourceSelector, type FieldActionScope, type FieldActionContext, type PreparedDocumentFieldAction } from "./document-field-actions.js";
export { prepareDocumentMutationCandidate, type PrepareDocumentMutationOptions, type DocumentMutationInput } from "./document-mutation.js";
export { KindFieldMutationConflict, prepareKindFieldMutation, type KindFieldMutation } from "./kind-field-mutation.js";
export {
  BODY_DELIVERY_LIMITS, prepareBodyDelivery, validatePreparedBodyDelivery, assertSameBodyDelivery,
  validateBodyReceipt, performBodyDelivery, reconcileBodyReceipt,
} from "./governed-body-write.js";
export type {
  BodyUpdateOperation, PreparedBodyDelivery, CommittedBodyReceipt, BodyDeliveryOutcome,
  BodyDeliveryTransport, BodyDeliveryResult, BodyDeliveryInput, BodyDeliveryPremise,
  BodyLocalSnapshot, BodyReconciliationProposal,
} from "./governed-body-write.js";

export { isManagedDocumentMetadataField, MANAGED_DOCUMENT_METADATA_FIELDS } from "./managed-document-metadata.js";

export { kindCoverage } from "./kind-coverage.js";
export { KIND_FIELD_UNDECLARED, KIND_TYPE_UNDECLARED, isKindEnvelopeField, kindTypeKey, kindDeclaredFieldNames, kindDeclaredStorageFields, kindFieldsUndeclaredFinding, undeclaredFrontmatterKeys, undeclaredFieldWarnings, undeclaredTypeFinding, unknownKindFieldNames } from "./kind-undeclared-fields.js";
export type { KindFieldUndeclaredDetails, KindFieldUndeclaredFinding, KindTypeUndeclaredDetails, KindTypeUndeclaredFinding } from "./kind-undeclared-fields.js";
export {
  BUNDLE_SECTIONS, OWNED_BLOB_ROOTS, OWNED_LOCATIONS, RECIPES_PREFIX, REFERENCE_TYPE, REFERENCES_PREFIX, SUPERBEE_RESERVED_ROOT_PREFIX,
  isGraphDefinitionDocument, isSystemDocument, ownedLocationOf, sectionOf,
} from "./system-documents.js";
export type { BundleSection, OwnedLocation, TypeReach } from "./system-documents.js";

export { bodyPage, PAGE_DEFAULT_BYTES, PAGE_MAX_BYTES, PAGE_MIN_BYTES, type BodyPage } from "./body-pages.js";

export {
  BODY_PREVIEW_LIMIT, DOC_READ_PREVIEW_BYTES, BODY_PREVIEW_TRUNCATION_MARKER, BODY_PREVIEW_TRUNCATION_SIGNATURE,
  BODY_PREVIEW_KEY, BODY_PREVIEW_RESERVED_KEYS, attachBodyPreview, bodyPreviewFinding,
  BodyReplaceError, computeDroppedLinks, droppedLinks, guardTruncatedBodyPreview,
  guardDroppedLinks, guardBodyReplace, TypedListPatchError, assertTypedListPatch,
} from "./body-replace-guards.js";
export type { BodyPreviewFinding, BodyReplaceFinding, BodyReplacePosture } from "./body-replace-guards.js";

export { inspectKindDeprecatedUsage, kindDeprecationTransition, kindDeprecationProblems } from "./kind-deprecation.js";
export type { KindDeprecation, DeprecatedUsage } from "./kind-deprecation.js";
export { INVENTORY_GUARD_DOMAIN, InventoryGuardConflict, InventoryGuardUnsupported, inventoryGuardFor } from "./inventory-guard.js";
export { BundleEditionChanged } from "./edition-boundary.js";
export type { InventoryEntry, InventoryGuard, InventoryGuardTarget, InventoryGuardRequest, InventoryGuardResult } from "./inventory-guard.js";

export { readRelationshipPage } from "./bundle-ops.js";
export { MAX_RELATIONSHIP_PAGE_ROWS, type RelationshipPosition } from "./relationships.js";

export { bundleSkillName, parseBundleSkill } from "./bundle-skill.js";
