// Moving a board folder and its branch to another commit: the one way every pull does it.
//
// Git checks the folder for newer saves, then writes the files one by one. Stopped between two of
// them it leaves some new, one cut off, some missing. A record names the two commits from before the
// first write until the branch has moved; whoever next changes the folder reads it and puts the files
// back. Every caller holds the bundle root lock, which document writes take too, so a record found
// under that lock belongs to a move that has stopped.
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BoardGitError, classifyGitError, isBoardGitError } from "./errors.js";
import {
  BOARD_REMOTE,
  NETWORK_TIMEOUT_MS,
  boardBranchMoved,
  boardBranchOf,
  checkoutFacts,
  detectStaleRebase,
  failureOf,
  ignoredFileError,
  ignoredFileInTheWay,
  moveBoardRef,
  mustGit,
  nulFields,
  pathsBetween,
  refuseUnfinishedGit,
  requireBoardBranch,
  runGit,
  runGitBytes,
  swallowReason,
  type ChangedPath,
  type NetworkBudgetOptions,
} from "./porcelain.js";

/** In the worktree's own Git directory while a move writes files: its branch, `from` and `to`. */
const MOVE_RECORD = "superbee-move";

/** A folder nobody creates: a person's Git hooks never run for a step sync takes on its own. */
export const noHooks = (gitDir: string): string[] => ["-c", `core.hooksPath=${path.join(gitDir, "superbee-no-hooks")}`];

/** The board did not move; see `edited` in `FetchRebaseResolvingOutcome`. */
export interface EditedOutcome {
  status: "edited";
  refusal?: BoardGitError;
}

/**
 * Move `branch` and its checkout from commit `from` to `to`, or return `edited` for the caller to
 * commit what is new and ask again. Git's dry run decides, from the files as they are, whether a
 * newer save is in the way; no message is parsed. A move that wrote some files before it failed puts
 * them back and throws, and the caller must not commit.
 */
export function moveBoard(boardPath: string, branch: string, from: string, to: string): EditedOutcome | null {
  const { head, gitDir } = requireBoardBranch(boardPath, branch);
  refuseUnfinishedGit(boardPath, gitDir);
  if (head !== from) return { status: "edited" };
  const moving = pathsBetween(boardPath, from, to);
  const quiet = noHooks(gitDir);
  const readTree = (...args: string[]) => runGit(boardPath, [...quiet, "read-tree", ...args], { timeoutMs: NETWORK_TIMEOUT_MS });
  const refused = readTree("-n", "-m", "-u", from, to);
  // Asked last, and whatever the dry run said: an older Git may refuse for an ignored file itself,
  // and no commit can clear that.
  const ignored = ignoredFileInTheWay(boardPath, moving);
  if (ignored !== null) throw ignoredFileError(ignored);
  if (refused.status !== 0) return { status: "edited", refusal: classifyGitError(failureOf(["read-tree"], refused)) };

  const record = path.join(gitDir, MOVE_RECORD);
  try {
    writeFileSync(`${record}.new`, `${branch} ${from} ${to}\n`, { flush: true });
    renameSync(`${record}.new`, record);
  } catch (error) {
    throw moveFailed(boardPath, [], error as Error);
  }
  try {
    const written = readTree("-m", "-u", from, to);
    if (written.status !== 0) throw classifyGitError(failureOf(["read-tree"], written));
  } catch (error) {
    if (!isBoardGitError(error)) throw error;
    requireBoardBranch(boardPath, branch);
    // A save after the dry run makes Git refuse here instead, before it writes anything.
    if (!settle(boardPath, gitDir, error)) return { status: "edited", refusal: error };
    throw moveFailed(boardPath, [], error);
  }
  const moveRef = (was: string, now: string) => moveBoardRef(boardPath, branch, was, now, "superbee sync: move to the shared board", quiet);
  const moved = moveRef(from, to);
  // Git writes into whatever is checked out. If someone switched branches meanwhile, their folder gets
  // its own files back and the board keeps the commit it had.
  const after = checkoutFacts(boardPath);
  if (after?.branch !== branch && !(after && detectStaleRebase(boardPath, after.gitDir))) {
    giveBack(boardPath, gitDir, to, moving);
    if (moved.status === 0) moveRef(to, from);
    rmSync(record, { force: true });
    throw boardBranchMoved(boardPath, branch);
  }
  if (moved.status === 0) {
    rmSync(record, { force: true });
    return null;
  }
  // The branch got a commit of its own after the check. What that commit does not hold goes back.
  settle(boardPath, gitDir);
  return { status: "edited", refusal: classifyGitError(failureOf(["update-ref"], moved)) };
}

function moveFailed(boardPath: string, damaged: string[], cause?: Error & { details?: BoardGitError["details"] }): BoardGitError {
  const what = cause ? `sync could not finish updating the files in ${boardPath}: ${cause.message}` : `a sync was stopped while it updated the files in ${boardPath}`;
  // Never TRANSIENT, which the command layer reports as a failed push.
  return new BoardGitError("RUNTIME", what + (damaged.length === 0 ? "" : `. These files are missing or cut off: ${damaged.join(", ")}`), {
    details: { ...cause?.details, reason: "move_failed", ...(damaged.length === 0 ? {} : { damaged_files: damaged }) },
    help: damaged.length === 0
      ? "free some disk space if it is full, then re-run sync; every file in the folder is whole"
      : "free some disk space if it is full, and make sure the folder can be written to; then re-run sync, which puts them back before anything else",
  });
}

/**
 * Put back what a move that stopped part way left in the board folder at `boardPath`. Call it with the
 * root lock held, before changing the folder or committing from it. Without a record it only looks for
 * one, and starts no process. Throws `move_failed` when a file is still missing or cut off.
 */
export function settleStoppedMove(boardPath: string): void {
  const dotGit = path.join(boardPath, ".git");
  let gitDir: string;
  try {
    gitDir = statSync(dotGit).isDirectory() ? dotGit : path.resolve(boardPath, readFileSync(dotGit, "utf8").trim().slice("gitdir: ".length));
  } catch {
    return;
  }
  if (existsSync(path.join(gitDir, MOVE_RECORD))) settle(boardPath, gitDir);
}

/**
 * Undo the recorded move, and say whether it had written anything. Git writes a file from its start,
 * so what it leaves is missing, or a beginning of the arriving version, all of it included: that goes
 * back to the last commit. Any other content is a person's and stays, as does every file the branch
 * has committed since. A record that cannot be read, or names commits this repository lacks, is dropped.
 */
function settle(boardPath: string, gitDir: string, cause?: BoardGitError): boolean {
  const record = path.join(gitDir, MOVE_RECORD);
  let text = "";
  try { text = readFileSync(record, "utf8"); } catch { /* dropped below */ }
  const [, branch, from = "", to = ""] = /^(\S+) ([0-9a-f]{40,64}) ([0-9a-f]{40,64})\n$/.exec(text) ?? [];
  if ([from, to].some((commit) => runGit(boardPath, ["cat-file", "-e", `${commit}^{commit}`]).status !== 0)) {
    rmSync(record, { recursive: true, force: true });
    return false;
  }
  const { branch: on, head } = checkoutFacts(boardPath) ?? {};
  // Another branch's files, or a rebase's. The record waits for the board.
  if (on !== branch || !head) return false;
  const since = head === from ? [] : pathsBetween(boardPath, from, head);
  const committed = new Set(since.map(({ relPath }) => relPath));
  const moving = pathsBetween(boardPath, from, to).filter(({ relPath }) => !committed.has(relPath));

  const at = (relPath: string) => path.join(boardPath, relPath);
  const entry = (relPath: string) => {
    try { return lstatSync(at(relPath), { bigint: true }); } catch { return null; }
  };
  const stamp = (relPath: string): string | null => {
    const file = entry(relPath);
    return file?.isFile() ? `${file.ino} ${file.size} ${file.mtimeNs}` : null;
  };
  const files = moving.flatMap((changed) => {
    const seen = stamp(changed.relPath);
    return seen === null ? [] : [{ ...changed, seen }];
  });
  // Every file's blob in one process, which leaves few to compare. A path it cannot take means none.
  const hashed = runGit(boardPath, ["hash-object", "--stdin-paths"], { input: files.map(({ relPath }) => `${relPath}\n`).join("") });
  const blobs = hashed.status === 0 ? hashed.stdout.split("\n") : [];
  const damaged: string[] = [];
  let touched = false;
  files.forEach(({ relPath, added, was, blob, seen }, index) => {
    if (blobs[index] === was) return;
    const cutOff = blobs[index] !== blob;
    try {
      if (cutOff && !isCutOff(boardPath, relPath, [to, head])) return;
      // Saved since it was looked at.
      if (stamp(relPath) !== seen) return;
      rmSync(at(relPath));
      touched = true;
    } catch {
      if (cutOff) damaged.push(relPath);
      return;
    }
    // A folder that arrived with it, which may stand where a file was.
    for (let folder = path.dirname(at(relPath)); added && folder !== boardPath; folder = path.dirname(folder)) {
      try { rmdirSync(folder); } catch { break; }
    }
  });

  const paths = (list: string[]) => list.map((relPath) => `${relPath}\0`).join("");
  const missing = moving.filter(({ relPath, added }) => !added && entry(relPath) === null).map(({ relPath }) => relPath);
  if (missing.length > 0) {
    touched = true;
    const indexFile = path.join(gitDir, "superbee-put-back");
    try {
      // `checkout-index` only creates: a file saved here meanwhile stays.
      const restored = runGit(boardPath, ["read-tree", head], { indexFile }).status === 0 &&
        runGit(boardPath, ["checkout-index", "-q", "-z", "--stdin"], { indexFile, input: paths(missing) }).status === 0;
      if (!restored) damaged.push(...missing.filter((relPath) => entry(relPath) === null || isCutOff(boardPath, relPath, [head])));
    } finally {
      rmSync(indexFile, { force: true });
    }
  }
  if (damaged.length > 0) throw moveFailed(boardPath, damaged, cause);
  // The index has the arriving versions if Git finished writing. Sync stages every file again anyway.
  if (moving.length > 0) {
    runGit(boardPath, ["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: paths(moving.map(({ relPath }) => relPath)) });
  }
  rmSync(record, { force: true });
  return touched;
}

/** Whether the file is only the beginning of what one of `commits` puts there. */
function isCutOff(boardPath: string, relPath: string, commits: string[]): boolean {
  const now = readFileSync(path.join(boardPath, relPath));
  return commits.some((commit) => {
    const whole = runGitBytes(boardPath, ["cat-file", "--filters", `${commit}:${relPath}`]);
    return whole.status === 0 && now.length < whole.stdout.length && whole.stdout.subarray(0, now.length).equals(now);
  });
}

/**
 * Give the branch now checked out its own version of the files a move wrote into its folder. Only a
 * file that is still exactly as the move wrote it, on disk and in the index: one its owner has since
 * edited, staged or committed stays as it is. Git checks that again as it writes.
 */
function giveBack(boardPath: string, gitDir: string, to: string, moving: readonly ChangedPath[]): void {
  const indexFile = path.join(gitDir, "superbee-give-back");
  try {
    const touched = new Set([["diff-index", "--cached", to], ["diff-files"]].flatMap(([command, ...args]) =>
      nulFields(mustGit(boardPath, [command!, "--name-only", "--no-renames", "-z", ...args]))));
    const mine = moving.filter(({ relPath, blob }) => !touched.has(relPath) && (blob !== null || !existsSync(path.join(boardPath, relPath))));
    if (mine.length === 0) return;
    // Their commit with these files as the move wrote them: the step from it to their commit is these files alone.
    mustGit(boardPath, ["read-tree", "HEAD"], { indexFile });
    const rows = mine.map(({ relPath, mode, blob }) => `${blob === null ? "0" : mode} ${blob ?? "0".repeat(to.length)}\t${relPath}\0`);
    mustGit(boardPath, ["update-index", "-z", "--index-info"], { indexFile, input: rows.join("") });
    const asWritten = mustGit(boardPath, ["write-tree"], { indexFile }).trim();
    mustGit(boardPath, [...noHooks(gitDir), "read-tree", "-m", "-u", asWritten, "HEAD"]);
  } catch {
    /* what could not be given back stays staged on their branch, where they see it */
  } finally {
    rmSync(indexFile, { force: true });
  }
}

// ── the pull that only fast-forwards ──────────────────────────────────────────

export interface FfPullResult {
  /** True when `origin/<branch>` fast-forwarded the local board. */
  updated: boolean;
  /**
   * Why the pull did not complete: `not-a-repo`, `detached-head`, `no-upstream`, `diverged`, `dirty`,
   * `auth`, `network`, `timeout`, `busy`, `git-missing`, `conflict`, `branch-moved` (the checkout is
   * not on its board branch), `ignored-file`, or `runtime`. A fast-forward after a failed fetch still
   * reports the fetch's reason: it went to the last-known `origin/<branch>`.
   */
  swallowed?: string;
  /** What stopped the step after the fetch, for a caller that reports it. */
  failure?: BoardGitError;
  /** The board's commit before and after, when the pull ran. */
  heads?: { before: string; after: string };
}

/** The board branch a pull serves, and why its fetch did not complete, if so. No branch: nothing to pull into. */
export interface FetchedBoard {
  branch?: string;
  swallowed?: string;
}

/** The network half of {@link ffPull}. It moves no file, so it needs no lock. */
export function fetchForPull(boardPath: string, budget: NetworkBudgetOptions = {}, onBranch?: string): FetchedBoard {
  try {
    const checkout = checkoutFacts(boardPath);
    if (!checkout) return { swallowed: "not-a-repo" };
    if (checkout.branch === "HEAD") return { swallowed: "detached-head" };
    const branch = onBranch ?? boardBranchOf(boardPath, checkout.branch ?? "HEAD");
    const fetched = runGit(boardPath, ["fetch", "--prune", BOARD_REMOTE], {
      timeoutMs: budget.fetchTimeoutMs ?? NETWORK_TIMEOUT_MS,
      connectTimeoutSeconds: budget.connectTimeoutSeconds,
    });
    return fetched.status === 0 ? { branch } : { branch, swallowed: swallowReason(classifyGitError(failureOf(["fetch", "--prune"], fetched))) };
  } catch (error) {
    return { swallowed: isBoardGitError(error) ? swallowReason(error) : "runtime" };
  }
}

/** The local half: move the board to `origin/<branch>` as last fetched, if it has no commit of its own. Never throws. */
export function fastForward(boardPath: string, { branch, swallowed }: FetchedBoard, again = false): FfPullResult {
  const stopped = (reason: string, failure?: BoardGitError): FfPullResult => ({ updated: false, swallowed: reason, ...(failure ? { failure } : {}) });
  if (branch === undefined) return stopped(swallowed ?? "runtime");
  try {
    const [mine, theirs] = [`refs/heads/${branch}`, `refs/remotes/${BOARD_REMOTE}/${branch}`];
    const tips = runGit(boardPath, ["rev-parse", mine, theirs]);
    if (tips.status !== 0) {
      requireBoardBranch(boardPath, branch);
      return stopped("no-upstream");
    }
    const [before, target] = tips.stdout.split("\n") as [string, string];
    const [ahead, behind] = before === target ? [0, 0] : mustGit(boardPath, ["rev-list", "--left-right", "--count", `${before}...${target}`]).trim().split("\t").map(Number);
    if (ahead! > 0 && behind! > 0) return stopped("diverged");
    if (behind! > 0) {
      const edited = moveBoard(boardPath, branch, before, target);
      if (edited && again) return stopped(edited.refusal?.code === "GIT_BUSY" ? "busy" : "dirty");
      if (edited) {
        // A file only touched, or a commit made meanwhile, stops the first try.
        runGit(boardPath, ["update-index", "-q", "--refresh"]);
        return fastForward(boardPath, { branch, ...(swallowed === undefined ? {} : { swallowed }) }, true);
      }
    }
    return { updated: behind! > 0, heads: { before, after: behind! > 0 ? target : before }, ...(swallowed === undefined ? {} : { swallowed }) };
  } catch (error) {
    return isBoardGitError(error) ? stopped(swallowReason(error), error) : stopped("runtime");
  }
}

/** Fetch, then {@link fastForward}. */
export const ffPull = (boardPath: string, branch?: string): FfPullResult => fastForward(boardPath, fetchForPull(boardPath, {}, branch));
