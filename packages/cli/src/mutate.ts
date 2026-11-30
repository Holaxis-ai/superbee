/**
 * CLI adapter for core's document mutation service.
 *
 * Core owns the read/decide/CAS/retry policy and typed domain failures. This
 * module owns CLI presentation — verb-specific error wording, remote error hints,
 * help text, and the best-effort board attribution hook. Core enforces body-replace
 * guards on every fresh candidate. The
 * mutation-seam boundary test pins that every other CLI writer reaches core's
 * `mutateDocument` only through this module or as a recorded, body-preserving
 * exemption.
 */
import {
  BodyReplaceError,
  deleteDoc,
  DocumentNotFoundError,
  KindConformanceError,
  KindFieldMutationConflict,
  mutateDocument,
  projectKindValidationWarnings,
  readDoc,
  VersionConflict,
  type Bundle,
  type ConceptId,
  type DocumentMutationCandidate,
  type DocumentMutationContext,
  type DocumentMutationMode,
  type MutateDocumentOptions,
  type FieldActionScope,
  type Frontmatter,
  type KindRegistry,
  type KindValueGuidance,
  type OkfDocument,
  type ValidationWarning,
  type Version,
} from "@superbee/core";
import { CliError, classifyBundleError } from "./errors.js";
import { kindConformanceCliError } from "./kind-write.js";
import { bodyReplaceCliError, type BodyReplacePosture } from "./body-replace-guards.js";

export type MutateMode = DocumentMutationMode;

/** The frontmatter and body a CLI verb wants persisted; the service supplies the id. */
export interface MutateCandidate extends DocumentMutationCandidate {
  frontmatter: Frontmatter;
}

/** Structured CLI errors for the conflict shapes a verb can hit. */
export interface MutateErrorHooks {
  notFound?: () => CliError;
  alreadyExists?: (err: VersionConflict) => CliError;
  staleHead?: (err: VersionConflict) => CliError;
}

export interface MutateDocOptions {
  bundle: Bundle;
  id: ConceptId;
  mode: MutateMode;
  registry: KindRegistry;
  strict: boolean;
  /** Fallback `help` for a kind rejection whose violations name no completable field (see `kindConformanceCliError`). */
  helpOnKindReject: string;
  /** Recovery actions available in the explicit standalone board scope. */
  scopedRecovery?: { updateHelp: string; readHelp: (id: ConceptId) => string };
  buildCandidate?: (
    existing: OkfDocument | undefined,
    context: DocumentMutationContext,
  ) => MutateCandidate | Promise<MutateCandidate>;
  input?: MutateDocumentOptions["input"];
  onAbsent?: "fail" | "create";
  maxAttempts?: number;
  compareTimestamp?: boolean;
  actor?: string;
  persistActor?: boolean;
  expectedVersion?: Version;
  /**
   * The verb's body-replace posture — its `--accept-truncated-body` / `--replace-links` opt-outs.
   * The truncated-preview and link-drop guards run on EVERY attempt's candidate whose body differs
   * from the version-matched stored body, whether or not this is set: a verb declares what it
   * accepts, it never decides whether to guard. Omit on a verb that never replaces a body; both
   * guards are no-ops on an unchanged body.
   */
  bodyReplace?: BodyReplacePosture;
  /**
   * Seed the v0.2 generation clock on a create lacking a usable time (default true). A caller
   * writing a DEFINITION - a kind convention adopted from a recipe source - passes false, because
   * `sameInstalledDoc` strips `generated.at` but not an engine-seeded `generated.by`, so a seeded
   * clock would make an untouched install report as drifted.
   */
  seedGenerationClock?: boolean;
  /** Best-effort CLI orchestration hook; it never changes mutation success. */
  onPersisted?: () => void | Promise<void>;
  errors: MutateErrorHooks;
}

export interface MutateResult {
  scope?: FieldActionScope;
  doc: OkfDocument;
  changed: boolean;
  version: Version;
  warnings: ValidationWarning[];
  guidance: KindValueGuidance[];
}

async function firePostPersist(hook: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!hook) return;
  try {
    await hook();
  } catch {
    // Best-effort by contract: orchestration cannot turn a successful write into a failure.
  }
}

/** Core admits the bundle edition and makes one delete attempt without reading a target candidate. */
export async function deleteMutatedDoc(opts: {
  bundle: Bundle;
  id: ConceptId;
  expectedVersion?: Version;
  staleHead: (error: VersionConflict) => CliError;
  onPersisted?: () => void | Promise<void>;
}): Promise<boolean> {
  try {
    const deleted = await deleteDoc(opts.bundle, opts.id,
      opts.expectedVersion === undefined ? undefined : { expectedVersion: opts.expectedVersion });
    if (deleted) await firePostPersist(opts.onPersisted);
    return deleted;
  } catch (error) {
    if (error instanceof VersionConflict) throw opts.staleHead(error);
    throw classifyBundleError(error);
  }
}

/**
 * Whether `id` can safely be assumed to already exist in `bundle`, for the purpose of deciding if a
 * kind refusal's `help` may be a completing `doc update <id>` command (see
 * `kindConformanceCliError`'s doc comment). `patch` mode requires an existing target
 * (`mutateDocument`'s own precondition), so it's always `true` with no I/O. `create-only` is an
 * expect-absent create, so it's always `false` with no I/O. `overwrite` can go either way — a real
 * best-effort read is the only honest answer there; any read failure (including a genuine absence)
 * is treated as "does not exist," the conservative choice that only ever suppresses a completing
 * command, never emits a broken one.
 */
async function docExistsForMode(bundle: Bundle, id: ConceptId, mode: MutateMode): Promise<boolean> {
  if (mode === "patch") return true;
  if (mode === "create-only") return false;
  try {
    await readDoc(bundle, id);
    return true;
  } catch {
    return false;
  }
}

async function translateMutationError(error: unknown, opts: MutateDocOptions): Promise<never> {
  if (error instanceof BodyReplaceError) throw bodyReplaceCliError(error, opts.scopedRecovery);
  if (error instanceof KindFieldMutationConflict) throw new CliError("STALE_HEAD", error.message, { help: opts.scopedRecovery?.updateHelp ?? opts.helpOnKindReject });
  if (error instanceof KindConformanceError) {
    const docExists = await docExistsForMode(opts.bundle, opts.id, opts.mode);
    throw kindConformanceCliError(error, opts.registry, opts.helpOnKindReject, docExists, opts.scopedRecovery?.updateHelp);
  }
  if (error instanceof DocumentNotFoundError) {
    throw opts.errors.notFound?.() ?? new CliError("NOT_FOUND", error.message);
  }
  if (error instanceof VersionConflict) {
    if (opts.mode === "create-only") {
      throw opts.errors.alreadyExists?.(error) ?? new CliError("ALREADY_EXISTS", `'${opts.id}' already exists`);
    }
    throw opts.errors.staleHead?.(error) ?? new CliError("STALE_HEAD", error.message);
  }
  throw classifyBundleError(error);
}

export async function mutateDoc(opts: MutateDocOptions): Promise<MutateResult> {
  try {
    let okfVersion: DocumentMutationContext["okfVersion"] | undefined;
    const result = await mutateDocument({
      ...(opts.seedGenerationClock === undefined ? {} : { seedGenerationClock: opts.seedGenerationClock }),
      bundle: opts.bundle,
      id: opts.id,
      mode: opts.mode,
      registry: opts.registry,
      strict: opts.strict,
      buildCandidate: opts.buildCandidate,
      input: opts.input,
      assertCandidate: (existing, candidate, context) => {
        okfVersion = context.okfVersion;

      },
      bodyReplace: opts.bodyReplace,
      onAbsent: opts.onAbsent,
      maxAttempts: opts.maxAttempts,
      compareTimestamp: opts.compareTimestamp,
      actor: opts.actor,
      persistActor: opts.persistActor,
      expectedVersion: opts.expectedVersion,
    });

    if (result.changed) await firePostPersist(opts.onPersisted);

    const kind = opts.registry.kinds.get(String(result.doc.frontmatter.type));
    return kind && result.warnings.length > 0
      ? { ...result, warnings: projectKindValidationWarnings(okfVersion, kind, result.warnings) }
      : result;
  } catch (error) {
    return await translateMutationError(error, opts);
  }
}
