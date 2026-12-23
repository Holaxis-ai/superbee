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
  let moved = false;
  // A commit somebody made while the files were being replaced can hold the arriving version of a file
  // where mine was, and more edits on top. No later merge sees that, and the copy is the only text of mine.
  const replacedSince = (): ResolvedConflict[] => {
    const changed = new Set(pathsBetween(boardPath, local, `refs/heads/${branch}`).map(({ relPath }) => relPath));
    return conflicts.filter(({ relPath }) => changed.has(relPath));
  };
  try {
    const texts = readBytesAt(boardPath, overruled.map((relPath) => `${local}:${relPath}`));
    conflicts = overruled.map((relPath, index): ResolvedConflict => {
      const isDoc = isConceptDocPath(relPath);
      const mine = texts[index];
      const saved = mine
        ? protectCopy(() => saveCopyWithBody(exportDir, relPath, mine, isDoc, (file) => created.push(file)))
        : { exportPath: null, bodyExportPath: null };
      return { relPath, entry: isDoc ? conceptIdFromPath(relPath) : relPath, isDoc, ...saved };
    });
    const edited = moveBoard(boardPath, branch, local, next);
    if (edited) return { ...edited, conflicts: replacedSince() };
    moved = true;
    return conflicts.length > 0 ? { status: "resolved", conflicts } : { status: "clean" };
  } finally {
    // Copies of a conflict that did not happen would be reported as waiting for a decision. Until a
    // move that failed is undone, the folder may hold the shared version, and the copy the only text of mine.
    if (!moved && created.length > 0 && !existsSync(path.join(gitDir, MOVE_RECORD))) {
      const needed = new Set(replacedSince().flatMap(({ exportPath, bodyExportPath }) => [exportPath, bodyExportPath]));
      for (const file of created) if (!needed.has(file)) rmSync(file, { force: true });
    }
  }
}

/** The folders a path is in, outermost first. */
const foldersOf = (relPath: string): string[] => relPath.split("/").slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join("/"));

/**
 * Merge `local` into `upstream` as one commit on it, keeping `upstream`'s version of every path the two
 * cannot share. Returns that commit, or `upstream` when nothing local is left to add, and the paths where
 * the local version, or its removal of the file, had to give way.
 */
function merge(
  boardPath: string, local: string, upstream: string, ahead: string[][],
): { next: string; overruled: string[] } {
  // A document's identity is its path: a followed rename would put a conflict on a path the shared board
  // does not have. Which files merge by a rule of their own is the shared board's to say; Git before 2.43
  // ignores that setting and reads the rules in the board folder.
  const merged = runGit(boardPath, [
    "-c", "merge.renames=false", "-c", `attr.tree=${upstream}`,
    "merge-tree", "--write-tree", "-z", "--allow-unrelated-histories", upstream, local,
  ], { timeoutMs: NETWORK_TIMEOUT_MS });
  // Git's answer to an option it does not know.
  if (merged.status === 129) {
    throw new BoardGitError("RUNTIME", "sync needs Git 2.38 or newer to combine your changes with your teammates'; nothing was sent, and your local commits stay", {
      details: { reason: "git_too_old", needed: "2.38" },
      help: "update Git (https://git-scm.com/downloads), then re-run sync",
    });
  }
  if (merged.status > 1) throw classifyGitError(failureOf(["merge-tree"], merged));
  // The tree; with conflicts, `<mode> <blob> <stage>\t<path>` rows, an empty field, and messages, each a
  // count, that many paths, a type and a text.
  let [tree = "", ...fields] = nulFields(merged.stdout);
  const rowsEnd = fields.indexOf("");
  const unmerged = new Set(fields.slice(0, rowsEnd).map((row) => row.slice(row.indexOf("\t") + 1)));
  // Where a file and a folder want one name, Git parks the file under a name of its own making, and only
  // the message has the real one. It can write such a message and park nothing: then no row has its paths.
  const names = new Set(unmerged);
  for (let at = rowsEnd + 1; at < fields.length;) {
    const type = at + 1 + Number(fields[at]);
    const paths = fields.slice(at + 1, type);
    if (paths.some((name) => unmerged.has(name))) for (const name of paths) names.add(name);
    at = type + 2;
  }
  // Such a name does not survive being read as text, and its file would go out with Git's conflict marks in it.
  const unreadable = [...names].find((name) => name.includes("\uFFFD"));
  if (unreadable !== undefined) {
    throw new BoardGitError("CONFLICT", `you and a teammate both changed ${unreadable}, and sync cannot merge a file whose name is not UTF-8; nothing was sent`, {
      details: { reason: "unreadable_name", path: unreadable }, help: "rename the file, on either side, then re-run sync",
    });
  }
  let overruled: string[] = [];
  if (names.size > 0) {
    const isWanted = (relPath: string): boolean => [relPath, ...foldersOf(relPath)].some((name) => names.has(name));
    const taken = pathsBetween(boardPath, tree, upstream).filter(({ relPath }) => isWanted(relPath));
    tree = withRows(boardPath, tree, taken);
    const gaveWay = new Set([...names, ...taken.map(({ relPath }) => relPath)]);
    // Their file where I have a folder is not one I deleted.
    overruled = pathsBetween(boardPath, upstream, local)
      .filter(({ relPath, blob }) => gaveWay.has(relPath) && (blob !== null || unmerged.has(relPath))).map(({ relPath }) => relPath);
  }

  if (tree === mustGit(boardPath, ["rev-parse", `${upstream}^{tree}`]).trim()) return { next: upstream, overruled };
  const [name = "", email = "", date = "", own = ""] = mustGit(boardPath, ["log", "-1", "--date=raw", "--format=%an%x00%ae%x00%ad%x00%B", local]).split("\0");
  const hasMerge = ahead.some(([, ...parents]) => parents.length > 1);
  const message = ahead.length === 1 && !hasMerge ? own
    : `board: ${hasMerge ? "local work that includes a merge" : `${ahead.length} local commits`}\n\n${mustGit(boardPath, ["log", "--no-merges", "--format=- %s", `${upstream}..${local}`])}`;
  const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` };
  return { next: commitTree(boardPath, tree, upstream, message, { env }), overruled };
}

/** `tree` with each of `rows` as its second commit has it. */
function withRows(boardPath: string, tree: string, rows: ChangedPath[]): string {
  const scratch = mkdtempSync(path.join(tmpdir(), "superbee-merge-"));
  const options = { indexFile: path.join(scratch, "index") };
  try {
    mustGit(boardPath, ["read-tree", tree], options);
    // Mode 0 removes a path. A file put where a folder is takes the folder's place.
    mustGit(boardPath, ["update-index", "-z", "--index-info"], {
      ...options, input: rows.map(({ mode, blob, relPath }) => `${mode} ${blob ?? "0".repeat(tree.length)}\t${relPath}\0`).join(""),
    });
    return mustGit(boardPath, ["write-tree"], options).trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
