// The converging-rebase mechanic's CLI half + receipt assembly: conflict labeling, the pinned
// converge strings and help chains, row projection, the push/post-commit failure framing, and
// the sync receipt + awareness-cache builders.
import { readFileSync } from "node:fs";
import path from "node:path";
import { MalformedDocumentError, parseMarkdown, type MalformedDocumentCode } from "@superbee/core";
import {
  annotateLanded,
  classifyGitError,
  countUncommitted,
  isBoardGitError,
  provisionAnnouncement,
  runGit,
  singleActor,
  toDeltaRows,
  unpushedCount,
  type CommitResult,
  type DocChange,
  type LandedConflict,
  type ProvisionOutcome,
  type ResolvedConflict,
} from "@superbee/board-git";
import { defaultSyncStore } from "../../cursor.js";
import { upstreamHelp } from "../../sync-outcomes.js";
import { CliError, cliErrorFromBoardGit } from "../../errors.js";
import {
  CLAIM_LOST_KEY,
  ENGINE_STAMPED_FIELDS,
  claimLostStatement,
  loadClaimPolicy,
  recordedOwner,
  type ClaimPolicy,
} from "./claim-conflict.js";
import { commandToken, type CommandPrefix } from "../../command-text.js";

/** A capped row list — the repo's standard `{shown, total, rows}` convention (see `status.ts`). */
export interface Capped {
  shown: number;
  total: number;
  rows: Record<string, unknown>[];
}

export function cap(rows: Record<string, unknown>[], limit: number): Capped {
  const bounded = limit > 0 ? rows.slice(0, limit) : rows;
  return { shown: bounded.length, total: rows.length, rows: bounded };
}

/** The push-fail safety message (test-pinned VERBATIM): reassurance first, then failure class + retry path. */
export const PUSH_FAIL_SAFETY_MESSAGE =
  "Committed to the board locally. Your work is saved. The push failed (offline or auth); " +
  "re-run sync when you're back online or your access is restored.";

export const PUSH_FAIL_ACCESS_MESSAGE =
  "Committed to the board locally. Your work is saved. The remote did not accept the update " +
  "to origin/board. Verify the active HTTPS/SSH identity, repository-specific Write access, and " +
  "board-update policy; re-run sync only after one of those conditions changes.";

export const PUSH_FAIL_NETWORK_MESSAGE =
  "Committed to the board locally. Your work is saved. The update to origin/board could not " +
  "reach the remote; re-run sync after connectivity changes.";

/**
 * The network-timeout warning for the step that ran out of time (`details.op`): the step was
 * stopped, so it names the step and its budget and never a cause such as offline or auth.
 */
export function pushTimeoutMessage(timeoutMs: number | undefined, op: string = "push"): string {
  const within = timeoutMs === undefined ? "in time" : `within ${Math.ceil(timeoutMs / 1000)} seconds`;
  const saved = "Committed to the board locally. Your work is saved.";
  if (op === "push") {
    return (
      `${saved} The upload to origin/board did not finish ${within} and was stopped. ` +
      `The remote may already have it. Run sync again to check and continue.`
    );
  }
  const step = op === "fetch" ? "The download from origin/board" : `The git ${op} step`;
  return `${saved} ${step} did not finish ${within} and was stopped. Run sync again to continue.`;
}

/**
 * The push-failure warning: auth and connectivity failures get the exact generic safety string;
 * a non-fast-forward retry and other classifications keep the same safety-first framing with
 * their actionable message appended.
 */
export function pushFailureMessage(err: CliError): string {
  const sharing = err.details?.sharing as { operation?: unknown } | undefined;
  const isUpdatePush = sharing?.operation === "update-board";
  // Any operation, any step: a timeout is reported as a timeout.
  if (err.details?.reason === "timeout") {
    const { timeout_ms: timeoutMs, op } = err.details;
    return pushTimeoutMessage(typeof timeoutMs === "number" ? timeoutMs : undefined, typeof op === "string" ? op : undefined);
  }
  if (isUpdatePush && err.code === "AUTH_REQUIRED") return PUSH_FAIL_ACCESS_MESSAGE;
  if (isUpdatePush && err.code === "TRANSIENT" && err.details?.reason !== "non-fast-forward") {
    return PUSH_FAIL_NETWORK_MESSAGE;
  }
  if (isUpdatePush && err.details?.reason === "remote-rejected") {
    return (
      "Committed to the board locally. Your work is saved. The remote rejected the update to " +
      "origin/board; a remote policy, branch rule, or server-side hook may be responsible. " +
      "Verify repository-specific Write access and update policy, then re-run sync only after a condition changes."
    );
  }
  const genericConnectivityFailure =
    err.code === "AUTH_REQUIRED" || (err.code === "TRANSIENT" && err.details?.reason !== "non-fast-forward");
  if (genericConnectivityFailure) return PUSH_FAIL_SAFETY_MESSAGE;
  return `Committed to the board locally. Your work is saved. ${err.message}`;
}

/**
 * Attach {@link upstreamHelp} to a NO_UPSTREAM CliError (idempotent — never doubles up); anything
 * else passes through UNCHANGED. Non-throwing so it composes before the final throw.
 */
export function withUpstreamHelp(err: CliError, inv: CommandPrefix): CliError {
  if (err.code === "NO_UPSTREAM" && err.help === undefined) {
    return new CliError("NO_UPSTREAM", err.message, { details: err.details, help: upstreamHelp(inv) });
  }
  return err;
}

/**
 * Classify a raw catch-block value into a CliError — a bare git throw is always ALREADY a typed
 * `BoardGitError` (THE one `cliErrorFromBoardGit` boundary); a defensive fallback keeps it total.
 */
export function toCliError(err: unknown, op: string): CliError {
  if (err instanceof CliError) return err;
  if (isBoardGitError(err)) return cliErrorFromBoardGit(err);
  return cliErrorFromBoardGit(
    classifyGitError({ args: [op], status: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) }),
  );
}

/** The board a sync serves: its checkout, its state key, and the one branch the run syncs. */
export interface SyncedBoard { boardPath: string; key: string; branch: string }

/** Write the awareness cache with honest, freshly-probed backstop counts. */
export async function writeAwarenessCache(board: SyncedBoard, changes: DocChange[], note?: string): Promise<void> {
  await defaultSyncStore.writeCache(board.key, {
    updatedAt: new Date().toISOString(),
    delta: toDeltaRows(changes),
    unpushedCount: unpushedCount(board.boardPath, board.branch) ?? 0,
    uncommittedCount: countUncommitted(board.boardPath),
    ...(note ? { note } : {}),
  });
}

/**
 * A full sync that COMMITS locally and THEN fails (fetch/rebase, or the converging conflict
 * terminal) must not rethrow bare: that would lose the "your work is saved" reassurance push-fail
 * gets and skip the cache write (the unpushed backstop would miss a stranded commit). Composes
 * {@link pushFailureMessage}'s SAME message selection onto ANY post-commit failure.
 * `committedThisRun` gates it: when nothing NEW was committed this run (skip-empty, or a conflict
 * against a divergence committed before this run started), the error passes through UNCHANGED and
 * NO cache write happens — the converge terminal's pinned string must not gain a prefix then.
 */
export async function throwPostCommitFailure(err: CliError, committedThisRun: boolean, board: SyncedBoard): Promise<never> {
  if (!committedThisRun) throw err;
  const wrapped = new CliError(err.code, pushFailureMessage(err), { details: err.details, help: err.help });
  await writeAwarenessCache(board, []);
  throw wrapped;
}

/**
 * Label a conflicted entry by its EXPLICIT doc-vs-raw discriminator ({@link ResolvedConflict}
 * .isDoc, set at resolution time) — never re-derived from the entry STRING: a dotted doc id
 * (`notes/v1.2`, legal in core) is indistinguishable from a raw path by string shape alone.
 */
export function entryLabel(c: Pick<ResolvedConflict, "entry" | "isDoc">): string {
  return c.isDoc ? `doc ${c.entry}` : c.entry;
}

/**
 * The converging mechanic's per-doc string (test-pinned), prefixed by {@link entryLabel}. Shape
 * choices: a reserved/raw path drops the fixing-verb suffix (no `doc update`/`doc write` verb
 * exists for log.md); a local-side DELETION (no stage-3 blob → nothing to export) says so
 * honestly instead of naming a file that doesn't exist; a doc DELETED UPSTREAM says "teammate's
 * deletion kept" and points at `--resolve keep`, which keeps the title — `doc update` on a doc whose file is gone fails
 * NOT_FOUND.
 *
 * A lost CLAIM ({@link ConflictAnalysis.claim}) is an ownership outcome, not a content
 * divergence. When it is the ONLY divergence the line reports ownership and stops: the
 * kept/exported/reconcile narration exists to merge two versions of a BODY, and there are not two
 * bodies here. When real content diverged too, the ordinary line stands and the ownership
 * statement is appended to it. An unattributed claim (the arbiter's own copy was unreadable) still
 * withdraws the fixing verb — the steal advice goes whether or not an owner can be named — and
 * simply says nothing about ownership.
 */
export function convergeDocLine(
  c: Pick<LandedConflict, "entry" | "isDoc" | "exportPath" | "bodyExportPath" | "landed">,
  claim?: ClaimDivergence,
  keptRefused?: KeptRefusal,
): string {
  if (claim?.only && claim.statement !== undefined) return `${CLAIM_LOST_KEY}: ${c.entry} — ${claim.statement}`;
  const label = entryLabel(c);
  // The fixing-verb suffix is keyed on the BODY export's existence, not on isDoc alone — a doc
  // with no .body.md (unparseable/non-utf8 local blob) must not tell the user to `doc update`
  // with the FULL export (nesting YAML into the body). A claim-only conflict drops it for the
  // same reason: no artifact the verb could honestly consume.
  const fixingVerb = c.isDoc && c.bodyExportPath !== null && claim?.only !== true;
  const line = ((): string => {
    if (c.exportPath === null) {
      return `${label} — teammate's version kept (your side deleted it; nothing to save); the ${c.isDoc ? "document" : "file"} is back with their change, so carry it over if you moved it, then delete it again`;
    }
    if (!c.landed) {
      const recreate = fixingVerb ? " — re-create with sync --resolve keep" : "";
      return `${label} — teammate's deletion kept; yours saved at ${c.exportPath}${recreate}`;
    }
    const reconcile = fixingVerb ? (keptRefused ? `; doc update cannot read the kept version (${keptRefused.code}), so copy yours over it to reconcile` : " — reconcile with doc update") : "";
    return `${label} — teammate's version kept; yours saved at ${c.exportPath}${reconcile}`;
  })();
  return claim?.statement !== undefined ? `${line}; ${CLAIM_LOST_KEY}: ${claim.statement}` : line;
}

/**
 * The CONFLICT(5) envelope message: one converge line per conflicted entry, "; "-joined.
 * `analyses` is REQUIRED and index-aligned: a caller that forgot it would silently re-advertise
 * the withdrawn steal advice, so omission fails at the type level rather than at runtime.
 */
export function buildConvergeMessage(
  conflicts: Array<Pick<LandedConflict, "entry" | "isDoc" | "exportPath" | "bodyExportPath" | "landed">>,
  analyses: readonly ConflictAnalysis[],
): string {
  return conflicts.map((c, i) => convergeDocLine(c, analyses[i]?.claim, analyses[i]?.keptRefused)).join("; ");
}

/**
 * The reconcile HELP CHAIN: view the kept incoming version, write your merged version on top,
 * sync again. Only ever built for a conflict whose kept version LANDED (see {@link pickHelp}),
 * and ALWAYS over the BODY-ONLY export: `doc update --body-file` treats its input as a body, so
 * the full-fidelity export would nest YAML into it — the chain must be literally executable.
 */
export function convergeHelp(inv: CommandPrefix, id: string, bodyExportPath: string): string {
  return (
    `${inv} sync --show-incoming ${commandToken(id)} → ${inv} doc update ${commandToken(id)} --body-file ${commandToken(bodyExportPath)} → ${inv} sync`
  );
}

/**
 * The reconcile chain when the kept version's frontmatter cannot be read: `doc update` has to read
 * the document it patches, so it refuses. The full-fidelity export replaces the file instead, and
 * the help says what that does to the teammate's version.
 */
export function copyOverHelp(inv: CommandPrefix, exportPath: string, file: string): string {
  return `cp ${commandToken(exportPath)} ${commandToken(file)} (this discards the teammate's version from your working tree, and the sync replaces it on the board; it stays in the board's Git history) → ${inv} sync`;
}

/** The re-create chain for a doc DELETED upstream: keep re-creates it from the saved copy, then sync. */
export function recreateHelp(inv: CommandPrefix, id: string): string {
  return `${inv} sync --resolve keep --doc ${commandToken(id)} → ${inv} sync`;
}

/**
 * Pick the help chain from the ANNOTATED conflicts — prefer a doc whose kept version LANDED (the
 * reconcile chain is directly runnable for it); when every conflicted doc was deleted upstream,
 * fall back to the re-create chain. Both need the BODY-ONLY export; a doc with none (unparseable
 * local blob) is skipped. No usable doc → no help (the message lines carry the disposition).
 *
 * A doc whose ONLY divergence is a lost claim is skipped too: there is no body to merge, and
 * offering a merge chain for it would be the product asking the loser to publish over the winner.
 * `analyses` is REQUIRED and index-aligned for that reason — an omitted argument would restore the
 * chain silently, so omission fails at the type level.
 */
export function pickHelp(
  inv: CommandPrefix,
  conflicts: LandedConflict[],
  analyses: readonly ConflictAnalysis[],
): string | undefined {
  const usable = (c: LandedConflict, i: number): boolean =>
    c.isDoc && c.bodyExportPath !== null && analyses[i]?.claim?.only !== true;
  const index = conflicts.findIndex((c, i) => usable(c, i) && c.landed);
  if (index >= 0) {
    const reconcilable = conflicts[index]!;
    const keptRefused = analyses[index]?.keptRefused;
    return keptRefused && reconcilable.exportPath !== null
      ? copyOverHelp(inv, reconcilable.exportPath, keptRefused.file)
      : convergeHelp(inv, reconcilable.entry, reconcilable.bodyExportPath!);
  }
  const recreatable = conflicts.find(usable);
  if (recreatable) return recreateHelp(inv, recreatable.entry);
  return undefined;
}

/**
 * A DECLARED owner field that diverged on one conflicted doc — the caller's write of it did not
 * land. SUPPRESSION (this record existing at all) and ATTRIBUTION (`statement`) are deliberately
 * separate: withdrawing the steal instruction needs only the declaration, while naming an owner
 * needs the arbiter itself to be readable.
 */
export interface ClaimDivergence {
  /**
   * The pinned ownership statement (owner + the ref it was arbitrated at), present only when
   * `origin/board`'s own copy could be read. Absent means: the claim fields are still withdrawn,
   * but no owner is asserted — silence beats an unfounded name.
   */
  statement?: string;
  /** The claim is the ONLY substantive divergence — no body-merge chain applies to this doc. */
  only: boolean;
}

/** Why the kept version's frontmatter cannot be read, and the file that holds it. */
export interface KeptRefusal {
  code: MalformedDocumentCode;
  file: string;
}

/**
 * What one conflicted entry's two sides say, derived from ONE read of each: the kept doc's
 * display meta, the local frontmatter keys the body-merge chain would NOT carry over, and, when
 * the doc's kind DECLARES claim coordinates that disagree, the ownership statement that replaces
 * the re-apply guidance for exactly those fields.
 */
export interface ConflictAnalysis {
  /** `{kind, title}` from the kept (HEAD) content; empty when absent or malformed. */
  meta: { kind?: string; title?: string };
  /** Non-claim local frontmatter keys that differ from the kept version's, sorted. */
  frontmatterDiffers: string[];
  claim?: ClaimDivergence;
  keptRefused?: KeptRefusal;
}

const EMPTY_ANALYSIS: ConflictAnalysis = { meta: {}, frontmatterDiffers: [] };

/** `{kind, title}` from a kept frontmatter, omitting whatever it does not usefully carry. */
function keptDocMeta(frontmatter: Record<string, unknown>): { kind?: string; title?: string } {
  const kind = fmValue(frontmatter.type);
  const title = fmValue(frontmatter.title);
  return {
    ...(kind !== UNKNOWN_FIELD ? { kind } : {}),
    ...(title !== UNKNOWN_FIELD ? { title } : {}),
  };
}

/**
 * Analyze one conflicted entry against the content that LANDED on the board (HEAD after the
 * completed rebase). Two jobs, one pair of reads:
 *
 * 1. No silent local-data loss: the reconcile chain writes a merged BODY, so a LOCAL frontmatter
 *    change (a status flip, a retitle) would otherwise vanish without a trace. Surface the
 *    top-level keys whose values differ, `timestamp` excluded (the engine refreshes it on every
 *    write — it ALWAYS differs, pure noise).
 * 2. No product-guided arbitration reversal: when the DECLARED OWNER field is one of the keys that
 *    differs, every declared claim coordinate is dropped from the re-apply list —
 *    `doc update --<owner field>` is exactly the command that takes the task back from the winner,
 *    and the product must not print it.
 *
 * The trigger is the OWNER field specifically. A state-only divergence — two versions of a workflow
 * status with nobody's ownership contested — is an ordinary conflict, reported in full: asserting a
 * lost claim there would be a false statement AND a loss of correct guidance.
 *
 * Suppression is UNCONDITIONAL on attributability and on which ownership transition this side
 * attempted — the steal instruction is withdrawn whether or not an owner can be named, and whether
 * this side claimed, released, or reassigned. Attribution is a strictly narrower, separate gate
 * that reads the ARBITER ITSELF (`origin/board`), so the emitted provenance is true by
 * construction. Absent/malformed content degrades to no fields, the codebase's omit-when-empty
 * convention.
 */
function analyzeConflict(boardPath: string, c: LandedConflict, policy: ClaimPolicy): ConflictAnalysis {
  if (!c.isDoc) return EMPTY_ANALYSIS;
  const shown = runGit(boardPath, ["show", `HEAD:${c.relPath}`]);
  if (shown.status !== 0) return EMPTY_ANALYSIS;
  let kept: ReturnType<typeof parseMarkdown>;
  try {
    kept = parseMarkdown(shown.stdout, c.relPath);
  } catch (error) {
    return error instanceof MalformedDocumentError ? { ...EMPTY_ANALYSIS, keptRefused: { code: error.code, file: path.join(boardPath, c.relPath) } } : EMPTY_ANALYSIS;
  }
  const keptFm = kept.frontmatter as Record<string, unknown>;
  const meta = keptDocMeta(keptFm);
  // The kept side's display meta survives a local-side read failure: a doc whose EXPORT is
  // unreadable still has a kind and a title worth reporting.
  const keptOnly: ConflictAnalysis = { meta, frontmatterDiffers: [] };
  if (c.exportPath === null || !c.landed) return keptOnly;
  try {
    const local = parseMarkdown(readFileSync(c.exportPath, "utf8"), c.relPath);
    const localFm = local.frontmatter as Record<string, unknown>;
    const keys = new Set([...Object.keys(localFm), ...Object.keys(keptFm)]);
    keys.delete("timestamp");
    const differs = [...keys].filter((k) => JSON.stringify(localFm[k]) !== JSON.stringify(keptFm[k])).sort();

    const ordinary: ConflictAnalysis = { meta, frontmatterDiffers: differs };
    const coordinates = policy.forType(keptFm.type);
    const ownerField = coordinates?.ownerField;
    // SUPPRESSION gate: a declared policy and a diverging OWNER field, and nothing else. It says
    // nothing about WHICH transition this side attempted — a release is an ownership write too,
    // and so is a reassignment. Conditioning the withdrawal on the local value would reopen the
    // steal route for every transition that does not happen to end in an actor string.
    const ownerDiverged =
      coordinates !== undefined && ownerField !== undefined && differs.includes(ownerField);
    if (!ownerDiverged) return ordinary;

    const claimFields = differs.filter((k) => coordinates.fields.includes(k));
    const substantive = differs.filter((k) => !claimFields.includes(k) && !ENGINE_STAMPED_FIELDS.has(k));
    const only = substantive.length === 0 && local.body === kept.body;

    // ATTRIBUTION gate: the suppression gate PLUS an owner this side actually recorded. "your
    // claim was not arbitrated" is a sentence about the READER, and a side holding no owner never
    // made that claim — it released one, or it simply predates someone else's. Those two are
    // indistinguishable here (the merge base is not in hand), so no wording could be true for
    // both; the honest move is to withdraw the fields and assert nothing. The bare ownership FACT
    // for those sides belongs to the diagnostics follow-up that owns structured sibling keys.
    //
    // The owner itself is read from `origin/board`, never the local HEAD: on a multi-stop rebase
    // HEAD can carry a later local commit replayed over the kept version, and the arbiter's own
    // copy is the only text that makes `origin/board@<sha>` a true statement.
    const upstream = policy.upstreamFrontmatter(c.relPath);
    const statement =
      recordedOwner(localFm, ownerField) !== undefined && upstream !== undefined && policy.provenance !== undefined
        ? claimLostStatement(recordedOwner(upstream, ownerField), policy.provenance)
        : undefined;

    return {
      meta,
      // The re-apply list loses the CLAIM fields only; ordinary fields keep today's guidance. When
      // the claim is the only substantive divergence, nothing is left to re-apply — every
      // remaining key is engine-stamped — so the list is omitted rather than rendered as noise.
      frontmatterDiffers: only ? [] : differs.filter((k) => !claimFields.includes(k)),
      claim: { ...(statement !== undefined ? { statement } : {}), only },
    };
  } catch {
    return keptOnly;
  }
}

/**
 * Project the resolved conflicts into the envelope's row shape: `claim_lost` = who owns the
 * arbitrated version and the ref it was arbitrated at (present only for a lost declared claim),
 * `yours` = the full-fidelity export's path (recoverable byte-for-byte), `yours_body` = the
 * BODY-ONLY export the reconcile chain consumes literally, `theirs` = the teammate's version's
 * disposition ("kept", or "kept (deleted upstream)" when keeping it meant removing the file),
 * `frontmatter_differs` = the local frontmatter fields the body-merge chain would NOT carry over —
 * re-apply via `doc update` flags. A DECLARED claim field never appears in that list: a lost claim
 * is not re-applied, it is reported.
 */
export function toConflictRows(
  conflicts: LandedConflict[],
  analyses: readonly ConflictAnalysis[],
): Record<string, unknown>[] {
  return conflicts.map((c, i) => {
    const analysis = analyses[i] ?? EMPTY_ANALYSIS;
    const row: Record<string, unknown> = c.isDoc ? { id: c.entry } : { path: c.entry };
    if (c.isDoc) Object.assign(row, analysis.meta);
    if (analysis.claim) row[CLAIM_LOST_KEY] = analysis.claim.statement;
    row.yours = c.exportPath !== null ? c.exportPath : "deleted locally — nothing to save";
    // The body export exists to feed the reconcile chain. A claim-only conflict is not offered
    // that chain, so naming its input would be an invitation with no destination.
    if (c.bodyExportPath !== null && analysis.claim?.only !== true) row.yours_body = c.bodyExportPath;
    if (analysis.frontmatterDiffers.length > 0) row.frontmatter_differs = analysis.frontmatterDiffers;
    row.theirs = c.landed ? "kept" : "kept (deleted upstream)";
    if (analysis.keptRefused) row.theirs_refused = analysis.keptRefused.code;
    return row;
  });
}

/** Only the person can say a merge is finished, so a merged document does not release its copy. */
export const SAVED_COPIES_NOTE = "each saved copy stays listed until its file is removed or sync --resolve settles it: revise before your merge is pushed, take after, which then leaves the document unchanged. A copy that differs only by a lost claim is settled by the next sync, which reports it";

/**
 * The CONFLICT(5) terminal's envelope for a CONVERGED rebase. ONE landed probe and ONE analysis
 * per conflict feed the message lines, the rows, AND the help-chain pick. The bundle's own kind
 * conventions are read ONCE per run for the claim vocabulary — a bundle that declares none pays a
 * cheap list-of-nothing and gets byte-for-byte the pre-claim report.
 */
export async function buildConvergeError(
  { boardPath, branch }: Omit<SyncedBoard, "key">,
  resolved: ResolvedConflict[],
  inv: CommandPrefix,
  limit: number,
): Promise<CliError> {
  const conflicts = annotateLanded(boardPath, resolved);
  const policy = await loadClaimPolicy(boardPath, branch);
  const analyses = conflicts.map((c) => analyzeConflict(boardPath, c, policy));
  const rows = toConflictRows(conflicts, analyses);
  const help = pickHelp(inv, conflicts, analyses);
  return new CliError("CONFLICT", buildConvergeMessage(conflicts, analyses), {
    details: { conflicts: cap(rows, limit), saved_copies: SAVED_COPIES_NOTE },
    ...(help ? { help } : {}),
  });
}

/**
 * Merge {@link provisionAnnouncement} into a CliError's `details`: a provisioning git mutation is
 * announced on EVERY envelope this run can produce, not only the success receipt. `err` passes
 * through UNCHANGED when there is nothing to announce.
 */
export function withProvisionAnnouncement(err: CliError, outcome: ProvisionOutcome): CliError {
  const announcement = provisionAnnouncement(outcome);
  if (!announcement) return err;
  return new CliError(err.code, err.message, { details: { ...err.details, ...announcement }, help: err.help });
}

const UNKNOWN_FIELD = "unknown";
function fmValue(v: unknown): string {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : UNKNOWN_FIELD;
}

/** Project the enriched delta feed into the envelope's `incoming` row shape. */
export function toIncomingRows(changes: DocChange[]): Record<string, unknown>[] {
  return changes.map((c) => ({ verb: c.verb, kind: c.kind, id: c.docId, title: c.title, actor: c.actor }));
}

/** The `{committed, pushed, pulled, actor?, incoming}` block both receipt shapes share. */
function assignCounts(
  rec: Record<string, unknown>, commitDocs: CommitResult["docs"], pushed: number, receiptDocs: DocChange[] | null, limit: number,
): void {
  rec.committed = commitDocs.length;
  rec.pushed = pushed;
  if (receiptDocs !== null) rec.pulled = receiptDocs.length;
  const actor = singleActor(commitDocs);
  if (actor) rec.actor = actor;
  if (receiptDocs !== null) rec.incoming = cap(toIncomingRows(receiptDocs), limit);
}

/**
 * The push-failure PARTIAL envelope: what committed/pulled is real and already persisted, LEADING
 * with the safety warning.
 */
export function buildPushFailurePartial(
  outcome: ProvisionOutcome, warning: string, commitDocs: CommitResult["docs"],
  originDelta: DocChange[], limit: number, reanchorNote?: string,
  details?: Record<string, unknown>,
): Record<string, unknown> {
  const partial: Record<string, unknown> = { warning };
  const announcement = provisionAnnouncement(outcome);
  if (announcement) Object.assign(partial, announcement);
  assignCounts(partial, commitDocs, 0, originDelta, limit);
  if (reanchorNote) partial.note = reanchorNote;
  if (details) partial.details = details;
  return partial;
}

export interface SyncReceiptInput {
  outcome: ProvisionOutcome; commitDocs: CommitResult["docs"]; pushedCount: number;
  receiptDocs: DocChange[] | null; limit: number;
  establishAlreadyNote?: string; reanchorNote?: string; hookHint?: string;
}

/**
 * The sync success receipt. Nothing committed/pulled/pushed and no re-anchor is the
 * definitive empty state ("already up to date"); a FRESH provision/repair must still not read as
 * a silent no-op — the announcement rides alongside that line, never replacing it. `conflicts` is
 * OMITTED rather than rendered empty: a conflicted run always THROWS (the CONFLICT(5) envelope
 * carries the rows), so it would always be empty — against omit-when-empty and AXI §7.
 */
export function buildSyncReceipt(input: SyncReceiptInput): Record<string, unknown> {
  const { outcome, commitDocs, pushedCount, receiptDocs, limit, establishAlreadyNote, reanchorNote, hookHint } = input;
  const rec: Record<string, unknown> = {};
  if (establishAlreadyNote) rec.establish = establishAlreadyNote;
  const announcement = provisionAnnouncement(outcome);
  if (announcement) Object.assign(rec, announcement);
  if (commitDocs.length === 0 && receiptDocs?.length === 0 && pushedCount === 0 && !reanchorNote) {
    rec.sync = "already up to date";
    if (hookHint) rec.hint = hookHint;
    return rec;
  }
  assignCounts(rec, commitDocs, pushedCount, receiptDocs, limit);
  if (receiptDocs === null) rec.pull = "completed, but the incoming document count could not be determined";
  if (reanchorNote) rec.note = reanchorNote;
  if (hookHint) rec.hint = hookHint;
  return rec;
}
