// Bringing a board folder up to date with the shared board.
//
// Local commits are replayed onto the shared board in a private checkout inside the repository's git
// directory, then the board folder moves to the result in one step. That step does not begin while a
// file it would replace has a save newer than the last commit: the caller commits it and asks again.
// Once Git begins to write, it does not look again, so a save to one of the arriving files made while
// they are being written can be lost. The board folder itself is never in the middle of a rebase.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { conceptIdFromPath } from "@superbee/core";
import { BoardGitError, classifyGitError } from "./errors.js";
import {
  BOARD_REMOTE,
  NETWORK_TIMEOUT_MS,
  boardBranchOf,
  detectStaleRebase,
  failureOf,
  identityFlags,
  isConceptDocPath,
  mustGit,
  nulFields,
  requireBoardBranch,
  runGit,
  runGitBytes,
  type GitRunResult,
} from "./porcelain.js";
import { moveBoard, noHooks, type EditedOutcome } from "./move.js";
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
  | EditedOutcome
  /** `origin` has no such board branch. The command layer routes to explicit `sync --establish`. */
  | { status: "no_upstream" };

/** The private checkout's folder in the common git dir, the start of its name under `worktrees/`, and the note there that it is ours. */
const REPLAY = "superbee-replay";

/**
 * A document's identity is its path, so a replay never follows a rename: a followed rename puts a
 * teammate's edit and its conflict on a path upstream does not have. Git keeps this option in the
 * rebase state, so `--continue` and `--skip` inherit it, and it overrides a host `merge.renames`.
 */
const REBASE_BY_PATH = ["-X", "no-renames"];

/** Backstop: every stop finishes or drops one commit of a finite list, so this should be unreachable. */
const MAX_REPLAY_STOPS = 1000;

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
    writeFileSync(path.join(gitDir, REPLAY), "");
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

/**
 * Remove the private checkout, including one a killed sync left. The caller holds the clone's sync
 * lock. A registration under this name without our note is left, unless Git had not yet given it a
 * folder: it may be somebody's own, and it stops nothing. What cannot be removed now (a file another
 * program holds open) stays for the next run.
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
    if (existsSync(path.join(registration, REPLAY)) || !existsSync(path.join(registration, "gitdir"))) remove(registration);
  }
  remove(path.join(commonDir, REPLAY));
}
