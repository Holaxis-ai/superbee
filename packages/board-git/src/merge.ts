// Bringing a board folder up to date with the shared board.
//
// The two boards are merged once, tip against tip, on Git objects alone: nothing is checked out. The
// board folder then moves to the merged commit in one step (`move.ts`). A file saved since the last
// commit stops that step: the caller commits it and asks again.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { conceptIdFromPath } from "@superbee/core";
import { BoardGitError, classifyGitError } from "./errors.js";
import {
  MOVE_RECORD,
  NETWORK_TIMEOUT_MS,
  boardBranchOf,
  commitTree,
  commitsApart,
  failureOf,
  isConceptDocPath,
  mustGit,
  nulFields,
  pathsBetween,
  readBytesAt,
  requireBoardBranch,
  runGit,
  type ChangedPath,
} from "./porcelain.js";
import { moveBoard, type EditedOutcome } from "./move.js";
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

export type MergeResolvingOutcome =
  | { status: "clean" }
  /** The board moved. One entry per conflicted file, each saved once, with its final local content. */
  | { status: "resolved"; conflicts: ResolvedConflict[] }
  /**
   * The board did not move, because the folder or its branch holds something newer than the commit this
   * merge started from. Commit it and ask again. `refusal` is Git's own, when it gave one. `conflicts` are
   * those whose file a newer commit has replaced: the next merge may not find them, so report them.
   */
  | (EditedOutcome & { conflicts: ResolvedConflict[] })
  /** `origin` has no such board branch. The command layer routes to explicit `sync --establish`. */
  | { status: "no_upstream" };

/**
 * Bring `branch`'s checkout at `boardPath` up to `origin/<branch>` as last fetched, with the local
 * commits' result on top as one commit. Where both sides changed a file and Git cannot join the two, the
 * shared version stays and the local one is saved under `exportDir` (see `saved-copies.ts`);
 * `protectCopy` guards that folder.
 */
export function mergeResolving(
  boardPath: string,
  exportDir: string,
  protectCopy: <T>(save: () => T) => T = (save) => save(),
  branch: string = boardBranchOf(boardPath),
): MergeResolvingOutcome {
  const { head: local, gitDir } = requireBoardBranch(boardPath, branch);
  const apart = commitsApart(boardPath, local, branch);
  if (apart === null) return { status: "no_upstream" };
  const { ahead, upstream } = apart;
  if (upstream === null) return { status: "clean" };
  // Prove a copy can be saved before doing work that may need one.
  if (ahead.length > 0) protectCopy(() => {});
  const { next, overruled } = ahead.length > 0 ? merge(boardPath, local, upstream, ahead) : { next: upstream, overruled: [] };

  const created: string[] = [];
  let conflicts: ResolvedConflict[] = [];
  // Copies of a conflict that did not happen would be reported as waiting for a decision. But a commit
  // somebody made while the files were being replaced can hold the arriving version of a file where mine
  // was, and more edits on top: no later merge sees that, and the copy is the only text of mine. The
  // same can be so until a move that failed is undone.
  const keepReplaced = (): ResolvedConflict[] => {
    const changed = new Set(pathsBetween(boardPath, local, `refs/heads/${branch}`).map(({ relPath }) => relPath));
    const replaced = conflicts.filter(({ relPath }) => changed.has(relPath));
    const needed = new Set(replaced.flatMap(({ exportPath, bodyExportPath }) => [exportPath, bodyExportPath]));
    if (!existsSync(path.join(gitDir, MOVE_RECORD))) for (const file of created) if (!needed.has(file)) rmSync(file, { force: true });
    return replaced;
  };
  let edited: EditedOutcome | null;
  try {
    const texts = readBytesAt(boardPath, overruled.filter(({ blob }) => blob !== null).map(({ relPath }) => `${local}:${relPath}`));
    conflicts = overruled.map(({ relPath, blob }): ResolvedConflict => {
      const isDoc = isConceptDocPath(relPath);
      const entry = { relPath, entry: isDoc ? conceptIdFromPath(relPath) : relPath, isDoc };
      if (blob === null) return { ...entry, exportPath: null, bodyExportPath: null };
      const mine = texts.shift();
      if (!mine) {
        throw new BoardGitError("RUNTIME", `sync could not read your version of ${relPath}, which a teammate changed too, so it stopped; nothing was sent`, {
          details: { reason: "unreadable_version", path: relPath },
        });
      }
      return { ...entry, ...protectCopy(() => saveCopyWithBody(exportDir, relPath, mine, isDoc, (file) => created.push(file))) };
    });
    edited = moveBoard(boardPath, branch, local, next);
  } catch (error) {
    if (created.length > 0) keepReplaced();
    throw error;
  }
  if (edited) return { ...edited, conflicts: keepReplaced() };
  return conflicts.length > 0 ? { status: "resolved", conflicts } : { status: "clean" };
}

/** The folders a path is in, outermost first. */
const foldersOf = (relPath: string): string[] => relPath.split("/").slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join("/"));

/**
 * Put what `local` changed on `upstream` as one commit. A document's identity is its path, so each path is
 * settled on its own. What only the local side changed lands as it is there. Where both changed a regular
 * file, Git joins the two texts. What it cannot join stays as `upstream` has it, and so does anything else
 * both changed, or that has a file on one side where the other has a folder. Returns that commit, or
 * `upstream` when nothing local is left to add, and the local versions that gave way.
 */
function merge(
  boardPath: string, local: string, upstream: string, ahead: string[][],
): { next: string; overruled: ChangedPath[] } {
  const found = runGit(boardPath, ["merge-base", "--all", upstream, local]);
  if (found.status > 1) throw classifyGitError(failureOf(["merge-base"], found));
  // Two boards that merged each other before have several bases. Where those differ, or both sides changed
  // a file since, nobody can tell whose change is newer: the shared version stays and mine is saved.
  const [base, ...others] = found.status === 0 ? found.stdout.trim().split("\n") : [mustGit(boardPath, ["mktree"], { input: "" }).trim()];
  const changedTo = (tip: string) => new Map(pathsBetween(boardPath, base!, tip).map((row) => [row.relPath, row]));
  const [mine, theirs, unsure] = [changedTo(local), changedTo(upstream), new Set(others.flatMap((other) => [...changedTo(other).keys()]))];

  // Everything starts as the shared board has it, and only what lands here can change that.
  const differing = pathsBetween(boardPath, upstream, local);
  const [landing, texts, gaveWay] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const { relPath, blob, was, mode } of differing) {
    const other = theirs.get(relPath);
    const isUnsure = unsure.has(relPath);
    if (!mine.has(relPath) && !isUnsure) continue;
    // Such a name does not survive being read as text: another file would land.
    if (relPath.includes("\uFFFD")) {
      throw new BoardGitError("CONFLICT", `the name of ${relPath} is not UTF-8, and sync cannot merge it; nothing was sent`, {
        details: { reason: "unreadable_name", path: relPath }, help: "rename the file, or merge the shared board into the board folder by hand with `git merge`; then re-run sync",
      });
    }
    if (!other && !isUnsure) landing.add(relPath);
    else if (!other?.mode.startsWith("100") || !mode.startsWith("100")) gaveWay.add(relPath);
    // With one text on both sides only the mode differs, which is no reason to save a copy.
    else if (blob !== was) (mine.get(relPath)?.added || others.length > 0 ? gaveWay : texts).add(relPath);
  }
  // Of a file and a folder that want one name, Git's index drops one without a word.
  const staying = new Set(differing.filter(({ relPath, blob }) => blob === null && !landing.has(relPath)).map(({ relPath }) => relPath));
  const folders = new Set([...staying].flatMap(foldersOf));
  for (const { relPath, blob } of differing) {
    if (blob === null || !(folders.has(relPath) || foldersOf(relPath).some((folder) => staying.has(folder)))) continue;
    if (landing.delete(relPath)) gaveWay.add(relPath);
  }
  const rows = differing.filter(({ relPath }) => landing.has(relPath));
  if (texts.size > 0) {
    // Which files merge by a rule of their own is the shared board's to say; Git before 2.43 ignores this
    // setting and reads the rules in the board folder.
    // Git is shown the base and these files alone: with nothing added, gone or moved there is no rename to
    // follow, and nothing else in the two boards it could stumble over.
    const env = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "superbee"], [`GIT_${who}_EMAIL`, "superbee@superbee.invalid"]]));
    const [shared, own] = [theirs, mine].map((side) => {
      const tree = withRows(boardPath, base!, [...side.values()].filter(({ relPath }) => texts.has(relPath)));
      return mustGit(boardPath, ["commit-tree", "-p", base!, "-m", "one side", tree], { env }).trim();
    });
    const args = ["-c", `attr.tree=${upstream}`, "merge-tree", "--write-tree", "--no-messages", "-z", shared!, own!];
    const merged = runGit(boardPath, args, { timeoutMs: NETWORK_TIMEOUT_MS });
    // Git's answer to an option it does not know.
    if (merged.status === 129) {
      throw new BoardGitError("RUNTIME", "sync needs Git 2.38 or newer when you and a teammate changed the same file; nothing was sent, and your local commits stay", {
        details: { reason: "git_too_old", needed: "2.38" }, help: "update Git (https://git-scm.com/downloads), then re-run sync",
      });
    }
    if (merged.status > 1) throw classifyGitError(failureOf(["merge-tree"], merged));
    // The tree, then a `<mode> <blob> <stage>\t<path>` row for each version Git could not join.
    const [tree = "", ...unjoined] = nulFields(merged.stdout);
    for (const version of unjoined) {
      const relPath = version.slice(version.indexOf("\t") + 1);
      if (texts.delete(relPath)) gaveWay.add(relPath);
    }
    rows.push(...pathsBetween(boardPath, upstream, tree).filter(({ relPath }) => texts.has(relPath)));
  }
  // A pointer to a repository inside the board holds no text of its own to save.
  const overruled = differing.filter(({ relPath, mode }) => gaveWay.has(relPath) && mode !== "160000");
  if (rows.length === 0) return { next: upstream, overruled };

  const [name = "", email = "", date = "", own = ""] = mustGit(boardPath, ["log", "-1", "--date=raw", "--format=%an%x00%ae%x00%ad%x00%B", local]).split("\0");
  const hasMerge = ahead.some(([, ...parents]) => parents.length > 1);
  const message = ahead.length === 1 && !hasMerge ? own
    : `board: ${hasMerge ? "local work that includes a merge" : `${ahead.length} local commits`}\n\n${mustGit(boardPath, ["log", "--no-merges", "--format=- %s", `${upstream}..${local}`])}`;
  const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` };
  return { next: commitTree(boardPath, withRows(boardPath, upstream, rows), upstream, message, { env }), overruled };
}

/** The tree of `commit` with `rows` in it. */
function withRows(boardPath: string, commit: string, rows: ChangedPath[]): string {
  const scratch = mkdtempSync(path.join(tmpdir(), "superbee-merge-"));
  const options = { indexFile: path.join(scratch, "index") };
  try {
    mustGit(boardPath, ["read-tree", commit], options);
    // Mode 0 removes a path. A file put where a folder is takes the folder's place.
    mustGit(boardPath, ["update-index", "-z", "--index-info"], {
      ...options, input: rows.map(({ mode, blob, relPath }) => `${mode} ${blob ?? "0".repeat(commit.length)}\t${relPath}\0`).join(""),
    });
    return mustGit(boardPath, ["write-tree"], options).trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
