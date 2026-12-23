// Moving a board folder and its branch to another commit: the one way every pull does it.
//
// Git writes files in place, one after another, so stopping it can leave one cut off. Here it writes
// the arriving files into a private folder instead, and each then takes its place by a rename. A file
// in the board folder is therefore always whole: the old version, the arriving one, or a person's own.
//
// A record names the branch and the two commits from before the first rename until the branch has moved.
// Whoever next changes the folder on that branch and finds one undoes that move. Every caller holds the bundle root lock,
// which document writes take too, so a record found under that lock belongs to a move that stopped.
import {
  chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync,
  rmSync, rmdirSync, writeFileSync, type BigIntStats,
} from "node:fs";
import path from "node:path";
import { identityTempName } from "@superbee/core";
import { BoardGitError, classifyGitError, isBoardGitError } from "./errors.js";
import {
  BOARD_REMOTE,
  MOVE_RECORD,
  NETWORK_TIMEOUT_MS,
  boardBranchMoved,
  boardBranchOf,
  checkoutFacts,
  commitsApart,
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
  swallowReason,
  unfinishedGit,
  type ChangedPath,
  type CheckoutFacts,
  type NetworkBudgetOptions,
} from "./porcelain.js";

/** Beside it: the folders Git checks files out into. Rebuilt by whoever needs them, so a leftover is only in the way. */
const MOVE_WORK = "superbee-move.d";
/** The mode of a path that is a submodule, which Git checks out as an empty folder. */
const SUBMODULE = "160000";

/** A folder nobody creates: a person's Git hooks never run for a step sync takes on its own. */
export const noHooks = (gitDir: string): string[] => ["-c", `core.hooksPath=${path.join(gitDir, "superbee-no-hooks")}`];

/** The board did not move; see `edited` in `FetchRebaseResolvingOutcome`. */
export interface EditedOutcome {
  status: "edited";
  refusal?: BoardGitError;
}

const filesOf = (gitDir: string) => ({ record: path.join(gitDir, MOVE_RECORD), work: path.join(gitDir, MOVE_WORK) });

/**
 * Move `branch` and its checkout from commit `from` to `to`, or return `edited` for the caller to
 * commit what is new and ask again: Git found something newer than `from`, or it came while the files
 * were being replaced. A move that fails is undone and throws, and the caller must not commit.
 */
export function moveBoard(boardPath: string, branch: string, from: string, to: string): EditedOutcome | null {
  const { head, gitDir } = requireBoardBranch(boardPath, branch);
  if (head !== from) return { status: "edited" };
  refuseUnfinishedGit(boardPath, gitDir);
  const { record, work } = filesOf(gitDir);
  const moving = pathsBetween(boardPath, from, to);
  // No commit can clear this one, so it is not `edited`.
  const ignored = ignoredFileInTheWay(boardPath, moving);
  if (ignored !== null) throw ignoredFileError(ignored);
  let stopped: EditedOutcome | null;
  try {
    rmSync(work, { recursive: true, force: true });
    stopped = replaceFiles(boardPath, gitDir, branch, from, to, moving);
  } catch (error) {
    settle(boardPath, gitDir, true);
    throw moveFailed(`could not finish updating the files in ${boardPath}`, error);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (stopped) {
    settle(boardPath, gitDir, true);
    return stopped;
  }

  const moveRef = (was: string, now: string) => moveBoardRef(boardPath, branch, was, now, "superbee sync: move to the shared board", noHooks(gitDir));
  const moved = moveRef(from, to);
  const after = checkoutFacts(boardPath);
  const left = after?.branch !== branch && !(after && detectStaleRebase(boardPath, after.gitDir));
  if (moved.status === 0 && !left) {
    // The board has moved, whatever happens here: with a record that stays, the next command finds nothing to undo.
    try { rmSync(record, { force: true }); } catch { /* it goes then */ }
    return null;
  }
  // Someone switched branches, and their folder gets its own files back while the board keeps the
  // commit it had; or the board got a commit of its own, and what that does not hold goes back.
  if (left && moved.status === 0) moveRef(to, from);
  settle(boardPath, gitDir, true);
  if (left) throw boardBranchMoved(boardPath, branch);
  return { status: "edited", refusal: classifyGitError(failureOf(["update-ref"], moved)) };
}

/** Replace the files and the index, having found nothing newer; or say what stopped it, for the caller to undo. */
function replaceFiles(boardPath: string, gitDir: string, branch: string, from: string, to: string, moving: ChangedPath[]): EditedOutcome | null {
  const { record, work } = filesOf(gitDir);
  const git = (...args: string[]) => runGit(boardPath, [...noHooks(gitDir), ...args], { timeoutMs: NETWORK_TIMEOUT_MS });
  // Taken before Git compares the files with `from`: one that still has its stamp later is still `from`'s.
  const stamps = () => new Map(moving.map(({ relPath }) => [relPath, stampOf(look(boardPath, relPath))]));
  let before = stamps();
  // At a new path nothing may be, and nothing but folders on the way to any; except what leaves in this
  // move, as the file whose name only changes its letter case does.
  const leaving = new Set([null, ...moving.filter(({ blob }) => blob === null).map(({ relPath }) => before.get(relPath)!)]);
  for (const { relPath, added } of moving) {
    const there = inTheWay(boardPath, relPath) ?? (added ? path.join(boardPath, relPath) : null);
    if (there === null || leaving.has(stampOf(entry(there)))) continue;
    // Git refuses a path it does not check out here, so nobody is asked to make room for one.
    mkdirSync(work);
    for (const commit of [from, to]) mustGit(boardPath, ["read-tree", commit], { indexFile: path.join(work, "index") });
    return pathTaken(boardPath, relPath, there);
  }
  const check = () => git("read-tree", "-n", "-m", "-u", from, to);
  let checked = check();
  if (checked.status !== 0) {
    // A file only touched is not newer.
    git("update-index", "-q", "--refresh");
    before = stamps();
    checked = check();
  }
  if (checked.status !== 0) {
    const refusal = classifyGitError(failureOf(["read-tree"], checked));
    const newer = new Set(nulFields(mustGit(boardPath, ["diff-index", "--name-only", "--no-renames", "-z", from, "--"])));
    // What a commit can take, or a program still touches, needs no more words than `edited`.
    const isEdit = refusal.code !== "GIT_BUSY" && moving.some(({ relPath }) => newer.has(relPath));
    return isEdit ? { status: "edited" } : { status: "edited", refusal };
  }
  mkdirSync(work);
  copyFileSync(path.join(gitDir, "index"), path.join(work, "index"));
  const arriving = checkOut(gitDir, "arriving", from, to);
  const outside = leftOut(boardPath, gitDir, arriving);
  // Git leaves one file where two names are the same on this disk.
  const seen = new Set<string>();
  for (const { relPath, blob, mode } of moving) {
    const file = entry(path.join(arriving, relPath));
    if (blob === null || (file === null && inTheWay(arriving, relPath) === null)) continue;
    const isTwin = file === null || inTheWay(arriving, relPath) !== null || file.isDirectory() !== (mode === SUBMODULE);
    if (isTwin || seen.size === seen.add(`${file.dev} ${file.ino}`).size) return pathTaken(boardPath, relPath, null);
  }

  writeFileSync(`${record}.new`, `${branch} ${from} ${to}\n`, { flush: true });
  renameSync(`${record}.new`, record);
  // A copy that is there although it is outside the sparse area goes, as Git has it go, but only while it
  // is what `from` holds. Git's dry run may not have looked at it. One that cannot be read or asked about stays.
  const copies = moving.filter(({ relPath, added }) => outside.has(relPath) && !added && before.get(relPath) !== null && !relPath.includes("\n"));
  const hashes = copies.length === 0 ? [] : runGit(boardPath, ["hash-object", "--stdin-paths"], { input: copies.map(({ relPath }) => `./${relPath}\n`).join("") }).stdout.split("\n");
  const unchanged = new Set(copies.filter(({ was }, index) => hashes[index] === was).map(({ relPath }) => relPath));
  const steps = moving.map(({ relPath, added, blob }): Step => ({ relPath, arrives: blob !== null && !outside.has(relPath), seen: added ? null : before.get(relPath)! }))
    .filter(({ relPath }) => !outside.has(relPath) || unchanged.has(relPath));
  if (!place(arriving, boardPath, steps)) return { status: "edited" };
  // Only the index: the files are there. What anyone staged meanwhile is carried along.
  const recorded = git("read-tree", "-m", "-i", from, to);
  if (recorded.status !== 0) return { status: "edited", refusal: classifyGitError(failureOf(["read-tree"], recorded)) };
  keepOut(boardPath, moving.map(({ relPath }) => relPath).filter((relPath) => outside.has(relPath)));
  return null;
}

/**
 * Something else is where a teammate's file belongs, at `there`; null when two of theirs need one place.
 * A file the board has is never to be moved out: the next sync would delete it for everyone.
 */
function pathTaken(boardPath: string, relPath: string, there: string | null): EditedOutcome {
  const isShared = there === null || nulFields(mustGit(boardPath, ["ls-files", "-z"])).some((file) => stampOf(entry(path.join(boardPath, file))) === stampOf(entry(there)));
  return { status: "edited", refusal: new BoardGitError("CONFLICT", isShared
    ? `a teammate's ${relPath} and another file on the board need the same place on this disk, as names that differ only in letter case do`
    : `a teammate's ${relPath} cannot be put in place: ${path.relative(boardPath, there!)} is there and is not on the board`, {
      details: { reason: "path_taken", path: relPath },
      help: isShared ? "rename one of the two files, on either side, then re-run sync"
        : `move ${path.relative(boardPath, there!)} out of the board folder, or, if Git does not ignore it, run a full sync, which commits it; then re-run sync`,
    }) };
}

function moveFailed(what: string, cause: unknown): BoardGitError {
  // Never TRANSIENT, which the command layer reports as a failed push.
  const why = cause instanceof Error ? cause.message : String(cause);
  return new BoardGitError("RUNTIME", `sync ${what}: ${why}`, {
    details: { reason: "move_failed" },
    help: /invalid path|outside repository/i.test(why) ? "a commit on the shared board holds a path Git refuses to check out here. Rename it or remove it on the shared board, then re-run sync"
      : "free some disk space if it is full, and make sure the board folder can be written to; then re-run sync. Every file in the folder is whole",
  });
}

/**
 * Undo a move that stopped part way in the board folder at `boardPath`. Call it with the root lock
 * held, before changing the folder or committing from it. With no record it starts no process.
 */
export function settleStoppedMove(boardPath: string): void {
  let gitDir = path.join(boardPath, ".git");
  try {
    gitDir = path.resolve(boardPath, readFileSync(gitDir, "utf8").trim().slice("gitdir: ".length));
  } catch {
    /* a clone of its own: `.git` is the directory */
  }
  settle(boardPath, gitDir);
}

/**
 * Undo the recorded move, if there is one. Only a path that is exactly as that move leaves it goes
 * back to the last commit: the arriving version, or nothing where the move deletes. Any other content
 * is a person's and stays, as does a path the branch has committed since. The command that moved undoes
 * on `anyBranch` it finds checked out; for a later one the record waits until the board's branch is
 * back. For either it waits while a Git operation someone began is unfinished. A record that cannot be
 * read, or names commits this repository lacks, is dropped.
 */
function settle(boardPath: string, gitDir: string, anyBranch = false): void {
  const { record, work } = filesOf(gitDir);
  let text: string;
  try {
    text = readFileSync(record, "utf8");
  } catch {
    return;
  }
  const [branch, from, to] = /^(\S+) ([0-9a-f]{40,64}) ([0-9a-f]{40,64})\n$/.exec(text)?.slice(1) ?? [];
  const isKnown = from && to && runGit(boardPath, ["rev-list", "--no-walk", from, to, "--"]).status === 0;
  const now = isKnown ? checkoutFacts(boardPath) : null;
  // Someone's merge says in its commit that it holds what it merged, so nothing is taken out from under it.
  if (isKnown && (!now?.head || detectStaleRebase(boardPath, gitDir) || unfinishedGit(gitDir) !== undefined || (now.branch !== branch && !anyBranch))) return;
  try {
    rmSync(work, { recursive: true, force: true });
    if (now?.head && !undo(boardPath, gitDir, from!, to!, now.head)) return;
    rmSync(record, { force: true });
  } catch (error) {
    throw moveFailed(`was stopped while it updated the files in ${boardPath}, and could not undo that`, error);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The undoing itself; false when another Git kept the index locked, for the next command to finish. */
function undo(boardPath: string, gitDir: string, from: string, to: string, head: string): boolean {
  const indexFile = path.join(filesOf(gitDir).work, "index");
  const committed = new Set(head === from ? [] : pathsBetween(boardPath, from, head).map(({ relPath }) => relPath));
  const moving = pathsBetween(boardPath, from, to).filter(({ relPath }) => !committed.has(relPath));
  if (moving.length === 0) return true;
  mkdirSync(path.dirname(indexFile));
  mustGit(boardPath, ["read-tree", from], { indexFile });
  const arriving = checkOut(gitDir, "arriving", from, to);
  const seen = (relPath: string) => stampOf(look(boardPath, relPath));
  const steps = moving.flatMap(({ relPath, added, blob }): Step[] => {
    const step = { relPath, arrives: !added, seen: seen(relPath) };
    return blob !== null && step.seen !== null && sameFile(path.join(boardPath, relPath), path.join(arriving, relPath)) ? [step] : [];
  });
  // Where the move deletes: nothing is there, or only what has just been found to have arrived, under another letter case.
  const arrived = new Set([null, ...steps.map((step) => step.seen)]);
  steps.push(...moving.filter(({ relPath, blob }) => blob === null && arrived.has(seen(relPath))).map(({ relPath }) => ({ relPath, arrives: true, seen: null })));
  const last = checkOut(gitDir, "last", to, head);
  const outside = leftOut(boardPath, gitDir, last);
  for (const step of inOrder(steps)) place(last, boardPath, [step]);
  const reset = runGit(boardPath, ["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: moving.map(({ relPath }) => `${relPath}\0`).join("") });
  if (reset.status === 0) keepOut(boardPath, moving.map(({ relPath }) => relPath).filter((relPath) => outside.has(relPath)));
  return reset.status === 0;
}

/** The paths outside a sparse area, which Git marked in the index beside `staged` and left out of it. */
function leftOut(boardPath: string, gitDir: string, staged: string): Set<string> {
  if (!entry(path.join(gitDir, "info", "sparse-checkout"))) return new Set();
  if (runGit(boardPath, ["config", "--type=bool", "core.sparseCheckout"]).stdout.trim() !== "true") return new Set();
  // Asked in `staged`, since Git takes the mark off a file it finds in the folder.
  const listed = nulFields(mustGit(staged, ["ls-files", "-t", "-z"], { gitDir, workTree: staged, indexFile: path.join(filesOf(gitDir).work, "index") }));
  return new Set(listed.filter((row) => row.startsWith("S ")).map((row) => row.slice(2)).filter((relPath) => !look(staged, relPath)));
}

/**
 * Mark those paths in the board's own index: unmarked, they would look deleted. Not `sparse-checkout
 * reapply`, which clears whole folders outside the area, a person's ignored files included.
 */
function keepOut(boardPath: string, outside: string[]): void {
  const input = outside.filter((relPath) => !look(boardPath, relPath)).map((relPath) => `${relPath}\0`).join("");
  if (input) mustGit(boardPath, ["update-index", "--skip-worktree", "-z", "--stdin"], { input });
}

/**
 * Have Git write what differs between two commits into an empty folder of ours, exactly as it would in
 * the board folder: filters, modes, links, a sparse area, and no path it refuses. Nothing appears for a
 * file it would leave alone. The index beside the folder, at the first commit, keeps Git's own as it is.
 */
function checkOut(gitDir: string, name: string, from: string, to: string): string {
  const { work } = filesOf(gitDir);
  const folder = path.join(work, name);
  mkdirSync(folder);
  const args = [...noHooks(gitDir), "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "read-tree", "-m", "-u", from, to];
  const written = runGit(folder, args, { gitDir, workTree: folder, indexFile: path.join(work, "index"), timeoutMs: NETWORK_TIMEOUT_MS });
  if (written.status !== 0) throw classifyGitError(failureOf(["read-tree"], written));
  return folder;
}

function entry(file: string): BigIntStats | null {
  try {
    return lstatSync(file, { bigint: true });
  } catch {
    return null;
  }
}

/** The first thing on the way to a path that is there and is no folder. A link is none: it leads out of the board. */
function inTheWay(root: string, relPath: string): string | null {
  let folder = root;
  for (const name of relPath.split("/").slice(0, -1)) {
    folder = path.join(folder, name);
    const here = entry(folder);
    if (!here?.isDirectory()) return here && folder;
  }
  return null;
}

/** What is at a path, reached through folders only. */
const look = (root: string, relPath: string): BigIntStats | null => (inTheWay(root, relPath) === null ? entry(path.join(root, relPath)) : null);

/** What tells one save of a file from the next; null when there is no file, only a folder perhaps. */
function stampOf(at: BigIntStats | null): string | null {
  return at === null || at.isDirectory() ? null : `${at.dev} ${at.ino} ${at.size} ${at.mtimeNs} ${at.ctimeNs} ${at.mode}`;
}

/** Whether two paths hold the same bytes, or link to the same place. One that cannot be read is not the same. */
function sameFile(...files: [string, string]): boolean {
  const content = (file: string): Buffer => {
    try {
      return Buffer.from(`link ${readlinkSync(file)}`);
    } catch {
      return readFileSync(file);
    }
  };
  try {
    const [left, right] = files.map(content) as [Buffer, Buffer];
    return left.equals(right);
  } catch {
    return false;
  }
}

/** One path to change: put the checked out file there, or remove what is there. `seen` is the stamp it must still have. */
interface Step {
  relPath: string;
  arrives: boolean;
  seen: string | null;
}

/** What leaves makes room first: for a folder where a file was, a file where a folder was, a name in another letter case. */
const inOrder = (steps: Step[]): Step[] => [...steps].sort((a, b) => Number(a.arrives) - Number(b.arrives));

/** Take each step; false, with the rest not taken, once something else is in a place, or on the way to it, by now. */
function place(staged: string, boardPath: string, steps: Step[]): boolean {
  try {
    return inOrder(steps).every(({ relPath, arrives, seen }) => {
      const [source, target] = [path.join(staged, relPath), path.join(boardPath, relPath)];
      const arriving = arrives ? entry(source) : null;
      // Git would leave it alone.
      if (arrives && !arriving) return true;
      if (inTheWay(boardPath, relPath) !== null) return false;
      // The last look: a save to this file between here and its rename or removal is the only one that can be missed.
      const here = entry(target);
      // Git checks out an empty folder for a submodule, and what is in that is not ours to touch.
      if (here?.isDirectory() && (!arrives || arriving?.isDirectory())) return true;
      if (here?.isDirectory()) {
        if (holdsAnything(target)) return false;
        dropEmptyFolder(target);
      }
      if (stampOf(here) !== seen) return false;
      if (arriving && !arriving.isDirectory()) {
        if (seen === null) mkdirSync(path.dirname(target), { recursive: true });
        return replaceFile(source, target, seen);
      }
      if (seen !== null) rmSync(target);
      if (arriving) mkdirSync(target, { recursive: true });
      for (let folder = path.dirname(target); !arriving && folder !== boardPath; folder = path.dirname(folder)) {
        try { removeFolder(folder); } catch { break; }
      }
      return true;
    });
  } catch (error) {
    if (["ENOTEMPTY", "EEXIST", "ENOTDIR", "EISDIR"].includes(codeOf(error))) return false;
    throw error;
  }
}

const codeOf = (error: unknown): string => String((error as NodeJS.ErrnoException).code);

/** Whether a folder holds more than empty folders. Asked before the first of them goes: a repository in it needs its own. */
const holdsAnything = (folder: string): boolean =>
  readdirSync(folder, { withFileTypes: true }).some((inside) => !inside.isDirectory() || holdsAnything(path.join(folder, inside.name)));

function dropEmptyFolder(folder: string): void {
  for (const inside of readdirSync(folder)) dropEmptyFolder(path.join(folder, inside));
  removeFolder(folder);
}

/** Remove an empty folder, but not the one this command was started in: no Git would run from it any more. */
function removeFolder(folder: string): void {
  const [here, started] = [entry(folder), entry(".")];
  if (here?.ino === started?.ino && here?.dev === started?.dev) throw Object.assign(new Error(`${folder} is in use`), { code: "ENOTEMPTY" });
  rmdirSync(folder);
}

/** False, with nothing replaced, when the file no longer has the stamp `seen` after a wait or a copy. */
function replaceFile(source: string, target: string, seen: string | null): boolean {
  for (let wait = 1; ; wait *= 4) {
    try {
      renameSync(source, target);
      return true;
    } catch (error) {
      if (codeOf(error) === "EXDEV") break;
      // Windows refuses while another program has the file open, as a virus scanner does for a moment.
      if (process.platform !== "win32" || wait > 300 || !["EPERM", "EACCES", "EBUSY"].includes(codeOf(error))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      const here = entry(target);
      if (stampOf(here) !== seen) return false;
      // Nor does it replace a file marked read-only, which Git unmarks as well.
      if (here?.isFile() && (here.mode & 0o200n) === 0n) {
        chmodSync(target, 0o666);
        seen = stampOf(entry(target));
      }
    }
  }
  // The Git directory is on another disk. Sync never commits a file with this kind of name.
  const beside = path.join(path.dirname(target), identityTempName(path.basename(target)));
  try {
    cpSync(source, beside, { verbatimSymlinks: true });
    if (stampOf(entry(target)) !== seen) return false;
    renameSync(beside, target);
    return true;
  } finally {
    rmSync(beside, { force: true });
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
  checkout?: CheckoutFacts;
  swallowed?: string;
}

/** The network half of a pull that only fast-forwards. It moves no file, so it needs no lock. */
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
    return fetched.status === 0 ? { branch, checkout } : { branch, checkout, swallowed: swallowReason(classifyGitError(failureOf(["fetch", "--prune"], fetched))) };
  } catch (error) {
    return { swallowed: isBoardGitError(error) ? swallowReason(error) : "runtime" };
  }
}

/** The local half: move the board to `origin/<branch>` as last fetched, if it has no commit of its own. Never throws. */
export function fastForward(boardPath: string, { branch, checkout, swallowed }: FetchedBoard): FfPullResult {
  const stopped = (reason: string, failure?: BoardGitError): FfPullResult => ({ updated: false, swallowed: reason, ...(failure ? { failure } : {}) });
  if (branch === undefined || checkout === undefined) return stopped(swallowed ?? "runtime");
  try {
    const before = checkout.head;
    if (checkout.branch !== branch || before === null) throw boardBranchMoved(boardPath, branch);
    refuseUnfinishedGit(boardPath, checkout.gitDir);
    const apart = commitsApart(boardPath, before, branch);
    if (apart === null) return stopped("no-upstream");
    const target = apart.upstream;
    if (target !== null && apart.ahead.length > 0) return stopped("diverged");
    if (target !== null) {
      const edited = moveBoard(boardPath, branch, before, target);
      if (edited) return edited.refusal ? stopped(swallowReason(edited.refusal), edited.refusal) : stopped("dirty");
    }
    return { updated: target !== null, heads: { before, after: target ?? before }, ...(swallowed === undefined ? {} : { swallowed }) };
  } catch (error) {
    return isBoardGitError(error) ? stopped(swallowReason(error), error) : stopped("runtime");
  }
}
