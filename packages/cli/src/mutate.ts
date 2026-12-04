/**
 * CLI adapter for core's document mutation service.
 *
 * Core owns the read/decide/CAS/retry policy and typed domain failures. This
 * module owns CLI presentation — verb-specific error wording, remote error hints,
 * help text, and the best-effort board attribution hook. Core enforces body-replace
 * guards on every fresh candidate. `doc field` and `doc update` run `documents.update.v1`
 * (`runUpdate`), `doc verify` runs `documents.verify.v1` (`runVerify`) and a delete runs
 * `documents.delete.v1` (`runDelete`): the operations hosted and the local app run too. A
 * command's run step calls `runMutation`, `runUpdate`, `runVerify` or `runDelete`, which
 * word nothing; its print step words their failures with `mutationCliError` or `deleteCliError`.
 * `mutateDoc` and `deleteMutatedDoc` do both at once. `runMutation` (and so `mutateDoc`) calls
 * Core's `mutateDocument` directly; the write-path boundary test keeps that to the commands it
 * names, and every other CLI write runs an operation.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  assertSafeConceptId,
  BodyReplaceError,
  DocumentNotFoundError,
  FilesystemBackend,
  FilesystemIdentityAliasError,
  InvalidInputError,
  isReservedFile,
  pathFromConceptId,
  readBundleOkfVersion,
  type StorageBackend,
  KindConformanceError,
  KindFieldMutationConflict,
  MalformedDocumentError,
  mutateDocument,
  projectKindValidationWarnings,
  readDoc,
  VersionConflict,
  versionOfBytes,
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
import { backendFor, readDocVersioned } from "@superbee/core/bundle-ops";
import { prepareDocumentAssignments, prepareDocumentFieldAction, type FieldAction } from "@superbee/core/document-field-actions";
import { assertTypedListPatch } from "@superbee/core/document-mutation";
import { assertOkfMutationVersion, type OkfAuthoringVersion } from "@superbee/core/okf-authoring";
import { readRawFilesystemDocument } from "@superbee/core/publication-filesystem";
import {
  documentsCreate,
  documentsDelete,
  documentsReplace,
  documentsUpdate,
  documentsVerify,
  OperationRefusal,
  runParsed,
  type LinkRemovalPorts,
  type SavedWrite,
} from "@superbee/operations";
import { CliError, classifyBundleError } from "./errors.js";
import { cliOperationContext, guardedForWrites, localBundlePorts, operationFailure, runWhole, type RefusalWords } from "./local-operations.js";
import { kindConformanceCliError } from "./kind-write.js";
import { bodyReplaceCliError, type BodyReplacePosture } from "./body-replace-guards.js";
import type { z } from "zod";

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
   * The verb's body-replace posture — its `--replace-links` opt-out (and `promote`'s own flags).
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

/** Run a verb's best-effort post-persist hook; its failure never fails the write. */
export async function firePostPersist(hook: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!hook) return;
  try {
    await hook();
  } catch {
    // Best-effort by contract: orchestration cannot turn a successful write into a failure.
  }
}

/** A delete without a caller's version reads it, then removes at it; this many attempts at most. */
const DELETE_ATTEMPTS = 5;

/** The stored version of `id`, from its bytes when the store is a plain folder (so a file whose
 * frontmatter does not parse has one too), or `undefined` when it is absent. A wrapped folder (a
 * hosted checkout's guard) whose file does not parse gets its version from the bytes on disk; the
 * store's own compare-and-swap still judges that version under its lock. */
async function storedVersion(store: StorageBackend, root: string, id: ConceptId): Promise<Version | undefined> {
  try {
    if (store instanceof FilesystemBackend) {
      try {
        return (await readRawFilesystemDocument(store, id)).version;
      } catch (error) {
        // A wrapped folder (a hosted checkout's guard) is not readable raw; read it as any store.
        if (!(error instanceof InvalidInputError) || error instanceof FilesystemIdentityAliasError) throw error;
      }
    }
    return (await store.read(id)).version;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined;
    if (error instanceof MalformedDocumentError) {
      const bytes = await readFile(path.join(root, pathFromConceptId(id)), "utf8").catch(() => undefined);
      if (bytes !== undefined) return versionOfBytes(bytes);
    }
    throw error;
  }
}

/**
 * Removes `id` with `documents.delete.v1` and says whether a document was removed. Core's own checks
 * run first, as Core's delete runs them: a safe id, never a bundle's own file, and an edition Core
 * can author, judged with the CALLER's version (OKF 0.3 deletes only at a version the caller read).
 * Without one, the current version is read and the delete retried on a concurrent change, so an
 * unconditional delete removes whatever is there, as before; if it keeps changing past the attempts,
 * a STALE_HEAD error says nothing was deleted. An absent document is not removed (`false`).
 * Otherwise words nothing: the failure behind a refusal (Core's error, or the checkout guard's)
 * reaches the caller as thrown.
 */
export async function runDelete(opts: { bundle: Bundle; id: ConceptId; expectedVersion?: Version }): Promise<boolean> {
  const { bundle, id, expectedVersion } = opts;
  assertSafeConceptId(id);
  const rel = pathFromConceptId(id);
  if (isReservedFile(rel)) throw new InvalidInputError(`'${id}' is a reserved file (${rel}); reserved files cannot be deleted.`);
  assertOkfMutationVersion((await readBundleOkfVersion(bundle)) ?? "0.1", "delete", expectedVersion);

  const ports = localBundlePorts(guardedForWrites(bundle));
  for (let attempt = 1; ; attempt += 1) {
    const version = expectedVersion ?? (await storedVersion(backendFor(bundle), bundle.root, id));
    if (version === undefined) return false;
    try {
      // The inner step, not the whole operation: a delete is how a document the contract's input
      // bounds refuse (an id over 512 bytes) is removed, so it stays as lenient as the reads.
      // A document already gone answers ok with `changed: false`: nothing was removed.
      const { changed } = await runParsed(documentsDelete, ports, { documentId: id, expectedVersion: version }, cliOperationContext());
      return changed;
    } catch (error) {
      if (error instanceof OperationRefusal) {
        if (error.code === "version_conflict" && expectedVersion === undefined) {
          if (attempt < DELETE_ATTEMPTS) continue;
          throw new CliError(
            "STALE_HEAD",
            `'${id}' kept changing while it was being deleted (${DELETE_ATTEMPTS} attempts); nothing was deleted. Retry the delete.`,
            { details: { attempts: DELETE_ATTEMPTS } },
          );
        }
      }
      throw operationFailure(error);
    }
  }
}

/** The CLI error for a failed delete: a version conflict in the verb's words, anything else classified. */
export function deleteCliError(error: unknown, staleHead: (error: VersionConflict) => CliError): CliError {
  if (error instanceof VersionConflict) return staleHead(error);
  return classifyBundleError(error);
}

/** {@link runDelete} worded for the CLI, firing the verb's post-persist hook after a deletion. */
export async function deleteMutatedDoc(opts: {
  bundle: Bundle;
  id: ConceptId;
  expectedVersion?: Version;
  staleHead: (error: VersionConflict) => CliError;
  onPersisted?: () => void | Promise<void>;
}): Promise<boolean> {
  let deleted: boolean;
  try {
    deleted = await runDelete(opts);
  } catch (error) {
    throw deleteCliError(error, opts.staleHead);
  }
  if (deleted) await firePostPersist(opts.onPersisted);
  return deleted;
}

/** What a document write run through an operation saved: Core's result with its Kind warnings
 * projected for the bundle's edition, and the stored document it replaced (none for a create). */
export interface OperationWritten {
  result: MutateResult;
  prior?: OkfDocument;
}

/** The ports a CLI write hands an operation: `bundle`'s store with the checkout guard's refusals
 * said as the operation's own, the Kind registry the command loaded, its actor, whether the person
 * approved dropping links (`--replace-links`), and `convention_schema`, which every folder door
 * runs; and what the write saved, once it has. */
function writePorts(bundle: Bundle, registry: KindRegistry, actor: string | undefined, links: LinkRemovalPorts) {
  let saved: SavedWrite | undefined;
  const ports = {
    store: backendFor(guardedForWrites(bundle)),
    kinds: registry,
    ...(actor === undefined ? {} : { actor }),
    ...(links.links === "replace" ? { links: "replace" as const } : {}),
    rules: ["convention_schema"] as const,
    onSaved: (write: SavedWrite) => void (saved = write),
  };
  const written = (): OperationWritten => {
    if (saved === undefined) throw new Error("The write answered without reporting what it saved.");
    const { doc, changed, version, warnings, guidance, scope, prior, edition } = saved;
    const kind = registry.kinds.get(String(doc.frontmatter.type));
    const projected = kind && warnings.length > 0 ? projectKindValidationWarnings(edition, kind, warnings) : warnings;
    return { result: { doc, changed, version, warnings: projected, guidance, ...(scope ? { scope } : {}) }, ...(prior ? { prior } : {}) };
  };
  return { ports, written };
}

/** A write without the caller's version is decided over a version it read; this many attempts at
 * most when another writer changes the document in between (Core's mutation default). */
const WRITE_ATTEMPTS = 5;

/** Words a whole run's refusal as the failure behind it, keeping what the operation threw in `into`. */
const keepThrown = (into: { error?: unknown }): RefusalWords => (failure, { error }) => ((into.error = error), failure);

/** Whether `error`, what a write's operation threw, is a conflict a write decided over its own read
 * retries: never one at the caller's version, never past the attempts. */
const retriesConflict = (error: unknown, codes: readonly string[], callerVersion: Version | undefined, attempt: number) =>
  error instanceof OperationRefusal && codes.includes(error.code) && callerVersion === undefined && attempt < WRITE_ATTEMPTS;

/** The stored document and its version, read as Core's mutation reads it (a safe id, never a
 * bundle's own file); absent is Core's `DocumentNotFoundError`. */
export async function readStored(bundle: Bundle, id: ConceptId): Promise<{ doc: OkfDocument; version: Version }> {
  try {
    return await readDocVersioned(bundle, id);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") throw new DocumentNotFoundError(id);
    throw error;
  }
}

/** One change `documents.update.v1` makes: frontmatter fields and maybe a whole body, or one field action. */
export type UpdateChange = { setFields: Record<string, unknown>; body?: string } | { fieldAction: FieldAction };

export interface UpdateRun {
  bundle: Bundle;
  id: ConceptId;
  registry: KindRegistry;
  actor?: string;
  /** The caller's version. Absent: the write is decided over the version read, retried on a conflict. */
  expectedVersion?: Version;
  /** `replace` when the person approved dropping links (`--replace-links`). */
  links?: "replace";
  /** The change, decided over the stored document this attempt read, on the bundle's edition. */
  change: (existing: OkfDocument, edition: OkfAuthoringVersion) => UpdateChange | Promise<UpdateChange>;
}

/**
 * Changes part of a stored document with `documents.update.v1`. Core's own checks run first, in its
 * order and words, as its patch ran them: the edition gate with the caller's version, the read (a
 * safe id, never a bundle's own file, absent is not found), the caller's version, then the change
 * the command decides over that read, checked as Core builds it. The operation then saves at the
 * version read. Words nothing: the failure behind a refusal (Core's error, or the checkout guard's) reaches the
 * caller as thrown, as do the command's own refusals from `change`.
 */
export async function runUpdate(run: UpdateRun): Promise<OperationWritten> {
  const { bundle, id, registry, expectedVersion } = run;
  for (let attempt = 1; ; attempt += 1) {
    const edition = (await readBundleOkfVersion(bundle)) ?? "0.1";
    assertOkfMutationVersion(edition, "patch", expectedVersion);
    const { doc: existing, version } = await readStored(bundle, id);
    if (expectedVersion !== undefined && version !== expectedVersion) throw new VersionConflict(id, expectedVersion, version);
    const change = await run.change(structuredClone(existing), edition);
    if ("fieldAction" in change) prepareDocumentFieldAction(existing, change.fieldAction, { registry, okfVersion: edition });
    else {
      const kind = registry.kinds.get(String(existing.frontmatter.type));
      if (kind) for (const field of Object.keys(change.setFields)) assertTypedListPatch(kind, field);
      prepareDocumentAssignments(existing, change.setFields);
    }
    const { ports, written } = writePorts(bundle, registry, run.actor, run);
    const thrown: { error?: unknown } = {};
    try {
      const input = { documentId: id, expectedVersion: expectedVersion ?? version, ...change } as z.input<typeof documentsUpdate.input>;
      await runWhole(documentsUpdate, ports, input, keepThrown(thrown));
      return written();
    } catch (error) {
      if (retriesConflict(thrown.error, ["version_conflict"], expectedVersion, attempt)) continue;
      throw error;
    }
  }
}

export interface VerifyRun {
  bundle: Bundle;
  id: ConceptId;
  registry: KindRegistry;
  /** The verifier: the command's resolved actor. */
  actor: string;
  /** The caller's version. Absent: each attempt verifies the version it read, retried on a conflict. */
  expectedVersion?: Version;
  /** The instant recorded (`--at`); absent, the request's clock. */
  clock?: Date;
}

/**
 * Records `actor` as a verifier of a stored document with `documents.verify.v1`, the actor as the
 * door's identity, never as input. Core's mutation runs inside the operation: the edition gate,
 * the read, the caller's version (without one, the operation retries a concurrent change), the
 * append. Words nothing: the failure behind a
 * refusal (Core's error, or the checkout guard's) reaches the caller as thrown.
 */
export async function runVerify(run: VerifyRun): Promise<OperationWritten> {
  const { bundle, id, registry, actor, expectedVersion } = run;
  const { ports, written } = writePorts(bundle, registry, actor, {});
  const input = { documentId: id, ...(expectedVersion === undefined ? {} : { expectedVersion }) };
  const clock = run.clock;
  await runWhole(documentsVerify, { ...ports, ...(clock === undefined ? {} : { clock: () => clock }) }, input);
  return written();
}

/** What `doc write` saves: a document's whole authored frontmatter and body. */
export interface WholeDocument {
  frontmatter: Frontmatter;
  body: string;
}

export interface WholeWriteRun {
  bundle: Bundle;
  id: ConceptId;
  registry: KindRegistry;
  actor?: string;
  /** `create-only` never overwrites; `overwrite` creates the document or replaces it whole. */
  mode: "create-only" | "overwrite";
  /** `overwrite` only: the caller's version. The document must exist and still be at it: absent is
   * Core's `DocumentNotFoundError`, another version Core's `VersionConflict`, never retried. */
  expectedVersion?: Version;
  /** `replace` when the person approved dropping links (`--replace-links`). */
  links?: "replace";
  /** The document to save, decided over the stored one this attempt read (none for a create), on
   * the bundle's edition. What it throws reaches the caller as thrown. */
  document: (existing: OkfDocument | undefined, edition: OkfAuthoringVersion) => WholeDocument | Promise<WholeDocument>;
}

/**
 * Creates a document with `documents.create.v1`, or, in `overwrite` mode, replaces a stored one
 * whole with `documents.replace.v1` at the version it read, keeping its managed frontmatter as
 * stored. Core's own checks run first, in its order and words: the edition gate,
 * then (overwrite) the read, which judges the id as Core's read does. Another writer creating,
 * replacing or removing the document in between retries the read, up to Core's attempts; past
 * them, the last conflict is Core's `VersionConflict`. With the caller's `expectedVersion` it
 * replaces at that version only, once. Words nothing: the failure behind a refusal
 * (Core's error, or the checkout guard's) reaches the caller as thrown.
 */
export async function runWholeWrite(run: WholeWriteRun): Promise<OperationWritten> {
  const { bundle, id, registry, mode } = run;
  for (let attempt = 1; ; attempt += 1) {
    const edition = (await readBundleOkfVersion(bundle)) ?? "0.1";
    // A replace at the caller's version is Core's replace-document, which OKF 0.3 allows.
    if (run.expectedVersion !== undefined) assertOkfMutationVersion(edition, "replace-document", run.expectedVersion);
    else assertOkfMutationVersion(edition, mode);
    let stored: { doc: OkfDocument; version: Version } | undefined;
    if (mode === "overwrite") {
      try {
        stored = await readStored(bundle, id);
      } catch (error) {
        if (!(error instanceof DocumentNotFoundError) || run.expectedVersion !== undefined) throw error;
      }
    }
    const { frontmatter, body } = await run.document(stored === undefined ? undefined : structuredClone(stored.doc), edition);
    // Parsing the input drops a `__proto__` field, which the operation refuses: refuse it as it does.
    if (Object.hasOwn(frontmatter, "__proto__")) throw new CliError("USAGE", "A field name is empty, reserved or longer than 256 bytes.");
    const { ports, written } = writePorts(bundle, registry, run.actor, run);
    const thrown: { error?: unknown } = {};
    try {
      if (stored === undefined) {
        await runWhole(documentsCreate, ports, { documentId: id, expectAbsent: true, frontmatter, body }, keepThrown(thrown));
      } else {
        const input = { documentId: id, expectedVersion: run.expectedVersion ?? stored.version, frontmatter, body };
        await runWhole(documentsReplace, ports, input, keepThrown(thrown));
      }
      return written();
    } catch (error) {
      const raced = mode === "overwrite" && retriesConflict(thrown.error, ["document_exists", "document_not_found", "version_conflict"], run.expectedVersion, attempt);
      if (raced) continue;
      // Removed under the last attempt's replace: a change the write lost, as Core's overwrite says it.
      if (mode === "overwrite" && thrown.error instanceof OperationRefusal && thrown.error.code === "document_not_found")
        throw new VersionConflict(id, run.expectedVersion ?? stored?.version ?? null, null);
      throw error;
    }
  }
}

/**
 * Whether `id` can safely be assumed to already exist in `bundle`, and its stored type, for a kind
 * refusal's `help` (see `kindConformanceCliError`): a completing `doc update <id>` command needs an
 * existing target, and names `--type` when the write was changing the type. `create-only` is an
 * expect-absent create, so it is `false` with no I/O. `patch` requires an existing target, so it
 * stays `true` even when the best-effort read fails. `overwrite` can go either way: a read failure
 * (including a genuine absence) is "does not exist", which only ever suppresses a completing command.
 */
async function storedForMode(bundle: Bundle, id: ConceptId, mode: MutateMode): Promise<{ exists: boolean; type?: unknown }> {
  if (mode === "create-only") return { exists: false };
  try {
    return { exists: true, type: (await readDoc(bundle, id)).frontmatter.type ?? null };
  } catch {
    return { exists: mode === "patch" };
  }
}

/** The CLI wording a verb gives a failed mutation, and the run it words. */
export type MutationWording = Pick<MutateDocOptions, "bundle" | "id" | "mode" | "registry" | "helpOnKindReject" | "scopedRecovery" | "errors"> & {
  /** The command refuses every Kind finding: a Kind refusal says nothing was written and how to fix it. */
  strictWrite?: boolean;
};

/**
 * The CLI error for a mutation Core refused or failed: body-replace guards, Kind conformance,
 * absence and version conflicts in the verb's own words, anything else classified as a bundle
 * error. A command's print step calls this on what its run step threw.
 */
export async function mutationCliError(error: unknown, opts: MutationWording): Promise<CliError> {
  if (error instanceof BodyReplaceError) return bodyReplaceCliError(error, opts.scopedRecovery);
  if (error instanceof KindFieldMutationConflict) return new CliError("STALE_HEAD", error.message, { help: opts.scopedRecovery?.updateHelp ?? opts.helpOnKindReject });
  if (error instanceof KindConformanceError) {
    const stored = await storedForMode(opts.bundle, opts.id, opts.mode);
    return kindConformanceCliError(
      error, opts.registry, opts.helpOnKindReject, stored.exists, opts.scopedRecovery?.updateHelp, opts.strictWrite, stored.type,
    );
  }
  if (error instanceof DocumentNotFoundError) {
    return opts.errors.notFound?.() ?? new CliError("NOT_FOUND", error.message);
  }
  if (error instanceof VersionConflict) {
    if (opts.mode === "create-only") {
      return opts.errors.alreadyExists?.(error) ?? new CliError("ALREADY_EXISTS", `'${opts.id}' already exists`);
    }
    return opts.errors.staleHead?.(error) ?? new CliError("STALE_HEAD", error.message);
  }
  return classifyBundleError(error);
}

/** What a run step hands Core's document mutation: everything but the CLI's wording and hooks. */
export type MutationRun = Omit<MutateDocOptions, "helpOnKindReject" | "scopedRecovery" | "onPersisted" | "errors">;

/**
 * Core's document mutation with the result's Kind warnings projected for the bundle's edition. It
 * prints nothing and words nothing: Core's errors, and whatever `buildCandidate` or `input` throws,
 * reach the caller unchanged.
 */
export async function runMutation(opts: MutationRun): Promise<MutateResult> {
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

  const kind = opts.registry.kinds.get(String(result.doc.frontmatter.type));
  return kind && result.warnings.length > 0
    ? { ...result, warnings: projectKindValidationWarnings(okfVersion, kind, result.warnings) }
    : result;
}

/** {@link runMutation} worded for the CLI, firing the verb's post-persist hook after a change. */
export async function mutateDoc(opts: MutateDocOptions): Promise<MutateResult> {
  let result: MutateResult;
  try {
    result = await runMutation(opts);
  } catch (error) {
    throw await mutationCliError(error, opts);
  }
  if (result.changed) await firePostPersist(opts.onPersisted);
  return result;
}
