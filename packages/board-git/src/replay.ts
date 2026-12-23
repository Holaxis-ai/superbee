// Bringing a board folder up to date with the shared board.
//
// Local commits are replayed onto the shared board in a private checkout inside the repository's git
// directory, then the board folder moves to the result in one step. That step does not begin while a
// file it would replace has a save newer than the last commit: the caller commits it and asks again.
// Once Git begins to write, it does not look again, so a save to one of the arriving files made while
// they are being written can be lost. The board folder itself is never in the middle of a rebase.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { conceptIdFromPath } from "@superbee/core";
import { BoardGitError, classifyGitError } from "./errors.js";
import {
  BOARD_REMOTE,
  NETWORK_TIMEOUT_MS,
  boardBranchMoved,
  boardBranchOf,
  checkoutFacts,
  detectStaleRebase,
  failureOf,
  identityFlags,
  ignoredFileError,
  ignoredFileInTheWay,
  isConceptDocPath,
  moveBoardRef,
  mustGit,
  nulFields,
  pathsBetween,
  requireBoardBranch,
  runGit,
  runGitBytes,
  shellToken,
  type ChangedPath,
  type GitRunResult,
} from "./porcelain.js";
import { saveCopyWithBody } from "./saved-copies.js";

/** One conflicted file: the shared version was kept and the local one saved aside. */
export interface ResolvedConflict {
  /** The repo-relative path of the conflicted file. */
  relPath: string;
  /** The doc id for a concept doc; the repo-relative path VERBATIM for a reserved/non-doc file. */
  entry: string;
  /**
   * True when `entry` is a concept-doc id. Consumers must branch on this, never re-derive it from
   * the entry string: a dotted doc id like `notes/v1.2` looks just like a raw path.
   */
  isDoc: boolean;
  /** Absolute path of the saved local version's exact bytes, or null when the local side deleted the file. */
  exportPath: string | null;
  /**
   * Absolute path of the saved version's body only, which `doc update <id> --body-file` takes
   * LITERALLY (the full copy would nest its frontmatter into the body). Only for a concept doc that
   * parses; null otherwise.
   */
  bodyExportPath: string | null;
}

export type FetchRebaseResolvingOutcome =
  | { status: "clean" }
  /** The board moved. One entry per conflicted file, each saved once, with its final local content. */
  | { status: "resolved"; conflicts: ResolvedConflict[] }
  /**
   * The board did not move and no copy was kept, because the folder or its branch holds something
   * newer than the commit this replay started from. Commit it and ask again. `refusal` is Git's own, when it gave one.
   */
  | { status: "edited"; refusal?: BoardGitError }
  /** `origin` has no such board branch. The command layer routes to explicit `sync --establish`. */
  | { status: "no_upstream" };

/** The private checkout's folder in the common git dir, and the start of its name under `worktrees/`. */
const REPLAY = "superbee-replay";

/**
 * A document's identity is its path, so a replay never follows a rename: a followed rename puts a
 * teammate's edit and its conflict on a path upstream does not have. Git keeps this option in the
 * rebase state, so `--continue` and `--skip` inherit it, and it overrides a host `merge.renames`.
 */
const REBASE_BY_PATH = ["-X", "no-renames"];

/** Backstop: every stop finishes or drops one commit of a finite list, so this should be unreachable. */
const MAX_REPLAY_STOPS = 1000;

/** A folder nobody creates: a person's Git hooks never run for a step sync takes on its own. */
const noHooks = (gitDir: string): string[] => ["-c", `core.hooksPath=${path.join(gitDir, "superbee-no-hooks")}`];

/**
 * Bring `branch`'s checkout at `boardPath` onto `origin/<branch>` as last fetched. Local commits that
 * touch other files land on top. Where both sides changed a file, the shared version stays and the
 * local one is saved under `exportDir` (see `saved-copies.ts`); `protectCopy` guards that folder.
 */
export function rebaseResolving(
  boardPath: string,
  exportDir: string,
  protectCopy: <T>(save: () => T) => T = (save) => save(),
  branch: string = boardBranchOf(boardPath),
): FetchRebaseResolvingOutcome {
  const { head: local, commonDir } = requireBoardBranch(boardPath, branch);
  // One commit from here on: another fetch can move the ref.
  const fetched = runGit(boardPath, ["rev-parse", "--verify", "--quiet", `refs/remotes/${BOARD_REMOTE}/${branch}^{commit}`]);
  if (fetched.status !== 0) return { status: "no_upstream" };
  const upstream = fetched.stdout.trim();
  // Each row: `<` (here only) or `>` (upstream only) and the commit, then its parents.
  const apart = mustGit(boardPath, ["rev-list", "--left-right", "--parents", `${local}...${upstream}`]).split("\n");
  const ahead = apart.filter((row) => row.startsWith("<"));
  if (!apart.some((row) => row.startsWith(">"))) return { status: "clean" };
  // Prove a copy can be saved before doing work that may need one.
  if (ahead.length > 0) protectCopy(() => {});
  const parents = new Map(ahead.map((row) => row.slice(1).split(" ")).map(([commit, ...rest]) => [commit!, rest]));
  let newest = local;
  while (parents.get(newest)?.length === 1) newest = parents.get(newest)![0]!;
  const merge = (parents.get(newest)?.length ?? 0) > 1 ? newest : null;
  const { next, stopped } = ahead.length > 0 ? replay(boardPath, commonDir, local, upstream, merge) : { next: upstream, stopped: new Map() };

  const created: string[] = [];
  let moved = false;
  try {
    const conflicts = [...stopped].map(([relPath, lastLocalBlob]): ResolvedConflict => {
      const isDoc = isConceptDocPath(relPath);
      const blob = (name: string) => runGitBytes(boardPath, ["cat-file", "blob", name]);
      // The local tip's bytes. A tip without the file, or with the shared version already (a commit
      // made while an earlier try moved the folder), says nothing of mine: take the last commit that stopped.
      const atTip = blob(`${local}:${relPath}`);
      const own = atTip.status === 0 && runGit(boardPath, ["diff-tree", "-r", "--quiet", local, upstream, "--", `:(literal)${relPath}`]).status !== 0;
      const mine = own || lastLocalBlob === null ? atTip : blob(lastLocalBlob);
      const saved = mine.status === 0
        ? protectCopy(() => saveCopyWithBody(exportDir, relPath, mine.stdout, isDoc, (file) => created.push(file)))
        : { exportPath: null, bodyExportPath: null };
      return { relPath, entry: isDoc ? conceptIdFromPath(relPath) : relPath, isDoc, ...saved };
    });
    const edited = moveBoard(boardPath, branch, local, next);
    if (edited) return edited;
    moved = true;
    return conflicts.length > 0 ? { status: "resolved", conflicts } : { status: "clean" };
  } finally {
    // Copies of a conflict that did not happen would be reported as waiting for a decision.
    if (!moved) for (const file of created) rmSync(file, { force: true });
  }
}

/**
 * Move `branch` and its checkout from commit `from` to `to`, or return `edited` for the caller to
 * commit what is new and ask again. Git's dry run decides, from the files as they are, whether a
 * newer save is in the way; no message is parsed. A move that may have written some files before it
 * failed throws, and the caller must not commit.
 */
function moveBoard(boardPath: string, branch: string, from: string, to: string): { status: "edited"; refusal?: BoardGitError } | null {
  const { head, gitDir } = requireBoardBranch(boardPath, branch);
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
  const written = readTree("-m", "-u", from, to);
  if (written.status !== 0) {
    requireBoardBranch(boardPath, branch);
    const failure = classifyGitError(failureOf(["read-tree"], written));
    // A save after the dry run makes Git refuse here instead, before it writes anything.
    if (!mayHaveWritten(boardPath, to, moving)) return { status: "edited", refusal: failure };
    const damaged = repairPartialWrites(boardPath, from, to, moving);
    const names = (added: boolean) => damaged.filter((file) => file.added === added).map(({ relPath }) => relPath);
    const [committed, arriving, all] = [names(false), names(true), damaged.map(({ relPath }) => relPath)];
    throw new BoardGitError(failure.code, `sync could not finish updating the files in ${boardPath}: ${failure.message}` +
      (all.length === 0 ? "" : `. These files are missing or cut off: ${all.join(", ")}`), {
      details: { ...failure.details, reason: "move_failed", ...(all.length === 0 ? {} : { damaged_files: all }) },
      help: "free some disk space if it is full, " +
        (committed.length === 0 ? "" : `run \`git -C ${shellToken(boardPath)} checkout HEAD -- ${committed.map(shellToken).join(" ")}\` to put your last committed version of those files back, `) +
        (arriving.length === 0 ? "" : `delete ${arriving.map(shellToken).join(" ")} in the folder if there, which sync will bring again, `) +
        `then re-run sync${all.length === 0 ? "; every file in the folder is whole" : ""}`,
    });
  }
  const moveRef = (was: string, now: string) =>
    moveBoardRef(boardPath, branch, was, now, "superbee sync: move to the shared board", quiet).status === 0;
  const moved = moveRef(from, to);
  // Git writes into whatever is checked out. If someone switched branches meanwhile, their folder gets
  // its own files back and the board keeps the commit it had.
  const after = checkoutFacts(boardPath);
  if (after?.branch !== branch && !(after && detectStaleRebase(boardPath, after.gitDir))) {
    giveBack(boardPath, gitDir, to, moving);
    if (moved) moveRef(to, from);
    throw boardBranchMoved(boardPath, branch);
  }
  // The branch got a commit of its own after the check. The files have moved, so that commit and what
  // the folder now holds are replayed together.
  return moved ? null : { status: "edited" };
}

/**
 * Whether a failed move may have written into the folder. Git writes a file from its start, so what it
 * leaves is missing, or a beginning of the version it was writing; a file as committed was not reached,
 * and one with any other content is a person's.
 */
function mayHaveWritten(boardPath: string, to: string, moving: readonly ChangedPath[]): boolean {
  const changed = new Set(nulFields(mustGit(boardPath, ["diff-files", "--name-only", "-z"])));
  return moving.some(({ relPath, added, blob }) => {
    const kind = kindAt(boardPath, relPath);
    if (added ? kind === "missing" : !changed.has(relPath)) return false;
    if (kind !== "file") return true;
    if (blob === null) return false;
    const now = readFileSync(path.join(boardPath, relPath));
    const theirs = versionAt(boardPath, to, relPath);
    return theirs === null || beginsWith(theirs, now);
  });
}

function kindAt(boardPath: string, relPath: string): "file" | "missing" | "other" {
  try {
    return lstatSync(path.join(boardPath, relPath)).isFile() ? "file" : "other";
  } catch {
    return "missing";
  }
}

/** The bytes `commit` puts in the folder at a path, or null when it holds no file there. */
function versionAt(boardPath: string, commit: string, relPath: string): Buffer | null {
  const r = runGitBytes(boardPath, ["cat-file", "--filters", `${commit}:${relPath}`]);
  return r.status === 0 ? r.stdout : null;
}

const beginsWith = (whole: Buffer, start: Buffer): boolean => whole.subarray(0, start.length).equals(start);

/**
 * After a move that stopped part way, put back every file it left missing or cut off, so the next
 * commit cannot carry one. A file with any other content stays: it is whole, or a person's. Returns
 * the files it could not put right, for a person to.
 */
function repairPartialWrites(boardPath: string, from: string, to: string, moving: readonly ChangedPath[]): ChangedPath[] {
  const damaged: ChangedPath[] = [];
  for (const changed of moving) {
    const { relPath, added, blob } = changed;
    if (blob === null) continue;
    const file = path.join(boardPath, relPath);
    /** Remove the file if it is only the beginning of `whole`. */
    const removeCutOff = (whole: Buffer | null): boolean => {
      const now = readFileSync(file);
      if (whole === null || now.length >= whole.length || !beginsWith(whole, now)) return false;
      rmSync(file);
      return true;
    };
    try {
      const kind = kindAt(boardPath, relPath);
      if (kind === "other" || (kind === "missing" && added)) continue;
      const committed = added ? null : versionAt(boardPath, from, relPath);
      if (kind === "file" && (committed?.equals(readFileSync(file)) || !removeCutOff(versionAt(boardPath, to, relPath)))) continue;
      // `checkout-index` only creates: a file saved here meanwhile stays.
      if (added || runGit(boardPath, ["checkout-index", "-q", "--", relPath]).status === 0) continue;
      if (kindAt(boardPath, relPath) === "missing" || removeCutOff(committed)) damaged.push(changed);
    } catch {
      damaged.push(changed);
    }
  }
  return damaged;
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

/**
 * Replay the commits of `local` that `upstream` lacks onto it, keeping `upstream`'s version of every
 * file both sides changed. Returns the new commit and, for each such file, the last local blob a stop
 * held (null when the local side deleted it).
 *
 * `merge` is the newest merge among those commits. Replaying the commits around a merge would leave
 * out whatever only the merge holds, so everything up to it lands as one commit: Git merges it with
 * `upstream` from everything the two share, and the result has `upstream` as its only parent. The
 * commits after it are replayed one by one, as without a merge.
 *
 * The private checkout is sparse, so only conflicting files are written, and every setting it needs
 * travels on the command line: the repository's own configuration does not change.
 */
function replay(
  boardPath: string, commonDir: string, local: string, upstream: string, merge: string | null,
): { next: string; stopped: Map<string, string | null> } {
  const checkout = path.join(commonDir, REPLAY);
  discardReplay(commonDir);
  mustGit(boardPath, [
    "-c", "core.longpaths=true", "-c", "worktree.useRelativePaths=false",
    "worktree", "add", "-q", "--force", "--force", "--detach", "--no-checkout", checkout, merge === null ? local : upstream,
  ]);
  try {
    const gitDir = path.resolve(checkout, readFileSync(path.join(checkout, ".git"), "utf8").trim().slice("gitdir: ".length));
    // Attributes decide how a file merges, and Git reads them from the checkout.
    mkdirSync(path.join(gitDir, "info"), { recursive: true });
    writeFileSync(path.join(gitDir, "info", "sparse-checkout"), ".gitattributes\n");
    // A resolution Git recorded earlier must not settle a conflict before it is seen here.
    const flags = [
      "-c", "core.sparseCheckout=true", "-c", "core.sparseCheckoutCone=false", "-c", "core.longpaths=true",
      "-c", "rebase.updateRefs=false", "-c", "rerere.enabled=false", "-c", "merge.ff=true", ...noHooks(gitDir), ...identityFlags(boardPath),
    ];
    const run = (args: string[], input?: string): GitRunResult =>
      runGit(checkout, [...flags, ...args], { rebase: true, timeoutMs: NETWORK_TIMEOUT_MS, ...(input === undefined ? {} : { input }) });
    const git = (...args: string[]): GitRunResult => run(args);
    const must = (args: string[], input?: string): string => {
      const r = run(args, input);
      if (r.status !== 0) throw classifyGitError(failureOf(args, r));
      return r.stdout;
    };
    must(["read-tree", "-m", "-u", "HEAD"]);

    const stopped = new Map<string, string | null>();
    /** Settle every unmerged file with `upstream`'s version; false when there is none. */
    const settle = (): boolean => {
      // Rebasing INVERTS ours/theirs: stage 3 is the LOCAL version. Each row: mode, blob, stage, path.
      const unmerged = nulFields(must(["ls-files", "-u", "-z"])).map((row) => {
        const tab = row.indexOf("\t");
        const [, blob = "", stage] = row.slice(0, tab).split(" ");
        return { blob, stage, relPath: row.slice(tab + 1) };
      });
      for (const relPath of new Set(unmerged.map((row) => row.relPath))) {
        stopped.set(relPath, unmerged.find((row) => row.relPath === relPath && row.stage === "3")?.blob ?? null);
        if (git("cat-file", "-e", `${upstream}:${relPath}`).status === 0) {
          must(["checkout", upstream, "--", `:(literal)${relPath}`]);
        } else {
          must(["update-index", "--force-remove", "--", relPath]);
          rmSync(path.join(checkout, relPath), { recursive: true, force: true });
        }
      }
      return unmerged.length > 0;
    };
    const unchanged = (): boolean => git("diff", "--cached", "--quiet", "HEAD").status === 0;

    let onto = [upstream];
    if (merge !== null) {
      const step = git("merge", "-q", "--squash", "--no-verify-signatures", ...REBASE_BY_PATH, merge);
      if (!settle() && step.status !== 0) throw classifyGitError(failureOf(["merge"], step));
      if (!unchanged()) {
        const [author, date] = must(["log", "-1", "--format=%an <%ae>%n%ad", "--date=raw", merge]).split("\n");
        const subjects = must(["log", "--no-merges", "--format=- %s", `${upstream}..${merge}`]);
        must(["commit", "-q", "--no-verify", `--author=${author}`, `--date=@${date}`, "-F", "-"],
          `board: local work that includes a merge\n\n${subjects}`);
      }
      const next = must(["rev-parse", "HEAD"]).trim();
      if (merge === local) return { next, stopped };
      onto = ["--onto", next, merge, local];
    }
    let step = git("rebase", ...REBASE_BY_PATH, ...onto);
    for (let stops = 0; detectStaleRebase(checkout, gitDir); stops += 1) {
      if (stops === MAX_REPLAY_STOPS) {
        throw new BoardGitError("RUNTIME", `sync's replay did not finish after ${MAX_REPLAY_STOPS} stops; the board is unchanged`);
      }
      if (settle()) {
        step = git("rebase", "--continue");
        continue;
      }
      // A commit whose every change was a file kept at upstream is now empty: drop it. Anything
      // else Git stopped for is a failure, and skipping would lose what the commit holds.
      if (!unchanged()) throw classifyGitError(failureOf(["rebase"], step));
      step = git("rebase", "--skip");
    }
    if (step.status !== 0) throw classifyGitError(failureOf(["rebase"], step));
    return { next: must(["rev-parse", "HEAD"]).trim(), stopped };
  } finally {
    discardReplay(commonDir);
  }
}

/** Whether two paths name one folder, by its identity on disk; null when that cannot be read. */
function sameFolder(a: string, b: string): boolean | null {
  try {
    const [left, right] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return left.ino === 0n || right.ino === 0n ? null : left.ino === right.ino && left.dev === right.dev;
  } catch {
    return null;
  }
}

/**
 * Remove the private checkout, including one a killed sync left. The caller holds the clone's sync
 * lock. A registration under this name that belongs to a folder elsewhere, or that cannot be told
 * from one, is left: it may be somebody's own, and it stops no replay. What cannot be removed now (a
 * file another program holds open) stays for the next run.
 */
export function discardReplay(commonDir: string): void {
  const remove = (target: string) => {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* a replay that needs the place fails on its own `worktree add`, with Git's reason */
    }
  };
  const registrations = path.join(commonDir, "worktrees");
  const names = existsSync(registrations) ? readdirSync(registrations).filter((name) => name.startsWith(REPLAY)) : [];
  for (const name of names) {
    const registration = path.join(registrations, name);
    const pointer = path.join(registration, "gitdir");
    if (existsSync(pointer)) {
      const folder = path.dirname(path.resolve(registration, readFileSync(pointer, "utf8").trim()));
      if (path.basename(folder) !== REPLAY || sameFolder(path.dirname(folder), commonDir) !== true) continue;
    }
    remove(registration);
  }
  remove(path.join(commonDir, REPLAY));
}
