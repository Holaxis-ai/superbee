/**
 * `recipes.preview-install.v1` and `recipes.apply-install.v1`: adding a recipe to a bundle with
 * Core's installer, over a store and the recipe sources a door offers.
 *
 * The preview prepares the recipe's documents with Core at a retained time (`preparedAt`), reads
 * each target, and binds a plan token to what it read. The apply plans again at the same time,
 * refuses a plan that no longer matches, and runs Core's `installRecipe`, which creates each
 * document expected absent. A door that commits a set of writes at once passes `commitSet`: Core
 * then prepares every document first and the door saves them together, so the bundle never holds
 * half a recipe. A View's HTML file travels in the same set as the documents (`files`), so its
 * registry and its file are saved together or not at all. This module says on the wire what an apply did and did not write, and keeps each
 * failure as the refusal's `cause` for a door that presents its own errors.
 *
 * What a door limits is a port, never wire input: whether it takes Connectors, the size
 * of a set it commits, how it reads what holds the targets (deleted documents included), its own
 * check of new Kind definitions, and whether it would admit the apply. Every door installs into
 * every edition Core writes, refuses a target the bundle holds as a different document
 * (`target_conflict`), and installs Kinds that link to a Kind the bundle lacks, as Core does (the
 * plan lists those as `missingKinds`). A door that shows more than the answer carries takes Core's
 * whole result through `onInstalled`.
 */
import { readBundleOkfVersion } from "@superbee/core/bundle-ops";
import { resolveContentType, stringifyDoc } from "@superbee/core/document-codec";
import { relationshipSource } from "@superbee/core/engine";
import { buildKindRegistry } from "@superbee/core/kinds";
import { SUPPORTED_OKF_AUTHORING_VERSIONS } from "@superbee/core/okf-authoring";
import { FoldedPaths } from "@superbee/core/path-fold";
import {
  ConnectorTargetUnsatisfied,
  RecipeAssetConflict,
  RecipeEditionChanged,
  RecipeInputError,
  inspectRecipeInstallTarget,
  installRecipe,
  installedConventionDocs,
  legacyEntryAlias,
  legacyRegistryAlias,
  prepareRecipeInstall,
  RecipeLifecycleError,
  type DocumentSetCommit,
  type DocumentSetWrite,
  type RecipeInstallResult,
} from "@superbee/core/recipe-lifecycle";
import type { LoadedRecipe } from "@superbee/core/recipes";
import { InvalidInputError, VersionConflict, type OkfDocument, type StorageBackend } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import type { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { documentIdSchema } from "./document-schemas.js";
import { OperationRefusal, defineOperation, type OperationContext } from "./operation.js";
import { beforeWriting, causeOf, guarded, guardedCommit, recipeFor, type RecipePorts } from "./recipe-ports.js";
import {
  RECIPE_INSTALL_CONFIRMATION_MS,
  recipesApplyInstallContract,
  recipesPreviewInstallContract,
} from "./recipes-install-contract.js";
import { OperationStopped, checkActive, engineRefusal } from "./run.js";

/** What already holds an install's targets, as a door reads it. */
export interface InstallTargets {
  /** Every document id the bundle holds (at least every one that could meet a target's path). */
  readonly documents: readonly string[];
  /** Every other stored path: blobs, and reserved files where the door counts them. */
  readonly files: readonly string[];
  /** Target ids a deleted document held, where the door keeps that. */
  readonly deleted: readonly string[];
}

/** The largest set a door commits; a bigger plan is blocked as `result_too_large`. */
export interface InstallSetLimits {
  readonly documents: number;
  /** Each document's bytes, frontmatter and body serialized. */
  readonly documentBytes: number;
  readonly totalBytes: number;
}

/** A View's HTML file an install creates: its path (the View's `entry`) and its bytes. */
export interface ViewFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A door's set commit for an install: Core's `DocumentSetCommit`, with the View files the set
 * also creates. */
export type InstallSetCommit = (
  writes: readonly DocumentSetWrite[],
  files: readonly ViewFile[],
) => ReturnType<DocumentSetCommit>;

export interface RecipeInstallPorts extends RecipePorts {
  /** False where the door does not install Connectors (`unsupported_connectors`). Absent: true. */
  readonly connectors?: boolean;
  /** The largest set the door commits. Absent: no bound beyond the request's own. */
  readonly setLimits?: InstallSetLimits;
  /** Reads what holds the targets, by their ids. Absent: the store's document ids and blob keys,
   * with no deleted documents. */
  readonly readTargets?: (ids: readonly string[]) => Promise<InstallTargets>;
  /**
   * The door's own check of the Kind definitions the install would create, against the bundle as
   * it is: an `OperationRefusal` (`definition_incompatible`, say) refuses the plan. Whatever it
   * answers (canonical JSON) is bound into the plan token, and the apply asks again, so an apply
   * after what it read moved answers `version_conflict`. This is where a door binds the token to
   * what it admitted: answering its caller and bundle beside its check makes a token from another
   * caller or bundle answer `version_conflict`, and a value derived from the door's own secret
   * makes the token one only the door can produce.
   */
  readonly checkDefinitions?: (conventions: readonly OkfDocument[]) => Promise<unknown>;
  /**
   * Saves the documents the install creates at once, or nothing, each expected absent
   * (`expectedVersion: null`). It answers each new version, in order. A `VersionConflict` says a
   * target is no longer absent; an `OperationRefusal` passes to the caller as it is, `not_applied`
   * unless it names its own `writeState`; any other failure, whatever its type, is an unknown
   * outcome. The writes name no writer. `files` are the View files the install creates, each
   * expected absent (a file there is a `VersionConflict`), saved in the same set; the content type
   * is the one Core resolves from the path (`text/html; charset=utf-8`). Absent: each document and
   * file is written through `store` in turn. Only the apply calls it.
   */
  readonly commitSet?: InstallSetCommit;
  /**
   * Receives Core's whole install result (`RecipeInstallResult`), for a door that shows more than
   * the answer carries. The apply hands it what Core installed, after the install. The preview
   * hands it, for a plan with nothing to create (`already_installed`), what Core's installer
   * answers over the bundle as it is, run without writing: Core's refusal of the recipe against
   * this bundle then answers `recipe_invalid` with Core's error as its `cause`, and when the bundle
   * changed so that Core would write, the preview answers its plan without calling it. It never
   * changes an answer otherwise: what it throws is ignored. Absent: Core's result stays inside.
   */
  readonly onInstalled?: (result: RecipeInstallResult) => void | Promise<void>;
}

export interface RecipeInstallPreviewPorts extends RecipeInstallPorts {
  /** Whether this door would admit this caller's apply; the preview says so as `applyAllowed`.
   * Absent: true. Never consulted for a plan that is not ready. */
  readonly mayApply?: () => Promise<boolean>;
}

export interface RecipeInstallApplyPorts extends RecipeInstallPorts {
  /** Who the writes are attributed to, as the door admitted the caller; Core records it on each
   * document. Absent: nothing is recorded in the documents, and the door attributes the writes. */
  readonly actor?: string;
}

type PreviewData = z.output<typeof recipesPreviewInstallContract.data>;
type Target = PreviewData["targets"][number];
type Blocker = PreviewData["blockers"][number];

/** The editions Core's installer writes. */
const CORE_EDITIONS: readonly string[] = SUPPORTED_OKF_AUTHORING_VERSIONS;
const PREFIX: Partial<Record<Target["type"], string>> = {
  Convention: "conventions/",
  Connector: "connectors/",
  Reference: "references/",
};

interface Candidate {
  readonly type: Target["type"];
  readonly doc: OkfDocument;
  /** A View's entry: its path and bytes. */
  readonly entry?: { readonly path: string; readonly html: string };
}

interface InstallPlan {
  readonly data: Omit<PreviewData, "applyAllowed">;
  /** The documents the apply creates, in plan order. */
  readonly creates: readonly string[];
}

const encoder = new TextEncoder();
/** A document's identity in the token: its serialized bytes, which hold any YAML value. */
const docHash = (doc: OkfDocument) => versionOfBytes(stringifyDoc(doc.frontmatter, doc.body ?? ""));
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);

function exceedsRelationshipBounds(doc: OkfDocument, edition: string): boolean {
  if (edition !== "0.3") return false;
  try {
    relationshipSource(doc, edition);
    return false;
  } catch (error) {
    if (error instanceof InvalidInputError) return true;
    throw error;
  }
}

/**
 * Plans the install of `recipe` as the bundle reads now, with the documents prepared at
 * `preparedAt`. Core prepares them; this reads what holds each target and binds the token.
 */
async function planInstall(
  ports: RecipeInstallPorts,
  reference: string,
  recipe: LoadedRecipe,
  preparedAt: string,
  context: OperationContext,
): Promise<InstallPlan> {
  const store = guarded(ports.store, context);
  const bundle = { root: "/bound-bundle", backend: store };
  const base = { recipe: reference, title: recipe.title, version: recipe.version, preparedAt };
  const blocked = (blockers: Blocker[], targets: Target[] = []): InstallPlan => ({
    data: { ...base, status: "blocked", targets, blockers },
    creates: [],
  });

  const edition = (await readBundleOkfVersion(bundle)) ?? "0.1";
  if (!CORE_EDITIONS.includes(edition)) return blocked(["unsupported_edition"]);
  let prepared: ReturnType<typeof prepareRecipeInstall>;
  try {
    prepared = prepareRecipeInstall(recipe, { okfVersion: edition as "0.1" | "0.2" | "0.3", now: preparedAt });
  } catch (error) {
    if (!(error instanceof RecipeInputError)) throw error;
    return blocked(["invalid_artifact"]);
  }
  const candidates: Candidate[] = [
    ...prepared.docs.map((doc) => ({ type: "Convention" as const, doc })),
    ...prepared.connectors.map(({ doc }) => ({ type: "Connector" as const, doc })),
    ...prepared.pages.map((page) => ({ type: "View" as const, doc: page.registry, entry: { path: page.entry, html: page.html } })),
    ...prepared.references.map(({ doc }) => ({ type: "Reference" as const, doc })),
  ];

  const blockers: Blocker[] = [];
  if (prepared.connectors.length > 0 && ports.connectors === false) blockers.push("unsupported_connectors");
  if (candidates.some(({ doc }) => exceedsRelationshipBounds(doc, edition))) blockers.push("result_too_large");
  const limits = ports.setLimits;
  if (limits) {
    const sizes = candidates.map(({ doc }) => encoder.encode(stringifyDoc(doc.frontmatter, doc.body ?? "")).byteLength);
    if (
      candidates.length < 1 ||
      candidates.length > limits.documents ||
      sizes.some((size) => size > limits.documentBytes) ||
      sizes.reduce((sum, size) => sum + size, 0) > limits.totalBytes
    )
      if (!blockers.includes("result_too_large")) blockers.push("result_too_large");
  }
  if (
    candidates.some(
      ({ type, doc }) =>
        (type !== "View" && doc.frontmatter.type !== type) ||
        !doc.id.startsWith(PREFIX[type] ?? "") ||
        !documentIdSchema.safeParse(doc.id).success,
    )
  )
    blockers.push("invalid_artifact");
  if (blockers.length > 0) return blocked(blockers);

  // What holds each target: the recipe's own document already, something else, or nothing.
  const ids = candidates.map(({ doc }) => doc.id);
  const held = ports.readTargets
    ? await ports.readTargets(ids)
    : { documents: await store.list(), files: await store.listBlobs(), deleted: [] };
  checkActive(context);
  const present = new Set(held.documents);
  const files = new Set(held.files);
  const deleted = new Set(held.deleted);
  // Two spellings of one path under the case and Unicode fold the export applies collide.
  const paths = new FoldedPaths<string>();
  for (const id of new Set([...held.documents, ...ids])) paths.add(`${id}.md`, `${id}.md`);
  for (const file of held.files) paths.add(file, file);
  const collides = (path: string) => paths.meets(path).some((other) => other !== path);
  /** A View whose complete legacy pair the bundle holds: Core's installer counts it as installed. */
  const legacyPair = (id: string, entry: string) => {
    const registry = legacyRegistryAlias(id);
    const page = legacyEntryAlias(entry);
    return registry !== null && page !== null && present.has(registry) && files.has(page);
  };

  /** Whether the bundle holds a View's entry as Core's installer would keep it: the recipe's bytes
   * and the content type Core resolves from the path. */
  const holdsEntry = async (entry: { readonly path: string; readonly html: string }) => {
    const blob = await store.readBlob(entry.path);
    return blob !== null && sameBytes(blob.bytes, encoder.encode(entry.html)) && blob.contentType === resolveContentType(entry.path);
  };
  const targets: Target[] = [];
  const creates: Candidate[] = [];
  const matching: { id: string; version: string }[] = [];
  for (const candidate of candidates) {
    const { type, doc, entry } = candidate;
    let action: Target["action"] = "create";
    if (present.has(doc.id)) {
      const stored = await store.read(doc.id);
      const state = inspectRecipeInstallTarget(stored.doc, doc, prepared);
      // The same document as the recipe's is installed, whatever stamp it carries: Core's installer
      // keeps it and reports a missing or another recipe's stamp. So is a Convention or Connector
      // this recipe wrote at an older version and nobody changed since: Core keeps it, and the
      // evolve plan upgrades it. Anything else that differs is a conflict.
      const ownOlder = (type === "Convention" || type === "Connector") && state.stamp === "stale" && state.stampIntegrity === "current";
      let installed = state.sameContent || ownOlder;
      if (state.sameContent && entry) installed = await holdsEntry(entry);
      action = installed ? "already_installed" : "conflict";
      if (installed) matching.push({ id: doc.id, version: stored.version });
    } else if (collides(`${doc.id}.md`) || files.has(`${doc.id}.md`)) action = "conflict";
    else if (deleted.has(doc.id)) action = "tombstoned";
    else if (entry && legacyPair(doc.id, entry.path)) action = "already_installed";
    else if (entry && collides(entry.path)) action = "conflict";
    // A View's entry already there with the recipe's bytes (an install that stopped part way) is
    // written again as it is: the View is created.
    else if (entry && files.has(entry.path) && !(await holdsEntry(entry))) action = "conflict";
    if (action === "create") creates.push(candidate);
    targets.push({ id: doc.id, type, title: String(doc.frontmatter.title ?? doc.id), action });
  }
  checkActive(context);
  if (targets.some(({ action }) => action === "conflict")) blockers.push("target_conflict");
  if (targets.some(({ action }) => action === "tombstoned")) blockers.push("target_deleted");
  if (blockers.length > 0) return blocked(blockers, targets);
  if (creates.length === 0) return { data: { ...base, status: "already_installed", targets, blockers }, creates: [] };

  // Every Kind the recipe declares must find the Kinds its links point to.
  const conventions = [...(await installedConventionDocs(bundle)).values()];
  const created = creates.filter(({ type }) => type === "Convention").map(({ doc }) => doc);
  const binding = ports.checkDefinitions ? await ports.checkDefinitions(created.map((doc) => structuredClone(doc))) : null;
  checkActive(context);
  const registry = buildKindRegistry([...conventions, ...created], [], { okfVersion: edition });
  const missing = new Set<string>();
  for (const kind of registry.kinds.values()) {
    if (!prepared.docs.some(({ id }) => id === kind.id)) continue;
    for (const dependency of Object.values(kind.links ?? {})) if (!registry.kinds.has(dependency)) missing.add(dependency);
  }

  const planToken = versionOfBytes(
    canonicalJson([
      recipesApplyInstallContract.id,
      edition,
      recipe.id,
      prepared.identity.source_digest,
      preparedAt,
      targets,
      creates.map(({ doc }) => [doc.id, docHash(doc)]),
      matching,
      conventions.map((doc) => [doc.id, docHash(doc)]).sort(),
      binding ?? null,
    ]),
  );
  const missingKinds = missing.size > 0 ? { missingKinds: [...missing].sort() } : {};
  return { data: { ...base, status: "ready", planToken, targets, blockers, ...missingKinds }, creates: creates.map(({ doc }) => doc.id) };
}

/** The store, holding each View file Core's installer creates for the door's set instead of
 * saving it. A file already at that path is a `VersionConflict`, as the store would answer, so Core
 * keeps one that holds the recipe's bytes and content type and refuses any other. */
function heldForSet(store: StorageBackend, files: ViewFile[]): StorageBackend {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "writeBlob") return typeof value === "function" ? value.bind(target) : value;
      return async (path: string, bytes: Uint8Array, _type?: string, options?: { expectedVersion?: string | null }) => {
        // Core's installer creates a View's file and never replaces one.
        if (options?.expectedVersion !== null) throw new TypeError("a recipe install only creates a View's file");
        const there = await target.readBlob(path);
        if (there !== null) throw new VersionConflict(path, null, there.version);
        files.push({ path, bytes: new Uint8Array(bytes) });
        return "";
      };
    },
  });
}

/** The store, recording each write it saves (a View's entry by its path) and whether one is under
 * way. A write the store refused (a version conflict or invalid input) saved nothing, so it is no
 * longer under way: Core catches a conflict and goes on. */
function recording(store: StorageBackend, written: { id: string; version: string }[], underWay: { writes: number }): StorageBackend {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "write" && property !== "writeBlob") return value.bind(target);
      return async (id: string, ...rest: unknown[]) => {
        underWay.writes += 1;
        let version: string;
        try {
          version = (await value.call(target, id, ...rest)) as string;
        } catch (error) {
          if (error instanceof VersionConflict || causeOf(error, InvalidInputError)) underWay.writes -= 1;
          throw error;
        }
        underWay.writes -= 1;
        written.push({ id, version });
        return version;
      };
    },
  });
}

const APPLY_REFUSALS: readonly string[] = recipesApplyInstallContract.refusals;
const RACE = "The bundle changed while the recipe was being installed. Preview the recipe again.";

/** The code for a failure that came before a write, or with no write under way. */
function knownCode(error: unknown, readLimitExceeded?: (error: unknown) => boolean): { code: string; message?: string } {
  const stopped = causeOf(error, OperationStopped);
  if (stopped) return { code: stopped.code };
  if (error instanceof RecipeEditionChanged || error instanceof RecipeAssetConflict) return { code: "version_conflict", message: RACE };
  if (error instanceof ConnectorTargetUnsatisfied || causeOf(error, InvalidInputError)) return { code: "write_rejected" };
  if (error instanceof RecipeInputError) return { code: "recipe_invalid", message: error.message };
  const engine = engineRefusal(error);
  if (engine && APPLY_REFUSALS.includes(engine)) return { code: engine };
  if (readLimitExceeded?.(error)) return { code: "result_too_large" };
  return { code: "internal_error" };
}

export const recipesPreviewInstall = defineOperation(
  recipesPreviewInstallContract,
  async (ports: RecipeInstallPreviewPorts, input, context) => {
    const recipe = await recipeFor(ports.recipeSources, input.recipe);
    checkActive(context);
    let plan: InstallPlan;
    try {
      plan = await planInstall(ports, input.recipe, recipe, context.now.toISOString(), context);
    } catch (error) {
      if (ports.readLimitExceeded?.(error)) throw new OperationRefusal("result_too_large", undefined, undefined, { cause: error });
      throw error;
    }
    if (plan.data.status === "already_installed" && ports.onInstalled) await reportInstalled(ports, recipe, plan.data.preparedAt, context);
    const applyAllowed = plan.data.status === "ready" && (ports.mayApply ? await ports.mayApply() : true);
    return { ...plan.data, applyAllowed };
  },
);

export const recipesApplyInstall = defineOperation(
  recipesApplyInstallContract,
  async (ports: RecipeInstallApplyPorts, input, context) => {
    const { store, recipeSources, actor, commitSet, readLimitExceeded } = ports;
    let plan: InstallPlan;
    let recipe: LoadedRecipe;
    try {
      recipe = await recipeFor(recipeSources, input.recipe);
      checkActive(context);
      const age = context.now.getTime() - Date.parse(input.preparedAt);
      if (!Number.isFinite(age) || age < 0 || age >= RECIPE_INSTALL_CONFIRMATION_MS)
        throw new OperationRefusal("preview_expired");
      plan = await planInstall(ports, input.recipe, recipe, input.preparedAt, context);
      if (plan.data.status !== "ready" || plan.data.planToken !== input.planToken) throw new OperationRefusal("version_conflict");
    } catch (error) {
      throw beforeWriting(error, APPLY_REFUSALS, readLimitExceeded);
    }

    // With a set commit: exactly the planned documents, once, with the View files they create.
    // Core stages the documents and the files are held; only the commit saves.
    let committed: { id: string; version: string }[] | undefined;
    let result: RecipeInstallResult;
    const guardedSet = commitSet && guardedCommit(commitSet, context);
    const commit: DocumentSetCommit | undefined =
      guardedSet &&
      (async (writes) => {
        const staged = writes.map((write) => write.doc.id);
        if (staged.length !== plan.creates.length || staged.some((id, index) => id !== plan.creates[index]))
          throw new OperationRefusal("version_conflict", RACE, { writeState: "not_applied" });
        const answer = await guardedSet(writes, files);
        committed = staged.map((id, index) => ({ id, version: answer.versions[index]! }));
        return answer;
      });
    // Without one: each document and View file written through the store in turn, recorded as it
    // saves.
    const files: ViewFile[] = [];
    const written: { id: string; version: string }[] = [];
    const underWay = { writes: 0 };
    const backend = commitSet ? heldForSet(guarded(store, context), files) : recording(guarded(store, context), written, underWay);
    const progress = () => {
      const done = new Set(written.map(({ id }) => id));
      return { completed: [...written], pending: plan.creates.filter((id) => !done.has(id)) };
    };
    try {
      result = await installRecipe({ root: "/bound-bundle", backend }, recipe, {
        now: input.preparedAt,
        ...(actor === undefined ? {} : { actor }),
        ...(commit === undefined ? {} : { commit }),
      });
    } catch (error) {
      throw applyRefusal(error, { committed: committed !== undefined, written, underWay: underWay.writes > 0, progress, readLimitExceeded });
    }

    const versions = new Map((committed ?? written).map(({ id, version }) => [id, version]));
    // Another writer created a planned document before this one did: Core counted it as there.
    if (plan.creates.some((id) => !versions.has(id))) {
      const state = committed ? { writeState: "unknown" } : { writeState: written.length > 0 ? "partial" : "not_applied", ...progress() };
      throw new OperationRefusal("version_conflict", RACE, state);
    }
    await handOver(ports, result);
    return {
      status: "committed" as const,
      requestId: context.requestId,
      documents: plan.creates.map((id) => ({ id, version: versions.get(id)! })),
    };
  },
);

/** Hands Core's result to the door's `onInstalled`, if any; what it throws changes nothing. */
async function handOver(ports: RecipeInstallPorts, result: RecipeInstallResult): Promise<void> {
  try {
    await ports.onInstalled?.(result);
  } catch {
    // The door's report failed, not the install.
  }
}

/** A write Core's installer tried while the preview ran it without writing: the bundle moved. */
class WouldWrite extends Error {}

/**
 * For a plan with nothing to create: Core's installer over the bundle as it is, without writing,
 * handed to the door. A create-only write finds its document there and is refused as the store
 * would refuse it, so Core counts it as installed; a write that would save means the bundle moved
 * since the plan, and nothing is handed over.
 */
async function reportInstalled(ports: RecipeInstallPorts, recipe: LoadedRecipe, preparedAt: string, context: OperationContext): Promise<void> {
  const store = guarded(ports.store, context);
  const backend: StorageBackend = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "write")
        return async (id: string, _doc: OkfDocument, options?: { expectedVersion?: string | null }) => {
          if (options?.expectedVersion === null && (await target.exists(id))) throw new VersionConflict(id, null, (await target.read(id)).version);
          throw new WouldWrite();
        };
      if (property === "writeBlob")
        return async (key: string, _bytes: Uint8Array, _type?: string, options?: { expectedVersion?: string | null }) => {
          const stored = options?.expectedVersion === null ? await target.readBlob(key) : null;
          if (stored !== null) throw new VersionConflict(key, null, stored.version);
          throw new WouldWrite();
        };
      if (typeof property === "string" && (property.startsWith("write") || property.startsWith("delete")))
        return async () => {
          throw new WouldWrite();
        };
      return value.bind(target);
    },
  });
  let result: RecipeInstallResult;
  try {
    result = await installRecipe({ root: "/bound-bundle", backend }, recipe, { now: preparedAt });
  } catch (error) {
    if (causeOf(error, WouldWrite)) return;
    if (error instanceof RecipeLifecycleError) throw new OperationRefusal("recipe_invalid", error.message, undefined, { cause: error });
    throw error;
  }
  await handOver(ports, result);
}

/**
 * The refusal for a failure of the install, saying what was written. With a set commit nothing is
 * saved until the commit, View files included: a failure before it wrote nothing, the commit's own
 * failure says what it knows, and a failure after it cannot say nothing was saved. Without one, the recorded writes say
 * what was saved: a failure with no write under way, or a refused write, left the rest unwritten;
 * any other failure of a write may have saved it.
 */
function applyRefusal(
  error: unknown,
  state: {
    committed: boolean;
    written: readonly unknown[];
    underWay: boolean;
    progress: () => { completed: { id: string; version: string }[]; pending: string[] };
    readLimitExceeded?: ((error: unknown) => boolean) | undefined;
  },
): OperationRefusal {
  if (state.committed) return new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown" }, { cause: error });
  const anyWritten = state.written.length > 0;
  if (!anyWritten && !state.underWay) {
    if (error instanceof VersionConflict) return new OperationRefusal("version_conflict", RACE, { writeState: "not_applied" }, { cause: error });
    // The door's refusal, or this module's, before anything was saved: as it is when it names a state.
    if (error instanceof OperationRefusal) return error.details?.writeState !== undefined ? error : beforeWriting(error, APPLY_REFUSALS);
    const { code, message } = knownCode(error, state.readLimitExceeded);
    return new OperationRefusal(code, message, { writeState: "not_applied" }, { cause: error });
  }
  const progress = state.progress();
  const known = { writeState: anyWritten ? "partial" : "not_applied", ...progress };
  // The door's refusal describes its one write; after earlier writes, their state and lists win.
  if (error instanceof OperationRefusal) {
    if (!anyWritten && error.details?.writeState !== undefined) return error;
    const details = anyWritten
      ? { ...error.details, ...known, ...(error.details?.writeState === "unknown" ? { writeState: "unknown" } : {}) }
      : { ...known, ...error.details };
    return new OperationRefusal(error.code, error.answerMessage, details, { cause: error.cause });
  }
  // A stopped request or a refused write left the write under way unsaved.
  if (!state.underWay || causeOf(error, OperationStopped) || causeOf(error, InvalidInputError)) {
    const { code, message } = knownCode(error, state.readLimitExceeded);
    return new OperationRefusal(code, message, known, { cause: error });
  }
  return new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown", ...progress }, { cause: error });
}
