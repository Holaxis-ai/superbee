import { renderUsage } from "../../output.js";
import { resolveActor } from "../../actor.js";
import { detectBoardChannel } from "../../board-runtime.js";
import { provisionBoardWorktree } from "../../board-runtime.js";
// `superbee sync` — the entry flow, composed of explicit phases:
// detect → provision → commit → pull → push → receipt (`--pull-only` skips commit + push).
//
// COMMAND LAYER ONLY: this module composes `@superbee/board-git`'s exported vocabulary
// plus the CLI's store wiring (`cursor.ts`), never re-implementing git plumbing or the
// state-store schema. It keeps COMMAND UX: arg parsing, envelopes, help text, and the git tier's
// CLI command boundary (BoardGitError → CliError, see `sync()`).
//
// TWO CALLERS, ONE `ffPull` PRIMITIVE, DIFFERENT TOLERANCE: `ffPull` is deliberately
// fail-soft for the SessionStart caller. `--pull-only` is an interactive verb that must report a
// REAL structured outcome, so `ffSwallowToError` translates every swallowed reason into the
// capped CliError taxonomy instead of silently no-op'ing.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { syncExistingGitBoardsOnly } from "../../runtime-context.js";
import {
  BOARD_BRANCH,
  BOARD_REMOTE,
  boardBranchOf,
  BUNDLE_DIR,
  bundleDirNameForProject,
  committedBundleAtHead,
  changesSince,
  checkoutDocsBetween,
  countUncommitted,
  boardTip,
  boardGitCommonDir,
  discardReplay,
  fetchBoard,
  rebaseResolving,
  ffPull,
  ffPullWithHeads,
  hasLocalOnlyBundle,
  wedgedBoardRebase,
  inTreeFetchAndRecord,
  fetchOrigin,
  isBoardGitError,
  originDocsBetween,
  push,
  repoTopLevel,
  resolveBundleKey,
  ignoredFileError,
  rebaseInProgress,
  requireBoardBranch,
  resolveOriginRef,
  retargetBoardInterior,
  runGit,
  malformedCommittedDocuments,
  malformedOutgoingDocuments,
  stageAndCommit,
  unpushedCount,
  type CommitResult,
  type HeldDocument,
  type DocChange,
  type FetchRebaseResolvingOutcome,
  type ProvisionOutcome,
  type SyncCursor,
  NETWORK_TIMEOUT_MS,
  PUSH_TIMEOUT_MS,
} from "@superbee/board-git";
import { REANCHOR_NOTE, defaultSyncStore, saveBoardConflictCopy, withOptionalBoardState } from "../../cursor.js";
import { hookInstallHintOnce, type SyncCliDeps } from "../../sync-cli.js";
import { ESTABLISH_ALREADY, establishBoard } from "./establish.js";
import {
  buildConvergeError,
  buildPushFailurePartial,
  buildSyncReceipt,
  cap,
  pushFailureMessage,
  throwPostCommitFailure,
  toCliError,
  toIncomingRows,
  withProvisionAnnouncement,
  withUpstreamHelp,
  writeAwarenessCache,
  type SyncedBoard,
} from "./converge.js";
import { removeCarriedCopies, unsettledConflicts, unsettledRow, type SettledClaim } from "../../saved-conflicts.js";
import { showIncoming } from "./show-incoming.js";
import { SYNC_GATE_CONFIG, declaredSyncGate, runSyncGate } from "./gate.js";
import { ffSwallowToError, syncOutcomeError, syncOutcomeLine, withSharingDetails } from "../../sync-outcomes.js";
import { DEADLINE_SYNC_FOLDER_LOCK_WAIT_MS, SYNC_FOLDER_LOCK_WAIT_MS, withSyncFolderLock, withSyncRootLock } from "./folder-lock.js";
import { CliError, asHandled, cliErrorFromBoardGit, toExit } from "../../errors.js";
import { parseLeafOrUsage } from "../../args.js";
import { CLI_LEAVES } from "../../command-spec.js";
import { render, renderErrorEnvelope, resolveMode, type OutputMode } from "../../output.js";
import { cliInvocation } from "../../invocation.js";
import {
  assertBoardStatePlacement,
  assertBundleOutsidePrivateState,
  assertSearchDirOutsidePrivateState,
} from "../../private-state-bundle-boundary.js";
import { refuseOutgoingCommitsPrivateState, refuseOutgoingWorktreePrivateState } from "../../private-state-publication.js";
import {
  boundBoardWorktreeError,
  emptyDirectory,
  ownConventionalBoardRoot,
  resolveLocalBundleRoute,
  resolveProjectBinding,
  type ResolvedLocalRoute,
} from "../../bundle.js";
import type { BoundBoardOwner } from "../../bound-board-owner.js";
import { commandToken, type CommandPrefix } from "../../command-text.js";
import { syncEnvelope, withSyncEnvelope } from "../../sync-outcomes.js";
import { MOVED_MARKER_FILE, movedBoardRefusal, readMovedMarker } from "../../hosted/moved-marker.js";

export const SYNC_USAGE = `superbee sync — share the board branch with a remote (git tier)

Usage:
  superbee sync [--pull-only] [--dir <path>] [--limit <n>] [--json]
  superbee sync --establish [--yes] [--dir <path>] [--json]
  superbee sync --show-incoming <id> [--out <file> | --body-out <file>] [--dir <path>] [--json]
  superbee sync --inspect --doc <id|path> [--out <file>] [--dir <path>] [--json]
  superbee sync --resolve keep|take|revise --doc <id|path> [--dir <path>] [--json]

Before first publication, check whether the intended remote repository exists, then whether
origin/board exists. Superbee does not create the remote repository. If the repository is
confirmed absent, create it outside Superbee if authorized or ask an authorized owner/teammate;
if it exists and origin/board is confirmed absent, --establish needs explicit consent,
repository-specific push capability, and branch-create policy clearance. If origin/board exists,
plain sync joins it. If either remote fact is unknown, diagnose URL, network, identity,
visibility, and repository Read access; do not establish.

Shares this repo's board (\`.superbee\`, or an existing legacy \`.agentstate-lite\`, kept on its own \`board\` branch) with your
teammates: ordinary sync commits pending local doc changes, pulls theirs, and pushes yours without
touching code files. The one-time \`--establish\` transition also appends the board path to the
root working-tree \`.gitignore\` and reports that edit. \`--pull-only\` skips commit + push and
only fast-forwards from origin
(never rebases) — the mode a read-only session uses to pick up incoming changes without
publishing local ones.

\`init\` creates a LOCAL bundle; sharing it is a separate, explicit act. \`sync --establish\` turns
this project's local \`.superbee/\` (or legacy \`.agentstate-lite/\`) into the shared board: it snapshots and publishes the
bundle, then checks out the new \`board\` branch at the same path — never automatic, never inferred
from a bare \`sync\` (which never publishes a bundle nobody has chosen to share). Once established
(here or by a teammate), plain \`sync\` is everyone's setup AND ongoing verb: on a project that
already shares a board, it provisions the local checkout, then commits, pulls, and pushes ordinary
board changes.
The same verb also works when an automation or chat agent clones the shared \`board\` branch as
the repository root: a tracked OKF root index plus the exact attached \`board\` branch identifies
that standalone checkout, so sync operates there directly and never creates a nested bundle.
A repository can carry more than one board: a NAMED board lives on its own \`board-<name>\` branch
(lowercase letters, digits and hyphens) whose root commits \`.superbee-board.json\` containing
\`{"schema": 1, "branch": "board-<name>"}\`. A standalone clone of that branch, tracking
\`origin/board-<name>\`, syncs exactly as above against \`origin/board-<name>\` and never touches
\`origin/board\`; the conventional \`.superbee\` worktree always uses \`board\`.
\`--establish\` on an already-established project is a safe no-op that notes \`already established\`
and proceeds as an ordinary sync.

On a repo that has never had the board checkout materialized locally (a fresh clone, or the first
\`superbee\` invocation after one), sync provisions \`.superbee\` itself from \`origin/board\` —
never silently: the receipt carries a \`provisioned: <path>\` line. If the checkout already exists
but its pointers went stale (e.g. it was moved or remounted at a different path), sync self-heals
it via \`git worktree repair\` and reports \`repaired: <path>\` the same way — a repair is a git
mutation too, and both lines appear even on an otherwise-empty run.

Three definitive empty states (exit 0): an ordinary directory with no git repo — or a repo with
neither a board branch nor a bundle — prints 'sync: nothing to sync' (a run directory inside
Superbee's private user-state root is a CONFLICT, never an empty state); a repo whose bundle is
known to have no board branch anywhere is a LOCAL-ONLY board; a clean shared board prints 'sync: already up to date'. If origin
cannot be checked and no board ref is available, sync reports the shared-board state as unknown
and recommends retrying when origin is reachable.
Otherwise the receipt reports { committed, pushed, pulled, actor, incoming } — \`incoming\` is the
enriched delta of docs that arrived this run (capped; --limit controls the row cap, default 20).

When a doc changed on BOTH sides, sync CONVERGES: your teammate's version is kept on the board,
YOUR version is saved to an export file named in the receipt, and the sync completes (the
board is never left mid-state; non-conflicted local changes land on the local board, unpushed until the next sync). The run exits 5 with
one row per conflicted doc and the reconcile chain: \`sync --show-incoming <id>\` to view the kept
incoming version, \`doc update <id> --body-file <export-file>\` to write your merged version on
top, then \`sync\` again to share it. The saved copy stays listed until you settle it.

A saved copy stays reported until it is settled: \`status\` reads \`needs_decision\` and names the
document, and every later \`sync\` lists it in \`saved_conflicts\`, with the command that shows it
and the one command that discards it. Only a new conflict exits 5; a copy from an earlier run does
not change the exit code. A copy whose content the document already holds, apart from engine
stamps, is settled by itself: the next \`sync\` removes it. So is a lost claim race, a copy whose
text differs only by the one-line owner field its kind declares, which that \`sync\` reports once in
\`lost_claims_settled\` with the value the copy held; any other difference in the text, a comment or
a state field included, stays listed. A repeat conflict on one document keeps
the earlier copy and saves the new one beside it, unless its bytes match a saved copy, which is
then that copy. Copies are kept per clone folder, so moving a clone leaves them under its old path.

A hosted checkout's conflict verbs work on a saved conflict too, over the same flow (sync still
keeps the teammate's version first): \`--inspect --doc <id>\` shows your saved version and the
teammate's (\`--out <file>\` writes theirs whole); \`--resolve take\` restores theirs and discards your saved copy, first
saving any unsent edit in the document as a new copy, which it names; \`--resolve keep\` writes your saved body over theirs with
\`doc update\`, and is refused with nothing changed when your copy also differs in frontmatter,
since keep carries only the body, or when the document holds unsent words it would overwrite;
\`--resolve revise\` records the document as it is now, so edit it to the result you want first, and
is refused while the document equals its upstream version and does not hold your copy: after a merge
is pushed, or to drop a lost claim, use take, which then leaves the document unchanged.
Each removes one saved copy, oldest first; while a later copy waits, take leaves the document
alone. None commits or pushes: the next \`sync\` shares keep and revise. A file that is not a
document (a JSON snapshot, say) takes the same verbs by its full path, \`--doc feeds/a.json\`, byte
for byte: \`--inspect\` shows each side's size and sha256 and its text when it is UTF-8, keep writes
your saved bytes over the file (re-creating it if the teammate deleted it), and keep is refused
with nothing changed when the file holds changes that are neither side, or while a later copy of it
waits, since the newest copy has the last word. Keep restores your saved copy over whatever the
file holds now, including a newer teammate version a later sync brought in, so run \`--inspect\`
first. When a document id and a file share a name, the id means the document. A reserved file's
copy has no verbs: merge what you need by hand and delete the saved file.

\`sync --show-incoming <id>\` prints the board's incoming (upstream) version of one doc — the
state of \`origin/board\` as of the last fetch (it never fetches). Full doc-read semantics: large
parsed bodies truncate and point at \`--body-out <file>\` (body-only Markdown, directly safe for
\`doc update --body-file\`); \`--out <file>\` remains the exact whole-blob channel for documents
and arbitrary paths. A \`-\` destination streams only payload bytes to stdout with the receipt (or
any error envelope) on stderr. A doc absent upstream renders as an expected state, not an error.

If the push fails after a local commit already landed (offline, revoked/expired credentials, or a
locked repository), the receipt still reports what committed/pulled successfully — your work is
saved locally either way, and re-running sync retries the push. A push that loses a race to
another writer (non-fast-forward, including the remote's "incorrect old value" refusal) is not a
permission problem: sync re-fetches, rebases with the same converging mechanic, re-runs the gate,
and pushes again, up to 5 attempts in all, then exits 1 with \`details.reason: non-fast-forward\`.

A clone can declare a SYNC GATE: a command sync runs on the converged tree after rebasing onto
the remote board and before every push that sends commits (\`git config superbee.syncGate
'<command>'\`, any Git config scope; an empty value declares none; \`superbee.syncGateTimeoutSeconds\`
overrides the 600s timeout). It runs through the shell from the board root with
SUPERBEE_BOARD_BRANCH, SUPERBEE_BOARD_UPSTREAM_REF, SUPERBEE_BOARD_UPSTREAM_SHA (the remote tip
rebased onto), SUPERBEE_BOARD_HEAD_SHA (what would be pushed) and SUPERBEE_SYNC_ATTEMPT set. A
non-zero exit, a timeout, or any edit to the board holds the push: the work stays committed
locally and sync exits 5 with code GATE_FAILED and the gate's last output lines. Exactly the
judged commit is pushed. The command comes from Git configuration, never from board files, so
board content cannot choose the command; keep the gate's code outside the board too (a script
inside the board runs whatever a teammate last pushed). A gate must leave the board as it found
it: an untracked, non-ignored file it writes counts as an edit. The opt-in turn-end sync runs
the gate as well, inside the agent host's hook time limit, so keep a gate fast there.
\`--pull-only\` never runs it, and neither does \`--establish\`'s first publication of a board.
A hosted checkout runs the same declared gate after its pull and before anything is sent (see
below).

A board can also ride IN-TREE: \`.superbee/\` or legacy \`.agentstate-lite/\` committed WITH the code on the current
branch, with no dedicated \`board\` branch anywhere. That is a supported, read-side mode — sync
recognizes it and behaves accordingly: \`sync --pull-only\` fetches the branch's own tracking
upstream and reports incoming board doc changes (your normal \`git pull\` delivers them);
\`session-start\`/\`home\` show the same upstream awareness; \`--show-incoming <id>\` reads the
upstream version. Sharing YOUR board changes rides your normal commit/push — a full \`sync\`
refuses (it would have to publish the code branch itself) and \`sync --establish\` remains the
explicit conversion to a dedicated \`board\` branch. If the branch has no upstream (or a detached
HEAD), in-tree awareness honestly reports that there is no comparison basis rather than guessing.

Board-READING commands (\`list\`, \`doc read\`, \`status\`, \`home\`, \`link show\`) also keep a
provisioned board fresh opportunistically: when the board's awareness state is older than ~5
minutes, the read first runs the same fast-forward-only pull \`--pull-only\` uses (time-boxed to
~2s; never a rebase, never provisioning, silent on any failure) and then serves fresh state — so
the board checkout's HEAD can advance after a plain \`list\`. Reads never auto-push; sharing YOUR
changes is always this verb. Set SUPERBEE_NO_AUTOPULL to any non-empty value to disable the
auto-pull (note: "0" disables it too — the variable's PRESENCE is the switch) for CI or scripted
runs that must never touch the network.

\`--establish\` also handles the project whose \`.superbee/\` or legacy \`.agentstate-lite/\` folder is ALREADY COMMITTED
on the current branch: it creates the \`board\` branch carrying the folder's CURRENT files (files
only — the folder's history stays where it is), pushes it to origin with tracking, and prepares
ONE local commit on a new \`board-cleanup\` branch that removes the folder from the current branch
and gitignores it — you push that branch and open the PR yourself; nothing on the current branch
is pushed or changed. Until that PR merges the old committed folder is a frozen snapshot: sync no
longer updates it, so treat it as read-only. Without \`--yes\`, the committed case prints a
preview (a dry run, including the rollout note to send teammates) and changes nothing. It refuses
while the selected bundle folder has uncommitted changes, when the current branch is behind origin on
commits touching the folder (pull first — a teammate's board commit must never be stranded on
the frozen copy), when origin is unreachable (the freshness check and the push both need it),
and when any \`board/...\` branch exists locally or on the remote (git cannot create a \`board\`
branch alongside them). It reports 'already established' (exit 0) once a board branch exists on
origin — with state-aware guidance, including re-creating the folder-removal commit when an
interrupted run left it missing. Coordinate first: every board writer syncs (at minimum commits)
their board work before anyone establishes.

Two edge states are ACCEPTED rather than auto-resolved. (1) On a case-insensitive filesystem, a
committed folder whose name differs from \`.superbee\` only by case (a state this CLI never
creates) can misroute establishment — rename it to the exact lowercase spelling first. (2) Deleting
the remote \`board\` branch in the middle of the both-worlds window (a deliberate, destructive,
out-of-band act) leaves the prepared cleanup PR pointing at a board that no longer exists — do not
merge that PR; re-run \`sync --establish\` to publish the board again first.

Options:
  --pull-only          Only fast-forward from origin (never rebase); skip commit + push
  --establish          Explicitly publish this project's bundle as its shared board (a folder
                       already committed on the branch is handled too — preview first)
  --yes                Execute the committed-folder establishment (without it, that case prints
                       a preview and changes nothing; the uncommitted case never needs it)
  --show-incoming <id> Print the upstream (origin/board) version of one doc, as of the last fetch
  --out <file>         With --show-incoming: write the raw bytes to <file> ('-' = raw to stdout)
  --body-out <file>    With --show-incoming: write only a parsed doc body ('-' = body to stdout)
  --inspect --doc <id|path>
                       Show a saved conflict: your saved version and the teammate's
                       (--inspect <id> is an alias; --out <file> writes theirs whole). A file
                       that is not a document is named by its full path, e.g. feeds/a.json
  --resolve keep|take|revise --doc <id|path>
                       Settle a saved conflict: keep writes yours (a document's body with doc
                       update, any other file byte for byte), take keeps theirs, revise keeps
                       the file as you edited it; sync then pushes it
  --dir <path>         Directory to run sync from (default: the cwd) — must be inside a git repo
  --limit <n>          Cap the incoming-delta row list to <n> rows (default: 20; 0 = unlimited)
  --json               Emit compact JSON instead of TOON
  -h, --help           Show this help
`;

/** AXI list-cap default: 20 rows unless `--limit` overrides it (0 = unlimited). */
const DEFAULT_LIMIT = 20;

/** The bundle exists locally and origin was successfully checked for a shared board. */
export const SYNC_LOCAL_ONLY_MESSAGE =
  "local-only board — no shared board branch exists, so there is nothing to pull or push";

export function syncLocalOnlyNote(inv: CommandPrefix, remote: "absent" | "no_origin" = "absent"): string {
  if (remote === "no_origin") {
    return (
      "a supported mode: every local command works, and your board changes stay on this machine " +
      "(sync committed nothing). This repository has no origin remote, so there is no shared board to join. " +
      `To share this one, add a remote with \`git remote add origin <url>\`, then run \`${inv} sync --establish\`. ` +
      "Teammates then use sync to join."
    );
  }
  return (
    "a supported mode: every local command works, and your board changes stay on this machine " +
    `(sync committed nothing). The existing remote repository is visible and has no board branch, ` +
    "so repository creation permission is irrelevant. With explicit publication consent, " +
    `repository-specific push capability, and branch-create policy clearance, run \`${inv} sync --establish\`; ` +
    "the push is the decisive write test. Teammates then use sync to join."
  );
}

export const SYNC_REMOTE_STATE_UNKNOWN_MESSAGE =
  "shared board state unknown — origin could not be checked, so sync cannot tell whether a remote board exists";

export function syncRemoteStateUnknownNote(inv: CommandPrefix, hasLocalBundle: boolean): string {
  const local = hasLocalBundle
    ? "your local bundle remains usable and sync committed nothing. "
    : "sync changed nothing. ";
  return local +
    "The repository and board remain unknown: verify the exact origin URL, network, active " +
    `HTTPS/SSH identity, visibility, and repository Read access, then retry \`${inv} sync\`. ` +
    "A shared board may already exist; do not establish while its state is unknown.";
}

// ── the in-tree board (read-side mode) ─────────────────────────────────────────

/** The in-tree board's one-line identity, naming the actual recognized conventional directory. */
export function syncInTreeBoardLine(bundleDir: string): string {
  return `in-tree — board docs ride the current code branch (${bundleDir}/ is committed with the code)`;
}
export const SYNC_IN_TREE_BOARD_LINE = syncInTreeBoardLine(BUNDLE_DIR);

/** The explicit "no comparison basis" state (upstream decision table: report nothing, honestly). */
export const SYNC_IN_TREE_NO_BASIS = "no-comparison-basis";

/**
 * "N incoming board changes not yet in this checkout — run 'git pull' to get them" — the receipt's
 * own rendering of the same template home's `inTreePullHintLine` uses, kept as ONE row
 * (`line.home.in-tree.pull-hint`) and looked up from both sites.
 */
export function inTreePullHint(behind: number): string {
  return syncOutcomeLine("line.home.in-tree.pull-hint", { n: behind });
}

/** The in-tree `--pull-only` up-to-date state (nothing upstream this checkout lacks). */
export const SYNC_IN_TREE_CURRENT = "checkout is current with upstream";

// ── the phase inputs/results ──────────────────────────────────────────────────

/** An op's budget: its ordinary bound, cut to what is left before the caller's deadline. */
function networkBudget(run: SyncRun, ordinaryMs: number): number {
  const deadline = run.deps.networkDeadline;
  // At least 1 ms: a past deadline must still fail fast, and a timeout of 0 would mean no limit.
  return deadline === undefined ? ordinaryMs : Math.max(1, Math.min(ordinaryMs, deadline - Date.now()));
}

/** The per-run inputs every phase shares, assembled once by {@link syncCommand}. */
interface SyncRun {
  dir: string; inv: CommandPrefix; mode: OutputMode; limit: number; pullOnly: boolean;
  stdout: (s: string) => void; deps: Partial<SyncCliDeps>;
  owner?: BoundBoardOwner;
  route?: ResolvedLocalRoute;
  /** The `--dir` as typed, for a follow-up command that must run from anywhere the person is. */
  dirFlag?: string;
  /** Lost claim races this run settled, reported once on whatever receipt it ends with. */
  settledClaims?: SettledClaim[];
}

/** The arg-parse phase's dispatch decision. */
type SyncDispatch =
  | { kind: "help" }
  | { kind: "show-incoming"; id: string; values: { out?: string; "body-out"?: string; dir?: string; json?: boolean }; route?: ResolvedLocalRoute }
  | { kind: "run"; options: Pick<SyncRun, "dir" | "dirFlag" | "mode" | "limit" | "pullOnly" | "owner" | "route">; establish: boolean; yes: boolean };

/**
 * The provision phase's result: the board checkout this run operates on, and the one branch it syncs.
 * Every later step names that branch, so a checkout moved mid-run stops the run instead of
 * redirecting it.
 */
interface SyncBoard extends SyncedBoard { outcome: ProvisionOutcome }

/**
 * Refuse a board that carries the moved-to-hosted marker (`publish --to hosted` wrote it). With
 * `fetch` (the entry check, before anything is committed), origin is fetched first, and a board
 * moved back passes: origin holds the commit that added the marker but no longer the marker (it
 * was reverted), so this run's pull brings that in. Offline, the marker here stands. A marker whose
 * commit origin never received is refused with the push that finishes the move.
 */
function refuseMovedBoard({ boardPath, branch }: SyncBoard, fetch = false): void {
  const marker = readMovedMarker(boardPath);
  if (marker === null) return;
  const fetched = fetch ? fetchOrigin(boardPath) : true;
  const where = markerOnOrigin(boardPath, branch);
  if (fetch && fetched && where === "moved_back") return;
  throw movedBoardRefusal(boardPath, marker, { commits: unpushedCount(boardPath, branch) ?? 0, uncommitted: countUncommitted(boardPath) }, where === "unpushed" ? { markerUnpushed: boardPath } : {});
}

/**
 * Where origin's board (as last fetched) stands on this folder's marker: `moved_back` when origin
 * holds the commit that added it but not the marker, `unpushed` when origin lacks that commit, and
 * `on_origin` or `unknown` otherwise (no origin, or a marker no commit here added).
 */
function markerOnOrigin(boardPath: string, branch: string): "on_origin" | "moved_back" | "unpushed" | "unknown" {
  const origin = resolveOriginRef(boardPath, branch);
  if (origin === null) return "unknown";
  const added = runGit(boardPath, ["log", "-1", "--format=%H", "--diff-filter=A", `refs/heads/${branch}`, "--", MOVED_MARKER_FILE]);
  const commit = added.status === 0 ? added.stdout.trim() : "";
  if (commit === "") return "unknown";
  if (runGit(boardPath, ["merge-base", "--is-ancestor", commit, origin]).status !== 0) return "unpushed";
  return runGit(boardPath, ["cat-file", "-e", `${origin}:${MOVED_MARKER_FILE}`]).status === 0 ? "on_origin" : "moved_back";
}

/** Pre-pull baselines: the stored cursor and the refs captured BEFORE this run's commit/fetch. */
interface SyncBaseline { storedCursor: SyncCursor | null; startHead: string; preFetchOriginRef: string | null }

/** The full-sync origin delta and the separate cursor-based awareness delta. */
interface SyncDelta { originDelta: DocChange[]; changes: DocChange[]; reanchorNote?: string }

/**
 * The in-tree sync flow: full sync REFUSES with truthful guidance (structured, `details.state:
 * "in-tree"` — consumers discriminate on the state, never the code alone); `--pull-only` degrades
 * to FETCH-AND-REPORT — the same `inTreeFetchAndRecord` step session-start budgets, here with the
 * interactive posture (a failed fetch throws its classified error instead of degrading silently).
 * Delivery is always the user's own `git pull`; the working tree is never touched on any path.
 */
async function syncInTree(run: SyncRun): Promise<void> {
  const top = repoTopLevel(run.dir);
  if (!top) throw new CliError("RUNTIME", "not inside a git repository");
  const bundleDir = committedBundleAtHead(top)?.bundleDir ?? bundleDirNameForProject(top);
  const boardPath = path.join(top, bundleDir);
  assertBundleOutsidePrivateState(boardPath);

  if (!run.pullOnly) {
    const hasOrigin = runGit(top, ["remote", "get-url", BOARD_REMOTE]).status === 0;
    throw syncOutcomeError("in-tree.sync-refusal", { inv: run.inv, boardPath, hasOrigin });
  }

  const key = resolveBundleKey(boardPath);
  // A confirmed board exists for this repo — same marker contract as the branch-mode pull steps.
  await defaultSyncStore.refreshMarker(key);

  const result = await inTreeFetchAndRecord(defaultSyncStore, top, key, bundleDir);
  if (result.state === "fetch-failed") throw result.failure; // classified; maps at the boundary

  const rec: Record<string, unknown> = { board: syncInTreeBoardLine(bundleDir) };
  if (result.state === "no-upstream") {
    rec.state = SYNC_IN_TREE_NO_BASIS;
    rec.note = syncOutcomeLine("line.in-tree.no-basis", { reason: result.reason });
  } else if (result.state === "unusable-upstream") {
    rec.state = SYNC_IN_TREE_NO_BASIS;
    rec.note = syncOutcomeLine("line.in-tree.no-basis", { reason: "unusable-upstream", ref: result.ref });
  } else {
    rec.upstream = result.upstreamRef;
    rec.incoming = cap(toIncomingRows(result.changes), run.limit);
    const notes: string[] = [];
    if (result.reanchored) notes.push(REANCHOR_NOTE);
    notes.push(result.behind > 0 ? inTreePullHint(result.behind) : SYNC_IN_TREE_CURRENT);
    rec.note = notes.join("; ");
  }
  const hookHint = await hookInstallHintOnce(key, run.inv, run.deps.hookInstalled);
  if (hookHint) rec.hint = hookHint;
  // An in-tree bundle rides the code branch: this reports what is incoming, and moves nothing.
  run.stdout(render(withSyncEnvelope(rec, syncEnvelope("git")), run.mode));
}

/**
 * The sync command entry — and the git tier's CLI COMMAND BOUNDARY: any typed `BoardGitError`
 * that reaches this edge maps through THE one `cliErrorFromBoardGit` layer, so callers (the bin
 * wrapper, tests) always observe `CliError` with the exact envelope/exit the tier produced.
 */
export async function sync(argv: string[], deps: Partial<SyncCliDeps> = {}): Promise<void> {
  const stderr = deps.stderr ?? ((s: string) => void process.stderr.write(s));
  let warned = false;
  const run = async (): Promise<void> => {
    try {
      await withOptionalBoardState(() => syncCommand(argv, deps), (error) => {
        if (warned) return;
        warned = true;
        const message = error instanceof Error ? error.message : String(error);
        const help = error instanceof CliError && error.help ? ` ${error.help}` : "";
        stderr(`superbee: warning: Git board state was unavailable. ${message}.${help}\n`);
      });
    } catch (err) {
      const error = isBoardGitError(err) ? cliErrorFromBoardGit(err) : err;
      if (!(error instanceof CliError) || error.details?.state !== "board-branch-moved") throw error;
      throw new CliError(error.code, error.message, {
        details: error.details,
        help: `check out '${error.details.branch}' in ${error.details.path}, then ${cliInvocation()} sync`,
      });
    }
  };
  if (!requestsShowIncomingStdoutByteChannel(argv)) {
    await run();
    return;
  }

  // Reserve stdout from RAW argv, before parsing, bundle resolution, or Git. Otherwise an early
  // usage failure can put an error envelope where the caller expects only document/body bytes.
  // Deeper show-incoming errors already carry `handled`; honoring it here prevents double emission.
  try {
    await run();
  } catch (err) {
    const { envelope, handled } = toExit(err);
    if (!handled) stderr(renderErrorEnvelope(envelope));
    throw handled ? err : asHandled(err);
  }
}

/** True when raw sync argv reserves stdout for show-incoming bytes (split and --flag=- forms). */
function requestsShowIncomingStdoutByteChannel(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--out" || arg === "--body-out") && argv[i + 1]?.trim() === "-") return true;
    if (arg?.startsWith("--out=") && arg.slice("--out=".length).trim() === "-") return true;
    if (arg?.startsWith("--body-out=") && arg.slice("--body-out=".length).trim() === "-") return true;
  }
  return false;
}

/**
 * `--inspect` names its document with `--doc <id>`, like `--resolve`; `--inspect <id>` is kept
 * as an alias. A bare `--inspect` (last, or followed by another flag) is read as an empty value,
 * which the hosted parse replaces with `--doc`.
 */
function bareInspect(argv: string[]): string[] {
  return argv.map((token, index) => (token === "--inspect" && (index + 1 === argv.length || argv[index + 1]!.startsWith("-")) ? "--inspect=" : token));
}

/**
 * The one parse of `sync` argv, for both kinds of target: a Git board (below) and a hosted
 * checkout (`../../hosted/sync.ts`, which owns `--inspect`, `--resolve` and `--doc`).
 */
export function parseSyncArgs(argv: string[]) {
  return parseLeafOrUsage(
    () =>
      parseArgs({
        args: bareInspect(argv),
        options: {
          "pull-only": { type: "boolean" },
          establish: { type: "boolean" },
          "show-incoming": { type: "string" },
          migrate: { type: "boolean" },
          yes: { type: "boolean" },
          out: { type: "string" },
          "body-out": { type: "string" },
          dir: { type: "string" },
          limit: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
          inspect: { type: "string" },
          resolve: { type: "string" },
          doc: { type: "string" },
          "accept-deletes": { type: "string" },
          "restore-deletes": { type: "boolean" },
          "take-host-deletions": { type: "string" },
          "replace-links": { type: "string" },
          "max-documents": { type: "string" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.sync,
  );
}

/** The arg-parse phase: flag validation (usage refusals in their pinned order) and dispatch. */
async function parseSyncInvocation(argv: string[], inv: CommandPrefix): Promise<SyncDispatch> {
  const { values } = parseSyncArgs(argv);
  if (values.help) return { kind: "help" };
  if (values.establish && syncExistingGitBoardsOnly()) {
    throw new CliError("RUNTIME", "Use WSL2 to establish a Git board. Native Windows can sync an existing board.");
  }
  if (values.inspect !== undefined || values.resolve !== undefined || values.doc !== undefined || values["accept-deletes"] !== undefined || values["restore-deletes"] !== undefined || values["take-host-deletions"] !== undefined || values["replace-links"] !== undefined) {
    // `superbee sync` routes the conflict verbs (both homes) and the hosted-only verbs before the
    // Git sync runs; only a caller that invokes the Git sync directly reaches this.
    throw new CliError("USAGE", `--inspect, --resolve and --doc are handled by '${inv} sync' (the one conflict grammar for Git boards and hosted checkouts); --accept-deletes, --restore-deletes, --take-host-deletions and --replace-links apply to a hosted checkout only`, {
      help: `${inv} sync --inspect --doc <id>`,
    });
  }

  // `--migrate` is a RETIRED spelling: `--establish` subsumed the committed-folder case. The flag
  // stays recognized so old muscle memory gets a pointer instead of a generic unknown-option error.
  if (values.migrate) {
    throw new CliError(
      "USAGE",
      "--migrate was retired — 'sync --establish' now handles a committed .superbee/ or legacy .agentstate-lite/ folder " +
        "too (preview first; --yes executes)",
      { help: `${inv} sync --establish` },
    );
  }
  if (values.yes && !values.establish) {
    throw new CliError("USAGE", "--yes only applies to sync --establish (it confirms the committed-folder case)", {
      help: `${inv} sync --establish --yes`,
    });
  }

  // `--show-incoming <id>` is the conflict VIEWER — a pure read of the last-fetched origin/board
  // state, dispatched before any of the sync flow (it never provisions, commits, pulls or pushes).
  if (values["show-incoming"] !== undefined) {
    const id = values["show-incoming"].trim();
    if (!id) {
      throw new CliError("USAGE", "--show-incoming was given an empty value — pass a doc id (or a reserved path like log.md)", {
        help: `${inv} sync --show-incoming <id>`,
      });
    }
    if (values["pull-only"]) {
      throw new CliError("USAGE", "--show-incoming and --pull-only cannot be combined — the viewer never pulls");
    }
    if (values.establish) {
      throw new CliError("USAGE", "--show-incoming and --establish cannot be combined");
    }
    const outValue = values.out;
    const bodyOutValue = values["body-out"];
    const outPresent = outValue !== undefined;
    const bodyOutPresent = bodyOutValue !== undefined;
    if (outPresent && bodyOutPresent) {
      throw new CliError(
        "USAGE",
        "--out and --body-out cannot be combined — each reserves one output channel",
        { help: `${inv} sync --show-incoming ${commandToken(id)} --body-out (<path> | -)` },
      );
    }
    if (outValue !== undefined && outValue.trim() === "") {
      throw new CliError(
        "USAGE",
        "--out was given an empty value — pass a file path or '-' for stdout.",
        { help: `${inv} sync --show-incoming ${commandToken(id)} --out (<path> | -)` },
      );
    }
    if (bodyOutValue !== undefined && bodyOutValue.trim() === "") {
      throw new CliError(
        "USAGE",
        "--body-out was given an empty value — pass a file path or '-' for stdout.",
        { help: `${inv} sync --show-incoming ${commandToken(id)} --body-out (<path> | -)` },
      );
    }
    let route: ResolvedLocalRoute | undefined;
    if (values.dir === undefined && await resolveProjectBinding(process.cwd())) {
      route = await resolveLocalBundleRoute(undefined);
    }
    return { kind: "show-incoming", id, values, ...(route ? { route } : {}) };
  }
  if (values.out !== undefined) {
    throw new CliError("USAGE", "--out only applies to sync --show-incoming <id>", {
      help: `${inv} sync --show-incoming <id> --out <file>`,
    });
  }
  if (values["body-out"] !== undefined) {
    throw new CliError("USAGE", "--body-out only applies to sync --show-incoming <id>", {
      help: `${inv} sync --show-incoming <id> --body-out <file>`,
    });
  }
  if (values.establish && values["pull-only"]) {
    throw new CliError(
      "USAGE",
      "--establish and --pull-only cannot be combined — establishing always publishes",
    );
  }

  let limit = DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    const raw = values.limit.trim();
    if (!/^\d+$/.test(raw)) {
      throw new CliError("USAGE", "--limit must be a non-negative integer (0 = unlimited)");
    }
    limit = Number(raw);
  }

  // The run directory answers to the relation HERE — before retargeting, provisioning, or any Git
  // probe. The binding route below is the sole exception: it resolves once, proves an owner if any,
  // and then carries only that frozen capability. Without this guard a private root exits 0 with
  // `nothing to sync`, reporting absence where the honest answer is the conflict.
  // Ordered after argv validation so a USAGE error still wins.
  assertSearchDirOutsidePrivateState(path.resolve(values.dir ?? process.cwd()));

  // A bare project binding is an exact board-owner selection, not a hint for the cwd routing
  // below. Validate it before retarget/heal/channel/provision can spawn Git in the public
  // checkout, then carry only the frozen capability through all remaining phases.
  //
  // The one binding shape that is NOT frozen away from provisioning: a target that is its own
  // repository's conventional board path. That names exactly the board the ordinary flow owns for
  // this checkout, so an absent target (a fresh clone of a shared board) provisions and a
  // local-only bundle establishes from the repository top. A target that already IS the linked
  // board worktree still routes through its proven owner.
  let route: ResolvedLocalRoute | undefined;
  let ownBoardRoot: string | undefined;
  if (values.dir === undefined) {
    const binding = await resolveProjectBinding(process.cwd());
    if (binding) {
      ownBoardRoot = (await ownConventionalBoardRoot(binding)) ?? undefined;
      // A linked worktree cannot provision the repository's one board checkout a second time, and
      // a board registered to a missing worktree must be pruned first; give the resolver's recovery
      // instead of a provisioning attempt that can only fail.
      if (ownBoardRoot !== undefined) {
        const blocked = await boundBoardWorktreeError(binding);
        if (blocked) throw blocked;
      }
      // An absent or empty own board path is exactly what provisioning fills; the resolver refuses
      // to open it (its recovery is this very sync), so only an occupied path routes through it.
      if (ownBoardRoot === undefined || (existsSync(binding.target) && !(await emptyDirectory(binding.target)))) {
        route = await resolveLocalBundleRoute(undefined);
      }
      if (ownBoardRoot !== undefined && route?.kind === "bound-local") route = undefined;
    }
  }
  const boundOwner = route?.kind === "bound-board" ? route.owner : undefined;
  const owner = route?.kind === "bound-board" && route.readiness === "ready" ? route.owner : undefined;

  // Standing inside the board worktree retargets to the enclosing project so provisioning's
  // idempotent path resolves the REAL board (see retargetBoardInterior).
  const dir = boundOwner?.ownerRoot
    ?? ownBoardRoot
    ?? (route?.kind === "bound-local" ? route.target.root : retargetBoardInterior(values.dir ?? process.cwd()));
  return {
    kind: "run",
    options: {
      dir, ...(values.dir !== undefined ? { dirFlag: values.dir } : {}), pullOnly: Boolean(values["pull-only"]), limit, mode: resolveMode(values),
      ...(owner ? { owner } : {}), ...(route ? { route } : {}),
    },
    establish: Boolean(values.establish),
    yes: Boolean(values.yes),
  };
}

/** The provision phase: owns known-remote-absence vs failed-remote-check; empty states render here (null). */
async function provisionPhase(run: SyncRun): Promise<SyncBoard | null> {
  if (run.owner) {
    // The binding proof already established the exact private board worktree. Provisioning is a
    // public-cwd discovery/healing mechanism and is categorically unavailable to a bound run.
    return {
      boardPath: run.owner.bundleRoot, key: run.owner.stateKey, branch: run.owner.boardBranch,
      outcome: { kind: "already", boardPath: run.owner.bundleRoot },
    };
  }
  const emptyState = (rec: Record<string, unknown>): null => {
    run.stdout(render(withSyncEnvelope(rec, syncEnvelope("local")), run.mode));
    return null;
  };
  const outcome = provisionBoardWorktree(run.dir, { allowLocalBranch: false, ensureIgnore: true });
  if (outcome.kind === "local_board") {
    throw outcome.remoteExists
      ? syncOutcomeError("sync.local-board.remote-exists", { inv: run.inv })
      : syncOutcomeError("sync.local-board.unpublished", { inv: run.inv });
  }
  if (outcome.kind === "no_repo") {
    return emptyState({ sync: "nothing to sync" });
  }
  if (outcome.kind === "no_board") {
    const hasLocalBundle = hasLocalOnlyBundle(run.dir);
    if (outcome.remoteState === "unknown") {
      return emptyState({
        sync: SYNC_REMOTE_STATE_UNKNOWN_MESSAGE,
        note: syncRemoteStateUnknownNote(run.inv, hasLocalBundle),
      });
    }
    if (hasLocalBundle) {
      return emptyState({ sync: SYNC_LOCAL_ONLY_MESSAGE, note: syncLocalOnlyNote(run.inv, outcome.remoteState) });
    }
    return emptyState({ sync: "nothing to sync" });
  }
  const boardPath = outcome.boardPath;

  // The entry check skipped a worktree whose pointers were stale; they resolve now.
  if (outcome.kind === "repaired") {
    const wedged = wedgedBoardRebase(run.dir);
    if (wedged !== null) throw withProvisionAnnouncement(toCliError(rebaseInProgress(wedged), "rebase"), outcome);
  }

  return { boardPath, key: resolveBundleKey(boardPath), outcome, branch: (outcome.kind === "already" && outcome.branch) || BOARD_BRANCH };
}

/**
 * The baseline phase. The BOARD-PENDING MARKER is refreshed FIRST: provisioning just CONFIRMED a
 * board exists for this repo — exactly the marker's meaning — so one write covers every path out
 * of this run. Then the diff baselines: origin/board's OWN ref as this run understood it BEFORE
 * its own fetch — captured before the commit and pull phases, so it can never include anything local.
 */
async function baselinePhase(board: SyncBoard, entryOriginRef: string | null): Promise<SyncBaseline> {
  await defaultSyncStore.refreshMarker(board.key);
  const storedCursor = await defaultSyncStore.readCursor(board.key);
  const startHead = boardTip(board.boardPath, board.branch);
  const preFetchOriginRef = board.outcome.kind === "already" && board.outcome.originBaseline
    ? board.outcome.originBaseline
    : entryOriginRef;
  return { storedCursor, startHead, preFetchOriginRef };
}

/** The commit phase (skipped for `--pull-only`): stage-and-commit, recording self actors. */
async function commitPhase(run: SyncRun, board: SyncBoard): Promise<CommitResult> {
  if (run.pullOnly) return { committed: false, docs: [] };
  return withSyncRootLock(board.boardPath, () => commitLocal(run, board));
}

/** Stage and commit the worktree, recording self actors. The caller holds the root lock. */
async function commitLocal(run: SyncRun, board: SyncBoard): Promise<CommitResult> {
  // F8: private state copied into the bundle is refused before anything is staged or committed.
  refuseOutgoingWorktreePrivateState(board.boardPath, "sync", `${run.inv} sync`);
  let deletedBy: string | undefined;
  try { deletedBy = resolveActor(undefined); } catch { /* a blank actor variable never blocks a sync */ }
  const commitResult = stageAndCommit(board.boardPath, { branch: board.branch, ...(deletedBy === undefined ? {} : { deletedBy }) });
  if (commitResult.committed && commitResult.docs.length > 0) {
    // The actors THIS clone just committed are recorded per-clone, so the
    // home render can filter self-authored rows out of the human "since" count.
    await defaultSyncStore.recordSelfActors(board.key, commitResult.docs.map((d) => d.actor));
  }
  return commitResult;
}

/**
 * The pull phase. Full sync replays local commits with the CONVERGING conflict mechanic (keep
 * upstream, export local, then move the board folder once); `--pull-only` ff-only-merges (NEVER
 * rebases, see the module header). A conflicted run is a CONFLICT(5) terminal even though the
 * board MOVED: the push is deliberately SKIPPED — the documented reconcile chain's next
 * `sync` commits the merged version and pushes everything in one pass. Any post-commit failure
 * composes the "work is saved" framing and the honest cache write via
 * {@link throwPostCommitFailure}.
 */
async function pullPhase(
  run: SyncRun, board: SyncBoard, commitResult: CommitResult,
): Promise<DocChange[] | null | undefined> {
  const { boardPath, outcome, branch } = board;
  if (run.pullOnly) {
    const result = await withSyncRootLock(boardPath, () => ffPullWithHeads(boardPath, branch));
    if (result.swallowed) {
      requireBoardBranch(boardPath, branch);
      const refusal = result.blockedBy === undefined
        ? ffSwallowToError(result.swallowed, run.inv, boardPath)
        : toCliError(ignoredFileError(result.blockedBy), "merge");
      throw withProvisionAnnouncement(refusal, outcome);
    }
    return checkoutDocsBetween(boardPath, result.heads);
  }
  await convergingRebase(run, board, commitResult);
  return undefined;
}

/**
 * Fetch and replay onto the remote board with the converging conflict mechanic — the full sync's
 * pull, and the re-pull after a lost push race. A conflict is the CONFLICT(5) terminal; nothing
 * is pushed after it.
 */
async function convergingRebase(run: SyncRun, board: SyncBoard, commitResult: CommitResult): Promise<void> {
  const { boardPath, key, outcome, branch } = board;
  // Every failure composes in one order: withProvisionAnnouncement, then throwPostCommitFailure.
  const fail = (err: CliError): Promise<never> =>
    throwPostCommitFailure(withProvisionAnnouncement(err, outcome), commitResult.committed, board);
  let rebaseOutcome: Exclude<FetchRebaseResolvingOutcome, { status: "edited" }>;
  try {
    // The fetch moves no worktree file, so only the steps after it hold the root lock writes take.
    fetchBoard(boardPath, networkBudget(run, NETWORK_TIMEOUT_MS));
    rebaseOutcome = await withSyncRootLock(boardPath, async () => {
      const dir = defaultSyncStore.exportsDir(key);
      for (let attempt = 1; ; attempt += 1) {
        // An editor can save at any moment, and a write can land while the root lock is free for the
        // fetch. The board never moves over a newer save, so each joins this run's commit first.
        const late = await commitLocal(run, board);
        if (late.committed) {
          commitResult.committed = true;
          // One receipt row per document: a later commit's change to it replaces the earlier one.
          const lateIds = new Set(late.docs.map((doc) => doc.docId));
          commitResult.docs = [...commitResult.docs.filter((doc) => !lateIds.has(doc.docId)), ...late.docs];
          commitResult.sha = late.sha;
        }
        const moved = rebaseResolving(boardPath, dir, (save) => saveBoardConflictCopy(dir, boardPath, save), branch);
        if (moved.status !== "edited") return moved;
        if (late.held) throw heldWhilePulling(late.held);
        // Nothing was left to commit, so what stops the move is not an edit.
        if (attempt > 1 && !late.committed && moved.refusal) throw moved.refusal;
        if (attempt === SYNC_MOVE_ATTEMPTS) {
          throw new CliError("RUNTIME", `files in the board folder kept changing while sync ran, so it stopped before updating them (${attempt} attempts); nothing was overwritten`, {
            details: { reason: "folder_kept_changing", attempts: attempt, retryable: true },
            help: `${run.inv} sync`,
          });
        }
      }
    });
  } catch (rawErr) {
    throw await fail(withUpstreamHelp(toCliError(rawErr, "rebase"), run.inv));
  }
  if (rebaseOutcome.status === "resolved") {
    throw await fail(await buildConvergeError(board, rebaseOutcome.conflicts, run.inv, run.limit));
  }
  if (rebaseOutcome.status === "no_upstream") {
    // First publication is ALWAYS explicit. A local branch name or an index.md file is evidence
    // of neither user consent nor transaction provenance; inferring either here can publish an
    // unrelated private branch. `--establish` owns snapshot, publish, and recovery.
    throw await fail(syncOutcomeError("sync.full.no-upstream", { inv: run.inv }));
  }
}

/**
 * The receipt follows the checkout for pull-only and the origin ref for full sync, whose
 * rebase also moves local commits. The cache follows the awareness cursor and includes
 * self-authored rows, which the human-facing render can filter.
 * Prefer the STORED cursor; an absent or foreign-tier cursor falls back to the board's OWN
 * pre-sync HEAD, so a teammate's very first sync still reports everything that just arrived. A
 * stored cursor whose object no longer exists (history rewritten under it) re-anchors: the honest
 * note, an empty delta (unknowable across a rewrite), the cursor advanced to now — never fatal.
 */
async function deltaPhase(
  board: SyncBoard, baseline: SyncBaseline, trackOrigin = true,
): Promise<SyncDelta> {
  const { boardPath, key, branch } = board;
  // A pull can remove a named board's declaration, which refuses it here.
  if (branch !== BOARD_BRANCH) boardBranchOf(boardPath);
  const originDelta = trackOrigin
    ? originDocsBetween(boardPath, baseline.preFetchOriginRef, resolveOriginRef(boardPath, branch))
    : [];

  const { storedCursor } = baseline;
  const cursorToken =
    storedCursor && storedCursor.tier === "git" && typeof storedCursor.token === "string"
      ? storedCursor.token
      : undefined;
  const postPullHead = boardTip(boardPath, branch);
  const delta = changesSince(boardPath, cursorToken ?? baseline.startHead, postPullHead);
  if (delta.ok) {
    await defaultSyncStore.writeCursor(key, { tier: "git", token: postPullHead });
    return { originDelta, changes: delta.changes };
  }
  await defaultSyncStore.recordReanchor(
    key,
    { tier: "git", token: postPullHead },
    { unpushedCount: unpushedCount(boardPath, branch) ?? 0, uncommittedCount: countUncommitted(boardPath) },
  );
  return { originDelta, changes: [], reanchorNote: REANCHOR_NOTE };
}

/** Commit-and-move rounds per pull: the first, plus one for each time a newer save stopped the move. */
const SYNC_MOVE_ATTEMPTS = 5;

/** A document saved while sync ran cannot be committed, and a teammate changed it too. */
function heldWhilePulling(held: readonly HeldDocument[]): CliError {
  const files = held.map((doc) => doc.relPath).join(", ");
  return new CliError("CONFLICT", `${files} changed while sync ran and its YAML frontmatter does not parse, so sync left it in place and did not pull`, {
    details: { held: held.map((doc) => doc.id) },
    help: `fix the lines between the --- markers of ${files}, then re-run sync`,
  });
}

/** Push attempts per sync: the first, plus re-fetch/rebase/re-gate retries after lost races. */
export const SYNC_PUSH_ATTEMPTS = 5;

/** A short randomized pause before a retry, so two writers that lost to each other desynchronize. */
function raceBackoffMs(attempt: number): number {
  return Math.floor(250 * attempt + Math.random() * 750 * attempt);
}

/**
 * The push phase (skipped for `--pull-only`). Before each push that sends commits, the clone's
 * declared sync gate (Git config `superbee.syncGate`) judges the converged tree; a failing gate
 * holds the push with the work committed locally (GATE_FAILED, exit 5). A push that loses a race
 * to another writer (non-fast-forward) re-fetches, rebases with the converging mechanic, re-runs
 * the gate, and pushes again, up to {@link SYNC_PUSH_ATTEMPTS} attempts. A push failure AFTER a
 * successful commit+pull gets a PARTIAL envelope LEADING with the safety message, then throws
 * `asHandled` so the bin wrapper sets the exit code without a second (conflicting) error envelope.
 */
async function pushPhase(
  run: SyncRun, board: SyncBoard, commitResult: CommitResult, delta: SyncDelta, baseline: SyncBaseline,
): Promise<{ commits: number; documents: number; delta: SyncDelta; gate?: Record<string, unknown> }> {
  if (run.pullOnly) return { commits: 0, documents: 0, delta };
  const { boardPath, branch } = board;
  const gate = declaredSyncGate(boardPath);
  let gateDetails: Record<string, unknown> | undefined;
  for (let attempt = 1; ; attempt += 1) {
    // One head per attempt, the board branch's own: the gate judges it, the counts describe it, and
    // exactly it is pushed.
    const head = boardTip(boardPath, branch);
    const origin = resolveOriginRef(boardPath, branch);
    const counted = unpushedCount(boardPath, branch);
    const ahead = counted ?? 0;
    // The documents the push sends: every one the unpushed commits change, this run's or earlier.
    const outgoing = ahead > 0 ? new Set(originDocsBetween(boardPath, origin, head).map((change) => change.docId)).size : 0;
    // F8's backstop on exactly what this push sends, including commits made by hand: refused
    // before the gate runs or anything leaves the machine.
    if (counted === null || ahead > 0) {
      refuseOutgoingCommitsPrivateState(boardPath, head, {
        operation: "sync",
        rerun: `${run.inv} sync`,
        base: origin === null ? null : `${BOARD_REMOTE}/${branch}`,
      });
    }
    try {
      requireBoardBranch(boardPath, branch);
    } catch (err) {
      const moved = withProvisionAnnouncement(toCliError(err, "push"), board.outcome);
      await writeAwarenessCache(board, delta.changes, delta.reanchorNote);
      throw new CliError(moved.code, commitResult.committed ? pushFailureMessage(moved) : moved.message, { details: moved.details });
    }
    // An unknown count is gated too: the gate is skipped only when nothing is known to be sent.
    if (gate && (counted === null || ahead > 0)) {
      const judged = await runSyncGate(boardPath, { branch, head, upstreamSha: origin ?? "" }, gate, attempt);
      if (!judged.passed) await failGate(run, board, commitResult, delta, judged.reason ?? "failed", judged.details);
      gateDetails = judged.details;
    }
    try {
      push(boardPath, head, branch, networkBudget(run, PUSH_TIMEOUT_MS));
      return { commits: ahead, documents: outgoing, delta, ...(gateDetails ? { gate: gateDetails } : {}) };
    } catch (err) {
      const classified = withSharingDetails(toCliError(err, "push"), { operation: "update-board" });
      const raced = classified.code === "TRANSIENT" && classified.details?.reason === "non-fast-forward";
      if (raced && attempt < SYNC_PUSH_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, raceBackoffMs(attempt)));
        await convergingRebase(run, board, commitResult);
        refuseMovedBoard(board);
        delta = await deltaPhase(board, baseline);
        // The re-pull merged new upstream work into this clone's commits; hold a document that
        // merge made malformed exactly as the first pull would have.
        holdMalformedCommitted(run, board, delta);
        continue;
      }
      const details = raced ? { ...classified.details, attempts: attempt } : classified.details;
      const exhausted = raced
        ? new CliError(
          classified.code,
          `another writer pushed to the board each time sync tried (${attempt} attempts, each re-fetched ` +
            `and rebased${gate ? " and re-gated" : ""}) — re-run sync to try again`,
          { details },
        )
        : classified;
      const warning = pushFailureMessage(exhausted);
      const partial = buildPushFailurePartial(
        board.outcome, warning, commitResult.docs, delta.originDelta, run.limit, delta.reanchorNote,
        details,
      );
      run.stdout(render(withSyncEnvelope(partial, syncEnvelope("git", { received: delta.originDelta.length })), run.mode));
      await writeAwarenessCache(board, delta.changes, delta.reanchorNote);
      throw asHandled(new CliError(exhausted.code, warning, { details }));
    }
  }
}

/**
 * A malformed document in an unpushed commit (made by hand, by an older client whose push failed,
 * or by a rebase merging two edits of one frontmatter) is held: nothing is pushed.
 */
function holdMalformedCommitted(run: SyncRun, board: SyncBoard, delta: SyncDelta): void {
  const originRef = resolveOriginRef(board.boardPath, board.branch);
  if (originRef === null) return;
  const held = malformedCommittedDocuments(board.boardPath, originRef, `refs/heads/${board.branch}`);
  if (held.length > 0) reportHeld(run, board, delta, held, "committed locally");
}

/** A failing gate: print the partial receipt (nothing pushed) and exit GATE_FAILED (5). */
async function failGate(
  run: SyncRun, board: SyncBoard, commitResult: CommitResult, delta: SyncDelta,
  reason: string, details: Record<string, unknown>,
): Promise<never> {
  const warning =
    `Committed to the board locally. Your work is saved. The sync gate ${reason} on the rebased ` +
    "board, so nothing was pushed; fix what it reports, then re-run sync";
  const help = `run the gate yourself from ${board.boardPath} (git config --get ${SYNC_GATE_CONFIG}), fix what it reports, then ${run.inv} sync`;
  const partial = buildPushFailurePartial(
    board.outcome, warning, commitResult.docs, delta.originDelta, run.limit, delta.reanchorNote, { gate: details },
  );
  // The error is reported through this receipt (exit 5), so it carries the code and next step too.
  partial.code = "GATE_FAILED";
  partial.help = help;
  const envelope = syncEnvelope("git", { received: delta.originDelta.length, next: [`${run.inv} sync`] });
  run.stdout(render(withSyncEnvelope(partial, envelope), run.mode));
  await writeAwarenessCache(board, delta.changes, delta.reanchorNote);
  throw new CliError("GATE_FAILED", `the sync gate ${reason}; nothing was pushed`, {
    help,
    details: { gate: details },
    handled: true,
  });
}

/**
 * The receipt phase: the awareness cache is refreshed with FINAL (post-push-attempt) backstop
 * counts, so a successful push is reflected — using the cursor-based `changes` from
 * {@link deltaPhase}. The onboarding last-mile hint rides BOTH success
 * surfaces — a founder's very first sync is often an empty one right after provisioning.
 */
async function receiptPhase(
  run: SyncRun, board: SyncBoard, commitResult: CommitResult, delta: SyncDelta,
  pushed: { commits: number; documents: number; gate?: Record<string, unknown> }, establishAlreadyNote: string | undefined,
  checkoutDelta?: DocChange[] | null,
): Promise<void> {
  await writeAwarenessCache(board, delta.changes, delta.reanchorNote);
  const hookHint = await hookInstallHintOnce(board.key, run.inv, run.deps.hookInstalled);
  const receiptDocs = checkoutDelta === undefined ? delta.originDelta : checkoutDelta;
  const receipt = buildSyncReceipt({
    outcome: board.outcome, commitDocs: commitResult.docs, pushedCount: pushed.commits,
    receiptDocs, limit: run.limit,
    establishAlreadyNote, reanchorNote: delta.reanchorNote, hookHint,
  });
  if (pushed.gate) receipt.gate = `passed: ${String(pushed.gate.command)} (attempt ${String(pushed.gate.attempt)})`;
  if (run.settledClaims?.length) receipt.lost_claims_settled = cap(run.settledClaims.map((claim) => ({ ...claim })), run.limit);
  const unsettled = await unsettledConflicts(board.boardPath, board.key, board.branch);
  const counts = { sent: pushed.documents, received: receiptDocs?.length ?? 0 };
  // A copy from an earlier run is listed and does not fail this one: the exit reports what this run
  // did, and a saved copy can wait as long as the person likes. Exit 5 is for a new conflict.
  if (unsettled.length > 0) {
    const rows = unsettled.map((conflict) => unsettledRow(conflict, run.inv, run.dirFlag));
    receipt.saved_conflicts = cap(rows, run.limit);
    run.stdout(render(withSyncEnvelope(receipt, syncEnvelope("git", { ...counts, conflicts: unsettled.length })), run.mode));
    return;
  }
  run.stdout(render(withSyncEnvelope(receipt, syncEnvelope("git", counts)), run.mode));
}

/**
 * A sync with an outgoing document whose frontmatter does not parse. Publishing it would break
 * every reader of the shared board, so nothing outgoing moves: no commit, no push, no file set
 * aside. Incoming changes still arrive when the board fast-forwards (Git itself refuses a
 * fast-forward that would overwrite a local edit). The receipt names each held document with the
 * fix, and the run exits 5 so the turn-end hook hands it back to the writer.
 */
async function heldRun(run: SyncRun, board: SyncBoard, baseline: SyncBaseline, held: readonly HeldDocument[]): Promise<void> {
  const pulled = await withSyncRootLock(board.boardPath, () => ffPull(board.boardPath, board.branch));
  if (pulled.swallowed) requireBoardBranch(board.boardPath, board.branch);
  const delta = await deltaPhase(board, baseline);
  await writeAwarenessCache(board, delta.changes, delta.reanchorNote);
  reportHeld(run, board, delta, held, "in the worktree", pulled.swallowed);
}

/** Print the held receipt (nothing pushed) and exit 5 so the turn-end hook hands it back. */
function reportHeld(
  run: SyncRun, board: SyncBoard, delta: SyncDelta, held: readonly HeldDocument[],
  where: "in the worktree" | "committed locally", notPulled?: string,
): never {
  const receipt = buildSyncReceipt({
    outcome: board.outcome, commitDocs: [], pushedCount: 0,
    receiptDocs: delta.originDelta, limit: run.limit, reanchorNote: delta.reanchorNote,
  });
  receipt.sync = where === "in the worktree"
    ? "held: nothing was committed or pushed"
    : "held: local commits carry these documents, so nothing was pushed";
  if (notPulled) receipt.pull = `not pulled (${notPulled}); the next sync after the fix pulls`;
  if (run.settledClaims?.length) receipt.lost_claims_settled = cap(run.settledClaims.map((claim) => ({ ...claim })), run.limit);
  receipt.held_documents = held.map((doc) => ({ id: doc.id, path: doc.relPath, reason: doc.reason, detail: doc.detail }));
  const fix = `fix the lines between the --- markers of ${held.map((doc) => doc.relPath).join(", ")} ` +
    `(quote any value that contains ': '), check with ${run.inv} status, then run ${run.inv} sync`;
  receipt.held_help =
    `not published: the YAML frontmatter of these documents does not parse, and publishing it would ` +
    `break every reader of the board, so this sync sent nothing. Your files are untouched; ${fix}` +
    (where === "committed locally" ? " (the fix is committed on top and both go out together)" : "");
  const envelope = syncEnvelope("git", { received: delta.originDelta.length, held: held.length, next: [`${run.inv} sync`] });
  run.stdout(render(withSyncEnvelope(receipt, envelope), run.mode));
  throw new CliError(
    "CONFLICT",
    `${held.length} document(s) have invalid frontmatter (${held.map((doc) => doc.id).join(", ")}); nothing was published`,
    { help: fix, details: { held: held.map((doc) => doc.id) }, handled: true },
  );
}

async function syncCommand(argv: string[], deps: Partial<SyncCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const inv = cliInvocation();

  const dispatch = await parseSyncInvocation(argv, inv);
  if (dispatch.kind === "help") {
    stdout(renderUsage(SYNC_USAGE));
    return;
  }
  if (dispatch.kind === "show-incoming") {
    await showIncoming(dispatch.id, dispatch.values, deps, dispatch.route);
    return;
  }
  const run: SyncRun = { ...dispatch.options, inv, stdout, deps };

  // A plain binding is a normal selected bundle, never a board owner.  Keep sync's supported
  // local-only/no-op result without probing an enclosing private or invoking checkout.
  if (run.route?.kind === "bound-local") {
    stdout(render(withSyncEnvelope({ sync: "nothing to sync" }, syncEnvelope("local")), run.mode));
    return;
  }

  // One sync at a time per clone: everything from the entry checks to the receipt runs under the
  // board folder's sync lock (see ./folder-lock.ts). Outside a repository there is nothing to lock.
  const commonDir = run.route?.kind === "bound-board" ? run.route.owner.commonGitDir : boardGitCommonDir(run.dir);
  if (commonDir === null) {
    await syncLocked(run, dispatch);
    return;
  }
  const waitMs = deps.networkDeadline !== undefined ? DEADLINE_SYNC_FOLDER_LOCK_WAIT_MS : SYNC_FOLDER_LOCK_WAIT_MS;
  const locked = await withSyncFolderLock(commonDir, waitMs, () => {
    // Before anything lists worktrees: a sync killed while it made its private checkout can leave a broken one.
    discardReplay(commonDir);
    return syncLocked(run, dispatch);
  });
  if (locked.kind === "busy") {
    stdout(render(withSyncEnvelope({
      sync: "Skipped: another superbee sync is running in this folder. Nothing changed.",
      status: "skipped",
      reason: "sync_busy",
      holder_pid: locked.holderPid,
      waited_ms: locked.waitedMs,
      help: `Your documents are saved in the folder. The next \`${inv} sync\` sends them.`,
    }, syncEnvelope("git")), run.mode));
  }
}

async function syncLocked(run: SyncRun, dispatch: Extract<SyncDispatch, { kind: "run" }>): Promise<void> {
  const { deps, stdout, inv } = run;
  if (run.route?.kind === "bound-board" && run.route.readiness === "recovery-pending") throw rebaseInProgress(run.route.owner.bundleRoot);

  // Refuse the private-state identity before provisioning, fetching, committing, or publishing.
  // Later phase-local checks retain the invariant across any path re-resolution.
  const initialTop = repoTopLevel(run.dir);
  assertBoardStatePlacement(initialTop ?? run.owner?.bundleRoot);
  if (initialTop) {
    const initialBundleDir = committedBundleAtHead(initialTop)?.bundleDir ?? bundleDirNameForProject(initialTop);
    assertBundleOutsidePrivateState(path.join(initialTop, initialBundleDir));
  }

  // `--establish` dispatches before ordinary provisioning; an already-shared board falls through
  // to the ordinary sync flow with an idempotence note.
  let establishAlreadyNote: string | undefined;
  if (dispatch.establish) {
    const establishOutcome = await establishBoard(run.owner?.ownerRoot ?? run.dir, inv, run.mode, stdout, deps, { yes: dispatch.yes });
    if (!establishOutcome.already) return;
    establishAlreadyNote = ESTABLISH_ALREADY;
  }

  if (!run.owner) {
    const wedged = wedgedBoardRebase(run.dir);
    if (wedged !== null) throw rebaseInProgress(wedged);
  }

  // CHANNEL DETECTION — the act-time probe at sync's own resolution point, computed fresh on
  // every run (never cached across a network boundary). Routing is deliberately narrow: ONLY a
  // positively detected `in-tree` channel leaves the branch-mode flow; `branch`, `local-only`,
  // AND the fail-closed `indeterminate` outcome all fall through to the provisioning state
  // machine unchanged — detection composes with that machine, never re-routes its guidance. The
  // tracked-folder refusal arms throw typed here and map at this command's boundary.
  if (!run.owner) {
    const detection = detectBoardChannel(run.dir);
    if (detection.kind === "channel" && detection.channel.mode === "in-tree") {
      await syncInTree(run);
      return;
    }
  }

  const board = await provisionPhase(run);
  if (board === null) return;
  assertBoardStatePlacement(board.boardPath);
  assertBundleOutsidePrivateState(board.boardPath);
  // A board moved to hosted (its marker already here) takes nothing from this run. A pull-only run
  // never pushes, so it still pulls: that is how a board moved back (its marker reverted) returns.
  // Origin as it stood before the entry check's fetch, so the receipt's incoming counts what that
  // fetch brought (a moved-back board's revert, say).
  const entryOriginRef = run.pullOnly ? null : resolveOriginRef(board.boardPath, board.branch);
  if (!run.pullOnly) refuseMovedBoard(board, true);

  const baseline = await baselinePhase(board, entryOriginRef);
  if (!run.pullOnly) {
    const held = malformedOutgoingDocuments(board.boardPath);
    if (held.length > 0) {
      await heldRun(run, board, baseline, held);
      return;
    }
    // F8: refuse before saved copies are settled, so a refused run keeps its lost-claim notice.
    refuseOutgoingWorktreePrivateState(board.boardPath, "sync", `${run.inv} sync`);
  }
  // Before anything moves: a pull could change the document these copies were judged against.
  if (!run.pullOnly) run.settledClaims = await removeCarriedCopies(board.boardPath, board.key, board.branch);
  let commitResult: CommitResult;
  let checkoutDelta: DocChange[] | null | undefined;
  try {
    commitResult = await commitPhase(run, board);
    if (commitResult.held) {
      await heldRun(run, board, baseline, commitResult.held);
      return;
    }
    checkoutDelta = await pullPhase(run, board, commitResult);
  } catch (err) {
    // A run that stops here never reaches its receipt, so its envelope carries the one report of these.
    const error = isBoardGitError(err) ? cliErrorFromBoardGit(err) : err;
    if (!(error instanceof CliError) || !run.settledClaims?.length) throw error;
    throw new CliError(error.code, error.message, {
      details: { ...error.details, lost_claims_settled: cap(run.settledClaims.map((claim) => ({ ...claim })), run.limit) },
      ...(error.help !== undefined ? { help: error.help } : {}),
      handled: error.handled,
    });
  }
  // The marker can arrive with this pull: then nothing is pushed, and this run's commit stays local.
  if (!run.pullOnly) refuseMovedBoard(board);
  const delta = await deltaPhase(board, baseline, !run.pullOnly);
  if (!run.pullOnly) holdMalformedCommitted(run, board, delta);
  const pushed = await pushPhase(run, board, commitResult, delta, baseline);
  await receiptPhase(run, board, commitResult, pushed.delta, pushed, establishAlreadyNote, checkoutDelta);
}
