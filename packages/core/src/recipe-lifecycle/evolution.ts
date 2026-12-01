// Explicit, state-bound evolution of recipe-installed conventions.
//
// Recipe installation is create-only and intentionally never overwrites bundle-authored content.
// This module owns the distinct upgrade authority: a read-only compatibility plan followed by an
// exact-token preflight and exact-version CAS apply over each target whose content or recipe stamp
// needs a write. The stamp travels in the same write as the convention's content. Since the bundle
// has no cross-document transaction, a postcondition reports concurrent non-target changes honestly.
// A Connector the recipe carries is a declaration without instances: its content change replaces
// the whole document, and only one this recipe wrote that nobody changed since.
import { backendFor, query, readBlob, readBundleOkfVersion, readDocVersioned } from "../bundle-ops.js";
import { checkConnectorAgainstKinds, CONNECTOR_TYPE, CONNECTORS_PREFIX } from "../connectors.js";
import { classifyKindChanges } from "../kind-changes.js";
import { resolveContentType } from "../content-type.js";
import { DocumentNotFoundError, mutateDocument } from "../document-mutation.js";
import { applyV02MutationMetadata } from "../document-write-policy.js";
import { InvalidInputError, OkfActorError } from "../errors.js";
import { normalizeDocumentBodyForStorage } from "../frontmatter.js";
import {
  CONVENTIONS_PREFIX,
  buildKindRegistry,
  parseConventionDoc,
  projectKindValidationWarnings,
  validateAgainstKind,
  type KindConvention,
  type KindRegistry,
} from "../kinds.js";
import { collectLinkDeclarations, localEdgeViolation } from "../link-types.js";
import { parseLinksFromDoc } from "../links.js";
import { okfValuesEqual } from "../okf-authored-values.js";
import type { LoadedRecipe } from "../recipes.js";
import type { Bundle, ConceptId, OkfDocument, StorageBackend, Version } from "../types.js";
import { VersionConflict, blobVersion, contentVersion, sha256Hex } from "../versioning.js";
import {
  RecipeEditionChanged,
  RecipeEvolutionBlocked,
  RecipeEvolutionInterrupted,
  RecipeEvolutionPlanChanged,
  RecipeEvolutionPostcondition,
  type RecipeEvolutionCompletedDefinition,
} from "./errors.js";
import {
  materializeRecipeForEdition,
  recipeDocumentForApply,
  sameInstalledDoc,
} from "./install.js";
import {
  RECIPE_STAMP_KEY,
  conventionStampState,
  definitionDigest,
  normalizeDefinitionBody,
  recipeStampIdentity,
  recipeStampState,
  recipeOrphanedDefinitions,
  type RecipeOrphanedDefinition,
  withRecipeStamp,
  type RecipeStampState,
} from "./stamp.js";

const RECIPE_EVOLUTION_WRITE_REGISTRY: KindRegistry = { kinds: new Map(), warnings: [] };

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export interface RecipeEvolutionDefinition {
  id: ConceptId;
  /**
   * The Kind a convention governs; `Connector` on a Connector row, a value no recipe convention
   * may govern.
   */
  governs: string;
  /** Content only: whether the definition's declarations change (a Connector's, as a whole). */
  action: "missing" | "unchanged" | "update";
  /** The installed definition's recipe stamp relative to this recipe. */
  stamp: RecipeStampState;
  expected_version: Version | null;
  desired_version: Version;
  /** Exact additive semantic paths this automatic plan will introduce. */
  added_paths: string[];
  /** Proven recipe-owned field guidance replacements, with the exact observed and proposed text. */
  description_replacements?: Array<{ path: string; old: string; new: string }>;
}

/** A Reference decision is separate from convention/Connector definition counts. */
export interface RecipeEvolutionReference {
  id: ConceptId;
  action: "missing" | "unchanged" | "update";
  stamp: RecipeStampState;
  expected_version: Version | null;
  desired_version: Version;
}

export interface RecipeEvolutionReferenceAssets {
  rows: RecipeEvolutionReference[];
  counts: { updates: number; stamp_writes: number; unchanged: number; missing: number };
}

export interface RecipeEvolutionBlocker {
  code: string;
  id: string;
  message: string;
  field?: string;
}

/** Public representation of one read-only, state-bound preflight decision. */
export interface RecipeEvolutionPlan {
  recipe: "evolution plan";
  id: string;
  version: string;
  source: string;
  okf_version: string;
  ready: boolean;
  /** Content only: whether any definition or Reference changes. */
  changed: boolean;
  /** Total definition and Reference writes, including stamp-only adoption. */
  writes: number;
  plan_token: string;
  definitions: RecipeEvolutionDefinition[];
  /** Informational retained ownership only; never part of this plan's write set. */
  orphaned_definitions?: RecipeOrphanedDefinition[];
  /** Present only for recipes declaring References. Top-level writes/changed cover both sets. */
  reference_assets?: RecipeEvolutionReferenceAssets;
  counts: {
    definitions: number;
    updates: number;
    /** Writes that only record the stamp: write-set members whose action is not `update`. */
    stamp_writes: number;
    unchanged: number;
    missing: number;
    instances_checked: number;
    blockers: number;
  };
  blockers: RecipeEvolutionBlocker[];
}

export interface RecipeEvolutionApplyResult {
  /** `evolved`: a content update was written; `stamped`: only stamps were; `already current`: nothing. */
  recipe: "evolved" | "stamped" | "already current";
  id: string;
  version: string;
  source: string;
  /** True whenever anything was written. */
  changed: boolean;
  plan_token: string;
  definitions: RecipeEvolutionCompletedDefinition[];
  /** Freshly observed retained ownership after apply, with no writes to these documents. */
  orphaned_definitions?: RecipeOrphanedDefinition[];
  reference_assets?: { rows: RecipeEvolutionCompletedDefinition[]; counts: { updated: number; stamped: number; unchanged: number } };
  counts: { updated: number; stamped: number; unchanged: number };
}

/** One write of a planned set: the whole document as it is to be stored, and the version it
 * replaces: a version, `null` when the document must be absent, or left out for a write that
 * holds whatever is there. */
export interface DocumentSetWrite {
  doc: OkfDocument;
  expectedVersion?: Version | null;
}

/**
 * Commits a planned set of writes all at once or not at all, checking every given
 * `expectedVersion` (a `VersionConflict` when one has moved). Answers each write's new version, in
 * order, and a backend that reads the bundle after the commit. A throw that is not a
 * `VersionConflict` may have saved the set, unless the caller's own error type says otherwise.
 * The set names no writer: the commit attributes it to the caller its door admitted.
 */
export type DocumentSetCommit = (
  writes: readonly DocumentSetWrite[],
) => Promise<{ versions: readonly Version[]; after: StorageBackend }>;

interface PreparedRecipeEvolution {
  plan: RecipeEvolutionPlan;
  /** The write set: each member's exact candidate, its new stamp included. */
  writes: Map<ConceptId, OkfDocument>;
}

interface EvolutionProof {
  kind: "definition" | "connector" | "instance" | "reference" | "view-registry" | "view-entry";
  id: string;
  current_version: Version | null;
  desired_version?: Version;
}

function comparableRecipeDoc(doc: OkfDocument, okfVersion: string): OkfDocument {
  const { timestamp: _timestamp, [RECIPE_STAMP_KEY]: _stamp, ...frontmatter } = doc.frontmatter;
  const generated = plainRecord(frontmatter.generated);
  if (okfVersion === "0.2" && generated) {
    const { at: _at, ...rest } = generated;
    if (Object.keys(rest).length > 0) frontmatter.generated = rest;
    else delete frontmatter.generated;
  }
  return { id: doc.id, frontmatter, body: doc.body };
}

/** Root keys kept from the installed document, never read from the source; the stamp is one. */
const PRESERVED_ROOT_METADATA = new Set(["timestamp", "actor", "generated", "verified", "superbee_updated_by", RECIPE_STAMP_KEY]);
/**
 * Bundle-local placement: a reading-order `order` an author put on an installed convention is the
 * bundle's, not the recipe's. Evolution keeps it when the recipe declares none, so ordering the
 * seeded Kinds never blocks a recipe upgrade; a recipe that declares its own order merges as any
 * other key.
 */
const BUNDLE_LOCAL_PLACEMENT = new Set(["order"]);

interface AdditiveMergeResult {
  candidate: OkfDocument;
  addedPaths: string[];
  descriptionReplacements: NonNullable<RecipeEvolutionDefinition["description_replacements"]>;
}

function pointerSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function setOwn(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** The ordered declaration lists the Kind parser consumes; extension arrays keep their policy. */
function isOrderedDeclarationList(pointer: string): boolean {
  return pointer === "/frontmatter/sections"
    || /^\/frontmatter\/fields\/(?:required|optional)$/.test(pointer)
    || /^\/frontmatter\/fields\/(?:values|terminal)\/[^/]+$/.test(pointer);
}

/** Each installed occurrence must survive in the same relative order, including duplicates. */
function isOccurrenceSubsequence(current: unknown[], next: unknown[]): boolean {
  let index = 0;
  for (const value of next) {
    if (index < current.length && okfValuesEqual(current[index], value)) index += 1;
  }
  return index === current.length;
}

/**
 * Merge recipe declarations into a user-owned convention without deleting or replacing any
 * existing semantic value, except field guidance whose whole-definition stamp proves recipe
 * ownership. Kind declaration lists follow recipe order when existing occurrences can be
 * preserved or the stamp proves an unchanged recipe baseline; omitted values remain blockers.
 * Extension arrays retain their append-only merge. Root mutation/provenance metadata is preserved
 * by the shared write policy instead of being treated as recipe-owned schema.
 */
function additiveConventionCandidate(
  existing: OkfDocument,
  desired: OkfDocument,
  blockers: RecipeEvolutionBlocker[],
  hasUnchangedRecipeBaseline: boolean,
): AdditiveMergeResult {
  const addedPaths: string[] = [];
  const descriptionReplacements: AdditiveMergeResult["descriptionReplacements"] = [];

  const merge = (current: unknown, next: unknown, pointer: string): unknown => {
    if (current === undefined) {
      addedPaths.push(pointer);
      return next;
    }
    if (next === undefined) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_REMOVAL_UNSUPPORTED",
        desired.id,
        `automatic evolution preserves the existing declaration at '${pointer}'; remove it manually after reviewing dependent content`,
        pointer,
      );
      return current;
    }
    if (okfValuesEqual(current, next)) return current;
    if (
      hasUnchangedRecipeBaseline
      && /^\/frontmatter\/fields\/descriptions\/[^/]+$/.test(pointer)
      && typeof current === "string"
      && typeof next === "string"
    ) {
      descriptionReplacements.push({ path: pointer, old: current, new: next });
      return next;
    }
    if (Array.isArray(current) && Array.isArray(next)) {
      const merged = [...current];
      let removesValue = false;
      for (const value of current) {
        if (!next.some((candidate) => okfValuesEqual(candidate, value))) {
          removesValue = true;
          evolutionBlocker(
            blockers,
            "RECIPE_EVOLUTION_REMOVAL_UNSUPPORTED",
            desired.id,
            `automatic evolution preserves the existing declaration value at '${pointer}'`,
            pointer,
          );
        }
      }
      if (isOrderedDeclarationList(pointer) && !removesValue) {
        if (!hasUnchangedRecipeBaseline && !isOccurrenceSubsequence(current, next)) {
          evolutionBlocker(
            blockers,
            "RECIPE_EVOLUTION_LIST_ORDER_UNPROVEN",
            desired.id,
            `automatic evolution cannot reorder or remove installed occurrences at '${pointer}' without an unchanged recipe baseline; existing order and duplicates are preserved`,
            pointer,
          );
          return current;
        }
        for (const value of next) {
          if (!current.some((candidate) => okfValuesEqual(candidate, value))) {
            addedPaths.push(`${pointer}/${pointerSegment(String(value))}`);
          }
        }
        return next;
      }
      for (const value of next) {
        if (merged.some((candidate) => okfValuesEqual(candidate, value))) continue;
        merged.push(value);
        addedPaths.push(`${pointer}/${pointerSegment(String(value))}`);
      }
      return merged;
    }
    const currentRecord = plainRecord(current);
    const nextRecord = plainRecord(next);
    if (currentRecord && nextRecord) {
      const merged: Record<string, unknown> = { ...currentRecord };
      for (const key of new Set([...Object.keys(currentRecord), ...Object.keys(nextRecord)])) {
        setOwn(merged, key, merge(
          currentRecord[key],
          nextRecord[key],
          `${pointer}/${pointerSegment(key)}`,
        ));
      }
      return merged;
    }
    evolutionBlocker(
      blockers,
      "RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED",
      desired.id,
      `automatic evolution will not replace the existing declaration at '${pointer}'`,
      pointer,
    );
    return current;
  };

  const currentFrontmatter = existing.frontmatter;
  const desiredFrontmatter = desired.frontmatter;
  const candidateFrontmatter: Record<string, unknown> = { ...currentFrontmatter };
  for (const key of new Set([...Object.keys(currentFrontmatter), ...Object.keys(desiredFrontmatter)])) {
    // Evolution never imports recipe-authored provenance, verification, or mutation attribution.
    // These coordinates come exclusively from the installed document and the shared write policy.
    if (PRESERVED_ROOT_METADATA.has(key)) continue;
    if (BUNDLE_LOCAL_PLACEMENT.has(key) && desiredFrontmatter[key] === undefined) continue;
    setOwn(candidateFrontmatter, key, merge(
      currentFrontmatter[key],
      desiredFrontmatter[key],
      `/frontmatter/${pointerSegment(key)}`,
    ));
  }

  let body = existing.body;
  const existingBody = normalizeDefinitionBody(existing.body);
  const desiredBody = normalizeDefinitionBody(desired.body);
  if (existingBody === "\n" && desiredBody !== "\n") {
    body = desired.body;
    addedPaths.push("/body");
  } else if (existingBody !== desiredBody) {
    evolutionBlocker(
      blockers,
      "RECIPE_EVOLUTION_BODY_REPLACEMENT_UNSUPPORTED",
      desired.id,
      "automatic evolution will not replace an existing convention body; update it manually after review",
      "/body",
    );
  }

  return {
    candidate: { id: desired.id, frontmatter: candidateFrontmatter as OkfDocument["frontmatter"], body },
    addedPaths: [...new Set(addedPaths)].sort(),
    descriptionReplacements: descriptionReplacements.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/**
 * A recipe-owned Connector or Reference as the replacement of the installed one: every content key and the body
 * from the recipe, the root metadata and a bundle-local `order` from the installed document, as a
 * convention update keeps them.
 */
function ownedAssetReplacement(existing: OkfDocument, desired: OkfDocument): OkfDocument {
  const frontmatter: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(desired.frontmatter)) {
    if (!PRESERVED_ROOT_METADATA.has(key)) setOwn(frontmatter, key, value);
  }
  for (const key of [...PRESERVED_ROOT_METADATA, ...BUNDLE_LOCAL_PLACEMENT]) {
    if (BUNDLE_LOCAL_PLACEMENT.has(key) && desired.frontmatter[key] !== undefined) continue;
    if (Object.hasOwn(existing.frontmatter, key)) setOwn(frontmatter, key, existing.frontmatter[key]);
  }
  return { id: desired.id, frontmatter: frontmatter as OkfDocument["frontmatter"], body: desired.body };
}

/**
 * Why an installed Connector may not be written, or null. A Connector has no additive merge, so
 * evolution writes one only when this recipe's stamp holds and its definition digest shows nobody
 * changed it since, or when it is unstamped and already equal to the recipe's. A person's edit, a
 * hand-written declaration and another recipe's Connector all block, so their content is never
 * replaced and their stamp never rewritten.
 */
function connectorWriteBlocker(
  existing: OkfDocument,
  stamp: RecipeStampState,
  unchanged: boolean,
): { code: string; message: string } | null {
  const id = existing.id;
  if (existing.frontmatter.type !== CONNECTOR_TYPE) {
    return {
      code: "RECIPE_EVOLUTION_IDENTITY_CONFLICT",
      message: `existing '${id}' has type '${String(existing.frontmatter.type)}', not '${CONNECTOR_TYPE}'`,
    };
  }
  if (stamp === "foreign") {
    return {
      code: "RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED",
      message: `Connector '${id}' belongs to another recipe (its stamp names '${String(plainRecord(existing.frontmatter[RECIPE_STAMP_KEY])?.id)}'); evolution never replaces or re-stamps another recipe's Connector`,
    };
  }
  if (stamp === "missing") {
    return unchanged ? null : {
      code: "RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED",
      message: `Connector '${id}' carries no recipe stamp and differs from this recipe's; evolution does not adopt a hand-written declaration: remove it and run 'recipe add', or keep it and leave this recipe where it is`,
    };
  }
  const definition = conventionStampState(existing);
  if (definition === "diverged") {
    return {
      code: "RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED",
      message: `Connector '${id}' changed since this recipe wrote it; evolution never replaces or re-stamps a Connector a person changed: undo the change, or remove the Connector and run 'recipe add'`,
    };
  }
  if (definition === "unknown") {
    return {
      code: "RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED",
      message: `Connector '${id}' carries a stamp whose digest rules this release does not read, so it cannot prove nobody changed it`,
    };
  }
  return null;
}

async function readRecipeDocIfPresent(
  bundle: Bundle,
  id: ConceptId,
): Promise<{ doc: OkfDocument; version: Version } | null> {
  try {
    return await readDocVersioned(bundle, id);
  } catch (error) {
    if (error instanceof DocumentNotFoundError || (error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

function evolutionBlocker(
  blockers: RecipeEvolutionBlocker[],
  code: string,
  id: string,
  message: string,
  field?: string,
): void {
  blockers.push({ code, id, message, ...(field ? { field } : {}) });
}

function monotonicEvolutionBlockers(
  current: KindConvention,
  desired: KindConvention,
  blockers: RecipeEvolutionBlocker[],
  hasUnchangedRecipeBaseline: boolean,
): void {
  const changes = classifyKindChanges(current, desired);
  for (const field of changes.requiredAdded) {
    evolutionBlocker(blockers, "RECIPE_EVOLUTION_NON_MONOTONIC", desired.id,
      `automatic evolution cannot newly require '${field}' for '${desired.governs}'; migrate instances explicitly first`, field);
  }
  // Preserve desired enum order across added restrictions and removed allowed values.
  const addedEnums = new Map(changes.enumsAdded.map(row => [row.field, row]));
  const narrowedEnums = new Map(changes.enumsNarrowed.map(row => [row.field, row]));
  for (const field of Object.keys(desired.fields.values)) {
    const added = addedEnums.get(field);
    if (added && !added.desiredDeclared) {
      evolutionBlocker(blockers, "RECIPE_EVOLUTION_NON_MONOTONIC", desired.id,
        `automatic evolution cannot add an enum restriction to '${field}' for '${desired.governs}'; declare '${field}' in fields.required or fields.optional first`, field);
    }
    const narrowed = narrowedEnums.get(field);
    if (narrowed) {
      evolutionBlocker(blockers, "RECIPE_EVOLUTION_NON_MONOTONIC", desired.id,
        `automatic evolution cannot remove allowed '${field}' value(s) for '${desired.governs}': ${narrowed.removedValues.join(", ")}`, field);
    }
  }
  for (const section of changes.sectionsAdded) {
    evolutionBlocker(blockers, "RECIPE_EVOLUTION_NON_MONOTONIC", desired.id,
      `automatic evolution cannot newly require the '# ${section}' section for '${desired.governs}'`, section);
  }
  // New outbound labels keep the separate edge proof; installed labels cannot change.
  for (const { field: linkType } of changes.outboundChanged) {
    evolutionBlocker(blockers, "RECIPE_EVOLUTION_RELATIONSHIP_CHANGE", desired.id,
      `automatic evolution does not remove or retarget the outbound link type '${linkType}' for '${desired.governs}'`, `links.${linkType}`);
  }
  for (const { field: linkType } of changes.inboundChanged) {
    evolutionBlocker(blockers, "RECIPE_EVOLUTION_RELATIONSHIP_CHANGE", desired.id,
      `automatic evolution does not remove or retarget the inbound relationship expectation '${linkType}' for '${desired.governs}'`, `expects_inbound.${linkType}`);
  }
  // Only recipe ownership can prove a missing expectation was not deliberately removed locally.
  if (!hasUnchangedRecipeBaseline) for (const linkType of changes.inboundAdded) {
    evolutionBlocker(blockers, "RECIPE_EVOLUTION_RELATIONSHIP_CHANGE", desired.id,
      `adding inbound relationship expectation '${linkType}' for '${desired.governs}' requires an unchanged recipe baseline; restore any locally removed expectations manually first`, `expects_inbound.${linkType}`);
  }
  if (changes.terminalOccurrencesChanged) {
    evolutionBlocker(blockers, "RECIPE_EVOLUTION_TERMINAL_CHANGE", desired.id,
      `automatic evolution does not change terminal workflow values for '${desired.governs}' because open-work visibility can change`, "fields.terminal");
  }
}

/**
 * Restrictions a changing kind adds to fields: every new `fields.types` entry, and every new
 * `fields.values` entry on a field the installed convention already declares. A field the plan
 * newly declares keeps the per-instance blocker its enum always had.
 */
interface AddedFieldRestrictions {
  types: Map<string, string>;
  values: Map<string, string[]>;
}

function addedFieldRestrictions(current: KindConvention, desired: KindConvention): AddedFieldRestrictions {
  const types = new Map<string, string>();
  for (const [field, type] of Object.entries(desired.fields.types ?? {})) {
    if (!Object.hasOwn(current.fields.types ?? {}, field)) types.set(field, type);
  }
  const currentDeclared = new Set([...current.fields.required, ...current.fields.optional]);
  const values = new Map<string, string[]>();
  for (const [field, allowed] of Object.entries(desired.fields.values)) {
    if (!Object.hasOwn(current.fields.values, field) && currentDeclared.has(field)) {
      values.set(field, allowed.map((value) => String(value)));
    }
  }
  return { types, values };
}

/** Violating documents named in one restriction blocker; the rest are counted. */
const RESTRICTION_BLOCKER_DOC_CAP = 10;

/** Outbound link types a changing kind declares that its installed convention did not. */
function addedLinkTypes(current: KindConvention, desired: KindConvention): string[] {
  const currentLinks = current.links ?? {};
  return Object.keys(desired.links ?? {}).filter((linkType) => !Object.hasOwn(currentLinks, linkType));
}

/**
 * Declaring a link type constrains existing edges with that exact text from its declaring Kind.
 * Other source Kinds remain independent. Apply the same rule
 * `status` uses for `link_type_violations` to those edges under the prospective registry, so an
 * evolution never introduces a violation. Returns the docs whose edges were checked.
 */
function linkTypeAdditionBlockers(
  docs: readonly OkfDocument[],
  addedTexts: ReadonlySet<string>,
  currentRegistry: KindRegistry,
  registry: KindRegistry,
  blockers: RecipeEvolutionBlocker[],
): OkfDocument[] {
  const declarations = collectLinkDeclarations(registry);
  const currentDeclarations = collectLinkDeclarations(currentRegistry);
  const docsById = new Map(docs.map((doc) => [doc.id, doc]));
  const docType = (doc: OkfDocument): string => typeof doc.frontmatter.type === "string" ? doc.frontmatter.type : "";
  const checked: OkfDocument[] = [];
  for (const doc of docs) {
    let carries = false;
    for (const link of parseLinksFromDoc(doc)) {
      if (!addedTexts.has(link.text)) continue;
      carries = true;
      const target = docsById.get(link.to);
      if (!target) continue; // unresolved edges are their own `status` finding
      const sourceType = docType(doc);
      const violates = (declared: ReturnType<typeof collectLinkDeclarations>) =>
        localEdgeViolation(declared.get(link.text), sourceType, docType(target));
      const expected = violates(declarations);
      if (!expected) continue;
      // Already a violation for this source Kind before this evolution: status
      // reports it today; this plan neither creates nor fixes it.
      if (violates(currentDeclarations)) continue;
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_INSTANCE_INVALID",
        doc.id,
        `declaring link type '${link.text}' would make the edge to '${link.to}' a violation (expected ${expected.governs} -> ${expected.target}, found ${sourceType || "untyped"} -> ${docType(target) || "untyped"})`,
        `links.${link.text}`,
      );
    }
    if (carries) checked.push(doc);
  }
  return checked;
}

function evolutionPlanToken(input: unknown): string {
  return `sha256:${sha256Hex(JSON.stringify(input))}`;
}

interface RetirementStage {
  definition: string;
  coordinates: readonly Pick<import("./retirement.js").RetirementDeclaration, "coordinate" | "name" | "value">[];
}

/** Only the lifecycle scanner's admitted coordinates reach this internal merge exception. */
function retirementMergeBaseline(existing: OkfDocument, desired: OkfDocument, coordinates: RetirementStage["coordinates"]): OkfDocument {
  const base = structuredClone(existing);
  const fm = base.frontmatter as Record<string, unknown>;
  const fields = plainRecord(fm.fields) ?? {};
  const deprecated = plainRecord(fm.deprecated) ?? {};
  const removeMember = (parent: Record<string, unknown>, key: string, value: string): void => {
    if (Array.isArray(parent[key])) setOwn(parent, key, (parent[key] as unknown[]).filter(member => String(member) !== value));
  };
  const removeKey = (parent: Record<string, unknown>, key: string, name: string): void => {
    const mapping = plainRecord(parent[key]);
    if (mapping) delete mapping[name];
  };
  for (const row of coordinates) {
    if (row.coordinate === "field") {
      removeMember(fields, "optional", row.name);
      for (const key of ["types", "values", "descriptions", "value_descriptions"]) removeKey(fields, key, row.name);
      removeMember(deprecated, "fields", row.name);
      removeKey(deprecated, "values", row.name);
    } else if (row.coordinate === "value") {
      const values = plainRecord(fields.values); if (values) removeMember(values, row.name, row.value!);
      const markers = plainRecord(deprecated.values); if (markers) removeMember(markers, row.name, row.value!);
      const descriptions = plainRecord(fields.value_descriptions); if (descriptions) removeKey(descriptions, row.name, row.value!);
    } else {
      removeKey(fm, "links", row.name);
      removeKey(fm, "link_descriptions", row.name);
      removeMember(deprecated, "links", row.name);
    }
  }
  // Empty containers belonging to the admitted coordinates may disappear with their last member.
  const prune = (current: Record<string, unknown>, wanted: Record<string, unknown>, names: string[]): void => {
    for (const key of names) {
      const value = current[key];
      if (wanted[key] === undefined && value && typeof value === "object" && Object.keys(value).length === 0) delete current[key];
    }
  };
  const desiredFields = plainRecord(desired.frontmatter.fields) ?? {};
  const desiredDeprecated = plainRecord(desired.frontmatter.deprecated) ?? {};
  const markers = plainRecord(deprecated.values);
  if (markers) prune(markers, plainRecord(desiredDeprecated.values) ?? {}, Object.keys(markers));
  const descriptions = plainRecord(fields.value_descriptions);
  if (descriptions) prune(descriptions, plainRecord(desiredFields.value_descriptions) ?? {}, Object.keys(descriptions));
  prune(fields, desiredFields, ["types", "values", "descriptions", "value_descriptions"]);
  prune(deprecated, desiredDeprecated, ["fields", "values", "links"]);
  prune(fm, desired.frontmatter, ["deprecated", "link_descriptions", "links"]);
  return base;
}

async function prepareRecipeEvolution(bundle: Bundle, sourceRecipe: LoadedRecipe, stage?: RetirementStage): Promise<PreparedRecipeEvolution> {
  const okfVersion = await readBundleOkfVersion(bundle) ?? "0.1";
  const recipe = materializeRecipeForEdition(sourceRecipe, okfVersion);
  const identity = recipeStampIdentity(sourceRecipe, recipe);
  const blockers: RecipeEvolutionBlocker[] = recipe.warnings.map((warning) => ({
    code: warning.code,
    id: recipe.id,
    message: warning.message,
    ...(warning.field ? { field: warning.field } : {}),
  }));
  const definitions: RecipeEvolutionDefinition[] = [];
  const references: RecipeEvolutionReference[] = [];
  const writes = new Map<ConceptId, OkfDocument>();
  const proofs: EvolutionProof[] = [];
  const desiredKinds = new Map<string, KindConvention>();

  const addedLinkTexts = new Set<string>();
  const addedRestrictions = new Map<string, AddedFieldRestrictions>();
  const skippedConventions: Array<{ id: ConceptId; reason: string }> = [];
  const installedConventions = await query(bundle, { prefix: CONVENTIONS_PREFIX, type: "Convention" }, {
    onSkip: (skipped) => skippedConventions.push(skipped),
  });
  for (const skipped of skippedConventions) {
    evolutionBlocker(
      blockers,
      "RECIPE_EVOLUTION_CONVENTION_UNREADABLE",
      skipped.id,
      `cannot prove the prospective registry while convention '${skipped.id}' is unreadable: ${skipped.reason}`,
    );
  }
  const orphaned = recipeOrphanedDefinitions([
    ...installedConventions,
    ...await query(bundle, { prefix: CONNECTORS_PREFIX, type: CONNECTOR_TYPE }),
    ...await query(bundle, { prefix: "references/", type: "Reference" }),
  ], recipe);
  const prospectiveById = new Map(installedConventions.map((doc) => [doc.id, doc]));
  const currentRegistry = buildKindRegistry(installedConventions, [], { okfVersion });

  for (const authored of stage ? recipe.docs.filter(doc => doc.id === stage.definition) : recipe.docs) {
    const target = recipeDocumentForApply(authored, okfVersion, "1970-01-01T00:00:00.000Z");
    const parsedDesired = parseConventionDoc(target, { okfVersion });
    if (!parsedDesired.ok) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_DEFINITION_INVALID",
        target.id,
        `recipe convention '${target.id}' is malformed: ${parsedDesired.reason}`,
      );
      continue;
    }
    for (const warning of parsedDesired.warnings) {
      evolutionBlocker(blockers, warning.code, target.id, warning.message, warning.field);
    }
    if (parsedDesired.reservedFieldsIgnored.length > 0) {
      evolutionBlocker(
        blockers,
        "KIND_RESERVED_FIELD",
        target.id,
        `recipe convention declares reserved field name(s): ${parsedDesired.reservedFieldsIgnored.join(", ")}`,
        parsedDesired.reservedFieldPaths.join(","),
      );
    }
    if (okfVersion === "0.2") {
      try {
        applyV02MutationMetadata({
          candidate: { frontmatter: target.frontmatter, body: target.body },
          meaningfulChangeAt: "1970-01-01T00:00:00.000Z",
          allowGeneratedProvenanceSeed: false,
        });
      } catch (error) {
        if (!(error instanceof InvalidInputError)) throw error;
        evolutionBlocker(
          blockers,
          "RECIPE_EVOLUTION_WRITE_POLICY_INVALID",
          target.id,
          `recipe convention cannot satisfy the OKF v0.2 write policy: ${error.message}`,
        );
      }
    }

    const existing = await readRecipeDocIfPresent(bundle, target.id);
    if (!existing) {
      prospectiveById.set(target.id, target);
      desiredKinds.set(parsedDesired.kind.governs, parsedDesired.kind);
      const desiredVersion = contentVersion(comparableRecipeDoc(target, okfVersion));
      definitions.push({
        id: target.id,
        governs: parsedDesired.kind.governs,
        action: "missing",
        stamp: "missing",
        expected_version: null,
        desired_version: desiredVersion,
        added_paths: [],
      });
      proofs.push({ kind: "definition", id: target.id, current_version: null, desired_version: desiredVersion });
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_DEFINITION_MISSING",
        target.id,
        "recipe evolution only updates installed conventions; install the complete recipe with 'recipe add' first",
      );
      continue;
    }

    const parsedCurrent = parseConventionDoc(existing.doc, { okfVersion });
    if (
      existing.doc.frontmatter.type !== "Convention"
      || !parsedCurrent.ok
      || parsedCurrent.kind.governs !== parsedDesired.kind.governs
    ) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_IDENTITY_CONFLICT",
        target.id,
        existing.doc.frontmatter.type !== "Convention"
          ? `existing '${target.id}' has type '${String(existing.doc.frontmatter.type)}', not 'Convention'`
          : !parsedCurrent.ok
          ? `existing '${target.id}' is not a valid convention: ${parsedCurrent.reason}`
          : `existing '${target.id}' governs '${parsedCurrent.kind.governs}', not '${parsedDesired.kind.governs}'`,
        "governs",
      );
    }

    const identityState = recipeStampState(existing.doc, identity);
    // A whole-definition stamp proves an unchanged baseline, not individual field history.
    const hasUnchangedRecipeBaseline = (identityState === "current" || identityState === "stale")
      && conventionStampState(existing.doc) === "current";
    if (!hasUnchangedRecipeBaseline && !okfValuesEqual(existing.doc.frontmatter.deprecated, target.frontmatter.deprecated)) {
      evolutionBlocker(blockers, "RECIPE_EVOLUTION_DEPRECATION_OWNERSHIP_UNPROVEN", target.id,
        "changing declaration lifecycle policy requires an unchanged same-recipe ownership baseline", "deprecated");
    }
    if (parsedCurrent.ok) for (const warning of parsedCurrent.kind.deprecated?.problems ?? []) {
      evolutionBlocker(blockers, warning.code, target.id, warning.message, warning.field);
    }
    const mergeBaseline = stage ? retirementMergeBaseline(existing.doc, target, stage.coordinates) : existing.doc;
    const merged = additiveConventionCandidate(mergeBaseline, target, blockers, hasUnchangedRecipeBaseline);
    let candidate = merged.candidate;
    if (okfVersion === "0.2") {
      try {
        const withMetadata = applyV02MutationMetadata({
          existing: existing.doc,
          candidate: { frontmatter: candidate.frontmatter, body: candidate.body },
          meaningfulChangeAt: "1970-01-01T00:00:00.000Z",
          allowGeneratedProvenanceSeed: false,
        });
        candidate = { id: candidate.id, ...withMetadata };
      } catch (error) {
        if (!(error instanceof InvalidInputError)) throw error;
        evolutionBlocker(
          blockers,
          "RECIPE_EVOLUTION_WRITE_POLICY_INVALID",
          target.id,
          `prospective convention cannot satisfy the OKF v0.2 write policy: ${error.message}`,
        );
      }
    }
    prospectiveById.set(target.id, candidate);
    const parsedCandidate = parseConventionDoc(candidate, { okfVersion });
    if (!parsedCandidate.ok) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_DEFINITION_INVALID",
        target.id,
        `prospective convention '${target.id}' is malformed: ${parsedCandidate.reason}`,
      );
    } else {
      desiredKinds.set(parsedCandidate.kind.governs, parsedCandidate.kind);
      // Omitted declarations remain in the candidate even when they block applying the plan.
      for (const warning of parsedCandidate.warnings) {
        if (warning.code !== "OKF_WORKFLOW_STATUS_COLLISION" || blockers.some(blocker => blocker.id === target.id && blocker.code === warning.code)) continue;
        evolutionBlocker(blockers, warning.code, target.id, warning.message, warning.field);
      }
    }

    const desiredVersion = contentVersion(comparableRecipeDoc(candidate, okfVersion));
    const unchanged = sameInstalledDoc(existing.doc, candidate, okfVersion);
    // A current identity whose definition disagrees with the stored content is re-stamped only when
    // that content's definition digest equals the digest of the recipe's own convention: a fresh
    // stamp is then the honest record. `unchanged` alone must not re-baseline preserved local
    // content that differs from the selected recipe.
    const stamp =
      unchanged &&
      identityState === "current" &&
      conventionStampState(existing.doc) === "diverged" &&
      definitionDigest(existing.doc) === definitionDigest(target)
        ? "stale"
        : identityState;
    definitions.push({
      id: target.id,
      governs: parsedDesired.kind.governs,
      action: unchanged ? "unchanged" : "update",
      stamp,
      expected_version: existing.version,
      desired_version: desiredVersion,
      added_paths: unchanged ? [] : merged.addedPaths,
      ...(merged.descriptionReplacements.length > 0 ? { description_replacements: merged.descriptionReplacements } : {}),
    });
    // The write set: a content update (which takes ownership of a foreign stamp), or a stale or
    // missing stamp on unchanged content. A foreign stamp alone is another recipe's to keep.
    if (!unchanged) writes.set(target.id, withRecipeStamp(candidate, identity));
    else if (stamp === "stale" || stamp === "missing") writes.set(target.id, withRecipeStamp(existing.doc, identity));
    proofs.push({
      kind: "definition",
      id: target.id,
      current_version: existing.version,
      desired_version: desiredVersion,
    });
    if (
      !unchanged
      && existing.doc.frontmatter.type === "Convention"
      && parsedCurrent.ok
      && parsedCandidate.ok
      && parsedCurrent.kind.governs === parsedCandidate.kind.governs
    ) {
      const parsedBaseline = stage ? parseConventionDoc(mergeBaseline, { okfVersion }) : parsedCurrent;
      if (!parsedBaseline.ok) throw new InvalidInputError("Retirement merge baseline is invalid.");
      monotonicEvolutionBlockers(parsedBaseline.kind, parsedCandidate.kind, blockers, hasUnchangedRecipeBaseline);
      addedRestrictions.set(parsedCandidate.kind.governs, addedFieldRestrictions(parsedBaseline.kind, parsedCandidate.kind));
      for (const linkType of addedLinkTypes(parsedBaseline.kind, parsedCandidate.kind)) addedLinkTexts.add(linkType);
    }
  }

  const prospectiveRegistry = buildKindRegistry([...prospectiveById.values()], [], { okfVersion });
  for (const warning of prospectiveRegistry.warnings) {
    if (warning.code === "KIND_DEPRECATION_INVALID") {
      evolutionBlocker(blockers, warning.code, recipe.id, warning.message, warning.field);
    }
    if (warning.code !== "KIND_DUPLICATE_GOVERNS" || !warning.field || !desiredKinds.has(warning.field)) continue;
    evolutionBlocker(
      blockers,
      "RECIPE_EVOLUTION_DUPLICATE_GOVERNS",
      desiredKinds.get(warning.field)!.id,
      warning.message,
      warning.field,
    );
  }
  for (const [governs, kind] of desiredKinds) {
    if (prospectiveRegistry.kinds.get(governs)?.id !== kind.id) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_DUPLICATE_GOVERNS",
        kind.id,
        `prospective registry keeps '${prospectiveRegistry.kinds.get(governs)?.id ?? "none"}' as the authority for '${governs}', not '${kind.id}'`,
        governs,
      );
    }
  }

  const connectorIds = new Set<ConceptId>();
  for (const { doc: authored, connector } of stage ? [] : recipe.connectors ?? []) {
    const target = recipeDocumentForApply(authored, okfVersion, "1970-01-01T00:00:00.000Z");
    connectorIds.add(target.id);
    // The target-Kind rules over the registry this plan would leave, so an unsatisfied Kind is a
    // blocker here and never a failure part way through the apply.
    for (const error of checkConnectorAgainstKinds(connector, prospectiveRegistry)) {
      evolutionBlocker(blockers, "RECIPE_EVOLUTION_CONNECTOR_TARGET", target.id, `${error.code}: ${error.message}`, error.path);
    }
    const existing = await readRecipeDocIfPresent(bundle, target.id);
    if (!existing) {
      const desiredVersion = contentVersion(comparableRecipeDoc(target, okfVersion));
      definitions.push({
        id: target.id,
        governs: CONNECTOR_TYPE,
        action: "missing",
        stamp: "missing",
        expected_version: null,
        desired_version: desiredVersion,
        added_paths: [],
      });
      proofs.push({ kind: "connector", id: target.id, current_version: null, desired_version: desiredVersion });
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_ASSET_MISSING",
        target.id,
        `recipe Connector '${target.id}' is not installed; install the complete recipe with 'recipe add' first`,
      );
      continue;
    }
    let candidate = ownedAssetReplacement(existing.doc, target);
    if (okfVersion === "0.2") {
      try {
        const withMetadata = applyV02MutationMetadata({
          existing: existing.doc,
          candidate: { frontmatter: candidate.frontmatter, body: candidate.body },
          meaningfulChangeAt: "1970-01-01T00:00:00.000Z",
          allowGeneratedProvenanceSeed: false,
        });
        candidate = { id: candidate.id, ...withMetadata };
      } catch (error) {
        if (!(error instanceof InvalidInputError)) throw error;
        evolutionBlocker(
          blockers,
          "RECIPE_EVOLUTION_WRITE_POLICY_INVALID",
          target.id,
          `prospective Connector cannot satisfy the OKF v0.2 write policy: ${error.message}`,
        );
      }
    }
    const desiredVersion = contentVersion(comparableRecipeDoc(candidate, okfVersion));
    const unchanged = sameInstalledDoc(existing.doc, candidate, okfVersion);
    const stamp = recipeStampState(existing.doc, identity);
    definitions.push({
      id: target.id,
      governs: CONNECTOR_TYPE,
      action: unchanged ? "unchanged" : "update",
      stamp,
      expected_version: existing.version,
      desired_version: desiredVersion,
      added_paths: [],
    });
    proofs.push({ kind: "connector", id: target.id, current_version: existing.version, desired_version: desiredVersion });
    const blocked = connectorWriteBlocker(existing.doc, stamp, unchanged);
    if (blocked) {
      evolutionBlocker(blockers, blocked.code, target.id, blocked.message, "/");
      continue;
    }
    if (!unchanged) writes.set(target.id, withRecipeStamp(candidate, identity));
    else if (stamp === "stale" || stamp === "missing") writes.set(target.id, withRecipeStamp(existing.doc, identity));
  }

  const assetDocProof = async (
    kind: "view-registry",
    authored: OkfDocument,
  ): Promise<void> => {
    const target = recipeDocumentForApply(authored, okfVersion, "1970-01-01T00:00:00.000Z");
    const wanted = contentVersion(comparableRecipeDoc(target, okfVersion));
    const existing = await readRecipeDocIfPresent(bundle, target.id);
    proofs.push({ kind, id: target.id, current_version: existing?.version ?? null, desired_version: wanted });
    if (!existing) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_ASSET_MISSING",
        target.id,
        `recipe asset '${target.id}' is not installed; install the complete recipe with 'recipe add' first`,
      );
    } else if (!sameInstalledDoc(existing.doc, target, okfVersion)) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_ASSET_CHANGE_UNSUPPORTED",
        target.id,
        "recipe evolution does not replace an existing View registry asset",
      );
    }
  };

  for (const reference of stage ? [] : recipe.references) {
    const target = recipeDocumentForApply({ ...reference.doc, body: normalizeDocumentBodyForStorage(reference.doc.body) }, okfVersion, "1970-01-01T00:00:00.000Z");
    const existing = await readRecipeDocIfPresent(bundle, target.id);
    let candidate = existing ? ownedAssetReplacement(existing.doc, target) : target;
    if (existing && okfVersion === "0.2") {
      const producer = plainRecord(existing.doc.frontmatter.generated)?.by;
      try {
        candidate = { id: target.id, ...applyV02MutationMetadata({
          existing: existing.doc,
          candidate: { frontmatter: candidate.frontmatter, body: candidate.body },
          ...(typeof producer === "string" ? { producer } : {}),
          meaningfulChangeAt: "1970-01-01T00:00:00.000Z",
          allowGeneratedProvenanceSeed: false,
        }) };
      } catch (error) {
        if (!(error instanceof InvalidInputError)) throw error;
        evolutionBlocker(blockers, "RECIPE_EVOLUTION_WRITE_POLICY_INVALID", target.id, `prospective Reference cannot satisfy the OKF v0.2 write policy: ${error.message}`);
      }
    }
    const wanted = contentVersion(comparableRecipeDoc(candidate, okfVersion));
    const stamp = recipeStampState(existing?.doc ?? null, identity);
    const unchanged = existing !== null && sameInstalledDoc(existing.doc, candidate, okfVersion);
    references.push({ id: target.id, action: !existing ? "missing" : unchanged ? "unchanged" : "update", stamp, expected_version: existing?.version ?? null, desired_version: wanted });
    proofs.push({ kind: "reference", id: target.id, current_version: existing?.version ?? null, desired_version: wanted });
    if (!existing) {
      evolutionBlocker(blockers, "RECIPE_EVOLUTION_ASSET_MISSING", target.id, `recipe asset '${target.id}' is not installed; install the complete recipe with 'recipe add' first`);
      continue;
    }
    let reason: string | undefined;
    if (existing.doc.frontmatter.type !== "Reference" || target.frontmatter.type !== "Reference") reason = "is not a Reference";
    else if (stamp === "foreign") reason = "belongs to another recipe";
    else if (stamp === "missing") {
      if (Object.hasOwn(existing.doc.frontmatter, RECIPE_STAMP_KEY)) reason = "has an unreadable recipe stamp";
      // Adoption proves equality with selected source NOW, not an inferred historical install.
      else if (!sameInstalledDoc(existing.doc, target, okfVersion)) reason = "has no ownership stamp and differs from the selected source";
    } else if (conventionStampState(existing.doc) !== "current") reason = "has locally changed content or unreadable digest rules";
    if (reason) {
      evolutionBlocker(blockers, "RECIPE_EVOLUTION_REFERENCE_UNPROVEN", target.id, `Reference '${target.id}' ${reason}; evolution cannot prove recipe ownership and leaves it untouched`);
      continue;
    }
    if (!unchanged) writes.set(target.id, withRecipeStamp(candidate, identity));
    else if (stamp === "missing" || stamp === "stale") writes.set(target.id, withRecipeStamp(existing.doc, identity));
  }
  references.sort((a, b) => a.id.localeCompare(b.id));
  for (const page of stage ? [] : recipe.pages) {
    await assetDocProof("view-registry", page.registry);
    const existing = await readBlob(bundle, page.entry);
    const wantedBytes = new TextEncoder().encode(page.html);
    const wanted = blobVersion(wantedBytes);
    proofs.push({ kind: "view-entry", id: page.entry, current_version: existing?.version ?? null, desired_version: wanted });
    if (!existing) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_ASSET_MISSING",
        page.entry,
        `recipe View entry '${page.entry}' is not installed; install the complete recipe with 'recipe add' first`,
      );
    } else if (
      existing.version !== wanted || existing.contentType !== resolveContentType(page.entry)
    ) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_ASSET_CHANGE_UNSUPPORTED",
        page.entry,
        "recipe evolution does not replace an existing active View entry without an atomic pair-update authority",
      );
    }
  }

  const changingKinds = definitions
    .filter((definition) => definition.action === "update" && !connectorIds.has(definition.id))
    .map((definition) => desiredKinds.get(definition.governs))
    .filter((kind): kind is KindConvention => kind !== undefined);
  let instancesChecked = 0;
  const instanceProofs: EvolutionProof[] = [];
  if (changingKinds.length > 0) {
    const skippedInstances: Array<{ id: ConceptId; reason: string }> = [];
    const docs = await query(bundle, {}, { onSkip: (skipped) => skippedInstances.push(skipped) });
    for (const skipped of skippedInstances) {
      evolutionBlocker(
        blockers,
        "RECIPE_EVOLUTION_INSTANCE_UNREADABLE",
        skipped.id,
        `cannot prove instance compatibility while '${skipped.id}' is unreadable: ${skipped.reason}`,
      );
    }
    for (const kind of changingKinds) {
      const added = addedRestrictions.get(kind.governs);
      // One blocker per added restriction, naming its violating documents, keeps a large bundle's
      // plan bounded; every scanned instance is still bound into the token by its proof.
      const violations = new Map<string, { field: string; docs: Map<string, string> }>();
      for (const doc of docs) {
        if (String(doc.frontmatter.type) !== kind.governs) continue;
        instancesChecked += 1;
        instanceProofs.push({
          kind: "instance",
          id: doc.id,
          current_version: contentVersion(doc),
        });
        const stored = validateAgainstKind(doc, kind);
        const projected = projectKindValidationWarnings(okfVersion, kind, stored);
        for (const [index, warning] of projected.entries()) {
          // Route on the stored field name, which is how the convention declares the restriction.
          const field = stored[index]!.field ?? "";
          const restriction = warning.code === "KIND_FIELD_TYPE" && added?.types.has(field)
            ? `fields.types.${field}`
            : (warning.code === "KIND_FIELD_VALUE" || warning.code === "KIND_FIELD_ARITY") && added?.values.has(field)
            ? `fields.values.${field}`
            : undefined;
          if (restriction === undefined) {
            evolutionBlocker(
              blockers,
              "RECIPE_EVOLUTION_INSTANCE_INVALID",
              doc.id,
              warning.message,
              warning.field,
            );
            continue;
          }
          const entry = violations.get(restriction) ?? { field, docs: new Map<string, string>() };
          if (!entry.docs.has(doc.id)) entry.docs.set(doc.id, warning.message);
          violations.set(restriction, entry);
        }
      }
      for (const [restriction, { field, docs: violating }] of violations) {
        const ids = [...violating.keys()].sort();
        const named = ids.slice(0, RESTRICTION_BLOCKER_DOC_CAP).join(", ");
        const more = ids.length > RESTRICTION_BLOCKER_DOC_CAP ? `, and ${ids.length - RESTRICTION_BLOCKER_DOC_CAP} more` : "";
        const declared = restriction.startsWith("fields.types.")
          ? `type '${added!.types.get(field)}'`
          : `allowed values [${added!.values.get(field)!.join(", ")}]`;
        evolutionBlocker(
          blockers,
          "RECIPE_EVOLUTION_RESTRICTION_VIOLATED",
          kind.id,
          `adding ${declared} to '${field}' for '${kind.governs}' would make ${ids.length} existing document(s) invalid: ${named}${more}; fix them first (e.g. ${ids[0]}: ${violating.get(ids[0]!)})`,
          restriction,
        );
      }
    }
    if (addedLinkTexts.size > 0) {
      const proven = new Set(instanceProofs.map((proof) => proof.id));
      for (const doc of linkTypeAdditionBlockers(docs, addedLinkTexts, currentRegistry, prospectiveRegistry, blockers)) {
        if (proven.has(doc.id)) continue;
        proven.add(doc.id);
        instancesChecked += 1;
        instanceProofs.push({ kind: "instance", id: doc.id, current_version: contentVersion(doc) });
      }
    }
  }
  proofs.push(...instanceProofs.sort((a, b) => a.id.localeCompare(b.id)));

  // Connectors after conventions, so an apply writes a Kind before a Connector that maps onto it.
  definitions.sort((a, b) => Number(connectorIds.has(a.id)) - Number(connectorIds.has(b.id)) || a.id.localeCompare(b.id));
  proofs.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  blockers.sort((a, b) => `${a.code}:${a.id}:${a.field ?? ""}`.localeCompare(`${b.code}:${b.id}:${b.field ?? ""}`));
  // Each definition's stamp state and the stamp the apply writes (the recipe's source digest)
  // are bound into the token, so a stamp that changes after the plan invalidates it. The source
  // label is not: it says where the caller found the recipe (for a folder, a path on that
  // machine), and the digest already binds what the recipe declares, so the same recipe plans to
  // the same token whichever source a caller resolved it from.
  const token = evolutionPlanToken({
    recipe: { id: recipe.id, version: recipe.version, source_digest: identity.source_digest },
    okfVersion,
    definitions,
    ...(references.length > 0 ? { references } : {}),
    proofs,
    blockers,
  });
  const updates = definitions.filter((definition) => definition.action === "update").length;
  const unchanged = definitions.filter((definition) => definition.action === "unchanged").length;
  const missing = definitions.filter((definition) => definition.action === "missing").length;
  const stampWrites = definitions.filter((definition) => writes.has(definition.id) && definition.action !== "update").length;
  return {
    plan: {
      recipe: "evolution plan",
      id: recipe.id,
      version: recipe.version,
      source: recipe.source,
      okf_version: okfVersion,
      ready: blockers.length === 0,
      changed: updates > 0 || references.some(row => row.action === "update"),
      writes: writes.size,
      plan_token: token,
      definitions,
      ...(orphaned.length > 0 ? { orphaned_definitions: orphaned } : {}),
      ...(references.length > 0 ? { reference_assets: {
        rows: references,
        counts: {
          updates: references.filter(row => row.action === "update").length,
          stamp_writes: references.filter(row => writes.has(row.id) && row.action !== "update").length,
          unchanged: references.filter(row => row.action === "unchanged").length,
          missing: references.filter(row => row.action === "missing").length,
        },
      } } : {}),
      counts: {
        definitions: definitions.length,
        updates,
        stamp_writes: stampWrites,
        unchanged,
        missing,
        instances_checked: instancesChecked,
        blockers: blockers.length,
      },
      blockers,
    },
    writes,
  };
}

/** Internal actual-source stage preparation; no synthetic comparison identity is stamped. */
export async function prepareRecipeRetirementStage(bundle: Bundle, source: LoadedRecipe, definition: string, coordinates: RetirementStage["coordinates"]): Promise<PreparedRecipeEvolution> {
  return prepareRecipeEvolution(bundle, source, { definition, coordinates });
}

/** Build a read-only, state-bound preflight for recipe definitions and Reference ownership. */
export async function planRecipeEvolution(
  bundle: Bundle,
  recipe: LoadedRecipe,
): Promise<RecipeEvolutionPlan> {
  return (await prepareRecipeEvolution(bundle, recipe)).plan;
}

/** Why a target's write failed, as the interruption a presenting boundary classifies. */
function interruption(
  error: unknown,
  id: ConceptId,
  completed: RecipeEvolutionCompletedDefinition[],
  pending: ConceptId[],
): RecipeEvolutionInterrupted {
  if (error instanceof RecipeEditionChanged) {
    return new RecipeEvolutionInterrupted("edition_changed", error.message, completed, pending, error);
  }
  if (error instanceof VersionConflict || error instanceof DocumentNotFoundError) {
    return new RecipeEvolutionInterrupted(
      "race",
      `recipe evolution lost its exact-version race at '${id}'; inspect a fresh plan and resume`,
      completed,
      pending,
      error,
    );
  }
  // An actor rejection keeps its own typed error for the presenting boundary (a corrected
  // spelling), not a post-preflight policy refusal; every other typed input rejection is one.
  if (error instanceof InvalidInputError && !(error instanceof OkfActorError)) {
    return new RecipeEvolutionInterrupted(
      "write_policy",
      `recipe evolution write policy rejected '${id}' after preflight: ${error.message}`,
      completed,
      pending,
      error,
    );
  }
  return new RecipeEvolutionInterrupted("other", error instanceof Error ? error.message : String(error), completed, pending, error);
}

/** The rows handled without a write: everything but the staged ones, which a failed set left unsaved. */
const unwrittenOf = (completed: RecipeEvolutionCompletedDefinition[], staged: ReadonlyMap<RecipeEvolutionCompletedDefinition, number>) =>
  completed.filter(row => !staged.has(row));

/** A backend that reads through `backend` and keeps each write in `writes` instead of saving it. */
export function stagingBackend(backend: StorageBackend, writes: DocumentSetWrite[]): StorageBackend {
  return new Proxy(backend, {
    get(target, property) {
      if (property === "write") {
        return async (_id: ConceptId, doc: OkfDocument, options?: { expectedVersion?: Version | null }) => {
          const expected = options?.expectedVersion;
          writes.push({ doc: structuredClone(doc), ...(expected === undefined ? {} : { expectedVersion: expected }) });
          return "";
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Apply only the exact ready plan the caller previously observed.
 *
 * Without `commit`, each target is written with its own exact-version compare-and-swap, in plan
 * order, and a failure part way leaves the earlier targets written. With `commit`, every target's
 * document is prepared first, exactly as it would be written, and `commit` saves the whole set
 * once; the postcondition then reads through the backend `commit` answers. A failure while
 * preparing writes nothing: one this module does not classify is rethrown as it is.
 */
export async function applyRecipeEvolution(
  bundle: Bundle,
  recipe: LoadedRecipe,
  expectedPlanToken: string,
  options: { actor?: string; commit?: DocumentSetCommit } = {},
): Promise<RecipeEvolutionApplyResult> {
  const { actor, commit } = options;
  const prepared = await prepareRecipeEvolution(bundle, recipe);
  const { plan } = prepared;
  if (plan.plan_token !== expectedPlanToken) {
    throw new RecipeEvolutionPlanChanged(expectedPlanToken, plan.plan_token);
  }
  if (!plan.ready) {
    throw new RecipeEvolutionBlocked(plan.id, plan.blockers);
  }

  const completed: RecipeEvolutionCompletedDefinition[] = [];
  // With `commit`: the planned writes, and for each the row it completes once the set is saved.
  const staged: DocumentSetWrite[] = [];
  const stagedRows = new Map<RecipeEvolutionCompletedDefinition, number>();
  const writeBundle = commit ? { ...bundle, backend: stagingBackend(backendFor(bundle), staged) } : bundle;
  const targets = [...plan.definitions, ...(plan.reference_assets?.rows ?? []).map(row => ({ ...row, asset_kind: "reference" as const }))];
  const pending = targets.filter((definition) => prepared.writes.has(definition.id)).map((definition) => definition.id);
  for (const definition of targets) {
    const asset = "asset_kind" in definition ? { asset_kind: definition.asset_kind } : {};
    const planned = prepared.writes.get(definition.id);
    if (planned === undefined) {
      completed.push({ id: definition.id, ...asset, changed: false, stamped: false, version: definition.expected_version! });
      continue;
    }
    const now = new Date().toISOString();
    const desired = recipeDocumentForApply(planned, plan.okf_version, now);
    const sourceProducer = "asset_kind" in definition ? plainRecord(desired.frontmatter.generated)?.by : undefined;
    const before = staged.length;
    try {
      const result = await mutateDocument({
        bundle: writeBundle,
        id: definition.id,
        mode: "replace-document",
        onAbsent: "fail",
        expectedVersion: definition.expected_version!,
        maxAttempts: 1,
        registry: RECIPE_EVOLUTION_WRITE_REGISTRY,
        strict: false,
        // Recipe definitions remain source-comparable; like initial recipe installation, evolution
        // explicitly opts out of seeding provenance when the installed definition has none.
        seedGenerationClock: false,
        // Evolution preserves source-comparable attribution; the backend still records its writer.
        persistActor: "asset_kind" in definition,
        // Reference replacement retains its existing content producer; actor is advisory.
        ...(typeof sourceProducer === "string" ? { producer: sourceProducer } : {}),
        actor,
        now: () => now,
        buildCandidate: (_existing, context) => {
          if (context.okfVersion !== plan.okf_version) {
            throw new RecipeEditionChanged(plan.okf_version, context.okfVersion, "evolution");
          }
          return { frontmatter: { ...desired.frontmatter }, body: desired.body };
        },
      });
      const row = {
        id: definition.id,
        ...asset,
        changed: definition.action === "update" && result.changed,
        stamped: true,
        version: result.version,
      };
      completed.push(row);
      if (!commit) pending.shift();
      // Staged: written when the set commits. Otherwise the target needed no write after all.
      else if (staged.length > before) stagedRows.set(row, before);
      else pending.splice(pending.indexOf(definition.id), 1);
    } catch (error) {
      const failed = interruption(error, definition.id, unwrittenOf(completed, stagedRows), pending);
      // Nothing is saved before the set commits, so a failure no reason above names is the
      // caller's to classify as it is, like a failure of the first plan.
      if (commit && failed.reason === "other" && !(error instanceof InvalidInputError)) throw error;
      throw failed;
    }
  }

  let readBundle = bundle;
  if (commit && staged.length > 0) {
    const unwritten = unwrittenOf(completed, stagedRows);
    let committed: Awaited<ReturnType<DocumentSetCommit>>;
    try {
      committed = await commit(staged.map(write => structuredClone(write)));
    } catch (error) {
      // Only a lost race is known to have saved nothing; any other failure, typed or not, may
      // have saved the set.
      if (error instanceof VersionConflict) throw interruption(error, error.id, unwritten, pending);
      const message = `the set commit failed: ${error instanceof Error ? error.message : String(error)}`;
      throw new RecipeEvolutionInterrupted("other", message, unwritten, pending, error);
    }
    if (committed.versions.length !== staged.length) {
      throw new RecipeEvolutionInterrupted(
        "other",
        `the set commit answered ${committed.versions.length} version(s) for ${staged.length} write(s)`,
        unwritten,
        pending,
        undefined,
      );
    }
    for (const [row, index] of stagedRows) row.version = committed.versions[index]!;
    pending.length = 0;
    readBundle = { ...bundle, backend: committed.after };
  }

  const updated = completed.filter((definition) => definition.changed).length;
  const stamped = completed.filter((definition) => definition.stamped && !definition.changed).length;
  const written = updated + stamped;
  let postcondition: PreparedRecipeEvolution;
  try {
    postcondition = await prepareRecipeEvolution(readBundle, recipe);
  } catch (error) {
    throw new RecipeEvolutionPostcondition(
      "unverifiable",
      `recipe evolution wrote ${written} ${plan.reference_assets ? "target(s)" : "definition(s)"}, but its postcondition could not be verified: ${error instanceof Error ? error.message : String(error)}`,
      completed,
      { cause: error },
    );
  }
  if (!postcondition.plan.ready || postcondition.plan.changed || postcondition.plan.writes > 0) {
    throw new RecipeEvolutionPostcondition(
      "changed",
      `recipe evolution wrote ${written} ${plan.reference_assets ? "target(s)" : "definition(s)"}, but the bundle changed (${plan.reference_assets ? "a target" : "a definition"} or its stamp) before the postcondition check; a fresh recipe evolve plan shows the current state`,
      completed,
      { blockers: postcondition.plan.blockers, postcondition_plan: postcondition.plan.plan_token },
    );
  }
  return {
    recipe: updated > 0 ? "evolved" : stamped > 0 ? "stamped" : "already current",
    id: plan.id,
    version: plan.version,
    source: plan.source,
    changed: written > 0,
    plan_token: plan.plan_token,
    definitions: completed.filter(row => row.asset_kind !== "reference"),
    ...(postcondition.plan.orphaned_definitions ? { orphaned_definitions: postcondition.plan.orphaned_definitions } : {}),
    ...(plan.reference_assets ? { reference_assets: {
      rows: completed.filter(row => row.asset_kind === "reference"),
      counts: {
        updated: completed.filter(row => row.asset_kind === "reference" && row.changed).length,
        stamped: completed.filter(row => row.asset_kind === "reference" && row.stamped && !row.changed).length,
        unchanged: completed.filter(row => row.asset_kind === "reference" && !row.stamped).length,
      },
    } } : {}),
    counts: {
      updated: completed.filter(row => row.asset_kind !== "reference" && row.changed).length,
      stamped: completed.filter(row => row.asset_kind !== "reference" && row.stamped && !row.changed).length,
      unchanged: completed.filter(row => row.asset_kind !== "reference" && !row.stamped).length,
    },
  };
}
