// Where a bundle lives: its home, `local`, `git` or `hosted`.
//
// The folder is always the working copy; the home decides only how its changes travel. Every
// command that names a bundle reports it from this one derivation, so `bundle locate`, `status`,
// `home` and `session-start` never disagree. It reads private state and local Git only: no
// request, no fetch, no sign-in.
//
//   hosted  the folder is a live hosted checkout (its private binding, keyed by path and folder
//           identity, names it)
//   git     the folder is a Git board: the provisioned `board` worktree, or the conventional
//           bundle committed with the code on the current branch (in-tree)
//   local   everything else, including a bundle not yet shared with `sync --establish`
//
// A local or Git folder that carries a hosted checkout marker (`.superbee/checkout.json`) but no
// binding is reported as a `copy` of a checkout: moved, copied or restored. The marker never
// changes the home; only `checkout --adopt` binds the folder again. A local one is refused by
// `sync` and by the local MCP app's writes (`unboundLocalCopyAt`), since nothing done there
// reaches the host.
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import {
  BOARD_REMOTE,
  isDeclaredBoardBranch,
  checkoutFacts,
  committedBundleAtHead,
  countUncommitted,
  hasWorktreeSignature,
  inTreeBehindCount,
  inTreeUnpushedCount,
  inTreeUpstreamSha,
  resolveBundleKey,
  resolveInTreeUpstream,
  runGit,
  type BundleDirName,
} from "@superbee/board-git";

import { bindingForPath, type CheckoutBinding } from "./hosted/binding.js";
import { readCheckoutMarker, unboundCopyDetail, type CheckoutMarker } from "./hosted/marker.js";
import { unsettledConflicts } from "./saved-conflicts.js";

export type BundleHome = "local" | "git" | "hosted";

/** A Git board as local Git sees it. */
export interface GitBoardFacts {
  /** `branch` for the provisioned `board` worktree, `in-tree` for a bundle committed with the code. */
  readonly channel: "branch" | "in-tree";
  /** The checked-out branch (`board` for the worktree), or null when detached. */
  readonly branch: string | null;
  /** The tracking ref (`origin/board`, `origin/main`), or null when there is none. */
  readonly upstream: string | null;
  /** True once the branch tracks an upstream: teammates reach it through `sync`. */
  readonly shared: boolean;
  /** The Git working tree that holds the bundle, and the bundle's path inside it ("" for the worktree). */
  readonly top: string;
  /** The working tree's own Git directory and its repository's shared one, once when they are the same. */
  readonly gitDirs: readonly string[];
  readonly prefix: BundleDirName | "";
}

/** A hosted checkout marker found in a folder that is not bound: the folder and what its marker says. */
export interface UnboundCopy {
  readonly folder: string;
  readonly marker: CheckoutMarker;
}

export type BundleHomeFacts =
  | { readonly home: "local"; readonly copy?: UnboundCopy }
  | { readonly home: "git"; readonly board: GitBoardFacts; readonly copy?: UnboundCopy }
  | { readonly home: "hosted"; readonly binding: CheckoutBinding };

function gitText(dir: string, args: string[], strict = false): string | null {
  try {
    const result = runGit(dir, args);
    if (strict && result.status !== 0 && result.status !== 1) throw new Error("Git evidence could not be resolved");
    const text = result.stdout.trim();
    return result.status === 0 && text.length > 0 ? text : null;
  } catch (error) {
    if (strict) throw error;
    // No git binary, or a timed-out spawn: no Git evidence.
    return null;
  }
}

async function canonical(dir: string): Promise<string | null> {
  try {
    return await realpath(dir);
  } catch {
    return null;
  }
}

/** The Git board this canonical bundle root is, from local Git only, or null. */
export async function gitBoardAt(canonicalRoot: string, strict = false): Promise<GitBoardFacts | null> {
  if (strict) {
    let dir = canonicalRoot, found = false;
    for (let depth = 0; ; depth++) {
      if (depth > 128) throw new Error("Git evidence walk limit exceeded");
      try { await lstat(path.join(dir, ".git")); found = true; break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const parent = path.dirname(dir); if (parent === dir) break; dir = parent;
    }
    if (!found) return null;
  }
  const checkout = checkoutFacts(canonicalRoot);
  if (strict && !checkout?.head) throw new Error("Git evidence could not be resolved");
  if (!checkout) return null;
  const top = await canonical(checkout.top);
  if (top === null) { if (strict) throw new Error("Git root unavailable"); return null; }
  const gitDirs = [...new Set([checkout.gitDir, checkout.commonDir])];

  if (top === canonicalRoot) {
    // The bundle is a working tree's root: a board only when a board branch (`board`, or a declared
    // named `board-<name>`) is checked out there.
    const branch = checkout.branch ?? gitText(top, ["symbolic-ref", "-q", "--short", "HEAD"], strict);
    if (branch === null || !isDeclaredBoardBranch(top, branch)) return null;
    // Sync compares the board with `origin/<branch>` whether or not the branch tracks it.
    const boardRef = `${BOARD_REMOTE}/${branch}`;
    const [local, remote] = [`refs/heads/${branch}`, `refs/remotes/${boardRef}`];
    const refs = (gitText(top, ["for-each-ref", "--format=%(refname) %(upstream:short)", local, remote], strict) ?? "")
      .split("\n").map((row) => row.split(" "));
    const upstream = refs.find(([name]) => name === local)?.[1] || (refs.some(([name]) => name === remote) ? boardRef : null);
    return { channel: "branch", branch, upstream, shared: upstream !== null, top, gitDirs, prefix: "" };
  }

  let committed;
  try {
    committed = committedBundleAtHead(top);
  } catch (error) {
    if (strict) throw error;
    return null;
  }
  if (strict && !committed) {
    // The committed selector intentionally treats missing refs and failed probes alike. Until
    // it exposes strict absence, a nested Git route cannot authorize destructive retirement.
    throw new Error("nested Git route has no strict committed-bundle absence evidence");
  }
  if (!committed || path.join(top, committed.bundleDir) !== canonicalRoot) return null;
  if (hasWorktreeSignature(canonicalRoot)) return null;
  const resolved = resolveInTreeUpstream(top);
  const upstream = resolved.state === "ok" ? resolved.config.ref : null;
  const branch = resolved.state === "ok" ? resolved.config.branch : gitText(top, ["symbolic-ref", "-q", "--short", "HEAD"], strict);
  return { channel: "in-tree", branch, upstream, shared: upstream !== null, top, gitDirs, prefix: committed.bundleDir };
}

/**
 * The home of the bundle at this canonical root. `home` is the directory whose private state holds
 * hosted checkout bindings (default: the OS home). Never throws: unreadable evidence reads as local.
 */
async function deriveBundleHomeAt(canonicalRoot: string, options: { home?: string }, strict: boolean): Promise<BundleHomeFacts> {
  const binding = await bindingForPath(options.home ?? homedir(), canonicalRoot, strict).catch(error => { if (strict) throw error; return null; });
  if (binding) return { home: "hosted", binding };
  const marker = readCheckoutMarker(canonicalRoot, strict);
  const copy = marker ? { copy: { folder: canonicalRoot, marker } } : {};
  const board = await gitBoardAt(canonicalRoot, strict).catch(error => { if (strict) throw error; return null; });
  return board ? { home: "git", board, ...copy } : { home: "local", ...copy };
}

export async function bundleHomeAt(canonicalRoot: string, options: { home?: string } = {}): Promise<BundleHomeFacts> {
  return deriveBundleHomeAt(canonicalRoot, options, false);
}

/** Strict destructive admission keeps unknown evidence separate from known absence. */
export async function inspectBundleHomeAt(canonicalRoot: string, options: { home?: string } = {}): Promise<
  { state: "known"; facts: BundleHomeFacts } | { state: "unknown"; reason: string }
> {
  try { return { state: "known", facts: await deriveBundleHomeAt(canonicalRoot, options, true) }; }
  catch (error) { return { state: "unknown", reason: error instanceof Error ? error.message : String(error) }; }
}

/**
 * The unbound copy of a checkout at this canonical root when the folder is otherwise a plain local
 * bundle, or null: what `sync` and the local MCP app refuse to act on. A Git board that carries a
 * marker syncs through Git and is not one.
 */
export async function unboundLocalCopyAt(canonicalRoot: string, options: { home?: string } = {}): Promise<UnboundCopy | null> {
  const facts = await bundleHomeAt(canonicalRoot, options);
  return facts.home === "local" && facts.copy ? facts.copy : null;
}

/** The `copy_of_checkout` detail for a marked folder that is not bound, or nothing. */
export function unboundCopyOf(facts: BundleHomeFacts): Record<string, unknown> {
  if (facts.home === "hosted" || !facts.copy) return {};
  return unboundCopyDetail(facts.copy.folder, facts.copy.marker);
}

/** The `hosted` or `board` detail a receipt carries beside `home`. */
export function homeDetail(facts: BundleHomeFacts): Record<string, unknown> {
  if (facts.home === "hosted") {
    const { binding } = facts;
    return { hosted: { host: binding.origin, bundle_id: binding.bundle_id, workspace: binding.workspace, principal: binding.principal_id } };
  }
  if (facts.home === "git") {
    const { board } = facts;
    return { board: { channel: board.channel, branch: board.branch, upstream: board.upstream, shared: board.shared }, ...unboundCopyOf(facts) };
  }
  return unboundCopyOf(facts);
}

function count(dir: string, args: string[]): number | null {
  const text = gitText(dir, args);
  if (text === null) return null;
  const n = Number.parseInt(text, 10);
  return Number.isFinite(n) ? n : null;
}

/** The newest FETCH_HEAD this working tree or its repository has: a fetch from either one counts. */
export async function lastFetch(board: GitBoardFacts): Promise<string | null> {
  let newest: Date | null = null;
  for (const gitDir of board.gitDirs) {
    try {
      const { mtime } = await stat(path.join(gitDir, "FETCH_HEAD"));
      if (newest === null || mtime > newest) newest = mtime;
    } catch {
      // Never fetched from there.
    }
  }
  return newest === null ? null : newest.toISOString();
}

/**
 * The `sync` block `status` reports for a Git board, from local Git only (no fetch): what the next
 * `sync` would push (`ahead`, `uncommitted`) and what the last fetch saw upstream (`behind`). A saved
 * conflict still to settle reads as `needs_decision`, except that `behind` and `diverged` keep their
 * names: `publish` refuses on those, and the conflict rows stay present beside them.
 */
export async function gitBoardSyncBlock(board: GitBoardFacts): Promise<Record<string, unknown>> {
  const block: Record<string, unknown> = {
    channel: board.channel,
    branch: board.branch,
    upstream: board.upstream,
  };
  let ahead: number | null = null;
  let behind: number | null = null;
  const prefix = board.prefix;
  if (board.upstream !== null) {
    if (board.channel === "branch") {
      const sides = gitText(board.top, ["rev-list", "--left-right", "--count", `${board.upstream}...HEAD`])?.split("\t").map(Number);
      if (sides?.length === 2 && sides.every(Number.isFinite)) [behind, ahead] = sides as [number, number];
    } else if (prefix !== "" && inTreeUpstreamSha(board.top, board.upstream) !== null) {
      ahead = inTreeUnpushedCount(board.top, board.upstream, prefix);
      behind = inTreeBehindCount(board.top, board.upstream, prefix);
    }
  }
  let uncommitted: number | null;
  try {
    uncommitted = prefix === "" ? countUncommitted(board.top) : countUncommitted(board.top, prefix);
  } catch {
    uncommitted = null;
  }
  block.state =
    board.upstream === null
      ? "not_shared"
      : (ahead ?? 0) > 0 && (behind ?? 0) > 0
        ? "diverged"
        : (ahead ?? 0) > 0 || (uncommitted ?? 0) > 0
          ? "unsent_changes"
          : (behind ?? 0) > 0
            ? "behind"
            : "clean";
  const unsettled = board.channel === "branch" ? await unsettledConflicts(board.top, resolveBundleKey(board.top)).catch(() => []) : [];
  if (unsettled.length > 0 && (block.state === "clean" || block.state === "unsent_changes")) block.state = "needs_decision";
  block.ahead = ahead;
  block.behind = behind;
  block.uncommitted = uncommitted;
  if (unsettled.length > 0) {
    block.conflicts = unsettled.length;
    block.conflict_ids = unsettled.slice(0, 5).map((conflict) => conflict.id ?? conflict.relPath);
    block.saved_copies = unsettled.reduce((total, conflict) => total + conflict.copies.length, 0);
  }
  block.last_fetch = await lastFetch(board);
  return block;
}
