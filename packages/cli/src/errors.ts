// Structured CLI errors with stable codes + a capped exit-code taxonomy.
//
// Per the agent-first design (§6/§7): an agent shelling out branches on the EXIT CODE first and the
// structured `code` enum second, so both must be deterministic. Every failable command throws a
// `CliError`; the bin wrapper (index.ts / cli.ts formatError) maps it to an exit code and a structured
// stdout envelope — never by prose-matching the message. Non-CliError throws are classified by
// `classifyBundleError` — THE one boundary from typed failures to public codes/exits — whether they
// reach a command catch-all or fall all the way to `toExit`.
//
// The 0/1/2/4/5/6 exit taxonomy is PRESERVED intact from an earlier, unpublished Holaxis CLI.
import { hostname } from "node:os";

import {
  FieldActionError,
  FilesystemMutationLockError,
  InvalidInputError,
  FrontmatterRefusedError,
  NonCanonicalDocumentIdError,
  FilesystemIdentityAliasError,
  MalformedDocumentError,
  OkfActorError,
  RemoteError,
  TransferConflictError,
  TransferInterrupted,
  TransferPlanChanged,
  TransferResumeConflict,
  VersionConflict,
  BundleEditionChanged,
} from "@superbee/core";
import { isBoardGitError, type BoardGitError } from "@superbee/board-git";
import {
  ConnectorTargetUnsatisfied,
  RecipeAssetConflict,
  RecipeEditionChanged,
  RecipeEvolutionBlocked,
  RecipeEvolutionInterrupted,
  RecipeEvolutionPlanChanged,
  RecipeEvolutionPostcondition,
  RecipeInputError,
  RecipeLifecycleError,
} from "@superbee/core/recipe-lifecycle";
import { commandLiteral, commandToken } from "./command-text.js";
import { actorRefusal } from "./actor-guidance.js";

/** Stable, documented error codes. Finer than the exit table; rides alongside it in the envelope. */
export type CliErrorCode =
  | "AUTH_REQUIRED"
  | "AUDIENCE_MISMATCH"
  | "NOT_FOUND"
  | "STALE_HEAD"
  | "ALREADY_EXISTS"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "INTEGRITY_MISMATCH"
  | "NOT_IMPLEMENTED"
  | "USAGE"
  | "TRANSIENT"
  | "RUNTIME"
  /**
   * The caller authenticated fine but a remote denied the operation (`403 FORBIDDEN`).
   * Exit 2 (USAGE) is the least-wrong bucket in the capped taxonomy — exit 4 (AUTH) would
   * mislead an agent into re-authenticating, which grants no additional role — but the
   * `code` is preserved distinctly (not collapsed into a generic `"USAGE"`) so an agent can
   * still branch on "wrong role" vs. "malformed request."
   */
  | "FORBIDDEN"
  /**
   * A remote's `409 LAST_ADMIN` — a well-formed membership mutation that would strip a bundle
   * of its last real admin. A genuine precondition conflict, same taxonomy bucket as
   * `STALE_HEAD`/`ALREADY_EXISTS`.
   */
  | "LAST_ADMIN"
  /**
   * The `git` binary itself is absent (the spawn
   * fails ENOENT). Exit 1 with a DISTINCT code — the FORBIDDEN/LAST_ADMIN distinct-code-shared-exit
   * pattern — so an agent can branch on "install git" vs. a transient runtime failure.
   */
  | "GIT_MISSING"
  /**
   * The board branch has no usable remote counterpart — no `origin` remote, or `origin`
   * exists but carries no `board` ref (`origin/board` unresolvable). Exit 1, distinct code.
   */
  | "NO_UPSTREAM"
  /**
   * Another git process holds the repository lock (`index.lock` exists —
   * a concurrent sync, or the user's own git mid-operation). Exit 1 with `details.retryable: true`
   * — a STRUCTURED RETRY envelope, never a raw git strand on stdout.
   */
  | "GIT_BUSY"
  /**
   * An unresolved same-doc divergence between the local board and `origin/board` (or a
   * worktree left with unmerged paths). The CAS-semantics bucket: same exit (5) as
   * `STALE_HEAD`/`ALREADY_EXISTS` — "the precondition moved under you" — with a distinct code.
   */
  | "CONFLICT"
  /**
   * A Git board's declared sync gate (`superbee.syncGate`) rejected the converged tree, so sync
   * pushed nothing; the work stays committed locally. Exit 5 like the other "hand it back to the
   * writer" outcomes (conflicts, held documents), with a distinct code.
   */
  | "GATE_FAILED"
  /**
   * Hosted sign-in cannot reach the OS credential store (tool missing, no Secret Service, keychain
   * locked or prompting). Exit 1 with a distinct code: the fix is the environment (or the explicit
   * SUPERBEE_CREDENTIAL_STORE=file opt-in), never re-authenticating, and never a silent plaintext
   * fallback.
   */
  | "CREDENTIAL_STORE_UNAVAILABLE"
  /**
   * `doc import --apply` against a plan that has conflicts (`details.conflicts`). Nothing was
   * written. Exit 5, the precondition bucket.
   */
  | "TRANSFER_CONFLICT"
  /** `doc import --apply` with a token the recomputed plan no longer matches. Nothing was written. Exit 5. */
  | "TRANSFER_PLAN_CHANGED"
  /**
   * A document create failed mid-import because another writer created that id. The Promotion
   * record stays `applying`; `details` names what was written and what was not. Exit 5.
   */
  | "TRANSFER_INTERRUPTED"
  /** `doc import --resume` met a changed source or a document it did not write. Exit 5. */
  | "TRANSFER_RESUME_CONFLICT"
  /**
   * `search` terms occur too often in the bundle to rank. Retry with fewer or more specific terms.
   * Exit 2: a different query fixes it, but it is not a malformed request.
   */
  | "SEARCH_TOO_BROAD"
  /**
   * `search` could not use its on-disk index here and the bundle is over the in-memory search
   * bounds (`details.limit`; `details.index` names why the index was not used). No query change
   * fixes it. Exit 1.
   */
  | "SEARCH_TOO_LARGE";

/** The capped exit-code taxonomy (§6). More codes become brittle; refine via `code` instead. */
export const EXIT = {
  /** success or definitive no-op/empty */
  OK: 0,
  /** recoverable runtime error (5xx / transient) */
  RUNTIME: 1,
  /** usage error: bad/missing flags, parse failure, not-implemented */
  USAGE: 2,
  /** auth required: no/expired creds, refresh failed, audience mismatch */
  AUTH: 4,
  /** CAS / precondition conflict: head moved, expected-* mismatch */
  CONFLICT: 5,
  /** not found: doc_key / doc_id / concept id absent */
  NOT_FOUND: 6,
} as const;

/** Single source of truth mapping each `code` to its exit code. */
const CODE_EXIT: Record<CliErrorCode, number> = {
  AUTH_REQUIRED: EXIT.AUTH,
  AUDIENCE_MISMATCH: EXIT.AUTH,
  NOT_FOUND: EXIT.NOT_FOUND,
  STALE_HEAD: EXIT.CONFLICT,
  ALREADY_EXISTS: EXIT.CONFLICT,
  UNSUPPORTED_MEDIA_TYPE: EXIT.USAGE,
  INTEGRITY_MISMATCH: EXIT.RUNTIME,
  NOT_IMPLEMENTED: EXIT.USAGE,
  USAGE: EXIT.USAGE,
  TRANSIENT: EXIT.RUNTIME,
  RUNTIME: EXIT.RUNTIME,
  FORBIDDEN: EXIT.USAGE,
  LAST_ADMIN: EXIT.CONFLICT,
  GIT_MISSING: EXIT.RUNTIME,
  NO_UPSTREAM: EXIT.RUNTIME,
  GIT_BUSY: EXIT.RUNTIME,
  CONFLICT: EXIT.CONFLICT,
  GATE_FAILED: EXIT.CONFLICT,
  CREDENTIAL_STORE_UNAVAILABLE: EXIT.RUNTIME,
  TRANSFER_CONFLICT: EXIT.CONFLICT,
  TRANSFER_PLAN_CHANGED: EXIT.CONFLICT,
  TRANSFER_INTERRUPTED: EXIT.CONFLICT,
  TRANSFER_RESUME_CONFLICT: EXIT.CONFLICT,
  SEARCH_TOO_BROAD: EXIT.USAGE,
  SEARCH_TOO_LARGE: EXIT.RUNTIME,
};

export interface CliErrorOptions {
  /** Machine-readable specifics (e.g. { current_head_seq: 9 }) the agent can act on. */
  details?: Record<string, unknown>;
  /** A parameterized fixing command — the SPECIFIC next step, never "see --help". */
  help?: string;
  /**
   * When true, the command already emitted this error's envelope to its own channel (e.g.
   * `doc read --out -` routes it to STDERR to keep the stdout byte stream pure). The bin wrapper
   * honors this and does NOT re-emit the envelope to stdout — it only sets the exit code.
   */
  handled?: boolean;
}

/**
 * A command-level failure carrying its own stable `code`, derived `exitCode`, and optional
 * machine `details` + a `help` fixing command. Throw this from any command instead of a bare
 * Error so the exit code and structured envelope are deterministic.
 */
export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: number;
  readonly details?: Record<string, unknown>;
  readonly help?: string;
  /** See CliErrorOptions.handled — the bin wrapper skips the stdout envelope when true. */
  readonly handled: boolean;

  constructor(code: CliErrorCode, message: string, opts: CliErrorOptions = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = CODE_EXIT[code];
    this.handled = opts.handled ?? false;
    if (opts.details !== undefined) this.details = opts.details;
    if (opts.help !== undefined) this.help = opts.help;
  }
}

/** The on-wire structured-error envelope an agent parses from stdout (§7). */
export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    help?: string;
  };
}

/** Project a CliError into its wire envelope (omitting absent optional fields). */
export function toEnvelope(err: CliError): ErrorEnvelope {
  const e: ErrorEnvelope["error"] = { code: err.code, message: err.message };
  if (err.details !== undefined) e.details = err.details;
  if (err.help !== undefined) e.help = err.help;
  return { error: e };
}

/**
 * THE CLI error boundary: classify ANY thrown value into a `CliError` on the capped taxonomy.
 * Every command catch-all delegates here; `toExit` (the bin wrapper) applies the SAME mapping to
 * anything left uncaught, so the two layers can never disagree. Command-level catches may still
 * translate an EXPECTED domain condition with better context (a typed pre-check — e.g. ENOENT ->
 * "no concept document at id 'X'"), but never classify an arbitrary plain error themselves.
 * `classifyGitError` (@superbee/board-git) is the git-porcelain DOMAIN classifier: it produces
 * typed `BoardGitError`s that this boundary maps through {@link cliErrorFromBoardGit} — the ONE
 * BoardGitError→CliError mapping (parity pinned by `test/board-git-errors.test.ts`'s table).
 * Contract (pinned by `test/error-boundary.test.ts`'s table):
 *
 *  - `CliError` -> unchanged (already classified).
 *  - `BoardGitError` (structural guard, never `instanceof` — the dual-load hazard) -> the
 *    same-named `CliErrorCode`, message/details/help preserved verbatim.
 *  - `RecipeLifecycleError` (`@superbee/core/recipe-lifecycle`) -> the code each recipe failure
 *    has always had, through {@link cliErrorFromRecipeLifecycle}, so `recipe add`, `recipe
 *    evolve`, `init`, `kind draft`, `recipes` and the uncaught path agree.
 *  - `FrontmatterRefusedError` (a write whose frontmatter the reader would refuse) -> USAGE (2),
 *    with `details.frontmatter.code`.
 *  - `InvalidInputError` (core's typed input-validation rejection: unsafe/reserved ids,
 *    empty type, bad option values) -> USAGE (2). This TYPE is the only path by which a
 *    non-`CliError` throw reaches USAGE — "fix your input" is a claim about the input, so it
 *    must be provably input-derived, never a fallback bucket.
 *  - `MalformedDocumentError` (corrupt STORED bytes; the invocation was valid) -> RUNTIME (1),
 *    with `details.frontmatter` carrying its stable `code` and the `document` when known.
 *  - `VersionConflict` that escaped a call site's own translation -> STALE_HEAD (5), with
 *    `{expected, actual}` details.
 *  - `RemoteError` -> by ITS server-derived `code`: AUTH_REQUIRED -> exit 4; RUNTIME and VERSION_MISSING (a 5xx, or an
 *    intermediary stripping the version header — retry/report, not a caller mistake) -> RUNTIME
 *    (1); FORBIDDEN -> FORBIDDEN (USAGE's exit 2, distinct code — re-authenticating grants no
 *    role); NOT_FOUND -> NOT_FOUND (6); LAST_ADMIN -> LAST_ADMIN (CONFLICT's exit 5). An
 *    UNRECOGNIZED code falls back by HTTP STATUS, never blindly to USAGE: `RATE_LIMITED`/429
 *    -> TRANSIENT (1) with `details.retryable: true` — attested
 *    client fault, but the fix is BACKING OFF, not editing input; any 5xx -> RUNTIME (1); a
 *    remaining 4xx (e.g. the wire's own USAGE, 400) -> USAGE (2) — a 400-class status IS the
 *    server attesting client fault, the one sanctioned non-typed USAGE source.
 *  - ANYTHING else — fs errnos (ENOSPC, EACCES, a raw ENOENT no call site translated),
 *    unexpected backend/engine failures, a non-Error throw — -> RUNTIME (1): a valid invocation
 *    hitting a broken environment is "retry/report a bug", never "fix your input". An
 *    ENOENT-shaped "missing document" is a DOMAIN condition: the call sites that know the id
 *    translate it (NOT_FOUND with the id, USAGE for a missing `promote` source file) before it
 *    ever reaches this fallback — context-free, ENOENT is just a failed syscall.
 */
/** The structured `details` for a frontmatter refusal: its stable code and, when known, the document. */
export function frontmatterDetails(err: MalformedDocumentError): Record<string, unknown> {
  return { frontmatter: { code: err.code, ...(err.context !== undefined ? { document: err.context } : {}) } };
}

export function classifyBundleError(err: unknown): CliError {
  if (err instanceof CliError) return err;
  if (isBoardGitError(err)) return cliErrorFromBoardGit(err);
  if (err instanceof RecipeLifecycleError) return cliErrorFromRecipeLifecycle(err);
  const transfer = cliErrorFromTransfer(err);
  if (transfer) return transfer;
  if (err instanceof OkfActorError) {
    // Self-correcting: the refusal names the conforming spelling and the once-only env fix, so an
    // agent on any machine repairs its own next command without a project instruction file.
    const edition = err.okfVersion === "0.2" || err.okfVersion === "0.3" ? err.okfVersion : undefined;
    const refusal = actorRefusal(err.actor, edition === undefined ? {} : { edition });
    return new CliError("USAGE", refusal.message, { help: refusal.help, details: { actor: err.actor } });
  }
  if (err instanceof FieldActionError) return new CliError("USAGE", err.message, { details: { ...err.details } });
  if (err instanceof NonCanonicalDocumentIdError) {
    return new CliError("USAGE", err.message, { details: { reason: err.reason, why: err.why, id: err.id,
      ...(err.suggestedId === undefined ? {} : { suggested_id: err.suggestedId }),
      ...(err.existingId === undefined ? {} : { existing_id: err.existingId }) } });
  }
  if (err instanceof FilesystemIdentityAliasError) {
    return new CliError("USAGE", err.message, {
      details: { reason: err.reason, path: err.rel, segment: err.segment, ...(err.existing === undefined ? {} : { existing: err.existing }) },
      ...(err.suggestedPath === undefined ? {} : { help: `use the existing spelling: ${err.suggestedPath}` }),
    });
  }
  if (err instanceof FrontmatterRefusedError) return new CliError("USAGE", err.message, { details: { frontmatter: { code: err.code } } });
  if (err instanceof InvalidInputError) return new CliError("USAGE", err.message);
  if (err instanceof MalformedDocumentError) return new CliError("RUNTIME", err.message, { details: frontmatterDetails(err) });
  if (err instanceof VersionConflict) {
    return new CliError("STALE_HEAD", err.message, {
      details: { expected: err.expected, actual: err.actual },
    });
  }
  // Nothing was written: the root changed edition after the write's rules were chosen.
  if (err instanceof BundleEditionChanged) return new CliError("STALE_HEAD", err.message);
  if (err instanceof RemoteError) {
    if (err.code === "AUTH_REQUIRED") {
      return new CliError("AUTH_REQUIRED", err.message);
    }
    if (err.code === "RUNTIME" || err.code === "VERSION_MISSING") {
      return new CliError("RUNTIME", err.message);
    }
    if (err.code === "FORBIDDEN") {
      return new CliError("FORBIDDEN", err.message);
    }
    if (err.code === "NOT_FOUND") {
      return new CliError("NOT_FOUND", err.message);
    }
    if (err.code === "LAST_ADMIN") {
      return new CliError("LAST_ADMIN", err.message);
    }
    if (err.code === "RATE_LIMITED" || err.status === 429) {
      return new CliError("TRANSIENT", err.message, { details: { retryable: true, status: err.status } });
    }
    if (err.status >= 500) {
      return new CliError("RUNTIME", err.message);
    }
    return new CliError("USAGE", err.message);
  }
  // A wait that ran out on a lock held by a live process on this host changed nothing, and its
  // message already says to retry. Malformed, stale and other-host locks need a person instead.
  if (err instanceof FilesystemMutationLockError && err.timedOut && !err.malformed && !err.stale && err.owner?.hostname === hostname()) {
    return new CliError("TRANSIENT", err.message, { details: { retryable: true, lock_path: err.lockPath } });
  }
  return new CliError("RUNTIME", err instanceof Error ? err.message : String(err));
}

/** Transfer rows shown in an error envelope; the count carries the rest. */
const TRANSFER_ERROR_ROW_CAP = 20;

/**
 * THE one document-transfer failure mapping (core `document-transfer.ts`), or null for any other
 * value. Conflicts, a changed plan and a resume conflict are exit 5. An interrupted import is
 * exit 5 when another writer created a target id (`TRANSFER_INTERRUPTED`); any other cause is
 * classified as itself (an I/O failure stays RUNTIME), and both carry the record id and progress.
 */
export function cliErrorFromTransfer(err: unknown): CliError | null {
  if (err instanceof TransferConflictError) {
    return new CliError("TRANSFER_CONFLICT", err.message, {
      details: { conflict_count: err.conflicts.length, conflicts: err.conflicts.slice(0, TRANSFER_ERROR_ROW_CAP) },
    });
  }
  if (err instanceof TransferPlanChanged) {
    return new CliError("TRANSFER_PLAN_CHANGED", err.message, { details: { expected_plan: err.expected, current_plan: err.current } });
  }
  if (err instanceof TransferResumeConflict) {
    return new CliError("TRANSFER_RESUME_CONFLICT", err.message, {
      details: { record: err.recordId, ...(err.id === undefined ? {} : { id: err.id }), written: err.written.length },
    });
  }
  if (err instanceof TransferInterrupted) {
    const progress = {
      record: err.recordId,
      record_state: err.state,
      written_count: err.written.length,
      pending_count: err.pending.length,
      written: err.written.slice(0, TRANSFER_ERROR_ROW_CAP).map((w) => ({ source: w.source, target: w.target })),
      pending: err.pending.slice(0, TRANSFER_ERROR_ROW_CAP),
      ...(err.recordsWritten === undefined ? {} : { records_written: err.recordsWritten.slice(0, TRANSFER_ERROR_ROW_CAP) }),
    };
    if (err.cause instanceof VersionConflict) return new CliError("TRANSFER_INTERRUPTED", err.message, { details: progress });
    const classified = classifyBundleError(err.cause);
    return new CliError(classified.code, err.message, { details: { ...(classified.details ?? {}), ...progress } });
  }
  return null;
}

/**
 * Map ANY thrown value to the exit code + envelope the bin wrapper emits — the SAME
 * {@link classifyBundleError} mapping, so an uncaught typed failure lands on the identical
 * code/exit a command catch-all would have produced. `handled` rides along so the wrapper can
 * suppress its stdout write when the command already emitted the envelope on its own channel.
 */
export function toExit(err: unknown): { exitCode: number; envelope: ErrorEnvelope; handled: boolean } {
  const cliErr = classifyBundleError(err);
  return { exitCode: cliErr.exitCode, envelope: toEnvelope(cliErr), handled: cliErr.handled };
}

/**
 * THE one BoardGitError→CliError mapping (the CLI command boundary for the git tier): the
 * same-named `CliErrorCode` — every `BoardGitErrorCode` exists in {@link CliErrorCode}, checked at
 * compile time — with message/details/help preserved verbatim, so the envelope and exit code are
 * byte-identical to what the tier produced when it threw `CliError` directly. Code→exit parity is
 * pinned by `test/board-git-errors.test.ts`'s exhaustive table.
 */
export function cliErrorFromBoardGit(err: BoardGitError): CliError {
  return new CliError(err.code, err.message, {
    ...(err.details !== undefined ? { details: err.details } : {}),
    ...(err.help !== undefined ? { help: err.help } : {}),
  });
}

/** Plan and postcondition blockers shown in an error envelope; the count carries the rest. */
const RECIPE_ERROR_BLOCKER_CAP = 20;

/**
 * THE one RecipeLifecycleError→CliError mapping (the CLI command boundary for core's recipe
 * install and evolution): each typed failure maps to a stable CLI code, message and details. An
 * edition change maps by its operation: CONFLICT during installation, STALE_HEAD during
 * evolution. An interrupted evolution that failed for any other reason is
 * classified by its cause, with the completed and pending definitions merged into the details.
 * Pinned row by row by `test/error-boundary.test.ts`.
 */
export function cliErrorFromRecipeLifecycle(err: RecipeLifecycleError): CliError {
  if (err instanceof RecipeInputError) return new CliError("USAGE", err.message);
  if (err instanceof ConnectorTargetUnsatisfied) {
    return new CliError("USAGE", err.message, {
      details: {
        recipe: err.recipe,
        connector: err.connector,
        source: err.source,
        kind: err.kind,
        code: err.code,
        ...(err.fields.length > 0 ? { fields: [...err.fields] } : {}),
      },
      help: err.code === "CONNECTOR_TARGET_KIND_INVALID"
        ? `declare the ${err.kind} Kind (install the recipe that declares it), then add this recipe again`
        : err.code === "CONNECTOR_FIELD_UNDECLARED"
          ? `declare ${err.fields.join(", ")} on the ${err.kind} Kind, then add this recipe again`
          : `the Connector's mapping does not fit the ${err.kind} Kind (${err.code}); change the Kind to fit, or use a recipe version whose Connector does`,
    });
  }
  if (err instanceof RecipeAssetConflict) {
    return new CliError("ALREADY_EXISTS", err.message, { details: { recipe: err.recipe, key: err.key } });
  }
  if (err instanceof RecipeEditionChanged) {
    return new CliError(err.operation === "evolution" ? "STALE_HEAD" : "CONFLICT", err.message);
  }
  if (err instanceof RecipeEvolutionPlanChanged) {
    return new CliError("STALE_HEAD", err.message, {
      details: { expected_plan: err.expected, current_plan: err.current },
    });
  }
  if (err instanceof RecipeEvolutionBlocked) {
    return new CliError("CONFLICT", err.message, {
      details: { blocker_count: err.blockers.length, blockers: err.blockers.slice(0, RECIPE_ERROR_BLOCKER_CAP) },
    });
  }
  if (err instanceof RecipeEvolutionInterrupted) {
    const progress = { completed: err.completed, pending: err.pending };
    if (err.reason === "race" || err.reason === "edition_changed") {
      return new CliError("STALE_HEAD", err.message, { details: progress });
    }
    if (err.reason === "write_policy") return new CliError("CONFLICT", err.message, { details: progress });
    const classified = classifyBundleError(err.cause);
    return new CliError(classified.code, classified.message, {
      details: { ...(classified.details ?? {}), ...progress },
      ...(classified.help ? { help: classified.help } : {}),
      ...(classified.handled ? { handled: true } : {}),
    });
  }
  if (err instanceof RecipeEvolutionPostcondition) {
    if (err.reason === "unverifiable") {
      return new CliError("RUNTIME", err.message, { details: { completed: err.completed, pending: [] } });
    }
    return new CliError("CONFLICT", err.message, {
      details: {
        completed: err.completed,
        pending: [],
        blockers: (err.blockers ?? []).slice(0, RECIPE_ERROR_BLOCKER_CAP),
        postcondition_plan: err.postcondition_plan,
      },
    });
  }
  return new CliError("RUNTIME", err.message);
}

/**
 * Re-wrap a thrown value as a CliError flagged `handled` (preserving code/message/details/help).
 * A command that has already written the error envelope to its own channel (e.g. `doc read --out -`
 * → stderr) throws `asHandled(err)` so the bin wrapper sets the exit code WITHOUT re-emitting the
 * envelope to stdout — keeping the reserved byte channel pure regardless of outcome.
 */
export function asHandled(err: unknown): CliError {
  const classified = classifyBundleError(err);
  return new CliError(classified.code, classified.message, {
    details: classified.details,
    help: classified.help,
    handled: true,
  });
}
