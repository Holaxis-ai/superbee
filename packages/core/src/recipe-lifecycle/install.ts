// Recipe installation: create-only, expect-absent CAS per artifact through the shared document
// mutation boundary, so a built-in and an external recipe install through the same function and
// an existing document is never overwritten. Storage-neutral: no Node globals or builtins.
import { LEGACY_PAGE_MIGRATION_HELP } from "../bundle-health/legacy-page.js";
import { backendFor, query, readBlob, readBundleEdition, readDoc, writeBlob } from "../bundle-ops.js";
import { checkConnectorAgainstKinds, CONNECTORS_PREFIX } from "../connectors.js";
import { resolveContentType } from "../content-type.js";
import { mutateDocument } from "../document-mutation.js";
import { FrontmatterRefusedError, InvalidInputError, OkfActorError } from "../errors.js";
import { stringifyDoc } from "../frontmatter.js";
import { FrontmatterLimitError, MalformedDocumentError } from "../frontmatter-contract.js";
import { authoredOkfActorForms, isOkfActor } from "../okf-actor.js";
import { OKF_LIFECYCLE_STATUSES } from "../okf-lifecycle.js";
import { resolveOkfAuthoringVersion, type OkfAuthoringVersion } from "../okf-authoring.js";
import {
  CONVENTION_TYPE,
  CONVENTIONS_PREFIX,
  PROGRESS_STATUS_FIELD,
  buildKindRegistry,
  parseConventionDoc,
  progressStatusStorageField,
  type KindRegistry,
} from "../kinds.js";
import { okfValuesEqual, type OkfRecord } from "../okf-authored-values.js";
import { assertAuthoredOkfStandardFields } from "../okf-standard-fields.js";
import { PAGE_REGISTRY_PREFIX, parseRegistration, VIEW_REGISTRY_PREFIX } from "../page.js";
import { RECIPE_PROGRESS_STATUS_TOKEN, type LoadedRecipe, type RecipeConnector, type RecipePage, type RecipeReference } from "../recipes.js";
import type { Frontmatter, Bundle, ConceptId, OkfDocument } from "../types.js";
import type { ValidationWarning } from "../validation.js";
import { VersionConflict } from "../versioning.js";
import { ConnectorTargetUnsatisfied, RecipeAssetConflict, RecipeEditionChanged, RecipeInputError } from "./errors.js";
import { stagingBackend, type DocumentSetCommit, type DocumentSetWrite } from "./set-commit.js";
import {
  RECIPE_STAMP_KEY,
  normalizeDefinitionBody,
  recipeStampIdentity,
  recipeStampState,
  conventionStampState,
  withRecipeStamp,
  worstRecipeStampState,
  type RecipeStampIdentity,
  type RecipeStampState,
  type ConventionStampState,
} from "./stamp.js";
import { legacyEntryAlias, legacyRegistryAlias } from "./legacy-aliases.js";

function materializeRecipeBody(body: string, storageField: string): string {
  return body.replaceAll(RECIPE_PROGRESS_STATUS_TOKEN, storageField);
}

/** Per-doc apply outcome: `changed: false` means the doc already existed (idempotent no-op), or —
 * when `legacy_present` names a doc — that a legacy-LOCATED counterpart already occupies the
 * artifact's slot. */
export interface RecipeDocResult {
  id: ConceptId;
  changed: boolean;
  /** The existing doc was preserved, but its definition differs from this recipe's source. */
  source_differs?: true;
  /** Set when creation was skipped because this existing legacy-located doc satisfies the artifact. */
  legacy_present?: ConceptId;
}

export interface RecipePageResult {
  registry_id: ConceptId;
  entry: string;
  registry_changed: boolean;
  entry_changed: boolean;
  changed: boolean;
  /** Set when creation was skipped because a COMPLETE, still-REGISTERING legacy-located pair satisfies the artifact. */
  legacy_present?: { registry: ConceptId; entry: string };
  /** NON-SUCCESS skip: the legacy-located counterpart still carries the RETIRED names, so it no
   * longer registers at runtime. Named alongside a receipt-level warning carrying the remedy. */
  migration_required?: { registry: ConceptId; entry: string };
}

export interface RecipeReferenceResult {
  id: ConceptId;
  changed: boolean;
}

/** One Connector's install outcome: created, or left as it was (`source_differs` when it differs). */
export interface RecipeConnectorResult {
  id: ConceptId;
  changed: boolean;
  /** The existing document was preserved, but it differs from this recipe's Connector. */
  source_differs?: true;
}

/** Per-artifact tally (docs + connectors + pages + references; a page's registry/entry pair is ONE artifact). */
export interface RecipeInstallCounts {
  created: number;
  existing: number;
  legacy_present: number;
  /** Existing convention or Connector docs whose definitions do not match the recipe source. */
  source_differs?: number;
  /** Artifacts whose slot is held by RETIRED-name content (see `migration_required` fields). */
  migration_required: number;
}

/** The receipt `installRecipe` returns: identity, per-doc outcomes, an overall `changed` (any doc
 * changed), the worst stamp state among the recipe's conventions, and any non-fatal warnings
 * collected at LOAD time (recipe.md reserved keys, skipped malformed convention docs).
 * Duplicate-`governs` against the TARGET bundle is a separate, POST-install check
 * (`loadKinds(bundle)`) — the caller's job, not this function's. */
export interface RecipeInstallResult {
  id: string;
  version: string;
  source: string;
  docs: RecipeDocResult[];
  /** One row per Connector the recipe carries; empty for a recipe without connectors. */
  connectors: RecipeConnectorResult[];
  pages: RecipePageResult[];
  references: RecipeReferenceResult[];
  counts: RecipeInstallCounts;
  changed: boolean;
  /**
   * The worst stamp among the recipe's conventions and Connectors after the install, in the order
   * current, stale, foreign, missing: a created document is `current`; an existing one keeps its
   * stamp, since install never rewrites it. A `stale` or `missing` stamp is converged by
   * `recipe evolve`.
   */
  stamp: RecipeStampState;
  /** Existing conventions and Connectors whose stamp is `stale` or `missing`: what an evolve plan would look at. */
  restamp_ids: string[];
  /** Existing conventions and Connectors another recipe's stamp owns; they stay with that recipe. */
  foreign_ids: string[];
  warnings: ValidationWarning[];
}

const RECIPE_WRITE_REGISTRY: KindRegistry = { kinds: new Map(), warnings: [] };

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function renameLogicalFieldMap(
  value: unknown,
  storageField: string,
  recipeId: string,
  docId: ConceptId,
): unknown {
  const record = plainRecord(value);
  if (!record || !Object.prototype.hasOwnProperty.call(record, PROGRESS_STATUS_FIELD)) return value;
  if (
    storageField !== PROGRESS_STATUS_FIELD
    && Object.prototype.hasOwnProperty.call(record, storageField)
  ) {
    throw new RecipeInputError(
      `recipe '${recipeId}' convention '${docId}' declares both logical '${PROGRESS_STATUS_FIELD}' and storage field '${storageField}'`,
    );
  }
  return Object.fromEntries(
    Object.entries(record).map(([field, fieldValue]) => [
      field === PROGRESS_STATUS_FIELD ? storageField : field,
      fieldValue,
    ]),
  );
}

/** Materialize explicit logical recipe fields into the target edition's physical convention keys. */
export function materializeRecipeForEdition(
  recipe: LoadedRecipe,
  okfVersion: string,
): LoadedRecipe {
  const storageField = progressStatusStorageField(okfVersion);
  if (!storageField) {
    throw new RecipeInputError(
      `recipe '${recipe.id}' cannot target unsupported OKF mutation version '${okfVersion}'`,
    );
  }
  const docs = recipe.docs.map((doc) => {
    const fields = plainRecord(doc.frontmatter.fields);
    if (!fields) return doc;
    const listField = (value: unknown): unknown => {
      if (!Array.isArray(value) || !value.includes(PROGRESS_STATUS_FIELD)) return value;
      if (value.includes(storageField)) {
        throw new RecipeInputError(
          `recipe '${recipe.id}' convention '${doc.id}' declares both logical '${PROGRESS_STATUS_FIELD}' and storage field '${storageField}'`,
        );
      }
      return value.map((field) => field === PROGRESS_STATUS_FIELD ? storageField : field);
    };
    const materializedFields: Record<string, unknown> = { ...fields };
    for (const key of ["required", "optional"]) {
      if (Object.prototype.hasOwnProperty.call(fields, key)) {
        materializedFields[key] = listField(fields[key]);
      }
    }
    for (const key of ["values", "value_descriptions", "terminal", "descriptions", "types"]) {
      if (Object.prototype.hasOwnProperty.call(fields, key)) {
        materializedFields[key] = renameLogicalFieldMap(fields[key], storageField, recipe.id, doc.id);
      }
    }
    const frontmatter: OkfDocument["frontmatter"] = { ...doc.frontmatter, fields: materializedFields };
    const deprecated = plainRecord(doc.frontmatter.deprecated);
    if (deprecated && (Object.hasOwn(deprecated, "fields") || Object.hasOwn(deprecated, "values"))) {
      const policy = { ...deprecated };
      if (Object.hasOwn(deprecated, "fields")) policy.fields = listField(deprecated.fields);
      if (Object.hasOwn(deprecated, "values")) policy.values = renameLogicalFieldMap(deprecated.values, storageField, recipe.id, doc.id);
      frontmatter.deprecated = policy;
    }
    return {
      ...doc,
      frontmatter,
      body: materializeRecipeBody(doc.body, storageField),
    };
  });
  return { ...recipe, docs };
}

export function recipeDocumentForApply(
  doc: OkfDocument,
  okfVersion: string,
  now: string,
): OkfDocument {
  return okfVersion === "0.1"
    ? { ...doc, frontmatter: { ...doc.frontmatter, timestamp: now } }
    : { ...doc, frontmatter: { ...doc.frontmatter } };
}

/** Parsed recipe carriers contain YAML values. Copy mappings locally so preparation neither
 * aliases its source nor changes the record realm used by the owning OKF value comparator. */
function cloneRecipeData<T>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value instanceof Uint8Array) return Uint8Array.from(value) as T;
  if (Array.isArray(value)) return value.map((item) => cloneRecipeData(item)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneRecipeData(item)])) as T;
  }
  return value;
}

/** Edition-specific candidates only: no target reads, permission decision or persistent writes.
 * Connector and Reference wrappers retain the parsed recipe's public carrier shapes. */
export interface PreparedRecipeInstall {
  okfVersion: OkfAuthoringVersion;
  now: string;
  identity: RecipeStampIdentity;
  docs: OkfDocument[];
  connectors: RecipeConnector[];
  pages: RecipePage[];
  references: RecipeReference[];
}

/** Stamped documents in installation order. Page registries are unstamped and handled separately. */
export function stampedRecipeDocuments(prepared: PreparedRecipeInstall): OkfDocument[] {
  return [...prepared.docs, ...prepared.connectors.map(c => c.doc), ...prepared.references.map(r => r.doc)];
}

/** Prepare the same candidates installRecipe creates. The caller retains the explicit preparation
 * time across preview/replay; source identity is calculated before edition materialization.
 * The result shares no mutable data with the parsed source. It is proposal data, not authority. */
export function prepareRecipeInstall(
  recipe: LoadedRecipe,
  options: { okfVersion: OkfAuthoringVersion; now: string },
): PreparedRecipeInstall {
  if (typeof options.now !== "string") {
    throw new RecipeInputError("recipe installation preparation requires an explicit retained time");
  }
  const source = cloneRecipeData(recipe);
  const materialized = materializeRecipeForEdition(source, options.okfVersion);
  assertConventionsHoldRecords(materialized, options.okfVersion);
  assertConnectorsWritable(materialized, options.okfVersion);
  assertReferencesWritable(materialized, options.okfVersion);
  const identity = recipeStampIdentity(source, materialized);
  const document = (doc: OkfDocument): OkfDocument => recipeDocumentForApply(doc, options.okfVersion, options.now);
  const stamped = (doc: OkfDocument): OkfDocument => withRecipeStamp(document(doc), identity);
  return {
    okfVersion: options.okfVersion,
    now: options.now,
    identity,
    docs: materialized.docs.map(stamped),
    connectors: (materialized.connectors ?? []).map((connector) => ({ ...connector, doc: stamped(connector.doc) })),
    pages: materialized.pages.map((page) => ({ ...page, registry: document(page.registry) })),
    references: materialized.references.map((reference) => ({ ...reference, doc: stamped(reference.doc) })),
  };
}

/**
 * From OKF 0.2 on, `status` is the lifecycle field (draft, stable, deprecated). A recipe convention
 * that keeps workflow values there would install a Kind whose every record is refused, so the
 * install is refused instead. On 0.1 `status` is the workflow field and the recipe works.
 */
function assertConventionsHoldRecords(recipe: LoadedRecipe, okfVersion: OkfAuthoringVersion): void {
  if (okfVersion === "0.1") return;
  for (const doc of recipe.docs) {
    const parsed = parseConventionDoc(doc, { okfVersion });
    if (!parsed.ok || !parsed.warnings.some((warning) => warning.code === "OKF_WORKFLOW_STATUS_COLLISION")) continue;
    throw new RecipeInputError(
      `recipe '${recipe.id}' convention '${doc.id}' keeps workflow values in 'status' ` +
        `(${parsed.kind.fields.values.status!.join(", ")}), but an OKF v${okfVersion} bundle reserves 'status' for ` +
        `${OKF_LIFECYCLE_STATUSES.slice(0, -1).join(", ")} and ${OKF_LIFECYCLE_STATUSES.at(-1)}, so the Kind could not hold a record; ` +
        "nothing was written. Declare the workflow field as 'progress_status' in the recipe.",
    );
  }
}

export interface RecipeInstallTargetInspection {
  exists: boolean;
  sameContent: boolean;
  stamp: RecipeStampState;
  /** A matching recipe identity alone does not prove that the definition stamp is readable or intact. */
  stampIntegrity: ConventionStampState;
}

/** Inspect one candidate's exact target without changing content or adopting a stamp. Registry,
 * compatibility, permission and storage admission remain the committing caller's responsibility. */
export function inspectRecipeInstallTarget(
  existing: OkfDocument | null,
  desired: OkfDocument,
  prepared: Pick<PreparedRecipeInstall, "okfVersion" | "identity">,
): RecipeInstallTargetInspection {
  if (existing === null) return { exists: false, sameContent: false, stamp: "missing", stampIntegrity: "unknown" };
  if (existing.id !== desired.id) {
    throw new RecipeInputError(`recipe installation target '${existing.id}' does not match candidate '${desired.id}'`);
  }
  return {
    exists: true,
    sameContent: sameInstalledDoc(existing, desired, prepared.okfVersion),
    stamp: recipeStampState(existing, prepared.identity),
    stampIntegrity: conventionStampState(existing),
  };
}

async function createRecipeDocument(
  bundle: Bundle,
  doc: OkfDocument,
  okfVersion: string,
  now: string,
  actor?: string,
): Promise<OkfDocument> {
  const result = await mutateDocument({
    bundle,
    id: doc.id,
    mode: "create-only",
    registry: RECIPE_WRITE_REGISTRY,
    strict: false,
    actor,
    // Installed definitions must stay byte-comparable to their recipe source (sameInstalledDoc
    // preserves upstream generated.by). Record the installer separately as mutation attribution,
    // without manufacturing content provenance or replacing the recipe producer.
    seedGenerationClock: false,
    now: () => now,
    buildCandidate: (_existing, context) => {
      if (context.okfVersion !== okfVersion) {
        throw new RecipeEditionChanged(okfVersion, context.okfVersion, "installation");
      }
      return { frontmatter: { ...doc.frontmatter }, body: doc.body };
    },
  });
  return result.doc;
}

/**
 * Install `recipe` through the shared document-mutation boundary using expect-absent CAS. Recipe
 * conventions may declare Superbee's logical `progress_status`; this installer materializes the
 * concrete field for the bundle edition before any write. V0.1 retains the historical install-time
 * `timestamp` (`options.now`, default the current time); v0.2 preserves explicitly supplied legacy
 * fields but does not invent them. A `VersionConflict` remains an idempotent existing-doc result,
 * never a clobber.
 *
 * With `commit`, every document is prepared exactly as it would be written, an existing one still
 * counting as already there, and `commit` saves the documents it creates once, all expected absent.
 * A View's entry is a file, which a `DocumentSetCommit` does not carry: it goes through the
 * bundle's backend, expected absent, as it does without `commit`, and that backend may hold it for
 * the caller's set instead of saving it. A file already there with the recipe's bytes and content
 * type is kept. A failure while preparing writes no document; `commit`'s own failure is rethrown
 * as it is.
 */
export async function installRecipe(
  bundle: Bundle,
  recipe: LoadedRecipe,
  options: { now?: string; actor?: string; commit?: DocumentSetCommit } = {},
): Promise<RecipeInstallResult> {
  const { actor, commit } = options;
  const staged: DocumentSetWrite[] = [];
  if (commit) bundle = { ...bundle, backend: stagingBackend(backendFor(bundle), staged, { files: true }) };
  const now = options.now ?? new Date().toISOString();
  const okfVersion = resolveOkfAuthoringVersion(await readBundleEdition(bundle));
  // Validate before any artifact write, including recipes whose first artifact is a blob.
  const effectiveActor = actor === undefined ? "process:superbee" : actor;
  if (okfVersion !== "0.1" && !isOkfActor(effectiveActor, okfVersion)) {
    const refused = String(effectiveActor);
    throw new OkfActorError(refused, `OKF v${okfVersion} mutation actor '${refused}' must be ${authoredOkfActorForms(okfVersion)}`, okfVersion);
  }
  const prepared = prepareRecipeInstall(recipe, { okfVersion, now });
  recipe = { ...recipe, docs: prepared.docs, connectors: prepared.connectors, pages: prepared.pages, references: prepared.references };
  await assertConnectorTargets(bundle, recipe, okfVersion);
  await assertPortableTargetsCompatible(bundle, recipe, okfVersion);

  // Legacy-alias probes (see the module comment above the alias helpers): resolved lazily, once.
  let legacyRegistryDocs: Map<ConceptId, OkfDocument> | null = null;
  const legacyRegistryDoc = async (id: ConceptId): Promise<OkfDocument | undefined> => {
    legacyRegistryDocs ??= new Map(
      (await query(bundle, { prefix: PAGE_REGISTRY_PREFIX })).map((doc) => [doc.id, doc]),
    );
    return legacyRegistryDocs.get(id);
  };
  const migrationWarnings: ValidationWarning[] = [];

  const docs: RecipeDocResult[] = [];
  const stamps: RecipeStampState[] = [];
  const restampIds: string[] = [];
  const foreignIds: string[] = [];
  for (const d of recipe.docs) {
    // The stamp lands in the convention's own create: it exists exactly when the convention does.
    let doc = d;
    let changed = true;
    let sourceDiffers = false;
    try {
      doc = await createRecipeDocument(bundle, doc, okfVersion, now, actor);
      stamps.push("current");
    } catch (err) {
      if (err instanceof VersionConflict) {
        const existing = await readDoc(bundle, doc.id);
        const inspection = inspectRecipeInstallTarget(existing, doc, prepared);
        const existingStamp = inspection.stamp;
        stamps.push(existingStamp);
        if (existingStamp === "stale" || existingStamp === "missing") restampIds.push(doc.id);
        else if (existingStamp === "foreign") foreignIds.push(doc.id);
        if (!inspection.sameContent) {
          sourceDiffers = true;
          migrationWarnings.push({
            code: "RECIPE_SOURCE_DIFFERS",
            message:
              `recipe '${recipe.id}' source for '${doc.id}.md' differs from the existing convention; ` +
              "the existing bundle content was left untouched — run 'recipe evolve <same-name-or-path>' to inspect a safe additive upgrade plan",
            severity: "warning",
          });
        }
        changed = false;
      } else {
        throw err;
      }
    }
    docs.push({ id: doc.id, changed, ...(sourceDiffers ? { source_differs: true as const } : {}) });
  }

  // After the conventions, so a Kind the recipe declares exists before the Connector that maps onto it.
  const connectors: RecipeConnectorResult[] = [];
  for (const { doc: authored } of recipe.connectors ?? []) {
    const doc = authored;
    let changed = true;
    let sourceDiffers = false;
    try {
      await createRecipeDocument(bundle, doc, okfVersion, now, actor);
      stamps.push("current");
    } catch (err) {
      if (!(err instanceof VersionConflict)) throw err;
      const existing = await readDoc(bundle, doc.id);
      const inspection = inspectRecipeInstallTarget(existing, doc, prepared);
      const existingStamp = inspection.stamp;
      stamps.push(existingStamp);
      if (existingStamp === "stale" || existingStamp === "missing") restampIds.push(doc.id);
      else if (existingStamp === "foreign") foreignIds.push(doc.id);
      if (!inspection.sameContent) {
        sourceDiffers = true;
        migrationWarnings.push({
          code: "RECIPE_SOURCE_DIFFERS",
          message:
            `recipe '${recipe.id}' source for '${doc.id}.md' differs from the existing Connector; ` +
            "the existing bundle content was left untouched; run 'recipe evolve <same-name-or-path>' to inspect the plan, which never replaces a Connector a person changed",
          severity: "warning",
        });
      }
      changed = false;
    }
    connectors.push({ id: doc.id, changed, ...(sourceDiffers ? { source_differs: true as const } : {}) });
  }

  const pages: RecipePageResult[] = [];
  for (const page of recipe.pages) {
    const registryAlias = legacyRegistryAlias(page.registry.id);
    const entryAlias = legacyEntryAlias(page.entry);
    const aliasDoc = registryAlias !== null && entryAlias !== null ? await legacyRegistryDoc(registryAlias) : undefined;
    if (registryAlias !== null && entryAlias !== null && aliasDoc !== undefined) {
      // Skip ONLY on a COMPLETE legacy pair: a partial legacy leftover (registry doc without its
      // blob) must not suppress the new install — that would leave no working card at all.
      // Creating under the new ids is always safe (expect-absent CAS; ids never collide across
      // prefixes), and the leftover is the audit's business, not the installer's.
      const legacyBlob = await readBlob(bundle, entryAlias);
      if (legacyBlob !== null) {
        // The counterpart's KIND decides the outcome: a registering View at the
        // legacy location genuinely satisfies the artifact; a RETIRED-name (Page-typed or
        // otherwise non-registering) counterpart holds the slot but no longer works — an
        // explicit non-success naming the remedy, never a satisfied-looking skip.
        const registers = parseRegistration(aliasDoc.id, aliasDoc.frontmatter) !== null;
        if (registers) {
          pages.push({
            registry_id: page.registry.id,
            entry: page.entry,
            registry_changed: false,
            entry_changed: false,
            changed: false,
            legacy_present: { registry: registryAlias, entry: entryAlias },
          });
        } else {
          pages.push({
            registry_id: page.registry.id,
            entry: page.entry,
            registry_changed: false,
            entry_changed: false,
            changed: false,
            migration_required: { registry: registryAlias, entry: entryAlias },
          });
          migrationWarnings.push({
            code: "MIGRATION_REQUIRED",
            message:
              `'${registryAlias}' holds this artifact's slot but still carries the retired legacy names ` +
              `and does not register — '${page.registry.id}' was not installed; ${LEGACY_PAGE_MIGRATION_HELP}`,
            severity: "warning",
          });
        }
        continue;
      }
    }
    const desiredBytes = new TextEncoder().encode(page.html);
    let entryChanged = true;
    try {
      await writeBlob(bundle, page.entry, desiredBytes, undefined, { expectedVersion: null });
    } catch (err) {
      if (!(err instanceof VersionConflict)) throw err;
      const existing = await readBlob(bundle, page.entry);
      const bytesMatch = existing !== null && sameBytes(existing.bytes, desiredBytes);
      const sameContentType = existing?.contentType === resolveContentType(page.entry);
      if (!bytesMatch || !sameContentType) throw new RecipeAssetConflict(recipe.id, page.entry);
      entryChanged = false;
    }

    let registry = page.registry;
    let registryChanged = true;
    try {
      registry = await createRecipeDocument(bundle, registry, okfVersion, now, actor);
    } catch (err) {
      if (!(err instanceof VersionConflict)) throw err;
      const existing = await readDoc(bundle, registry.id);
      if (!sameInstalledDoc(existing, registry, okfVersion)) throw new RecipeAssetConflict(recipe.id, `${registry.id}.md`);
      registryChanged = false;
    }

    pages.push({
      registry_id: registry.id,
      entry: page.entry,
      registry_changed: registryChanged,
      entry_changed: entryChanged,
      changed: registryChanged || entryChanged,
    });
  }

  const references: RecipeReferenceResult[] = [];
  for (const reference of recipe.references) {
    let desired = reference.doc;
    let changed = true;
    try {
      desired = await createRecipeDocument(bundle, desired, okfVersion, now, actor);
    } catch (err) {
      if (!(err instanceof VersionConflict)) throw err;
      const existing = await readDoc(bundle, desired.id);
      if (!sameInstalledDoc(existing, desired, okfVersion)) throw new RecipeAssetConflict(recipe.id, `${desired.id}.md`);
      changed = false;
    }
    references.push({ id: desired.id, changed });
  }

  const artifacts: Array<{ changed: boolean; legacy_present?: unknown; migration_required?: unknown }> = [
    ...docs,
    ...connectors,
    ...pages,
    ...references,
  ];
  const sourceDiffers = [...docs, ...connectors].filter((doc) => doc.source_differs).length;
  const counts: RecipeInstallCounts = {
    created: artifacts.filter((a) => a.changed).length,
    existing: artifacts.filter((a) =>
      !a.changed && a.legacy_present === undefined && a.migration_required === undefined &&
      !("source_differs" in a && a.source_differs === true)
    )
      .length,
    legacy_present: artifacts.filter((a) => a.legacy_present !== undefined).length,
    migration_required: artifacts.filter((a) => a.migration_required !== undefined).length,
    ...(sourceDiffers > 0 ? { source_differs: sourceDiffers } : {}),
  };

  if (commit && staged.length > 0) {
    const { versions } = await commit(staged);
    if (versions.length !== staged.length) {
      throw new Error(`the set commit answered ${versions.length} versions for ${staged.length} writes`);
    }
  }

  return {
    id: recipe.id,
    version: recipe.version,
    source: recipe.source,
    docs,
    connectors,
    pages,
    references,
    counts,
    changed:
      docs.some((d) => d.changed) ||
      connectors.some((connector) => connector.changed) ||
      pages.some((page) => page.changed) ||
      references.some((reference) => reference.changed),
    stamp: worstRecipeStampState(stamps),
    restamp_ids: restampIds.sort(),
    foreign_ids: foreignIds.sort(),
    warnings: [...recipe.warnings, ...migrationWarnings],
  };
}

/**
 * Every Connector as install will write it, against the authoring rules the engine applies on this
 * edition. The parser tolerates unknown top-level keys, so one OKF v0.2 owns (a `tags` that is not
 * a list, say) would otherwise be refused at the Connector's create, after the conventions.
 */
function assertConnectorsWritable(recipe: LoadedRecipe, okfVersion: OkfAuthoringVersion): void {
  if (okfVersion === "0.1") return;
  for (const { doc } of recipe.connectors ?? []) {
    try {
      assertAuthoredOkfStandardFields(doc.frontmatter as unknown as OkfRecord, undefined, { okfVersion, phase: "input" });
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      throw new RecipeInputError(`recipe '${recipe.id}' cannot install Connector '${doc.id}': ${error.message}; nothing was written`);
    }
  }
}

/** References follow Views in the write order, so authoring admission must precede even a
 * blob-only recipe's first write. Use the same edition-specific owner as document mutation. */
function assertReferencesWritable(recipe: LoadedRecipe, okfVersion: OkfAuthoringVersion): void {
  if (okfVersion === "0.1") return;
  for (const { doc } of recipe.references) {
    try {
      assertAuthoredOkfStandardFields(doc.frontmatter as unknown as OkfRecord, undefined, { okfVersion, phase: "input" });
    } catch (error) {
      if (!(error instanceof InvalidInputError)) throw error;
      throw new RecipeInputError(`recipe '${recipe.id}' cannot install Reference '${doc.id}': ${error.message}; nothing was written`);
    }
  }
}

/** Longer than any real actor, so the check below errs toward refusing. */
const WRITE_ATTRIBUTION = `process:${"x".repeat(256)}`;
const WRITE_CLOCK = "1970-01-01T00:00:00.000Z";

/**
 * Candidate frontmatter as a write stores it: preparation leaves attribution and the seeded clock to
 * the document mutation, and those bytes count toward the same limits.
 */
function frontmatterAsWritten(doc: OkfDocument, okfVersion: OkfAuthoringVersion): Frontmatter {
  return okfVersion === "0.1"
    ? { actor: WRITE_ATTRIBUTION, ...doc.frontmatter }
    : { generated: { by: WRITE_ATTRIBUTION, at: WRITE_CLOCK }, actor: WRITE_ATTRIBUTION, superbee_updated_by: WRITE_ATTRIBUTION, ...doc.frontmatter };
}

/**
 * Refuses, without a bundle, what `installRecipe` would refuse for this edition whatever the target
 * holds: preparation, Connector and Reference authoring admission, and every candidate document
 * through the real serializer, whose frontmatter limits a parsed recipe can still exceed once its
 * aliases expand. A caller installing several recipes can run this first so that none of these
 * refusals lands between two installs. Throws `RecipeInputError` or, for frontmatter,
 * `MalformedDocumentError` naming the document.
 */
export function assertRecipeStorable(recipe: LoadedRecipe, okfVersion: OkfAuthoringVersion): void {
  const prepared = prepareRecipeInstall(recipe, { okfVersion, now: WRITE_CLOCK });
  const documents = [
    ...prepared.docs,
    ...prepared.connectors.map((connector) => connector.doc),
    ...prepared.pages.map((page) => page.registry),
    ...prepared.references.map((reference) => reference.doc),
  ];
  for (const doc of documents) {
    try {
      stringifyDoc(frontmatterAsWritten(doc, okfVersion), doc.body);
    } catch (error) {
      if (!(error instanceof FrontmatterRefusedError)) throw error;
      const cause = error.code === "FRONTMATTER_MALFORMED" ? new Error(error.message) : new FrontmatterLimitError(error.code, error.message);
      throw new MalformedDocumentError(`${doc.id}.md`, cause);
    }
  }
}

/**
 * Every Connector's sources against the Kinds the bundle will hold once this install is done: its
 * conventions, plus the recipe's own at ids the bundle does not hold yet (install never rewrites an
 * existing convention). Runs before the first write of any artifact.
 */
async function assertConnectorTargets(bundle: Bundle, recipe: LoadedRecipe, okfVersion: string): Promise<void> {
  const connectors = recipe.connectors ?? [];
  if (connectors.length === 0) return;
  const conventions = new Map(
    (await query(bundle, { prefix: CONVENTIONS_PREFIX, type: CONVENTION_TYPE })).map((doc) => [doc.id, doc]),
  );
  for (const doc of recipe.docs) if (!conventions.has(doc.id)) conventions.set(doc.id, doc);
  const registry = buildKindRegistry([...conventions.values()], [], { okfVersion });
  // Each refusal points at /<sources key>/<index>/target_kind or /<sources key>/<index>/fields/<field>.
  const segments = (pointer: string): string[] => pointer.split("/").slice(1).map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  for (const { connector } of connectors) {
    const errors = checkConnectorAgainstKinds(connector, registry);
    if (errors.length === 0) continue;
    const index = segments(errors[0]!.path)[1]!;
    const source = connector.sources[Number(index)]!;
    const ofSource = errors.filter((error) => segments(error.path)[1] === index);
    const fields = [...new Set(ofSource.flatMap((error) => {
      const [, , block, field] = segments(error.path);
      return block === "fields" && field !== undefined ? [field] : [];
    }))];
    throw new ConnectorTargetUnsatisfied(
      recipe.id,
      connector.id,
      source.name,
      source.target_kind,
      errors[0]!.code,
      fields,
      ofSource.map((error) => error.message).join("; "),
    );
  }
}

async function assertPortableTargetsCompatible(
  bundle: Bundle,
  recipe: LoadedRecipe,
  okfVersion: string,
): Promise<void> {
  const registries = new Map<ConceptId, OkfDocument>();
  if (recipe.pages.length > 0) {
    // Both accepted registry prefixes (views-registry/ current, pages-registry/ legacy) — the
    // query takes ONE prefix, so run it per prefix and merge (ids never collide across prefixes).
    for (const prefix of [PAGE_REGISTRY_PREFIX, VIEW_REGISTRY_PREFIX]) {
      const registryDocs = await query(bundle, { prefix });
      for (const doc of registryDocs) registries.set(doc.id, doc);
    }
  }
  for (const page of recipe.pages) {
    const existingBlob = await readBlob(bundle, page.entry);
    if (existingBlob) {
      const desiredBytes = new TextEncoder().encode(page.html);
      const bytesMatch = sameBytes(existingBlob.bytes, desiredBytes);
      const sameContentType = existingBlob.contentType === resolveContentType(page.entry);
      if (!bytesMatch || !sameContentType) throw new RecipeAssetConflict(recipe.id, page.entry);
    }

    const existingRegistry = registries.get(page.registry.id);
    if (existingRegistry) {
      const desiredRegistry = page.registry;
      if (!sameInstalledDoc(existingRegistry, desiredRegistry, okfVersion)) {
        throw new RecipeAssetConflict(recipe.id, `${page.registry.id}.md`);
      }
    }
  }

  const installedReferences = new Map<ConceptId, OkfDocument>();
  if (recipe.references.length > 0) {
    const referenceDocs = await query(bundle, { prefix: "references/" });
    for (const doc of referenceDocs) installedReferences.set(doc.id, doc);
  }
  for (const reference of recipe.references) {
    if (reference.doc.frontmatter.type !== "Reference") {
      throw new RecipeInputError(`recipe '${recipe.id}' asset '${reference.doc.id}' must have type 'Reference'`);
    }
    const existing = installedReferences.get(reference.doc.id);
    if (!existing) continue;
    const desired = reference.doc;
    if (!sameInstalledDoc(existing, desired, okfVersion)) {
      throw new RecipeAssetConflict(recipe.id, `${reference.doc.id}.md`);
    }
  }
}

/** Byte equality of two blob payloads. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export function sameInstalledDoc(existing: OkfDocument, desired: OkfDocument, okfVersion: string): boolean {
  // The recipe stamp is install metadata, never definition content.
  const { timestamp: _existingTimestamp, [RECIPE_STAMP_KEY]: _existingStamp, ...existingFrontmatter } = existing.frontmatter;
  const { timestamp: _desiredTimestamp, [RECIPE_STAMP_KEY]: _desiredStamp, ...desiredFrontmatter } = desired.frontmatter;
  // The installer is the latest mutation actor, not part of the upstream definition. Its
  // edition-specific coordinate may change without changing source-authored generated.by.
  const currentProvenance = okfVersion === "0.2" || okfVersion === "0.3";
  const actorField = currentProvenance ? "superbee_updated_by" : "actor";
  delete existingFrontmatter[actorField];
  delete desiredFrontmatter[actorField];
  // A reading-order placement the bundle added to an installed convention is not drift: the
  // recipe declares none, and evolution keeps it (BUNDLE_LOCAL_PLACEMENT in evolution.ts).
  if (desiredFrontmatter.order === undefined) delete existingFrontmatter.order;
  if (currentProvenance) {
    for (const frontmatter of [existingFrontmatter, desiredFrontmatter]) {
      const generated = plainRecord(frontmatter.generated);
      if (!generated) continue;
      const { at: _at, ...rest } = generated;
      frontmatter.generated = rest;
    }
  }
  return okfValuesEqual(existingFrontmatter, desiredFrontmatter) && normalizeDefinitionBody(existing.body) === normalizeDefinitionBody(desired.body);
}

/**
 * The convention docs currently present under `conventions/`, by id — ONE round-trip
 * (backend-agnostic, works over `--remote`), used by `recipes` to report whether a built-in is
 * already applied to `bundle` (every one of its docs' ids present) AND whether any installed
 * doc's content differs from the recipe source (the listing's `drift` bit). The query was always
 * a full read; returning the docs instead of discarding their content costs zero added I/O.
 */
export async function installedConventionDocs(bundle: Bundle): Promise<Map<ConceptId, OkfDocument>> {
  const docs = await query(bundle, { prefix: CONVENTIONS_PREFIX });
  return new Map(docs.map((d) => [d.id, d]));
}

/**
 * The documents under `connectors/`, by id: the Connector documents `installedRecipes` reads beside
 * the conventions, in one round-trip.
 */
export async function installedConnectorDocs(bundle: Bundle): Promise<Map<ConceptId, OkfDocument>> {
  const docs = await query(bundle, { prefix: CONNECTORS_PREFIX });
  return new Map(docs.map((d) => [d.id, d]));
}

/**
 * True when at least one of `recipe`'s installed docs differs in content from the recipe source
 * (the same `sameInstalledDoc` comparison `installRecipe` makes; timestamp-insensitive). Honest at
 * the literal level only: drift can be DELIBERATE — a dismissal record occupying the canonical
 * id, or a kind legitimately evolved via `kind field add` / `recipe evolve`. The listing pairs
 * the bit with descriptive help and NO fixing command (design appendix O2): a proactive "fix"
 * pointer here would re-propose exactly what a `kind dismiss` recorded declining.
 */
export function recipeDrifts(
  recipe: LoadedRecipe,
  installed: Map<ConceptId, OkfDocument>,
  okfVersion: string,
  now: string,
): boolean {
  const materialized = materializeRecipeForEdition(recipe, okfVersion);
  return materialized.docs.some((doc) => {
    const existing = installed.get(doc.id);
    return existing !== undefined && !sameInstalledDoc(existing, recipeDocumentForApply(doc, okfVersion, now), okfVersion);
  });
}

/** True when every convention doc `recipe` installs is already present in `appliedIds`. */
export function isRecipeApplied(recipe: LoadedRecipe, appliedIds: Set<ConceptId>): boolean {
  return recipe.docs.every((doc) => appliedIds.has(doc.id));
}
