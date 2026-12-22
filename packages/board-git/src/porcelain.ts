/**
 * `porcelain.ts` — the board's git porcelain layer.
 *
 * ONE spawn wrapper ({@link runGit}) enforces the global porcelain invariants on every
 * invocation; the exported ops (provision, stage-and-commit, fetch-rebase, push, ff-pull,
 * unpushed-count, stale-rebase detect/abort) are the ONLY vocabulary the CLI's sync command
 * and SessionStart pull speak (the ref-to-ref doc diff family rides them from `diff.ts`).
 * `@superbee/core` never learns git exists — this package CONSUMES core (its
 * one frontmatter parser, its one path/reserved-file vocabulary) and is consumed by the CLI.
 *
 * Invariants (every call):
 *   - `git -C <dir>` with GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE SCRUBBED from the environment
 *     because inherited values override `-C`.
 *   - GIT_TERMINAL_PROMPT=0 and GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=10' — the
 *     no-hang class is killed at the wrapper, not per call site.
 *   - GIT_EDITOR/GIT_SEQUENCE_EDITOR=true on rebase ops (nothing interactive can open).
 *   - A per-op timeout (network ops get a longer budget); a fired timeout classifies TRANSIENT.
 *   - EXPLICIT refs everywhere — `origin/board`, NEVER `@{u}` (a shared board branch can arrive
 *     with no tracking config at all — empirically observed in the field).
 *   - Worktree internals via `git rev-parse --git-dir` (`.git` is a FILE in a linked worktree).
 *   - Rename detection OFF (`--no-renames`): a doc's identity IS its path; add+delete is the true
 *     story. Explicit (not merely `-M` omitted) so a host `diff.renames=true` config cannot leak in.
 *   - Git text conversion OFF (`-c core.autocrlf=false -c core.eol=lf`): portable bundle bytes
 *     are never rewritten by a host's global Windows checkout policy.
 *   - Path quoting OFF (`-c core.quotepath=off`): non-ASCII paths come back as raw UTF-8, never
 *     C-quoted — parsed paths must round-trip back into git as pathspecs (see `runGit`'s header).
 *   - No raw git on stdout: every failure routes through `classifyGitError` (errors.ts)
 *     into the typed `BoardGitError` taxonomy; the CLI command boundary maps it to exit codes.
 *
 * IDENTITY FALLBACK: every commit-CREATING call (`stageAndCommit`, `snapshotBundleCommit`,
 * `flow.ts`'s `createBoardRootCommit`/`createRemovalCommit`, and every non-`--abort` rebase
 * invocation in `fetchRebase`/`rebaseResolving` — a replay needs committer identity too)
 * prepends {@link identityFlags}'s per-invocation `-c user.*` args. `[]` on a machine with a
 * resolvable identity — byte-identical to before this existed; the synthetic identity only when
 * git itself could not construct one anywhere (fresh container / identity-less CI runner).
 *
 * CONFLICT BOUNDARY: {@link fetchRebase} DETECTS a same-doc conflict — collects the conflicted ids
 * via `diff --name-only --diff-filter=U` — and `git rebase --abort`s cleanly (ZERO data movement;
 * kept for any consumer that must never move data). The converging mechanic is
 * {@link rebaseResolving}: keep the upstream version, export the local version, and complete
 * the rebase.
 */
import { captureBoardHostPolicy, type BoardHostPolicy } from "./host-policy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  MalformedDocumentError,
  conceptIdFromPath,
  isIdentityTempName,
  isReservedFile,
  mutationActorFromFrontmatter,
  parseMarkdown,
} from "@superbee/core";
import { BoardGitError, classifyGitError, isBoardGitError, type GitFailure } from "./errors.js";
import { normalizeGitLexicalPath } from "./git-path.js";
import { saveCopyWithBody } from "./saved-copies.js";
import {
  PRIVATE_STATE_MAX_RECORD_BYTES,
  privateStateFinding,
  privateStatePathEvidence,
  privateStateRefusalError,
  readPrivateStateCandidate,
  sortPrivateStateFindings,
  type PrivateStateFinding,
} from "./private-state.js";

/** The dedicated branch that carries ONLY the bundle (its root IS the bundle root). */
export const BOARD_BRANCH = "board";
/** The one remote the board syncs against. */
export const BOARD_REMOTE = "origin";
/** The EXPLICIT remote-tracking ref every pull/rebase/count uses — never `@{u}`. */
export const BOARD_REF = `${BOARD_REMOTE}/${BOARD_BRANCH}`;
/**
 * A repository may carry more boards than the default one: a NAMED board lives on its own
 * `board-<name>` branch and is used from a standalone checkout of that branch. The branch declares
 * itself with this committed marker at its root, naming exactly that branch, so a clone of the
 * branch is recognized with no local configuration and a renamed local branch is not.
 */
export const BOARD_MARKER_FILE = ".superbee-board.json";
/** The one marker schema this client reads and writes. */
export const BOARD_MARKER_SCHEMA = 1;
const BOARD_MARKER_BYTES = 4 * 1024;
/**
 * Named board branches: `board-` then lowercase kebab segments. Lowercase only, because refs are
 * files on case-insensitive filesystems; the prefix keeps a code branch from ever being declared.
 */
const NAMED_BOARD_BRANCH = /^board-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `sync --establish`'s committed-folder case prepares its code-branch cleanup commit on this branch. */
const RESERVED_BOARD_LIKE_BRANCHES: ReadonlySet<string> = new Set(["board-cleanup"]);

/** True for `board` and for a well-formed named board branch (`board-<name>`). */
export function isBoardBranchName(name: string): boolean {
  return name === BOARD_BRANCH ||
    (name.length <= 100 && NAMED_BOARD_BRANCH.test(name) && !RESERVED_BOARD_LIKE_BRANCHES.has(name));
}

/**
 * The branch the marker committed at `ref` declares, or null when there is no regular marker
 * file there or it does not parse as a schema-1 declaration of a named board branch.
 */
export function declaredBoardBranchAtRef(dir: string, ref: string): string | null {
  const entry = runGit(dir, ["ls-tree", "-z", ref, "--", BOARD_MARKER_FILE]);
  if (entry.status !== 0 || !/^100644 blob [0-9a-f]+\t\.superbee-board\.json\0$/.test(entry.stdout)) return null;
  const size = runGit(dir, ["cat-file", "-s", `${ref}:${BOARD_MARKER_FILE}`]);
  if (size.status !== 0 || Number(size.stdout.trim()) > BOARD_MARKER_BYTES) return null;
  const shown = runGit(dir, ["show", `${ref}:${BOARD_MARKER_FILE}`]);
  if (shown.status !== 0) return null;
  try {
    const parsed = JSON.parse(shown.stdout) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const { schema, branch } = parsed as { schema?: unknown; branch?: unknown };
    if (schema !== BOARD_MARKER_SCHEMA || typeof branch !== "string") return null;
    return branch !== BOARD_BRANCH && isBoardBranchName(branch) ? branch : null;
  } catch {
    return null;
  }
}

/**
 * True when `branch` is a board branch in the repository at `dir`: the default `board`, or a named
 * `board-<name>` branch whose local tip carries the marker declaring exactly that name.
 */
export function isDeclaredBoardBranch(dir: string, branch: string): boolean {
  // A `board` tip carrying a named board's marker is a named clone renamed to `board`: syncing it
  // would publish the named board's tree as the default board.
  if (branch === BOARD_BRANCH) return declaredBoardBranchAtRef(dir, `refs/heads/${BOARD_BRANCH}`) === null;
  if (!isBoardBranchName(branch)) return false;
  return declaredBoardBranchAtRef(dir, `refs/heads/${branch}`) === branch;
}

/**
 * Recovery for a named board's clone whose tip lost its declaration: when the remote branch still
 * (or again) declares it, pulling restores the marker; otherwise the marker is restored by hand.
 */
function namedBoardRecoveryHelp(dir: string, branch: string): string {
  const restore = `restore ${BOARD_MARKER_FILE} with {"schema": ${BOARD_MARKER_SCHEMA}, "branch": "${branch}"} in a new commit ` +
    `(git log -- ${BOARD_MARKER_FILE} shows who changed it)`;
  if (declaredBoardBranchAtRef(dir, `refs/remotes/${BOARD_REMOTE}/${branch}`) === branch) {
    return `${BOARD_REMOTE}/${branch} still declares the board: git pull --rebase ${BOARD_REMOTE} ${branch} ` +
      `restores ${BOARD_MARKER_FILE} here, then re-run sync`;
  }
  return `git fetch ${BOARD_REMOTE} ${branch}; if ${BOARD_REMOTE}/${branch} declares the board again, ` +
    `git pull --rebase ${BOARD_REMOTE} ${branch} restores the marker, otherwise ${restore}; then re-run sync`;
}

/** The branch a wedged rebase in `dir` started from (git's own `head-name`), or null. */
function rebaseStartBranch(dir: string): string | null {
  for (const stateDir of rebaseStateDirs(worktreeGitDir(dir))) {
    const headNamePath = path.join(stateDir, "head-name");
    if (!existsSync(headNamePath)) continue;
    try {
      const name = readFileSync(headNamePath, "utf8").trim();
      if (name.startsWith("refs/heads/")) return name.slice("refs/heads/".length);
    } catch {
      /* an unreadable head-name proves nothing either way — keep checking the other backend */
    }
  }
  return null;
}

/**
 * The board branch the checkout at `boardPath` syncs: its attached branch (or the branch a wedged
 * rebase started from) when that is a named board, otherwise the default `board`. An operation of
 * several steps asks once, carries the answer, and has {@link requireBoardBranch} confirm it: asked
 * again after someone switched the checkout, this answers for a different board.
 *
 * A checkout on a `board-<name>` branch whose tip no longer declares that name (its marker was
 * removed or changed, locally or by a pulled commit) is REFUSED, never treated as the default
 * board: falling back would aim the rest of a sync at `origin/board`.
 */
export function boardBranchOf(boardPath: string, attached: string = currentBranch(boardPath)): string {
  const name = attached === "HEAD" ? rebaseStartBranch(boardPath) : attached;
  if (name === null || name === BOARD_BRANCH || !isBoardBranchName(name)) return BOARD_BRANCH;
  if (isDeclaredBoardBranch(boardPath, name)) return name;
  // A code checkout that merely sits on a board-shaped branch is not a board root: it keeps the
  // default board, exactly as for any other code branch.
  if (!hasTrackedBundleRootAtRef(boardPath, `refs/heads/${name}`)) return BOARD_BRANCH;
  throw new BoardGitError(
    "CONFLICT",
    `this checkout is on the named board branch '${name}', but its tip no longer declares it: ` +
      `${BOARD_MARKER_FILE} is missing or names another branch — sync will not guess which board to use`,
    {
      details: { path: boardPath, state: "named-board-undeclared", branch: name },
      help: namedBoardRecoveryHelp(boardPath, name),
    },
  );
}

/** The explicit remote-tracking ref (`origin/<board branch>`) for the checkout at `boardPath`. */
export function boardRefOf(boardPath: string): string {
  return `${BOARD_REMOTE}/${boardBranchOf(boardPath)}`;
}
/** The canonical folder used for every newly-created project bundle and board worktree. */
export const BUNDLE_DIR = ".superbee";
/**
 * The pre-rename conventional folder: recognized and operated in place. A new checkout at this
 * spelling is permitted only to complete an interrupted establish whose verified
 * `.agentstate-lite.establish-backup/` selected the recovery path.
 */
export const LEGACY_BUNDLE_DIR = ".agentstate-lite";
/** The complete recognition set. Creation sites must use {@link BUNDLE_DIR}, not this collection. */
export const BUNDLE_DIRS = [BUNDLE_DIR, LEGACY_BUNDLE_DIR] as const;
export type BundleDirName = (typeof BUNDLE_DIRS)[number];

interface RecognizedBundlePath {
  name: BundleDirName;
  sourcePath: string;
  realPath: string;
  symlink: boolean;
}

/** A real directory with the reserved root index; files, empty dirs, and dangling links do not count. */
function recognizedBundlePath(name: BundleDirName, sourcePath: string): RecognizedBundlePath | null {
  try {
    const link = lstatSync(sourcePath);
    if (!statSync(sourcePath).isDirectory() || !statSync(path.join(sourcePath, "index.md")).isFile()) return null;
    return { name, sourcePath, realPath: realpathSync(sourcePath), symlink: link.isSymbolicLink() };
  } catch {
    return null;
  }
}

/** The existing valid project bundle (or recovery backup), falling back to the canonical creation target. */
export function bundleDirNameForProject(top: string): BundleDirName {
  const matches = BUNDLE_DIRS.flatMap((name) => {
    const direct = path.join(top, name);
    return [recognizedBundlePath(name, direct), recognizedBundlePath(name, `${direct}.establish-backup`)]
      .filter((match): match is RecognizedBundlePath => match !== null);
  });
  const byName = new Map<BundleDirName, RecognizedBundlePath[]>();
  for (const match of matches) byName.set(match.name, [...(byName.get(match.name) ?? []), match]);
  if (byName.size > 1) {
    const canonical = byName.get(BUNDLE_DIR) ?? [];
    const legacy = byName.get(LEGACY_BUNDLE_DIR) ?? [];
    const sharedPhysical = canonical.find((candidate) =>
      legacy.some((other) => other.realPath === candidate.realPath),
    )?.realPath;
    if (sharedPhysical) {
      const aliases = matches.filter((match) => match.realPath === sharedPhysical);
      return [...aliases].sort((a, b) => Number(a.symlink) - Number(b.symlink))[0]!.name;
    }
    const sources = [...byName.values()].map((group) => group[0]!.sourcePath);
    const shown = sources.map((source) => `'${path.relative(top, source)}/'`).join(" and ");
    throw new BoardGitError(
      "CONFLICT",
      `${shown} contain project bundles at ${top} — refusing to choose between two project bundles`,
      {
        details: {
          path: top,
          phase: "filesystem-bundle-selection",
          state: "bundle-directory-conflict",
          directories: sources.map((source) => path.relative(top, source)),
        },
        help: "choose the project bundle to keep, then move the other directory outside the repository before retrying",
      },
    );
  }
  return [...byName.keys()][0] ?? BUNDLE_DIR;
}

/**
 * Worktree-portability config forced on every worktree-creating or repairing invocation: git >=
 * 2.48's `worktree.useRelativePaths` writes both the linked worktree's
 * `.git` file and the main repo's `worktrees/<name>/gitdir` registration as paths RELATIVE to each
 * other, instead of the pre-2.48 default of absolute paths on both sides. Since the board worktree
 * always lives INSIDE the repo it belongs to (`<repoTop>/.superbee`), a relative pointer is
 * mount-portable by construction — a sandbox/devcontainer/CI checkout remounted at a different
 * absolute path stays self-consistent. NO version probing: an unknown `-c` config key is silently
 * ignored by git older than 2.48, so this is safe to pass unconditionally on every version.
 */
const RELATIVE_WORKTREE_CONFIG = ["-c", "worktree.useRelativePaths=true"];

// ── the ONE spawn wrapper ─────────────────────────────────────────────────────

/** Env keys whose INHERITED values override `-C` — scrubbed on every invocation (invariant). */
const SCRUBBED_GIT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_REFLOG_ACTION"] as const;

// A discovery pass can ask several nested Git helpers about each folder. A JS timer
// cannot interrupt spawnSync, so cap every child in this pass at the same deadline.
const probeDeadline = new AsyncLocalStorage<number>();

export function withGitProbeDeadline<T>(deadline: number, probe: () => T): T {
  return probeDeadline.run(Math.min(deadline, probeDeadline.getStore() ?? Infinity), probe);
}

/** Default per-op timeout for local plumbing/porcelain. */
const LOCAL_TIMEOUT_MS = 30_000;
/** Budget for ops that touch the network (fetch/push/probe) — bounded, but tolerant of a slow remote. */
export const NETWORK_TIMEOUT_MS = 60_000;
/**
 * Budget for a push: the upload of a large pending history can take minutes on an ordinary link,
 * so it gets its own longer bound rather than sharing the fetch/probe budget.
 */
export const PUSH_TIMEOUT_MS = 600_000;

export interface GitRunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Per-op timeout; defaults to {@link LOCAL_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Piped to the child's stdin (the `commit -F -` message channel — no shell interpolation). */
  input?: string;
  /** True for rebase ops: forces GIT_EDITOR/GIT_SEQUENCE_EDITOR=true so nothing interactive opens. */
  rebase?: boolean;
  /**
   * ssh ConnectTimeout override, in seconds (default 10). SessionStart passes 5 so a black-holed
   * ssh host is abandoned inside the pull budget
   * rather than eating it whole. The spawnSync `timeoutMs` kill is the HARD enforcement either
   * way (https remotes never consult ssh); this only makes the ssh case fail faster and cleaner.
   */
  connectTimeoutSeconds?: number;
  /** Explicit temporary index used by snapshot plumbing; ambient GIT_INDEX_FILE stays scrubbed. */
  indexFile?: string;
  /** Explicit repository directory for a work tree rooted somewhere other than `dir`. */
  gitDir?: string;
  /** Explicit work-tree root paired with {@link gitDir}. */
  workTree?: string;
}

/** The hermetic environment for one invocation: ambient env, scrubbed, with the invariants forced. */
function gitEnv(rebase: boolean, connectTimeoutSeconds = 10, indexFile?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const v of SCRUBBED_GIT_VARS) delete env[v];
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  // Locale-pin git prose so classifyGitError's fallback matchers survive non-English hosts.
  env.LC_ALL = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_SSH_COMMAND = `ssh -o BatchMode=yes -o ConnectTimeout=${connectTimeoutSeconds}`;
  if (rebase) {
    env.GIT_EDITOR = "true";
    env.GIT_SEQUENCE_EDITOR = "true";
  }
  return env;
}

/**
 * Run `git -C <dir> <args…>` under the porcelain invariants, TOLERATING a nonzero exit (the caller
 * inspects `status`). A spawn-level failure (no git binary, fired timeout) can never be a
 * legitimate outcome, so it THROWS the classified `BoardGitError` (GIT_MISSING / TRANSIENT) directly.
 *
 * `-c core.quotepath=off` is a wrapper invariant: with git's default
 * `core.quotepath=true`, any non-ASCII path (e.g. `tasks/café.md`) comes back C-QUOTED in
 * diff/status output (`"tasks/caf\303\251.md"`, surrounding quotes included) — and every
 * downstream parse that feeds the parsed string back into git as a path/pathspec (`show :3:<p>`,
 * `checkout -- <p>`, `rm -- <p>`, `show <rev>:<p>`) then MISSES the real file. Off = raw UTF-8
 * bytes out, exactly what the filesystem and pathspecs expect — killing the class for EVERY
 * path-parsing consumer at the one chokepoint, like LC_ALL=C does for prose. Every
 * `--name-status` invocation additionally passes `-z` (see {@link nameStatusRows}) so a TAB,
 * newline, or other control byte inside a path is immune too, matching the conflict list's
 * `--name-only -z` (see `rebaseResolving`).
 */
export function runGit(dir: string, args: string[], opts: RunOptions = {}): GitRunResult {
  const r = runGitBytes(dir, args, opts);
  return { status: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
}

/** {@link runGitBytes}'s result: stdout as the EXACT BYTES; stderr decoded (it is git prose). */
export interface GitRunBytesResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

/**
 * The one spawn site: every git invocation — text or binary —
 * flows through here, so the wrapper invariants (scrubbed env, locale pin, quotepath off, no-hang
 * timeouts, non-interactive editors) hold for both. `stdout` is returned as a Buffer of the EXACT
 * bytes git produced; {@link runGit} is the utf8-decoding projection every text parser rides.
 * Call THIS directly when the payload is a raw blob that must round-trip byte-identically (the
 * `:3:` conflict export, `show-incoming --out`'s byte channel) — routing a blob through a UTF-8
 * string silently rewrites invalid sequences to U+FFFD.
 */
export function runGitBytes(dir: string, args: string[], opts: RunOptions = {}): GitRunBytesResult {
  // Time-box floor: Node's spawnSync treats
  // `timeout: 0` as NO timeout at all (a zero waits for the child indefinitely), and a
  // synchronous spawn cannot be preempted by any timer — so a caller whose sliced budget
  // decayed to 0 between its own guard and this spawn would HANG the exact path the budget
  // exists to bound. A non-positive timeout therefore classifies as an IMMEDIATE fired timeout
  // (TRANSIENT) without ever spawning: one chokepoint closing the class for every caller,
  // present and future, however their guard-to-spawn gaps decay.
  const deadline = probeDeadline.getStore();
  const timeoutMs = Math.min(opts.timeoutMs ?? LOCAL_TIMEOUT_MS, deadline === undefined ? Infinity : deadline - Date.now());
  if (timeoutMs <= 0) {
    throw classifyGitError({ args, status: null, stdout: "", stderr: "", timedOut: true, timeoutMs });
  }
  const repositoryArgs = [
    ...(opts.gitDir ? [`--git-dir=${opts.gitDir}`] : []),
    ...(opts.workTree ? [`--work-tree=${opts.workTree}`] : []),
  ];
  const r = spawnSync("git", [
    "-C",
    dir,
    "-c",
    "core.quotepath=off",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.eol=lf",
    ...repositoryArgs,
    ...args,
  ], {
    env: gitEnv(opts.rebase ?? false, opts.connectTimeoutSeconds, opts.indexFile),
    timeout: timeoutMs,
    input: opts.input,
    maxBuffer: 32 * 1024 * 1024,
  });
  const stdout = r.stdout ?? Buffer.alloc(0);
  const stderr = (r.stderr ?? Buffer.alloc(0)).toString("utf8");
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    throw classifyGitError({
      args,
      status: r.status ?? null,
      stdout: stdout.toString("utf8"),
      stderr,
      timedOut: code === "ETIMEDOUT",
      timeoutMs,
      spawnErrorCode: code ?? "SPAWN",
    });
  }
  // A killed child (e.g. timeout without an error object on some platforms) has status null.
  if (r.status === null) {
    throw classifyGitError({ args, status: null, stdout: stdout.toString("utf8"), stderr, timedOut: true, timeoutMs });
  }
  return { status: r.status, stdout, stderr };
}

/** A {@link GitFailure} from a tolerated-but-failed invocation, for classification. */
function failureOf(args: string[], r: GitRunResult): GitFailure {
  return { args, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Run a git op that MUST succeed; a nonzero exit throws the classified `BoardGitError`. */
export function mustGit(dir: string, args: string[], opts: RunOptions = {}): string {
  const r = runGit(dir, args, opts);
  if (r.status !== 0) throw classifyGitError(failureOf(args, r));
  return r.stdout;
}

// ── identity fallback (fresh-container / identity-less-CI-runner safety net) ──

/** The literal fallback identity when no actor is already flowing into the commit path. */
const IDENTITY_FALLBACK_ACTOR = "superbee";

/** Lowercase; any run of non `[a-z0-9.-]` collapses to one `-`; trimmed of leading/trailing `-`. */
function slugifyActor(actor: string): string {
  const collapsed = actor.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
  // Scanned rather than trimmed with `/^-+|-+$/`, whose unanchored branch backtracks quadratically.
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === "-") start += 1;
  while (end > start && collapsed[end - 1] === "-") end -= 1;
  const slug = collapsed.slice(start, end);
  return slug.length > 0 ? slug : IDENTITY_FALLBACK_ACTOR;
}

/**
 * True when git can construct BOTH commit identities in `dir` from everything IT ITSELF respects
 * (env `GIT_AUTHOR_*`/`GIT_COMMITTER_*`/`EMAIL`, local/global/system config, the OS-account
 * guess) — probed via `git var GIT_AUTHOR_IDENT` AND `git var GIT_COMMITTER_IDENT`, the exact
 * constructions git performs before a real commit. Both probes are required: author alone
 * false-negatives the real CI shape where only `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` are exported
 * — the author ident resolves, yet the commit still dies "Committer identity unknown"
 * (empirically verified). A nonzero exit on either is git's own verdict that it would refuse the
 * commit — never string-matched, never re-derived.
 */
function hasResolvableIdentity(dir: string): boolean {
  return (
    runGit(dir, ["var", "GIT_AUTHOR_IDENT"]).status === 0 &&
    runGit(dir, ["var", "GIT_COMMITTER_IDENT"]).status === 0
  );
}

/**
 * The per-invocation `-c user.name=… -c user.email=…` fallback for a commit-creating git call —
 * NEVER a config write, on disk or otherwise. `[]` when `dir` already has a resolvable identity
 * (every user with real git config gets byte-identical argv to before this existed); the four
 * `-c` args ONLY when resolution genuinely fails, so a fresh container or an identity-less CI
 * runner can still commit. `user.name` is `actor` — the resolved actor string already flowing
 * into the commit path — falling back to the literal {@link IDENTITY_FALLBACK_ACTOR} when `actor`
 * is absent or blank; `user.email` is `<slug of that name>@superbee.invalid` (RFC 2606).
 * The ONE primitive every sync-family commit-creating call site consumes — see porcelain.ts's
 * module header for the site map.
 */
export function identityFlags(dir: string, actor?: string): string[] {
  if (hasResolvableIdentity(dir)) return [];
  const name = actor && actor.trim().length > 0 ? actor.trim() : IDENTITY_FALLBACK_ACTOR;
  return ["-c", `user.name=${name}`, "-c", `user.email=${slugifyActor(name)}@superbee.invalid`];
}

// ── repo/worktree discovery ───────────────────────────────────────────────────

export type RepoTopLevelProbe =
  | {
      kind: "repo";
      /** Host-native lexical spelling; not a realpath or evidence of filesystem identity. */
      top: string;
    }
  | { kind: "not_repo" }
  | { kind: "unavailable"; reason: string };

export function hasEnclosingGitMarker(dir: string): boolean {
  let current = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Evidence-preserving repository discovery for callers that must distinguish a plain folder from
 * broken Git plumbing. A marker plus a failed probe is indeterminate, never "not a repo". An
 * accepted non-empty top level is lexically normalized to host-native spelling; it is not
 * realpathed and is not evidence of filesystem identity.
 */
export function probeRepoTopLevel(dir: string): RepoTopLevelProbe {
  if (!existsSync(dir)) {
    return hasEnclosingGitMarker(dir)
      ? { kind: "unavailable", reason: "git repository discovery path does not exist" }
      : { kind: "not_repo" };
  }
  const r = runGit(dir, ["rev-parse", "--show-toplevel"]);
  if (r.status !== 0) {
    if (!hasEnclosingGitMarker(dir)) return { kind: "not_repo" };
    const detail = r.stderr.trim().split(/\r?\n/, 1)[0]?.slice(0, 240);
    return {
      kind: "unavailable",
      reason: detail ? `git repository discovery failed: ${detail}` : `git repository discovery failed (exit ${r.status})`,
    };
  }
  const top = r.stdout.trim();
  return top.length > 0
    ? { kind: "repo", top: normalizeGitLexicalPath(top, path) }
    : { kind: "unavailable", reason: "git repository discovery returned an empty top level" };
}

/**
 * The enclosing repository's top-level working directory, or null when discovery cannot produce
 * one. This legacy fail-soft projection is intentionally preserved; truth-sensitive consumers use
 * {@link probeRepoTopLevel}.
 */
export function repoTopLevel(dir: string): string | null {
  const result = probeRepoTopLevel(dir);
  return result.kind === "repo" ? result.top : null;
}

/** What Git says about the checkout containing one directory, all at the same moment. */
export interface CheckoutFacts {
  /** Spelled as {@link probeRepoTopLevel} spells it. */
  readonly top: string;
  /** This worktree's own Git directory, where its rebase state and FETCH_HEAD live. */
  readonly gitDir: string;
  /** The Git directory every worktree of the repository shares. */
  readonly commonDir: string;
  /** Null before the first commit. */
  readonly head: string | null;
  /** The short branch name, `"HEAD"` when detached; null before the first commit. */
  readonly branch: string | null;
}

/**
 * Ask everything in {@link CheckoutFacts} in one process, or null outside a work tree. The facts are
 * a snapshot: ask again after anything that can move HEAD or the checkout.
 */
export function checkoutFacts(dir: string): CheckoutFacts | null {
  if (!existsSync(dir)) return null;
  // The path comes first: outside a work tree it gets no answer, and then nothing else does.
  const questions = [
    ["--show-toplevel"], ["--git-dir"], ["--git-common-dir"], ["HEAD"], ["--symbolic-full-name", "HEAD"],
  ];
  const all = runGit(dir, ["rev-parse", ...questions.flat()]);
  let answers = all.stdout.split("\n").slice(0, -1);
  if (answers.length === 0) return null;
  // One line each, except that before the first commit Git echoes the first HEAD and stops. Any
  // other count is a path with a newline in it, so ask one at a time.
  if (answers.length !== (all.status === 0 ? questions.length : questions.length - 1)) {
    answers = questions.map((question) => {
      const one = runGit(dir, ["rev-parse", ...question]);
      return one.status === 0 ? one.stdout : "";
    });
  }
  const [top, gitDir, commonDir, head, ref] = answers.map((answer) => answer.trim());
  if (!top || !gitDir || !commonDir) return null;
  // Git answers relative to the physical directory, which a symlinked `dir` does not name.
  const from = realOrSame(dir);
  // Without a commit, a file named HEAD makes Git answer with that name instead of refusing.
  const committed = head !== undefined && /^[0-9a-f]{40,}$/.test(head);
  // A tag named HEAD leaves rev-parse with no answer, which symbolic-ref still has. Git's own short
  // name is never used: it becomes heads/<branch> when a tag or a remote shares the branch's name.
  const full = ref || runGit(dir, ["symbolic-ref", "-q", "HEAD"]).stdout.trim();
  return {
    top: normalizeGitLexicalPath(top, path),
    gitDir: path.resolve(from, gitDir),
    commonDir: path.resolve(from, commonDir),
    head: committed ? head : null,
    branch: !committed ? null : full.startsWith("refs/heads/") ? full.slice("refs/heads/".length) : "HEAD",
  };
}

/** What stops a sync whose checkout someone moved to another branch. */
function boardBranchMoved(boardPath: string, branch: string): BoardGitError {
  return new BoardGitError("CONFLICT", `the board checkout left '${branch}' during sync; nothing more was pushed`, {
    details: { state: "board-branch-moved", branch, path: boardPath },
  });
}

/**
 * The checkout's facts while it is on `branch`; anything else throws `board-branch-moved`. Git acts on
 * whatever is checked out, so each step that stages, rebases or merges asks right before it runs. A
 * branch that receives a step anyway is left as it is: its owner may already have built on it.
 */
export function requireBoardBranch(boardPath: string, branch: string): CheckoutFacts & { head: string } {
  const now = checkoutFacts(boardPath);
  if (now?.branch === branch && now.head !== null) return { ...now, head: now.head };
  throw boardBranchMoved(boardPath, branch);
}

/** The commit `branch` holds, whatever is checked out; a failure throws classified. */
export function boardTip(boardPath: string, branch: string): string {
  return mustGit(boardPath, ["rev-parse", "--verify", `refs/heads/${branch}`]).trim();
}

/** Where Git's two rebase backends keep their state for one worktree, whether or not it exists. */
function rebaseStateDirs(gitDir: string): string[] {
  return ["rebase-merge", "rebase-apply"].map((state) => path.join(gitDir, state));
}

/** {@link CheckoutFacts.gitDir} for a caller that must have it: a failure throws classified. */
function worktreeGitDir(boardPath: string): string {
  return path.resolve(boardPath, mustGit(boardPath, ["rev-parse", "--git-dir"]).trim());
}

/** realpath when the path exists; the path unchanged otherwise (for stable comparisons). */
function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Compare physically resolved coordinates using the selected host spelling policy. */
function samePhysicalPath(a: string, b: string, hostPolicy: BoardHostPolicy): boolean {
  const left = path.resolve(realOrSame(a));
  const right = path.resolve(realOrSame(b));
  return hostPolicy.sameResolvedPath(left, right);
}

/** The repo/worktree's git common-dir, realpathed for ownership comparisons. */
function gitCommonDir(dir: string): string | null {
  const checkout = checkoutFacts(dir);
  return checkout && realOrSame(checkout.commonDir);
}

/** True when both paths are worktrees of the same git repository/common-dir. */
function sameGitCommonDir(a: string, b: string, hostPolicy: BoardHostPolicy): boolean {
  const aCommon = gitCommonDir(a);
  const bCommon = gitCommonDir(b);
  return aCommon !== null && bCommon !== null && samePhysicalPath(aCommon, bCommon, hostPolicy);
}

/**
 * True when `boardPath`'s OWN git plumbing resolves back to itself — the structural signature of
 * a healthy linked worktree, independent of what's currently checked out there. Deliberately
 * WEAKER than {@link isProvisioned}: a worktree wedged mid-rebase has a DETACHED HEAD (rebase
 * checks out commits directly), so it is never "on the `board` branch" until healed — but its
 * pointer files can still be perfectly healthy (or freshly repaired). This is the repair
 * self-heal's OWN success signal (worktree-portability): `git worktree repair`'s job is only to
 * fix the POINTERS, not to un-wedge a rebase, so checking for `isProvisioned`'s stronger
 * "on-branch" condition would misreport a genuinely successful repair as a failure whenever the
 * worktree was ALSO wedged (the heal-ordering edge — the caller re-runs the entry heal for that).
 * Exported for channel detection's rule 1 (`channel.ts`), which keys on this same weak signature.
 */
export function worktreeRootResolves(boardPath: string, hostPolicy?: BoardHostPolicy): boolean {
  const policy = captureBoardHostPolicy(hostPolicy);
  const boardTop = repoTopLevel(boardPath);
  return boardTop !== null && samePhysicalPath(boardTop, boardPath, policy);
}

/**
 * Stronger than {@link worktreeRootResolves}: the path must be a worktree root AND belong to the
 * same git common-dir as the project that wants to adopt it. This rejects a foreign repo's board
 * worktree parked at this project's conventional path. Exported for channel detection's rule 1.
 */
export function worktreeRootResolvesForOwner(boardPath: string, ownerTop: string, hostPolicy?: BoardHostPolicy): boolean {
  return ownedCheckout(boardPath, checkoutFacts(ownerTop), captureBoardHostPolicy(hostPolicy)) !== null;
}

/** The facts of the worktree rooted at `boardPath` when it shares `owner`'s repository, else null. */
function ownedCheckout(boardPath: string, owner: CheckoutFacts | null, hostPolicy: BoardHostPolicy): CheckoutFacts | null {
  const board = owner && checkoutFacts(boardPath);
  return board && samePhysicalPath(board.top, boardPath, hostPolicy) && samePhysicalPath(board.commonDir, owner.commonDir, hostPolicy)
    ? board
    : null;
}

/**
 * True when a wedged rebase in `boardPath` was invoked FROM the `board` branch — read from git's
 * OWN `rebase-merge/head-name` (or `rebase-apply/head-name`, the non-interactive backend) file,
 * which git writes with the ORIGINAL ref (e.g. `refs/heads/board`) specifically so
 * `--continue`/`--abort` know where to return to, even though HEAD itself is detached for the
 * rebase's duration (empirically verified live). This is a STRUCTURAL signal from git's own
 * bookkeeping, never inferred or guessed — the discriminator {@link repairedWorktreeIsBoard} needs
 * to accept a wedged-mid-rebase worktree (detached HEAD, never literally "on branch board") WITHOUT
 * also accepting an unrelated worktree that merely happens to be mid-rebase on some OTHER branch.
 */
export function rebaseWasFromBoardBranch(boardPath: string, gitDir: string = worktreeGitDir(boardPath)): boolean {
  for (const stateDir of rebaseStateDirs(gitDir)) {
    const headNamePath = path.join(stateDir, "head-name");
    if (!existsSync(headNamePath)) continue;
    try {
      if (readFileSync(headNamePath, "utf8").trim() === `refs/heads/${BOARD_BRANCH}`) return true;
    } catch {
      /* an unreadable head-name proves nothing either way — keep checking the other backend */
    }
  }
  return false;
}

/**
 * The repair self-heal's ACTUAL success signal (worktree-portability): {@link worktreeRootResolves}
 * alone is NOT enough — `git worktree repair` is safe to run (and exits 0) on a worktree whose
 * pointers were never even stale, so a genuinely healthy but WRONG-branch worktree (someone's own
 * unrelated `git worktree add .superbee some-other-branch`), or one merely left on a plain
 * detached HEAD for an unrelated reason (no rebase in progress at all), would otherwise be
 * misreported as a successful "repaired" board checkout — and every downstream sync step
 * (`stageAndCommit`, `rebaseResolving`, `push`) would then operate against content that was
 * never the shared board. This is genuinely on
 * `board` when EITHER the branch is attached and literally `board`, OR HEAD is detached BECAUSE
 * of a wedged rebase that was itself started FROM `board` ({@link rebaseWasFromBoardBranch}) — any
 * other detached state (or any other named branch) is NOT accepted, and falls through to refusal.
 */
function repairedWorktreeIsBoard(boardPath: string, ownerTop: string, hostPolicy: BoardHostPolicy): boolean {
  const board = ownedCheckout(boardPath, checkoutFacts(ownerTop), hostPolicy);
  if (!board) return false;
  if (board.branch === BOARD_BRANCH) return true;
  return detectStaleRebase(boardPath, board.gitDir) && rebaseWasFromBoardBranch(boardPath, board.gitDir);
}

/**
 * True when the conventional board worktree is genuinely provisioned for the repo containing
 * `dir`: the selected conventional directory exists, is ITSELF a worktree root (not a plain directory
 * falling through to the parent repo), and has the `board` branch checked out.
 */
function conventionalProvisionedBoardPath(project: CheckoutFacts | null, hostPolicy: BoardHostPolicy): string | null {
  if (!project) return null;
  const boardPath = path.join(project.top, bundleDirNameForProject(project.top));
  return ownedCheckout(boardPath, project, hostPolicy)?.branch === BOARD_BRANCH ? boardPath : null;
}

export function isProvisioned(dir: string, hostPolicy?: BoardHostPolicy): boolean {
  return conventionalProvisionedBoardPath(checkoutFacts(dir), captureBoardHostPolicy(hostPolicy)) !== null;
}

/**
 * A standalone clone may check out the dedicated `board` branch at the repository root instead
 * of attaching it beneath a separate code checkout.  Recognize only a tracked OKF root index:
 * an arbitrary repository that happens to use the branch name `board` must never become sync
 * authority merely because an untracked or ordinary prose `index.md` is present in its worktree.
 */
function hasTrackedBundleRootAtRef(top: string, ref: string): boolean {
  // `git show <ref>:index.md` follows the blob payload regardless of the tree entry's mode.  The
  // mode check keeps a tracked symlink from impersonating the bundle's regular root index.
  const entry = runGit(top, ["ls-tree", "-z", ref, "--", "index.md"]);
  if (entry.status !== 0 || !/^100(?:644|755) blob [0-9a-f]+\tindex\.md\0$/.test(entry.stdout)) return false;
  const shown = runGit(top, ["show", `${ref}:index.md`]);
  if (shown.status !== 0) return false;
  try {
    const version = parseMarkdown(shown.stdout, "index.md").frontmatter.okf_version;
    return typeof version === "string" && version.trim().length > 0;
  } catch {
    return false;
  }
}

function hasTrackedBundleRootAtHead(top: string): boolean {
  return hasTrackedBundleRootAtRef(top, "HEAD");
}

/** Durable provenance for a root clone: the local board branch explicitly tracks its origin branch. */
function boardBranchTracksOrigin(top: string, branch: string = BOARD_BRANCH): boolean {
  const remote = runGit(top, ["config", "--get", `branch.${branch}.remote`]);
  const merge = runGit(top, ["config", "--get", `branch.${branch}.merge`]);
  return remote.status === 0 && remote.stdout.trim() === BOARD_REMOTE &&
    merge.status === 0 && merge.stdout.trim() === `refs/heads/${branch}`;
}

/** The shared-board histories have a real common ancestor; an unrelated root is never adopted. */
function standaloneHistoryBase(top: string, branch: string = BOARD_BRANCH): string | null {
  const r = runGit(top, ["merge-base", `refs/heads/${branch}`, `refs/remotes/${BOARD_REMOTE}/${branch}`]);
  return r.status === 0 && r.stdout.trim().length > 0 ? r.stdout.trim() : null;
}

/**
 * Resolve the one supported standalone topology without mutating or touching the network.  This
 * is deliberately stricter than "branch happens to be named board": the branch is `board` or a
 * declared named board ({@link isDeclaredBoardBranch}), the root index is a regular tracked OKF
 * document, the branch carries explicit upstream provenance, and cached remote history (when
 * required) is related.  Home, autopull, and provisioning consume this same seam.
 */
export function resolveStandaloneBoardCheckout(
  dir: string,
  opts: { requireRemoteRef?: boolean } = {},
): string | null {
  return standaloneBoardRoot(checkoutFacts(dir), opts);
}

function standaloneBoardRoot(checkout: CheckoutFacts | null, opts: { requireRemoteRef?: boolean } = {}): string | null {
  if (!checkout?.branch) return null;
  const { top, branch } = checkout;
  if (!isDeclaredBoardBranch(top, branch)) return null;
  if (!hasTrackedBundleRootAtRef(top, `refs/heads/${branch}`) || !boardBranchTracksOrigin(top, branch)) return null;
  const remote = runGit(top, ["rev-parse", "--verify", "--quiet", `refs/remotes/${BOARD_REMOTE}/${branch}`]);
  if (remote.status !== 0) return opts.requireRemoteRef === false ? top : null;
  return standaloneHistoryBase(top, branch) ? top : null;
}

/** A crashed standalone rebase whose exact pre-rebase branch still proves shared-board authority. */
export function isRecoverableStandaloneBoardCheckout(dir: string): boolean {
  const top = repoTopLevel(dir);
  if (!top || !detectStaleRebase(top)) return false;
  const branch = rebaseStartBranch(top);
  if (branch === null || !isDeclaredBoardBranch(top, branch)) return false;
  if (!hasTrackedBundleRootAtRef(top, `refs/heads/${branch}`) || !boardBranchTracksOrigin(top, branch)) return false;
  return standaloneHistoryBase(top, branch) !== null;
}

/** The active board path for read-side consumers: standalone root first, then conventional worktree. */
export function resolveProvisionedBoardPath(dir: string, hostPolicy?: BoardHostPolicy): string | null {
  const checkout = checkoutFacts(dir);
  return standaloneBoardRoot(checkout) ?? conventionalProvisionedBoardPath(checkout, captureBoardHostPolicy(hostPolicy));
}

function standaloneRootWrongBranch(top: string, branch: string): BoardGitError {
  const stray = branch === BOARD_BRANCH ? declaredBoardBranchAtRef(top, `refs/heads/${BOARD_BRANCH}`) : null;
  if (stray !== null) {
    return new BoardGitError(
      "CONFLICT",
      `this '${BOARD_BRANCH}' checkout's tip carries ${BOARD_MARKER_FILE} declaring the named board '${stray}' — ` +
        `a named board's marker does not belong on the default board, so sync will not publish this tree`,
      {
        details: { path: top, state: "default-board-carries-named-marker", branch, declares: stray },
        help:
          `if this clone is the named board, rename it back (git branch -m ${stray} and track ${BOARD_REMOTE}/${stray}); ` +
          `otherwise remove the stray marker (git rm ${BOARD_MARKER_FILE} && git commit; git log -- ${BOARD_MARKER_FILE} ` +
          `shows who added it), then re-run sync`,
      },
    );
  }
  const shown = branch === "HEAD" ? "detached HEAD" : `'${branch}'`;
  return new BoardGitError(
    "CONFLICT",
    `this repository root is an OKF bundle, but it is checked out at ${shown}; a standalone root ` +
      `checkout may sync only when it is attached to the dedicated '${BOARD_BRANCH}' branch or to a ` +
      `named board branch (board-<name>) whose committed ${BOARD_MARKER_FILE} declares that name`,
    {
      details: { path: top, state: "standalone-board-wrong-branch", branch },
      help: branch !== BOARD_BRANCH && isBoardBranchName(branch)
        ? namedBoardRecoveryHelp(top, branch)
        : `use a separate checkout attached to '${BOARD_BRANCH}' (or to the named board branch), or run sync ` +
          `from the repository's code checkout and let it provision the conventional bundle worktree`,
    },
  );
}

// ── provisioning (self-heal) ──────────────────────────────────────────────────

export type ProvisionOutcome =
  /**
   * The worktree was created (fresh or self-healed clone). `source` names WHERE it materialized
   * FROM — `remote` (the classic clone/join path: checked out from `refs/remotes/origin/board`) or
   * `local` (the `hasLocal` arm: an ALREADY-EXISTING local `board` branch, such as a legacy or
   * manually prepared checkout) — so an announcement never claims "materialized from
   * origin/board" for a branch that never touched origin.
   */
  | { kind: "provisioned"; boardPath: string; source: "local" | "remote"; gitignore?: GitignoreUpdate }
  /**
   * A pre-existing worktree carrying stale pointers after a sandbox or mount move —
   * `.git` file / `worktrees/<name>/gitdir` still name the OLD absolute path) was structurally
   * repaired via `git worktree repair`. Distinct from `already`: a repair IS a git mutation
   * (rewrites the pointer files) and must be ANNOUNCEABLE, never folded into the silent-no-op
   * "already" case.
   */
  | { kind: "repaired"; boardPath: string; gitignore?: GitignoreUpdate }
  /**
   * Already provisioned (or a proven standalone board checkout) — idempotent success.
   * `originBaseline` is present when standalone recognition had to fetch the exact remote ref and
   * that fetch created or advanced the cached ref; it preserves the pre-fetch receipt boundary for
   * the command layer. `branch` is a standalone checkout's own board branch; the conventional
   * worktree always has `board`.
   */
  | { kind: "already"; boardPath: string; branch?: string; gitignore?: GitignoreUpdate; originBaseline?: string }
  /** `dir` is not inside a git repository at all — the caller emits `sync: nothing to sync`. */
  | { kind: "no_repo" }
  /** No local or fetched board ref exists; `remoteState` records whether origin was checked, or
   * that the repository has no origin to check. */
  | { kind: "no_board"; remoteState: "absent" | "unknown" | "no_origin" }
  /** An unprovisioned local `board` branch exists, but this caller refuses to adopt it by name. */
  | { kind: "local_board"; boardPath: string; remoteExists: boolean };

/**
 * True when `<dir>/.git` exists as a FILE (never a directory) — the structural signature of git's
 * own checkout machinery: a linked worktree OR a submodule (both point their `.git` at a real
 * gitdir elsewhere via this same file shape; a full repository's `.git` is a directory). This is
 * the ONLY gate that makes {@link repairWorktree} reachable: the never-touch guarantee
 * requires that a repair attempt can NEVER fire against a plain foreign directory, only against
 * something that already looks like git's own machinery — {@link repairedWorktreeIsBoard} is what
 * then tells a genuine `board` worktree apart from a submodule or an unrelated worktree that merely
 * shares this same signature. Exported for channel detection's rule 1.
 */
export function hasWorktreeSignature(dir: string): boolean {
  const gitPath = path.join(dir, ".git");
  if (!existsSync(gitPath)) return false;
  try {
    return statSync(gitPath).isFile();
  } catch {
    return false;
  }
}

/**
 * Attempt `git worktree repair` on a worktree with a stale/mismatched `.git` file. After the
 * enclosing repo is moved or remounted, this
 * rewrites BOTH the linked worktree's `.git` file and the main repo's `worktrees/<name>/gitdir`
 * registration to agree again — and, with {@link RELATIVE_WORKTREE_CONFIG}, to RELATIVE paths, so
 * a capable git converts an inherited absolute setup while repairing it). Run from the repo TOP
 * (not the board path itself — the board path's own git plumbing is exactly what's broken).
 * Structural signal only (porcelain lesson): the caller re-checks `isProvisioned` itself, never
 * trusts this function's exit code alone as proof of a healthy result, and never inspects stderr
 * prose (`repair:` diagnostic lines are expected chatter on the SUCCESS path here, not failure).
 */
function repairWorktree(top: string, boardPath: string): boolean {
  const r = runGit(top, [...RELATIVE_WORKTREE_CONFIG, "worktree", "repair", boardPath]);
  return r.status === 0;
}

/**
 * True when the repository is shallow (truncated history). Ancestor-containment checks are
 * unreliable there (a missing parent chain reads as "not an ancestor"), so both the local-branch
 * fast-forward adopt and the stale-marker auto-clear treat shallow as "cannot verify" and keep
 * their refusal/no-op. Fail-closed: an unreadable answer counts as shallow.
 */
export function isShallowRepository(top: string): boolean {
  const r = runGit(top, ["rev-parse", "--is-shallow-repository"]);
  return r.status !== 0 || r.stdout.trim() !== "false";
}

/**
 * The ONE unambiguous local-branch adoption for establish/window journeys: a leftover local
 * `board` branch — e.g. the committed-case establisher's own root commit after the cleanup PR
 * merged — that is a STRICT ANCESTOR of a LIVE-fetched `origin/board` is fast-forwarded to it and
 * adopted. Refusal-preserving by construction: EVERY guard failure returns false and the caller
 * keeps the `local_board` refusal verbatim (diverged, ahead, unrelated, checked out anywhere,
 * mid-rebase, shallow, dead fetch — the caller gates on the live fetch). Guards, in order:
 *   1. not a shallow repository ({@link isShallowRepository} — the ancestor check is unreliable);
 *   2. the branch is not checked out in ANY worktree, the main checkout included — adoption must
 *      never touch a checkout the user is standing on (`worktree list --porcelain`, the same
 *      version-proof structural read the add-failure fallback uses);
 *   3. no existing worktree is wedged mid-rebase FROM the branch (a rebase detaches HEAD, hiding
 *      the branch from the worktree list — read git's own rebase bookkeeping instead);
 *   4. the local tip is an ancestor of the fetched `origin/board` (strict — equality is the
 *      pre-existing `localMatchesRemote` adopt);
 *   5. the ref moves via compare-and-swap (`update-ref <new> <old>`) — a concurrent mover fails
 *      the swap and the refusal stands; nothing is ever forced.
 */
function tryFastForwardAdoptLocalBoard(top: string, localSha: string, remoteSha: string): boolean {
  if (localSha.length === 0 || remoteSha.length === 0) return false;
  if (isShallowRepository(top)) return false;
  const list = runGit(top, ["worktree", "list", "--porcelain"]);
  if (list.status !== 0) return false;
  const lines = list.stdout.split("\n");
  if (lines.includes(`branch refs/heads/${BOARD_BRANCH}`)) return false;
  for (const wt of lines.filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length))) {
    if (!existsSync(wt)) continue; // a stale registration whose directory is gone hosts no rebase
    try {
      if (detectStaleRebase(wt) && rebaseWasFromBoardBranch(wt)) return false;
    } catch {
      return false; // unreadable worktree state proves nothing — keep the refusal
    }
  }
  if (runGit(top, ["merge-base", "--is-ancestor", localSha, remoteSha]).status !== 0) return false;
  return runGit(top, ["update-ref", `refs/heads/${BOARD_BRANCH}`, remoteSha, localSha]).status === 0;
}

/**
 * The tracked-folder REMNANT probe for establish/window journeys: the folder-removal (cleanup)
 * commit has already LANDED on this branch's remote counterpart AND this clone has already pulled
 * it, yet some board paths are STILL tracked at HEAD — a clone's own board commit, merged over the
 * removal, re-added them. In that state the window's "run 'git pull'" advice is a DEAD END (pull
 * has nothing left to deliver) and the dual-board framing is wrong (the paths are stragglers, not
 * a competing board): the only exit is untracking the remnant paths. Returns the tracked paths, or
 * null when this is NOT the remnant state (the genuine window keeps its pull-first guidance).
 */
export function trackedBoardRemnantPaths(
  top: string, bundleDir: BundleDirName = bundleDirNameForProject(top),
): string[] | null {
  const branch = currentBranch(top);
  if (branch === "HEAD" || branch === BOARD_BRANCH) return null;
  const remoteRef = `refs/remotes/${BOARD_REMOTE}/${branch}`;
  if (runGit(top, ["rev-parse", "--verify", "--quiet", remoteRef]).status !== 0) return null;
  // The removal must have LANDED on the remote tip…
  if (runGit(top, ["cat-file", "-e", `${remoteRef}:${bundleDir}`]).status === 0) return null;
  // …and this clone must have ALREADY PULLED it (otherwise pull-first is exactly right).
  if (runGit(top, ["merge-base", "--is-ancestor", remoteRef, "HEAD"]).status !== 0) return null;
  const ls = runGit(top, ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", bundleDir]);
  if (ls.status !== 0) return null;
  const paths = ls.stdout.split("\0").filter((p) => p.length > 0);
  return paths.length > 0 ? paths : null;
}

/**
 * What a tracked-folder-facing-a-shared-board state should tell the user — the ONE string source
 * for the sync/provisioning refusal ({@link preShareWindowError}), channel detection
 * (`channel.ts`), and home's offline board line. Home renders this truth directly instead of a
 * "run sync" that sync then refuses. `state` is the structured discriminator the thrown
 * refusal carries in `details.state`.
 */
export interface BoardWindowGuidance {
  state: "pre-share-window" | "window-remnant" | "tracked-placeholder";
  message: string;
  help: string;
  /** Remnant arm only: the still-tracked folder paths (full list — display capping is the consumer's). */
  trackedRemnants?: string[];
  originConfigured: boolean;
}

/** Build {@link BoardWindowGuidance} for the tracked-folder states (see {@link preShareWindowError}). */
export function boardWindowGuidance(
  top: string, originConfigured = true, bundleDir: BundleDirName = bundleDirNameForProject(top),
): BoardWindowGuidance {
  if (!originConfigured) {
    return {
      state: "pre-share-window",
      originConfigured,
      message:
        `a previously fetched '${BOARD_REF}' ref shows this project's board was shared, but no ` +
        `'${BOARD_REMOTE}' remote is configured here any more — '${bundleDir}' is still the old ` +
        `folder committed on this branch, and sync cannot pull the shared board without the remote`,
      help: `git remote add ${BOARD_REMOTE} <url>  # restore the remote, 'git pull' once the cleanup PR merges, then re-run sync`,
    };
  }
  // Only empty-folder placeholders are tracked: no cleanup PR or pull story applies, the fix is
  // to stop tracking them.
  // Same placeholder rules as provisioning: regular zero-byte `.gitkeep` files and the like, in a
  // folder with nothing else meaningful; anything more keeps the remnant/pre-share guidance below.
  const boardDir = path.join(top, bundleDir);
  const tracked = trackedBoardDirPaths(top, bundleDir);
  if (
    tracked.length > 0 &&
    tracked.every((entry) => isIgnorableBoardDirEntry(path.join(top, path.dirname(entry)), path.posix.basename(entry))) &&
    (!existsSync(boardDir) || boardDirEntries(boardDir).meaningful.length === 0)
  ) {
    const guidance = trackedPlaceholderGuidance(top, boardDir, bundleDir, tracked);
    return { state: "tracked-placeholder", originConfigured, trackedRemnants: tracked, ...guidance };
  }
  const remnants = trackedBoardRemnantPaths(top, bundleDir);
  if (remnants !== null) {
    const plural = remnants.length !== 1;
    return {
      state: "window-remnant",
      originConfigured,
      trackedRemnants: remnants,
      message:
        `the '${BOARD_BRANCH}' branch exists on ${BOARD_REMOTE} and the folder-removal (cleanup) ` +
        `commit has already been pulled here, but ${remnants.length} ${plural ? "paths" : "path"} under ` +
        `'${bundleDir}/' ${plural ? "are" : "is"} still tracked on this branch — a board commit merged ` +
        `over the removal re-added ${plural ? "them" : "it"}, so 'git pull' has nothing left to fix: ` +
        `untrack ${plural ? "those paths" : "that path"}, then re-run sync`,
      help:
        `git rm -r --cached -- ${bundleDir} && git commit -m 'board: untrack leftover board paths', ` +
        `then mv ${bundleDir} ${bundleDir}.bak and re-run sync — it provisions the shared board; ` +
        `reconcile any docs from the backup afterwards with doc update`,
    };
  }
  return {
    state: "pre-share-window",
    originConfigured,
    message:
      `the '${BOARD_BRANCH}' branch exists on ${BOARD_REMOTE}, but '${bundleDir}' here is ` +
      `still the old folder committed on this branch — the folder-removal (cleanup) PR ` +
      `hasn't merged yet, or this clone hasn't pulled it: once it lands, run 'git pull', ` +
      `then run sync again`,
    help: "git pull  # after the cleanup PR merges, then re-run sync",
  };
}

/**
 * The pre-share-window refusal: the board branch already exists
 * on the remote, but THIS clone's checked-out branch still TRACKS the folder (the old committed
 * copy — the folder-removal PR hasn't merged, or this clone hasn't pulled it). A bare "move it
 * aside" is dangerous in exactly this state because it hand-builds the overlay hazard;
 * the only safe advice is pull-first. ONE factory so `provisionBoardWorktree` and channel
 * detection (`channel.ts`) stay verbatim-identical, mechanically.
 *
 * Two truth arms refine the default wording without changing the refusal semantics:
 *  - `originConfigured: false`: the only board-branch
 *    evidence is a PREVIOUSLY FETCHED `origin/board` ref while no `origin` remote is configured
 *    any more — the default wording would falsely claim the branch "exists on origin", and its
 *    bare `git pull` help cannot work with no remote to pull from;
 *  - the REMNANT arm ({@link trackedBoardRemnantPaths}): the removal already landed AND was
 *    pulled, so "run 'git pull'" is a dead end — the refusal names the still-tracked paths and
 *    the `git rm -r --cached` escape instead.
 */
export function preShareWindowError(top: string, boardPath: string, originConfigured = true): BoardGitError {
  const base = path.basename(boardPath);
  const bundleDir = BUNDLE_DIRS.includes(base as BundleDirName)
    ? base as BundleDirName
    : bundleDirNameForProject(top);
  const guidance = boardWindowGuidance(top, originConfigured, bundleDir);
  const details: Record<string, unknown> = { path: boardPath, state: guidance.state };
  if (!guidance.originConfigured) details.origin_configured = false;
  if (guidance.trackedRemnants) {
    const shown = guidance.trackedRemnants.slice(0, 20);
    details.tracked_remnants = { shown: shown.length, total: guidance.trackedRemnants.length, rows: shown };
  }
  return new BoardGitError("RUNTIME", guidance.message, { details, help: guidance.help });
}

/**
 * Entries that never make a would-be board directory meaningfully occupied: operating-system
 * folder metadata and the conventional empty-folder placeholder. A directory holding only these
 * is empty for provisioning and for the CLI's bound-path resolver alike.
 */
export const IGNORABLE_BOARD_DIR_ENTRIES: readonly string[] = [".DS_Store", ".gitkeep", "Thumbs.db"];

/**
 * True when a directory entry is an ignorable placeholder: a regular file with an ignorable name,
 * and for `.gitkeep` only when it is zero bytes (a non-empty one carries content someone wrote).
 */
export function isIgnorableBoardDirEntry(dir: string, name: string): boolean {
  if (!IGNORABLE_BOARD_DIR_ENTRIES.includes(name)) return false;
  try {
    const info = lstatSync(path.join(dir, name));
    return info.isFile() && (name !== ".gitkeep" || info.size === 0);
  } catch {
    return false;
  }
}

/** How a directory at the board path is populated, ignoring nothing but placeholders. */
function boardDirEntries(dir: string): { meaningful: string[]; placeholders: string[] } {
  const meaningful: string[] = [];
  const placeholders: string[] = [];
  for (const name of readdirSync(dir)) (isIgnorableBoardDirEntry(dir, name) ? placeholders : meaningful).push(name);
  return { meaningful, placeholders };
}

/**
 * Paths under `bundleDir` that the code checkout tracks, in HEAD or staged in the index. A tracked
 * placeholder belongs to the code branch: deleting it would show there as a deletion.
 */
export function trackedBoardDirPaths(top: string, bundleDir: string): string[] {
  return [...new Set([...indexBoardDirPaths(top, bundleDir), ...headBoardDirPaths(top, bundleDir)])].sort();
}

/** Paths under `bundleDir` in the index. A Git failure throws: unknown must never read as untracked. */
function indexBoardDirPaths(top: string, bundleDir: string): string[] {
  const args = ["ls-files", "-z", "--", bundleDir];
  const r = runGit(top, args);
  if (r.status !== 0) throw classifyGitError(failureOf(args, r));
  return r.stdout.split("\0").filter(Boolean);
}

/** Paths under `bundleDir` in HEAD; none on an unborn branch. A Git failure throws. */
function headBoardDirPaths(top: string, bundleDir: string): string[] {
  if (runGit(top, ["rev-parse", "--verify", "--quiet", "HEAD"]).status !== 0) return [];
  const args = ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", bundleDir];
  const r = runGit(top, args);
  if (r.status !== 0) throw classifyGitError(failureOf(args, r));
  return r.stdout.split("\0").filter(Boolean);
}

/** Recovery for a board path that holds only placeholders, some of them tracked on the code branch. */
export function trackedPlaceholderGuidance(top: string, boardPath: string, bundleDir: string, tracked: readonly string[]): { message: string; help: string } {
  const plural = tracked.length !== 1;
  const dir = shellToken(bundleDir);
  // Committed placeholders: remove them (they are zero-byte placeholders) and commit only that
  // path, never other staged work. Staged-only placeholders: unstaging them is enough.
  const untrack = headBoardDirPaths(top, bundleDir).length > 0
    ? `git rm -r -- ${dir} && git commit -m 'Untrack the board folder placeholder' -- ${dir}`
    : `git rm -r --cached -- ${dir}`;
  return {
    message:
      `${tracked.length} ${plural ? "paths" : "path"} under '${bundleDir}' at ${boardPath} ${plural ? "are" : "is"} tracked ` +
      `on this branch (${tracked.slice(0, 5).join(", ")}) — the board checkout cannot replace tracked files, so ` +
      `untrack ${plural ? "them" : "it"} first`,
    help: `${untrack}, then re-run sync`,
  };
}

/** A shell-inert rendering of one argument, matching the CLI's command-token rule. */
function shellToken(value: string): string {
  return /^[A-Za-z0-9_@+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Where Git registers this repository's board branch, when that blocks provisioning `boardPath`. */
export type BoardWorktreeBlock =
  /** Checked out in a different, existing worktree; Git allows one checkout per branch. */
  | { readonly kind: "elsewhere"; readonly path: string }
  /** Registered to a worktree whose directory no longer exists (possibly this very path). */
  | { readonly kind: "missing"; readonly path: string };

/**
 * Why Git cannot check the board branch out at `boardPath`: it is checked out in another worktree,
 * or still registered to a worktree whose directory is gone. Null when neither applies. Local only
 * (`git worktree list`).
 */
export function boardWorktreeBlock(top: string, boardPath: string, hostPolicy?: BoardHostPolicy): BoardWorktreeBlock | null {
  const policy = captureBoardHostPolicy(hostPolicy);
  const list = runGit(top, ["worktree", "list", "--porcelain"]);
  if (list.status !== 0) return null;
  const target = path.resolve(boardPath);
  for (const block of list.stdout.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const worktree = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!worktree || !lines.includes(`branch refs/heads/${BOARD_BRANCH}`)) continue;
    const recorded = path.resolve(worktree);
    if (!existsSync(recorded)) return { kind: "missing", path: recorded };
    if (recorded === target || policy.sameResolvedPath(realOrSame(recorded), realOrSame(target))) return null;
    return { kind: "elsewhere", path: recorded };
  }
  return null;
}

/** Provisioning's refusal when Git's board registration blocks checking the board out here. */
export function boardWorktreeBlockError(boardPath: string, block: BoardWorktreeBlock): BoardGitError {
  if (block.kind === "missing") {
    return new BoardGitError(
      "CONFLICT",
      `the '${BOARD_BRANCH}' branch is still registered to a worktree at ${block.path} that no longer exists, so sync cannot check it out at ${boardPath}`,
      {
        details: { path: boardPath, board_checkout: block.path, board_checkout_missing: true },
        help: "git worktree prune, then re-run sync",
      },
    );
  }
  return new BoardGitError(
    "CONFLICT",
    `the '${BOARD_BRANCH}' branch is already checked out at ${block.path}, so sync cannot check it out at ${boardPath}`,
    {
      details: { path: boardPath, board_checkout: block.path, board_checkout_missing: false },
      help: `pass --dir ${shellToken(block.path)}`,
    },
  );
}

/**
 * A linked git worktree (its git dir differs from the common dir; equal in the main checkout and
 * in a submodule), with the main checkout when it is simply the common dir's parent. Superbee
 * boards are unsupported inside linked worktrees; null for every other checkout.
 */
export function linkedWorktree(top: string, hostPolicy?: BoardHostPolicy): { main?: string } | null {
  const checkout = checkoutFacts(top);
  if (!checkout || samePhysicalPath(checkout.gitDir, checkout.commonDir, captureBoardHostPolicy(hostPolicy))) return null;
  return path.basename(checkout.commonDir) === ".git" ? { main: path.dirname(checkout.commonDir) } : {};
}

/** The one refusal for boards in a linked worktree; `invocation` names the CLI in the help. */
export function linkedWorktreeGuidance(linked: { main?: string }, bundleDir: string, invocation = "superbee"): { message: string; help: string } {
  const where = linked.main ? ` at ${shellToken(linked.main)}` : "";
  const dir = linked.main ? shellToken(path.join(linked.main, bundleDir)) : `<the main checkout's ${bundleDir}>`;
  return {
    message: "Superbee boards are not supported inside a linked git worktree",
    help: `run ${invocation} from the main checkout${where}, or pass --dir ${dir}`,
  };
}

/** Provisioning's refusal inside a linked worktree (see {@link linkedWorktree}). */
export function linkedWorktreeError(boardPath: string, linked: { main?: string }): BoardGitError {
  const guidance = linkedWorktreeGuidance(linked, path.basename(boardPath));
  return new BoardGitError("CONFLICT", guidance.message, {
    details: { path: boardPath, ...(linked.main ? { main_checkout: linked.main } : {}) },
    help: guidance.help,
  });
}

/** How a non-empty, non-adoptable pre-existing conventional directory was classified. */
export type ExistingDirRefusalReason = "foreign" | "foreign_checkout" | "unrepairable" | "wrong_branch";

/**
 * The provisioning refusal for a pre-existing conventional directory that cannot be adopted, worded to
 * the case actually observed — never telling someone to move aside a worktree that repair simply
 * could not fix, or one that IS the board checkout, as if it were foreign junk. Every remedy stays
 * NON-DESTRUCTIVE (`mv`, never `rm`) — none of these reasons make the directory's CONTENT
 * worthless, only unsafe for sync to adopt automatically. ONE factory so the CLI's sync-outcome
 * table can enumerate the four arms against provisioning's own bytes.
 */
export function existingDirRefusal(reason: ExistingDirRefusalReason, boardPath: string, top: string, hostPolicy?: BoardHostPolicy): BoardGitError {
  const policy = captureBoardHostPolicy(hostPolicy);
  const bundleDir = path.basename(boardPath);
  const messages: Record<ExistingDirRefusalReason, { message: string; help: string }> = {
    foreign: {
      message: `a non-empty '${bundleDir}' directory already exists at ${boardPath} but is not the shared board checkout — move it aside, then re-run sync`,
      help: policy.moveAsideHelp(boardPath, "then re-run sync; reconcile any local-only docs afterwards"),
    },
    foreign_checkout: {
      message: `'${bundleDir}' at ${boardPath} is git checkout machinery, but it belongs to a different git repository than ${top} — move it aside, then re-run sync to provision this repo's board from origin/board`,
      help: policy.moveAsideHelp(boardPath, "then re-run sync; the existing checkout is untouched, just relocated"),
    },
    unrepairable: {
      message: `'${bundleDir}' at ${boardPath} looks like the board checkout with stale pointers that 'git worktree repair' could not fix (its git-internal registration is likely gone) — move it aside, then re-run sync to re-provision fresh from origin/board`,
      help: policy.moveAsideHelp(boardPath, "then re-run sync; recover any local-only, unpushed docs from the backup afterwards"),
    },
    wrong_branch: {
      message: `'${bundleDir}' at ${boardPath} is git checkout machinery (a linked worktree or nested repo), but it is not checked out to the '${BOARD_BRANCH}' branch (nor mid-rebase from it) — it is likely used for something else — move it aside, then re-run sync to re-provision the board fresh from origin/board`,
      help: policy.moveAsideHelp(boardPath, "then re-run sync; the existing checkout is untouched, just relocated"),
    },
  };
  return new BoardGitError("RUNTIME", messages[reason].message, {
    details: { path: boardPath },
    help: messages[reason].help,
  });
}

/**
 * SELF-HEALING board-worktree provisioning:
 * `git fetch --prune origin` runs BEFORE `board` is referenced (best-effort: offline provisioning still
 * works from a previously fetched `origin/board`); worktree absent but a board ref exists → a
 * fresh `git worktree add`; a pre-existing NON-EMPTY selected bundle directory that is NOT the board
 * worktree is REFUSED with guidance (never a blind add — a pre-existing EMPTY directory is the one
 * resolvable case, removed so the add can proceed); "already checked out" from git = idempotent
 * success. The `--no-track` add reproduces the no-tracking-config state a shared board can arrive
 * in — which is exactly why every other op uses EXPLICIT `origin/board` refs.
 *
 * Worktree portability: a fresh `add` writes relative pointers
 * ({@link RELATIVE_WORKTREE_CONFIG}, git >= 2.48; silently ignored on older git — no version
 * probing). And a pre-existing NON-EMPTY directory that carries a worktree signature (a `.git`
 * FILE — {@link hasWorktreeSignature}) is NOT automatically foreign: it may be a genuine board
 * worktree whose pointers went stale because the enclosing repo was mounted at a different path
 * (a sandbox/devcontainer/CI checkout). Before refusing, attempt {@link repairWorktree} and
 * re-check {@link repairedWorktreeIsBoard} — only when that STILL fails does the refusal fire,
 * worded to name what was actually observed (never telling someone to move aside a worktree that
 * repair simply could not fix, or one that genuinely IS the board checkout, as if either were a
 * directory that was never git's business to begin with).
 */
export interface NetworkBudgetOptions {
  /** Budget for the op's `git fetch` (default {@link NETWORK_TIMEOUT_MS}); callers may slice it. */
  fetchTimeoutMs?: number;
  /** ssh ConnectTimeout override, in seconds — see {@link RunOptions.connectTimeoutSeconds}. */
  connectTimeoutSeconds?: number;
  /** False prevents a branch named `board` from being adopted without explicit user consent. */
  allowLocalBranch?: boolean;
  /** Ensure every recognized conventional bundle name is ignored in the code worktree. */
  ensureIgnore?: boolean;
}

export function provisionBoardWorktree(dir: string, budget: NetworkBudgetOptions = {}, hostPolicy?: BoardHostPolicy): ProvisionOutcome {
  const policy = captureBoardHostPolicy(hostPolicy);
  const top = repoTopLevel(dir);
  if (!top) return { kind: "no_repo" };
  const rootIsBundle = hasTrackedBundleRootAtHead(top);
  const rootBranch = rootIsBundle ? currentBranch(top) : undefined;
  if (rootBranch !== undefined && !isDeclaredBoardBranch(top, rootBranch)) {
    throw standaloneRootWrongBranch(top, rootBranch);
  }
  // The board branch this run probes: a standalone root's own (default or named) board branch, or
  // the default `board` that a conventional worktree checks out.
  const branch = rootBranch ?? BOARD_BRANCH;
  const remoteRef = `refs/remotes/${BOARD_REMOTE}/${branch}`;
  const rootOriginBefore = rootBranch !== undefined
    ? runGit(top, ["rev-parse", "--verify", "--quiet", remoteRef])
    : null;
  const rootCheckout = rootBranch !== undefined
    ? resolveStandaloneBoardCheckout(top, { requireRemoteRef: false })
    : null;
  // Preserve a proven cached baseline before the exact live probe below. Standalone recognition
  // cannot take the conventional early-return path: the clone's configured fetch refspec may no
  // longer cover `board`, so a stale tracking ref could otherwise authorize an ordinary sync to
  // recreate a remotely deleted branch. The live probe/fetch below closes that boundary while
  // this value keeps incoming receipts truthful when the remote merely advanced.
  const rootCachedBaseline = rootCheckout !== null && rootOriginBefore?.status === 0
    ? rootOriginBefore.stdout.trim()
    : null;
  const bundleDir = bundleDirNameForProject(top);
  const boardPath = path.join(top, bundleDir);
  const withIgnoreCoverage = <T extends { boardPath: string }>(outcome: T): T & { gitignore?: GitignoreUpdate } => {
    if (!budget.ensureIgnore) return outcome;
    const gitignore = ensureBoardGitignoreWorkingTree(top);
    return gitignore.changed ? { ...outcome, gitignore } : outcome;
  };
  if (isProvisioned(top, policy)) return withIgnoreCoverage({ kind: "already" as const, boardPath });

  // Probe the board ref explicitly: a clone's configured fetch refspec may exclude it.
  const hasOrigin = runGit(top, ["remote", "get-url", BOARD_REMOTE]).status === 0;
  const deadline = Date.now() + (budget.fetchTimeoutMs ?? NETWORK_TIMEOUT_MS);
  const networkOptions = (): RunOptions => ({
    timeoutMs: Math.max(0, deadline - Date.now()),
    connectTimeoutSeconds: budget.connectTimeoutSeconds,
  });
  const runNetwork = (args: string[]): GitRunResult | null => {
    try {
      return runGit(top, args, networkOptions());
    } catch (err) {
      if (isBoardGitError(err) && err.code === "TRANSIENT") return null;
      throw err;
    }
  };
  let remoteState: "absent" | "unknown" | "no_origin" = hasOrigin ? "absent" : "no_origin";
  let remoteBoardKnownAbsent = false;
  // True only when THIS run's fetch of origin/board succeeded — the fast-forward adopt below is
  // gated on a live view (a stale ref must never drive a ref move; dead fetch keeps the refusal).
  let liveFetch = false;
  if (hasOrigin) {
    const probe = runNetwork([
      "ls-remote",
      "--exit-code",
      BOARD_REMOTE,
      `refs/heads/${branch}`,
    ]);
    if (probe?.status === 0) {
      // Exact `board` cannot coexist remotely with `board/*`; any local children are stale.
      const children = runGit(top, [
        "for-each-ref",
        "--format=%(refname)",
        `${remoteRef}/`,
      ]);
      let namespaceReady = children.status === 0;
      for (const child of children.stdout.split("\n").filter(Boolean)) {
        if (runGit(top, ["update-ref", "-d", child]).status !== 0) namespaceReady = false;
      }
      if (namespaceReady) {
        const fetch = runNetwork([
          "fetch",
          "--prune",
          "--no-tags",
          BOARD_REMOTE,
          `+refs/heads/${branch}:${remoteRef}`,
        ]);
        remoteState = fetch?.status === 0 ? "absent" : "unknown";
        liveFetch = fetch?.status === 0;
      } else {
        remoteState = "unknown";
      }
    } else if (probe?.status === 2) {
      remoteBoardKnownAbsent = true;
      runGit(top, ["update-ref", "-d", remoteRef]);
    } else {
      remoteState = "unknown";
    }
  }

  const localBoard = runGit(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  const remoteBoard = runGit(top, ["rev-parse", "--verify", "--quiet", remoteRef]);
  const hasLocal = localBoard.status === 0;
  const hasRemote = remoteBoard.status === 0 && !remoteBoardKnownAbsent;
  // A root checkout is already the exact worktree the remaining sync phases need.  Require the
  // explicit branch-upstream relationship AND related fetched history before granting that
  // authority; a merely local or unrelated branch named `board` keeps the existing explicit-
  // establishment refusal. When this run created the first cached remote ref, carry the proven
  // merge-base forward so the receipt can still describe what arrived during this fetch.
  if (rootIsBundle && rootBranch !== undefined) {
    // Standalone publication authority is re-proven live for every sync. A cached ref remains
    // useful for read-side discovery, but it cannot authorize commit/push after an indeterminate
    // exact probe: the remote branch may have been deleted while an ambient fetch refspec excludes
    // it. Route the command to the honest remote-unknown state before any local commit or push.
    if (remoteState === "unknown" && !liveFetch) {
      return { kind: "no_board", remoteState: "unknown" };
    }
    const standaloneCheckout = hasRemote ? resolveStandaloneBoardCheckout(top) : null;
    if (standaloneCheckout !== null) {
      const fetchedOrigin = remoteBoard.stdout.trim();
      const originBaseline = rootCachedBaseline !== null
        ? rootCachedBaseline === fetchedOrigin ? null : rootCachedBaseline
        : standaloneHistoryBase(top, branch);
      return originBaseline === null
        ? { kind: "already", boardPath: top, branch }
        : { kind: "already", boardPath: top, branch, originBaseline };
    }
    return { kind: "local_board", boardPath: top, remoteExists: hasRemote };
  }
  // A root checkout that occupies the branch but does not carry a regular tracked OKF root is
  // neither the supported standalone topology nor available for a conventional linked worktree.
  // Keep it on the explicit-refusal path; the later worktree-add fallback must never misreport a
  // nonexistent nested path as an already-provisioned board.
  if (currentBranch(top) === BOARD_BRANCH) {
    return { kind: "local_board", boardPath: top, remoteExists: hasRemote };
  }
  const localMatchesRemote =
    hasLocal &&
    hasRemote &&
    localBoard.stdout.trim().length > 0 &&
    localBoard.stdout.trim() === remoteBoard.stdout.trim();
  if (!hasLocal && !hasRemote) {
    return {
      kind: "no_board",
      remoteState,
    };
  }

  // The establisher's "git pull, then sync" receipt chain
  // must survive a teammate advancing origin/board in the window. A leftover local branch that is
  // a STRICT ANCESTOR of a LIVE-fetched origin/board fast-forwards and is adopted; every other
  // shape keeps the `local_board` refusal verbatim. Memoized: the two refusal sites below share
  // ONE ref-move attempt.
  let ffAdopted: boolean | undefined;
  const adoptLocalBoard = (): boolean => {
    if (ffAdopted === undefined) {
      ffAdopted =
        hasRemote &&
        liveFetch &&
        tryFastForwardAdoptLocalBoard(top, localBoard.stdout.trim(), remoteBoard.stdout.trim());
    }
    return ffAdopted;
  };

  // A linked worktree shares the repository's one board branch. When another worktree already has
  // it checked out, `worktree add` below would fail and must not be mistaken for this checkout.
  // A worktree signature at the board path defers to the repair path below instead: a moved or
  // remounted repository still registers its board at the old, now-missing location.
  // Boards are unsupported inside a linked worktree: never create one there. An occupied path keeps
  // its own refusal or repair below.
  if (!existsSync(boardPath) || (!hasWorktreeSignature(boardPath) && boardDirEntries(boardPath).meaningful.length === 0)) {
    const linked = linkedWorktree(top, policy);
    if (linked) throw linkedWorktreeError(boardPath, linked);
  }
  const worktreeBlock = hasWorktreeSignature(boardPath) ? null : boardWorktreeBlock(top, boardPath, policy);
  if (worktreeBlock) throw boardWorktreeBlockError(boardPath, worktreeBlock);

  if (existsSync(boardPath)) {
    const entries = boardDirEntries(boardPath);
    // Placeholders count as empty only while untracked: a tracked placeholder belongs to the code
    // branch, and removing it would show as a deletion there.
    if (entries.meaningful.length === 0 && entries.placeholders.length > 0) {
      const tracked = trackedBoardDirPaths(top, bundleDir);
      if (tracked.length > 0) {
        const guidance = trackedPlaceholderGuidance(top, boardPath, bundleDir, tracked);
        throw new BoardGitError("CONFLICT", guidance.message, {
          details: { path: boardPath, tracked_placeholders: tracked.slice(0, 20) },
          help: guidance.help,
        });
      }
    }
    if (entries.meaningful.length > 0) {
      // The PRE-SHARE WINDOW (see {@link preShareWindowError} for the full hazard story): the
      // generic "move it aside" advice below must never fire while the checked-out branch still
      // TRACKS the folder and the board branch exists on the remote.
      if (
        hasRemote &&
        !hasWorktreeSignature(boardPath) &&
        runGit(top, ["cat-file", "-e", `HEAD:${bundleDir}`]).status === 0
      ) {
        throw preShareWindowError(top, boardPath, hasOrigin);
      }
      // Non-empty and (per isProvisioned above) not currently a genuine `board` checkout: it may
      // STILL be the real board worktree, just wedged with stale pointers — try the structural
      // self-heal FIRST, reachable ONLY because the worktree signature is present (never for a
      // plain foreign directory — the never-touch guarantee).
      const hadSignature = hasWorktreeSignature(boardPath);
      let reason: ExistingDirRefusalReason = "foreign";
      if (hadSignature) {
        if (worktreeRootResolves(boardPath, policy) && !sameGitCommonDir(boardPath, top, policy)) {
          reason = "foreign_checkout";
        } else {
          repairWorktree(top, boardPath);
        }
        // repairedWorktreeIsBoard, NOT a bare worktreeRootResolves/isProvisioned: repair's job is
        // fixing POINTERS, not un-wedging a rebase (a worktree ALSO wedged mid-rebase stays on a
        // DETACHED HEAD until healed — the heal-ordering edge, the caller re-runs the entry heal
        // once it sees `repaired`) — but a bare pointer-resolves check is NOT sufficient proof this
        // is genuinely the board checkout at all (`git worktree repair` is a
        // safe no-op on an ALREADY-healthy worktree regardless of which branch it's on, so a
        // sidecar worktree someone genuinely uses for something else, or one merely left on a
        // plain detached HEAD, would otherwise be silently misreported as "repaired").
        if (repairedWorktreeIsBoard(boardPath, top, policy)) {
          return withIgnoreCoverage({ kind: "repaired" as const, boardPath });
        }
        if (reason !== "foreign_checkout") {
          if (worktreeRootResolves(boardPath, policy) && !sameGitCommonDir(boardPath, top, policy)) {
            reason = "foreign_checkout";
          } else {
            reason = worktreeRootResolves(boardPath, policy) ? "wrong_branch" : "unrepairable";
          }
        }
      }
      // REFUSE, worded to the case actually observed (see {@link existingDirRefusal}).
      throw existingDirRefusal(reason, boardPath, top, policy);
    }
    if (hasLocal && budget.allowLocalBranch === false && !localMatchesRemote && !adoptLocalBoard()) {
      return { kind: "local_board", boardPath, remoteExists: hasRemote };
    }
    // The one resolvable pre-existing state: an EMPTY directory (ignoring untracked placeholder
    // entries). Remove only the placeholders approved above, still placeholders now, then the
    // directory itself: anything created since the check makes rmdir fail closed.
    for (const name of entries.placeholders) {
      if (isIgnorableBoardDirEntry(boardPath, name)) rmSync(path.join(boardPath, name));
    }
    try {
      rmdirSync(boardPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") throw existingDirRefusal("foreign", boardPath, top, policy);
      throw err;
    }
  }

  // A branch name alone is not provenance. Interactive sync and SessionStart adopt an
  // unprovisioned local branch only when its commit exactly equals the freshly-pruned remote ref,
  // OR when it is a strict ancestor of a LIVE-fetched origin/board (the establisher's own leftover
  // branch once the share window closes — fast-forwarded before adoption, {@link
  // tryFastForwardAdoptLocalBoard}); everything else refuses, so an unrelated/private branch is
  // never guessed at.
  if (hasLocal && budget.allowLocalBranch === false && !localMatchesRemote && !adoptLocalBoard()) {
    return { kind: "local_board", boardPath, remoteExists: hasRemote };
  }

  // Creation normally targets `.superbee`. The only legacy create site is load-bearing recovery:
  // an interrupted establish moved the valid legacy bundle to its deterministic backup before
  // worktree creation. Keep this assertion next to the mutation so broadening legacy selection
  // cannot silently turn ordinary fresh clones into new `.agentstate-lite` layouts.
  if (
    bundleDir === LEGACY_BUNDLE_DIR &&
    recognizedBundlePath(LEGACY_BUNDLE_DIR, `${boardPath}.establish-backup`) === null
  ) {
    throw new BoardGitError(
      "RUNTIME",
      `refusing to create '${LEGACY_BUNDLE_DIR}/' without a valid establish recovery backup`,
      { details: { path: boardPath, state: "legacy-create-without-recovery-backup" } },
    );
  }

  const r = hasLocal
    ? runGit(top, [...RELATIVE_WORKTREE_CONFIG, "worktree", "add", boardPath, BOARD_BRANCH])
    : runGit(top, [
        ...RELATIVE_WORKTREE_CONFIG,
        "worktree",
        "add",
        "--no-track",
        "-b",
        BOARD_BRANCH,
        boardPath,
        `refs/remotes/${BOARD_REF}`,
      ]);
  if (r.status !== 0) {
    // The branch is already checked out (somewhere): the checkout EXISTS — idempotent success.
    // STRUCTURAL check, not message-matching: git's refusal phrasing changed across versions
    // ("already checked out" ≤2.47, "already used by worktree" ≥2.48), and LC_ALL=C pins locale
    // but not version. `worktree list --porcelain` names the checked-out branch of every
    // worktree in a stable machine format — version-proof.
    // Only a checkout at THIS path (a concurrent provisioning run won the race) is success; a
    // registration elsewhere or at a missing directory gets its own recovery.
    const block = boardWorktreeBlock(top, boardPath, policy);
    if (block) throw boardWorktreeBlockError(boardPath, block);
    const list = runGit(top, ["worktree", "list", "--porcelain"]);
    if (list.status === 0 && list.stdout.split("\n").includes(`branch refs/heads/${BOARD_BRANCH}`) && existsSync(boardPath)) {
      return withIgnoreCoverage({ kind: "already" as const, boardPath });
    }
    throw classifyGitError(failureOf(["worktree", "add"], r));
  }
  // A fast-forward-adopted branch's tip IS the fetched origin/board, so `remote` is the truthful
  // provenance for its announcement; a branch adopted as-is (equal, or the explicit-establish
  // path) keeps `local`.
  return withIgnoreCoverage({
    kind: "provisioned" as const,
    boardPath,
    source: hasLocal && ffAdopted !== true ? "local" as const : "remote" as const,
  });
}

// ── stale-rebase self-heal primitives consumed at sync entry ───────────────────

/** True when the board worktree is wedged mid-rebase (a crash/kill left `rebase-merge` behind). */
export function detectStaleRebase(boardPath: string, gitDir: string = worktreeGitDir(boardPath)): boolean {
  return rebaseStateDirs(gitDir).some((stateDir) => existsSync(stateDir));
}

/**
 * Abort the wedged rebase, restoring the pre-rebase worktree. A rebase runs on a detached HEAD, so a
 * branch checked out since is someone's own, and an abort would take it and its edits away: there only
 * the rebase is dropped, and the branch it started from keeps the commits it had.
 */
export function abortStaleRebase(boardPath: string): void {
  mustGit(boardPath, ["rebase", currentBranch(boardPath) === "HEAD" ? "--abort" : "--quit"], { rebase: true });
  rmSync(path.join(worktreeGitDir(boardPath), SYNC_REBASE_MARKER), { force: true });
}

/** Written beside the rebase state while sync's own rebase runs; see {@link rebaseResolving}. */
const SYNC_REBASE_MARKER = "superbee-sync-rebase";

/**
 * True when the rebase in progress in `boardPath` was started by sync, which leaves a marker for
 * its whole run. Only a sync holding the board folder's sync lock may act on the answer: the lock
 * is what proves the sync that started it is gone.
 */
export function syncStartedRebase(boardPath: string): boolean {
  return existsSync(path.join(worktreeGitDir(boardPath), SYNC_REBASE_MARKER));
}

/**
 * Remove the marker a sync killed after its rebase ended (before it could remove the marker)
 * left in `boardPath`. Without this, a rebase a person starts later would read as sync's own.
 * A marker beside a rebase in progress is kept: that rebase is what it marks.
 */
export function clearStaleSyncRebaseMarker(boardPath: string): void {
  if (!detectStaleRebase(boardPath)) rmSync(path.join(worktreeGitDir(boardPath), SYNC_REBASE_MARKER), { force: true });
}

/** The repository's git common-dir, realpathed: one per clone, shared by all its worktrees. */
export function boardGitCommonDir(dir: string): string | null {
  return gitCommonDir(dir);
}

// ── doc-change vocabulary ─────────────────────────────────────────────────────

export type DocVerb = "added" | "updated" | "deleted";

/**
 * One board doc's change, ENRICHED from its own frontmatter. `actor` is read PER-DOC FROM
 * FRONTMATTER — never from a commit subject or git author, because commit metadata is a human
 * mirror rather than the attribution source.
 */
export interface DocChange {
  docId: string;
  actor: string;
  verb: DocVerb;
  kind: string;
  title: string;
}

const UNKNOWN = "unknown";

/** Non-empty trimmed string, else the `unknown` placeholder. */
function fmString(v: unknown): string {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : UNKNOWN;
}

/** True when a repo-relative path is a concept document (a non-reserved `.md`). */
export function isConceptDocPath(relPath: string): boolean {
  return relPath.endsWith(".md") && !isReservedFile(relPath);
}

/**
 * Parse `--name-status -z --no-renames` output into `[statusLetter, path]` pairs. Every record is
 * exactly two NUL-terminated fields (status, then path) — `--no-renames` guarantees no third
 * (old-path) field ever appears. NUL framing is raw and unquoted BY DEFINITION (matching the
 * conflict list's `--name-only -z`), so a path carrying a TAB, newline, or any other byte a
 * human-format `\t`/`\n`-delimited parse would mis-split (or, once C-quoted, round-trip WRONG)
 * comes through correctly. Only the trailing empty field git emits after the final NUL is
 * dropped — an interior empty field is never assumed to be a filler and would misalign the
 * pairing instead of being silently skipped.
 */
export function nameStatusRows(out: string): Array<{ letter: string; relPath: string }> {
  const fields = nulFields(out);
  const rows: Array<{ letter: string; relPath: string }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const letter = (fields[i] ?? "").trim().charAt(0);
    const relPath = fields[i + 1] ?? "";
    if (letter.length > 0 && relPath.length > 0) rows.push({ letter, relPath });
  }
  return rows;
}

/** Map a name-status letter to the doc verb (`T` type-change reads as an update). */
export function verbOf(letter: string): DocVerb | null {
  if (letter === "A") return "added";
  if (letter === "M" || letter === "T") return "updated";
  if (letter === "D") return "deleted";
  return null;
}

/**
 * Build the enriched {@link DocChange} for one changed doc by parsing the frontmatter of the doc's
 * content AT `rev` (a `<rev>:<path>` readable by `git show` — the stage for a pending commit, HEAD
 * for a landed change, the old tip for a deletion). Malformed frontmatter degrades to `unknown`
 * fields — a corrupt doc must never block a commit or the feed. `idPath` (default: `relPath`)
 * names the BUNDLE-relative path the doc id derives from — `git show` always reads the full
 * repo-relative `relPath`, so a prefix-scoped diff strips its prefix from the id only.
 */
export function enrichDocChange(
  boardPath: string,
  relPath: string,
  verb: DocVerb,
  rev: string,
  runOptions: RunOptions = {},
  idPath: string = relPath,
): DocChange {
  return describeDocChange(relPath, verb, readTextsAt(boardPath, [`${rev}:${relPath}`], runOptions)[0]!, idPath);
}

/** {@link enrichDocChange} over text already read; `null` is a version that could not be read. */
export function describeDocChange(relPath: string, verb: DocVerb, text: string | null, idPath: string = relPath): DocChange {
  const docId = conceptIdFromPath(idPath);
  let actor = UNKNOWN;
  let kind = UNKNOWN;
  let title = docId;
  if (text !== null) {
    try {
      const { frontmatter } = parseMarkdown(text, relPath);
      actor = mutationActorFromFrontmatter(frontmatter) ?? UNKNOWN;
      kind = fmString(frontmatter.type);
      const t = fmString(frontmatter.title);
      if (t !== UNKNOWN) title = t;
    } catch {
      // MalformedDocumentError: keep the unknown placeholders.
    }
  }
  return { docId, actor, verb, kind, title };
}

/** Names asked of one `git cat-file` process, and the blob bytes one may return: half the output buffer. */
const READ_BATCH_NAMES = 1024;
const READ_BATCH_BYTES = 16 * 1024 * 1024;
/** From this many paths at one commit, listing its tree once is cheaper than resolving each path in it. */
const LIST_TREE_FROM = 64;

/**
 * The text of the file each `<rev>:<path>` names, in order; `null` where git has no such blob (a
 * folder is not one). Each name is
 * resolved to a blob and its size, then the blobs are read in batches that fit the output buffer,
 * so a sync of tens of thousands of documents costs a few dozen git processes and not one per
 * document. A name that cannot sit on a line of its own, or a blob too large to share a batch, is
 * read alone with `git show`.
 */
export function readTextsAt(dir: string, names: readonly string[], runOptions: RunOptions = {}): Array<string | null> {
  const one = (name: string): string | null => {
    const shown = runGit(dir, ["show", name], runOptions);
    return shown.status === 0 ? shown.stdout : null;
  };
  if (names.length === 1) return [one(names[0]!)];
  const texts = new Array<string | null>(names.length).fill(null);
  const blobs = resolveBlobs(dir, names, runOptions);
  let batch: number[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (batch.length === 0) return;
    const out = runGitBytes(dir, ["cat-file", "--batch"], { ...runOptions, input: `${batch.map((index) => blobs[index]!.oid).join("\n")}\n` });
    let at = 0;
    for (const index of batch) {
      const { oid, size } = blobs[index]!;
      const lineEnd = out.status === 0 ? out.stdout.indexOf(0x0a, at) : -1;
      if (lineEnd < 0 || out.stdout.toString("utf8", at, lineEnd) !== `${oid} blob ${size}`) {
        // Not the answer asked for: read this name and the rest of the batch one at a time.
        batch.slice(batch.indexOf(index)).forEach((rest) => { texts[rest] = one(names[rest]!); });
        break;
      }
      texts[index] = out.stdout.toString("utf8", lineEnd + 1, lineEnd + 1 + size);
      at = lineEnd + 1 + size + 1;
    }
    batch = [];
    bytes = 0;
  };
  names.forEach((name, index) => {
    const blob = blobs[index];
    if (blob === undefined) return; // git has no such blob
    if (blob === null || blob.size > READ_BATCH_BYTES) {
      texts[index] = one(name);
      return;
    }
    if (bytes + blob.size > READ_BATCH_BYTES || batch.length === READ_BATCH_NAMES) flush();
    batch.push(index);
    bytes += blob.size;
  });
  flush();
  return texts;
}

/**
 * Every blob under the top-level folders of `paths` at `rev`, by path from the repository root; or
 * `null` when the listing cannot be had whole (no such commit, or more rows than the output buffer
 * holds), which leaves the paths to be resolved one by one.
 */
function listTree(dir: string, rev: string, paths: readonly string[], runOptions: RunOptions): Map<string, { oid: string; size: number }> | null {
  const tops = [...new Set(paths.map((relPath) => relPath.split("/")[0]!))].map((top) => `:(literal)${top}`);
  let out: Buffer;
  try {
    const listing = runGitBytes(dir, ["ls-tree", "-r", "-l", "-z", "--full-tree", rev, "--", ...tops], runOptions);
    if (listing.status !== 0) return null;
    out = listing.stdout;
  } catch (error) {
    if (!isBoardGitError(error)) throw error;
    return null;
  }
  const tree = new Map<string, { oid: string; size: number }>();
  for (const row of nulFields(out.toString("utf8"))) {
    const entry = /^\d+ blob ([0-9a-f]{40,64}) +(\d+)\t([\s\S]*)$/.exec(row);
    if (entry) tree.set(entry[3]!, { oid: entry[1]!, size: Number(entry[2]) });
  }
  return tree;
}

/**
 * The blob each `<rev>:<path>` name resolves to: `undefined` where there is none, `null` for a name
 * that must be read on its own. Git resolves a path by walking the commit's trees, which is slow
 * across thousands of paths in large folders, so many paths at one commit are answered from one
 * listing of its tree.
 */
function resolveBlobs(dir: string, names: readonly string[], runOptions: RunOptions): Array<{ oid: string; size: number } | null | undefined> {
  const blobs = new Array<{ oid: string; size: number } | null | undefined>(names.length).fill(undefined);
  const byRev = new Map<string, Array<{ index: number; path: string }>>();
  const asked: number[] = [];
  names.forEach((name, index) => {
    if (/[\n\r]/.test(name)) {
      blobs[index] = null;
      return;
    }
    // `:<stage>:<path>` names the index, which git answers directly.
    const colon = name.startsWith(":") ? -1 : name.indexOf(":");
    if (colon <= 0) {
      asked.push(index);
      return;
    }
    const rev = name.slice(0, colon);
    byRev.set(rev, [...(byRev.get(rev) ?? []), { index, path: name.slice(colon + 1) }]);
  });
  for (const [rev, wanted] of byRev) {
    const listing = wanted.length < LIST_TREE_FROM ? null : listTree(dir, rev, wanted.map(({ path: relPath }) => relPath), runOptions);
    if (listing === null) {
      asked.push(...wanted.map(({ index }) => index));
      continue;
    }
    for (const { index, path: relPath } of wanted) {
      // A path with bytes that are not UTF-8 decodes to the same text as its neighbours: ask git.
      if (relPath.includes("\uFFFD")) asked.push(index);
      else blobs[index] = listing.get(relPath);
    }
  }
  asked.sort((a, b) => a - b);
  for (let start = 0; start < asked.length; start += READ_BATCH_NAMES) {
    const slice = asked.slice(start, start + READ_BATCH_NAMES);
    const lines = mustGit(dir, ["cat-file", "--batch-check"], { ...runOptions, input: `${slice.map((index) => names[index]!).join("\n")}\n` }).split("\n");
    slice.forEach((index, row) => {
      const header = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(lines[row] ?? "");
      if (header) blobs[index] = { oid: header[1]!, size: Number(header[2]) };
    });
  }
  return blobs;
}

// ── stage + commit (the commit grammar) ───────────────────────────────────────

export interface CommitResult {
  committed: boolean;
  /** Present when committed. */
  sha?: string;
  /** The commit subject actually written (grammar below) — for envelopes/tests, never re-parsed. */
  subject?: string;
  /** The enriched per-doc changes that were committed (empty for a reserved-file-only commit). */
  docs: DocChange[];
  /** Present when nothing was committed because a staged document's frontmatter does not parse. */
  held?: HeldDocument[];
}

/**
 * The change set's single named actor — the same rule {@link commitSubject} names an actor by:
 * exactly one distinct actor across every doc change. `undefined` for zero docs (nothing to name)
 * or more than one distinct actor (ambiguous) — {@link identityFlags}'s literal fallback covers
 * both, so the commit-identity fallback never invents a false single actor.
 */
function primaryActor(docs: DocChange[]): string | undefined {
  if (docs.length === 0) return undefined;
  const actors = [...new Set(docs.map((d) => d.actor))];
  return actors.length === 1 ? actors[0] : undefined;
}

/**
 * The commit-subject grammar (test-pinned): stable `board:` prefix; single-doc
 * `board: <actor> — <verb> <id>`; multi-doc single-actor `board: <actor> — N docs` (NEVER
 * "1 docs" — one doc always takes the single-doc form); multi-actor `board: N docs from M actors`
 * (the subject names an actor only when exactly one). A commit that touches ONLY reserved files
 * (index.md/log.md regeneration) gets the stable maintenance subject.
 */
function commitSubject(docs: DocChange[]): string {
  if (docs.length === 0) return "board: bundle maintenance";
  const first = docs[0]!;
  if (docs.length === 1) return `board: ${first.actor} — ${first.verb} ${first.docId}`;
  const single = primaryActor(docs);
  if (single) return `board: ${single} — ${docs.length} docs`;
  const actorCount = new Set(docs.map((d) => d.actor)).size;
  return `board: ${docs.length} docs from ${actorCount} actors`;
}

/**
 * Stage EVERYTHING in the board worktree (`add -A` — the worktree carries only the bundle, so
 * path-scoping is by construction) and commit it with the grammar subject plus a per-doc
 * verb-kind-id list in the BODY (the `git log board` activity feed — human mirror, NEVER parsed
 * back). Skips (idempotent no-op) when nothing is staged. It writes to `branch` by name, since
 * `git commit` writes to whatever is checked out; if the checkout leaves `branch` before the tree is
 * recorded, even for a moment, nothing is committed and the files stay as they are. No commit hook
 * runs, `prepare-commit-msg` and `post-commit` included: a linked worktree shares the main one's.
 */
export function stageAndCommit(boardPath: string, options: { deletedBy?: string; branch?: string } = {}): CommitResult {
  const { branch = boardBranchOf(boardPath) } = options;
  const { gitDir, head } = requireBoardBranch(boardPath, branch);
  const refuseUnfinished = () => {
    const state = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].find((name) => existsSync(path.join(gitDir, name)));
    if (state) throw new BoardGitError("CONFLICT", `the board checkout has an unfinished git operation (${state}); sync committed nothing`,
      { details: { reason: "unfinished_git_operation", path: boardPath }, help: `finish or abort it in ${boardPath}, then re-run sync` });
  };
  refuseUnfinished();
  // Git replaces the file that records HEAD on every checkout, so its time shows even a switch away and back.
  const lastSwitch = () => ["HEAD", "reftable/tables.list"].map((name) =>
    lstatSync(path.join(gitDir, name), { bigint: true, throwIfNoEntry: false })?.mtimeNs).join();
  const started = lastSwitch();
  mustGit(boardPath, ["add", "-A"]);
  // A temp file a crashed write left beside its target is never part of the board.
  const temps = nulFields(mustGit(boardPath, ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "-z"])).filter(isWriteTemp);
  if (temps.length > 0) mustGit(boardPath, ["rm", "--cached", "-q", "--", ...temps.map((rel) => `:(literal)${rel}`)]);
  if (runGit(boardPath, ["diff", "--cached", "--quiet"]).status === 0) {
    return { committed: false, docs: [] };
  }

  const rows = nameStatusRows(mustGit(boardPath, ["diff", "--cached", "--name-status", "--no-renames", "-z"]));
  // The exact bytes being committed: a file rewritten after sync's worktree check is caught here.
  // Unstaging leaves every file as it is.
  // A pending doc is read from the STAGE (`:0:` — the exact bytes being committed); a deletion
  // from the outgoing HEAD version.
  const changed = docRows(rows);
  const texts = readTextsAt(boardPath, changed.map(({ relPath, verb }) => `${verb === "deleted" ? "HEAD" : ":0"}:${relPath}`));
  const held = malformedAmong(changed, texts);
  if (held.length > 0) {
    mustGit(boardPath, ["reset", "-q"]);
    return { committed: false, docs: [], held };
  }
  const docs = changed.map(({ relPath, verb }, index): DocChange => {
    const change = describeDocChange(relPath, verb, texts[index]!);
    // The outgoing version names its LAST EDITOR, not whoever is deleting it: credit the actor
    // sync resolved. With none flowing in, that last editor is the only name known.
    return verb === "deleted" && options.deletedBy !== undefined ? { ...change, actor: options.deletedBy } : change;
  });

  const subject = commitSubject(docs);
  const bodyLines =
    docs.length > 0
      ? docs.map((d) => `${d.verb} ${d.kind} ${d.docId}`)
      : rows.map((r) => `${r.letter} ${r.relPath}`);
  const message = mustGit(boardPath, ["stripspace"], { input: `${subject}\n\n${bodyLines.join("\n")}\n` });
  const tree = mustGit(boardPath, ["write-tree"]).trim();
  if (currentBranch(boardPath) !== branch || lastSwitch() !== started) {
    // Unstage what was staged here and nothing else: the index is someone's own by now.
    const paths = rows.map((row) => row.relPath).join("\0");
    runGit(boardPath, ["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: paths });
    throw boardBranchMoved(boardPath, branch);
  }
  refuseUnfinished();
  const sign = runGit(boardPath, ["config", "--type=bool", "--get", "commit.gpgSign"]).stdout.trim() === "true" ? ["-S"] : [];
  const sha = mustGit(boardPath, [...identityFlags(boardPath, primaryActor(docs)), "commit-tree", ...sign, "-p", head, tree], { input: message }).trim();
  const updated = runGit(boardPath, ["update-ref", "-m", `commit: ${subject}`, `refs/heads/${branch}`, sha, head]);
  if (updated.status === 0) return { committed: true, sha, subject, docs };
  // Someone committed to the board meanwhile: build this commit again, on top of theirs.
  if (boardTip(boardPath, branch) !== head) return stageAndCommit(boardPath, options);
  throw classifyGitError(failureOf(["update-ref"], updated));
}

/** An outgoing document sync will not publish, and why. */
export interface HeldDocument {
  /** The document id. */
  id: string;
  /** Its path, relative to the board worktree. */
  relPath: string;
  /** Always `malformed_frontmatter` today: the YAML between the `---` lines does not parse. */
  reason: "malformed_frontmatter";
  /** The parser's first line, e.g. where the YAML broke. */
  detail: string;
}

/**
 * Added or edited documents in the board worktree whose frontmatter does not parse. Reads the
 * worktree bytes `git add -A` would commit (`status -z`, every untracked file, no renames) without
 * touching the index or any file: sync uses it to hold everything outgoing before it stages, so a
 * malformed document never reaches the shared board, where it would break every reader. A symlink
 * or a path that vanished is not a document to judge here (a symlinked `.md` is committed as a
 * link, unchecked, as before).
 */
export function malformedOutgoingDocuments(boardPath: string): HeldDocument[] {
  const held: HeldDocument[] = [];
  for (const { status: code, path: relPath } of readStatusRows(boardPath, { allUntracked: true })) {
    if (code.includes("D") || !isConceptDocPath(relPath)) continue;
    const file = path.join(boardPath, relPath);
    const content = readRegularFile(file);
    if (content === null) continue;
    try {
      parseMarkdown(content, relPath);
    } catch (error) {
      if (!(error instanceof MalformedDocumentError)) throw error;
      held.push({ id: conceptIdFromPath(relPath), relPath, reason: "malformed_frontmatter", detail: error.detail });
    }
  }
  return held.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/**
 * A regular file's text, or null for a symlink, a non-file or a path that vanished. One open
 * (never following a final symlink where the platform supports it) and a stat of that same
 * descriptor, so the bytes read are the bytes judged.
 */
function readRegularFile(file: string): string | null {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Read one raw Git entry while binding its type and bytes to the inspected leaf. */
function readBundleEntry(file: string, symlink: boolean): Buffer {
  const before = lstatSync(file);
  const sameEntry = (after: typeof before): boolean =>
    before.dev === after.dev && before.ino === after.ino &&
    (symlink ? after.isSymbolicLink() : after.isFile() && !after.isSymbolicLink());
  if (symlink ? !before.isSymbolicLink() : !before.isFile() || before.isSymbolicLink()) {
    throw new Error("bundle entry type changed");
  }
  if (symlink) {
    const bytes = readlinkSync(file, { encoding: "buffer" });
    if (!sameEntry(lstatSync(file))) throw new Error("bundle symlink changed");
    return bytes;
  }
  // Nonblocking open allows fstat to reject a substituted FIFO without waiting for a writer.
  const fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    if (!sameEntry(fstatSync(fd))) throw new Error("bundle file changed before open");
    const bytes = readFileSync(fd);
    if (!sameEntry(lstatSync(file))) throw new Error("bundle file changed during read");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/**
 * Documents a push would publish whose frontmatter does not parse: those added or changed between
 * `base` and `ref` (normally `origin/board` and `HEAD`), read at `ref`. Catches a malformed
 * document already in an unpushed local commit (made by hand, or by an older client whose push
 * failed), which the worktree check cannot see.
 */
export function malformedCommittedDocuments(boardPath: string, base: string, ref: string): HeldDocument[] {
  const rows = nameStatusRows(mustGit(boardPath, ["diff", "--name-status", "--no-renames", "-z", base, ref]));
  return malformedDocumentsIn(boardPath, rows, ref);
}

/** The added or edited concept documents among `rows` whose frontmatter at `rev` does not parse. */
function malformedDocumentsIn(boardPath: string, rows: Array<{ letter: string; relPath: string }>, rev: string): HeldDocument[] {
  const changed = docRows(rows).filter(({ verb }) => verb !== "deleted");
  return malformedAmong(changed, readTextsAt(boardPath, changed.map(({ relPath }) => `${rev}:${relPath}`)));
}

/** The rows of a name-status listing that are documents with a known verb. */
function docRows(rows: Array<{ letter: string; relPath: string }>): Array<{ relPath: string; verb: DocVerb }> {
  return rows.flatMap(({ letter, relPath }) => {
    const verb = isConceptDocPath(relPath) ? verbOf(letter) : null;
    return verb ? [{ relPath, verb }] : [];
  });
}

/** Of documents and the text read for each, the added or edited ones whose frontmatter does not parse. */
function malformedAmong(changed: Array<{ relPath: string; verb: DocVerb }>, texts: Array<string | null>): HeldDocument[] {
  const held: HeldDocument[] = [];
  changed.forEach(({ relPath, verb }, index) => {
    const text = texts[index];
    if (verb === "deleted" || text === null || text === undefined) return;
    try {
      parseMarkdown(text, relPath);
    } catch (error) {
      if (!(error instanceof MalformedDocumentError)) throw error;
      held.push({ id: conceptIdFromPath(relPath), relPath, reason: "malformed_frontmatter", detail: error.detail });
    }
  });
  return held.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** A root commit assembled from a plain bundle without touching the real index or worktree. */
export interface BundleSnapshotCommit extends CommitResult {
  committed: true;
  sha: string;
  tree: string;
}

/** Enumerate the exact filesystem entries Git must capture; never follow symlinked directories. */
function snapshotFilesystemFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name.toLowerCase() === ".git") {
        throw new BoardGitError(
          "RUNTIME",
          `the bundle contains nested git control data at '${relPath}' — establish refuses because ` +
            `Git can silently omit or collapse files below that boundary`,
          { details: { nested_git_paths: [relPath] } },
        );
      }
      if (entry.isDirectory()) visit(path.join(dir, entry.name), relPath);
      else if (entry.isFile() || entry.isSymbolicLink()) files.push(relPath);
      else {
        throw new BoardGitError(
          "RUNTIME",
          `the bundle contains an unsupported filesystem entry at '${relPath}' — only files, ` +
            `directories, and symbolic links can be established safely`,
        );
      }
    }
  };
  visit(root, "");
  return files.sort();
}

/**
 * Assert that a bundle directory's raw file/symlink bytes equal a commit, bypassing Git's clean
 * and smudge views. This guards the destructive establishment boundary: attributes, EOL policy,
 * and configured filters must never make a successful conversion discard the user's source bytes.
 */
export function assertBundleBytesMatchCommit(top: string, bundlePath: string, commit: string): void {
  const listed = runGit(top, ["ls-tree", "-r", "-z", commit]);
  if (listed.status !== 0) throw classifyGitError(failureOf(["ls-tree", "-r", "-z", commit], listed));
  const mismatches: string[] = [];
  for (const row of listed.stdout.split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = row.slice(0, tab).split(" ");
    const relPath = row.slice(tab + 1);
    const absolute = path.resolve(bundlePath, relPath);
    if (!absolute.startsWith(`${path.resolve(bundlePath)}${path.sep}`)) {
      mismatches.push(relPath);
      continue;
    }
    if (type !== "blob" || !oid) {
      mismatches.push(relPath);
      continue;
    }
    const stored = runGitBytes(top, ["cat-file", "blob", oid]);
    if (stored.status !== 0) {
      throw classifyGitError({
        args: ["cat-file", "blob", oid],
        status: stored.status,
        stdout: stored.stdout.toString("utf8"),
        stderr: stored.stderr,
      });
    }
    try {
      const actual = readBundleEntry(absolute, mode === "120000");
      if (!actual.equals(stored.stdout)) mismatches.push(relPath);
    } catch {
      mismatches.push(relPath);
    }
  }
  if (mismatches.length > 0) {
    throw new BoardGitError(
      "RUNTIME",
      `bundle bytes differ from the Git snapshot at '${mismatches[0]}' — a Git attribute, ` +
        `clean/smudge filter, EOL rule, or concurrent writer may be rewriting content; no source backup was removed`,
      { details: { byte_mismatches: mismatches.slice(0, 20) } },
    );
  }
}

/**
 * Snapshot a PLAIN bundle directory as a root commit using an isolated temporary Git index.
 *
 * This is the safe half of greenfield establishment: the source directory is read-only, the code
 * worktree/index are untouched, and no `board` ref is created. The returned commit is initially
 * unreachable except by its SHA; the caller either publishes that exact commit or lets normal Git
 * object pruning collect it later. The commit message uses the same grammar as
 * {@link stageAndCommit}, including per-document actor enrichment from the temporary stage.
 */
export function snapshotBundleCommit(top: string, bundlePath: string): BundleSnapshotCommit {
  const gitDir = mustGit(top, ["rev-parse", "--absolute-git-dir"]).trim();
  const filesystemFiles = snapshotFilesystemFiles(bundlePath);
  const scratch = mkdtempSync(path.join(tmpdir(), "aslite-establish-index-"));
  const indexFile = path.join(scratch, "index");
  const snapshotOptions: RunOptions = { gitDir, workTree: bundlePath, indexFile };
  try {
    mustGit(bundlePath, ["read-tree", "--empty"], snapshotOptions);
    // A project commonly ignores its bundle directory, and users may also carry broad global or
    // info/exclude rules. Establish snapshots the explicit bundle source, so ignore policy must
    // not silently drop otherwise-valid bundle files from the first published commit.
    mustGit(
      bundlePath,
      [
        // The snapshot contract is the source's literal bytes. A Windows user's ambient
        // core.autocrlf setting is a checkout preference, not bundle policy, so neutralize it at
        // this one plumbing boundary. Explicit attributes and clean filters remain active and are
        // still caught by assertBundleBytesMatchCommit below.
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.sparseCheckout=false",
        "-c",
        "core.sparseCheckoutCone=false",
        "add",
        "-f",
        "-A",
        "--",
        ".",
      ],
      snapshotOptions,
    );
    const stagedRows = mustGit(bundlePath, ["ls-files", "--stage", "-z"], snapshotOptions)
      .split("\0")
      .filter(Boolean);
    const gitlinks = stagedRows
      .filter((row) => row.startsWith("160000 "))
      .map((row) => row.slice(row.indexOf("\t") + 1));
    if (gitlinks.length > 0) {
      throw new BoardGitError(
        "RUNTIME",
        `the bundle contains nested git checkout machinery at '${gitlinks[0]}' — establish ` +
          `refuses because Git would publish only a gitlink and omit that directory's files`,
        { details: { nested_git_paths: gitlinks } },
      );
    }
    const stagedFiles = stagedRows.map((row) => row.slice(row.indexOf("\t") + 1)).sort();
    if (
      stagedFiles.length !== filesystemFiles.length ||
      stagedFiles.some((file, index) => file !== filesystemFiles[index])
    ) {
      const staged = new Set(stagedFiles);
      const filesystem = new Set(filesystemFiles);
      throw new BoardGitError("RUNTIME", "Git did not capture every bundle file; nothing was published", {
        details: {
          omitted_paths: filesystemFiles.filter((file) => !staged.has(file)).slice(0, 20),
          unexpected_paths: stagedFiles.filter((file) => !filesystem.has(file)).slice(0, 20),
        },
      });
    }
    const tree = mustGit(bundlePath, ["write-tree"], snapshotOptions).trim();
    const emptyTree = mustGit(top, ["mktree"], { input: "" }).trim();
    const rows = nameStatusRows(
      mustGit(
        bundlePath,
        ["diff", "--cached", "--name-status", "--no-renames", "-z", emptyTree],
        snapshotOptions,
      ),
    );
    const changed = docRows(rows);
    const texts = readTextsAt(bundlePath, changed.map(({ relPath }) => `:0:${relPath}`), snapshotOptions);
    const docs = changed.map(({ relPath, verb }, index) => describeDocChange(relPath, verb, texts[index]!));
    const subject = commitSubject(docs);
    const bodyLines =
      docs.length > 0
        ? docs.map((d) => `${d.verb} ${d.kind} ${d.docId}`)
        : rows.map((r) => `${r.letter} ${r.relPath}`);
    const message = `${subject}\n\n${bodyLines.join("\n")}\n`;
    const sha = mustGit(top, [...identityFlags(top, primaryActor(docs)), "commit-tree", tree], {
      input: message,
    }).trim();
    assertBundleBytesMatchCommit(top, bundlePath, sha);
    return { committed: true, sha, tree, subject, docs };
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// ── fetch + rebase (conflict = detect only) ───────────────────────────────────

/**
 * A document's identity is its path, so a replay never follows a rename: a followed rename puts a
 * teammate's edit and its conflict on a path upstream does not have. Git keeps this option in the
 * rebase state, so `--continue` and `--skip` inherit it, and it overrides a host `merge.renames`.
 */
const REBASE_BY_PATH = ["-X", "no-renames"];

export type FetchRebaseOutcome =
  | { status: "clean" }
  /**
   * A same-doc divergence was DETECTED: the conflicted ids were collected and the rebase was
   * ABORTED — the worktree is pristine, nothing moved. Conflicted concept docs report their doc
   * id; a conflicted reserved/non-doc path reports its repo-relative path verbatim.
   */
  | { status: "conflict"; conflictedDocIds: string[] };

/**
 * `git fetch --prune origin` then `git rebase origin/board` (explicit ref; editors forced non-interactive).
 * On conflict: collect `diff --name-only --diff-filter=U`, `rebase --abort`, and REPORT — zero
 * data movement. Any other rebase failure (it should not
 * happen on the sync path — full sync commits first, so the rebase starts clean) is classified
 * and thrown.
 */
export function fetchRebase(boardPath: string): FetchRebaseOutcome {
  mustGit(boardPath, ["fetch", "--prune", BOARD_REMOTE], { timeoutMs: NETWORK_TIMEOUT_MS });
  // Computed ONCE and reused for every rebase invocation below (never `--abort`, which commits
  // nothing): a replayed commit needs COMMITTER identity too, the same failure class as a plain
  // commit — see porcelain.ts's module header site map.
  const idFlags = identityFlags(boardPath);
  const boardRef = boardRefOf(boardPath);
  const r = runGit(boardPath, [...idFlags, "rebase", ...REBASE_BY_PATH, boardRef], {
    rebase: true,
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (r.status === 0) return { status: "clean" };
  if (detectStaleRebase(boardPath)) {
    const conflicted = conflictedPaths(boardPath)
      .map((p) => (isConceptDocPath(p) ? conceptIdFromPath(p) : p));
    mustGit(boardPath, ["rebase", "--abort"], { rebase: true });
    return { status: "conflict", conflictedDocIds: conflicted };
  }
  throw classifyGitError(failureOf(["rebase", boardRef], r));
}

// ── fetch + rebase, converging ────────────────────────────────────────────────

/** One conflicted file the converging rebase resolved (keep-upstream + export-local). */
export interface ResolvedConflict {
  /** The repo-relative path of the conflicted file. */
  relPath: string;
  /** The doc id for a concept doc; the repo-relative path VERBATIM for a reserved/non-doc file. */
  entry: string;
  /**
   * True when `entry` is a concept-doc id — the authoritative doc-vs-raw discriminator derived
   * from the path shape at resolution time. Consumers must branch on this,
   * never re-derive from the entry string (a dotted doc id like `notes/v1.2` is
   * indistinguishable from a raw path by string shape alone).
   */
  isDoc: boolean;
  /**
   * Absolute path of the exported local version — the full-fidelity artifact containing the
   * blob's exact bytes — or null when the local side had no content to save (the local
   * commit DELETED the file — no stage-3 blob exists).
   */
  exportPath: string | null;
  /**
   * Absolute path of the exported local version's body only: the artifact
   * the reconcile chain's `doc update <id> --body-file <file>` can consume LITERALLY —
   * `--body-file` treats its input as a body, so feeding it the full export would nest the YAML
   * frontmatter into the body. Written only for a concept doc whose local blob parses as OKF
   * markdown; null otherwise (raw/reserved files, local deletions, unparseable blobs).
   */
  bodyExportPath: string | null;
}

export type FetchRebaseResolvingOutcome =
  | { status: "clean" }
  /**
   * Same-doc conflicts were RESOLVED by the converging mechanic (upstream kept, local exported)
   * and the rebase COMPLETED — the worktree is never left mid-state; non-conflicted local commits
   * landed on top of `origin/board`. One entry per conflicted file (deduped across rebase stops:
   * one saved copy per file per run, the local FINAL content).
   */
  | { status: "resolved"; conflicts: ResolvedConflict[] }
  /**
   * The fetch SUCCEEDED (a live, current view of the remote), but `origin/board` still doesn't
   * resolve — there is nothing to rebase onto because nobody has published this local branch.
   * The command layer refuses ordinary sync and routes the user to explicit `sync --establish`.
   * Distinct from a dead/misconfigured remote, which throws from the fetch above.
   */
  | { status: "no_upstream" };

/**
 * Backstop against a converging loop that stops making progress (should be impossible: every
 * iteration either completes a replayed commit or `--skip`s one, and the todo list is finite).
 */
const MAX_REBASE_STOPS = 1000;

/** The network half of the converging pull: `git fetch --prune origin`. It moves no worktree file. */
export function fetchBoard(boardPath: string, fetchTimeoutMs: number = NETWORK_TIMEOUT_MS): void {
  mustGit(boardPath, ["fetch", "--prune", BOARD_REMOTE], { timeoutMs: fetchTimeoutMs });
}

/**
 * `git rebase origin/board` after {@link fetchBoard}, RESOLVING same-doc conflicts with the
 * converging mechanic ({@link fetchRebase} keeps its detect-only shape for consumers that must
 * never move data).
 *
 * WARNING — rebase INVERTS ours/theirs. Replaying local commits ONTO origin/board makes
 * HEAD/stage-2 ("ours") the UPSTREAM version and stage-3 ("theirs") YOUR local version. That
 * inversion is why every step below uses EXPLICIT refs (`origin/board`, `:3:`) and NEVER
 * `--ours`/`--theirs`.
 *
 * The test-pinned sequence for each conflicted `<path>`:
 *   1. Save yours FIRST: `git show <local tip>:<path>` when the pre-rebase tip has the path,
 *      else (after the loop) the last stop's `git show :3:<path>` (`:3:` = theirs-in-rebase =
 *      the LOCAL version) → this is "yours saved".
 *   2. `git checkout origin/board -- <path>` — keep the UPSTREAM (teammate's) version.
 *   3. `git add -- <path>`.
 * Then advance non-interactively: `GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true git rebase --continue`
 * (the `rebase: true` env invariant), LOOPING the whole block until the rebase state
 * (`rev-parse --git-path rebase-merge` / `rebase-apply`) is GONE — multiple local commits each
 * stop the rebase. Two states the verbatim sequence meets in practice are handled explicitly:
 *   - a replayed commit whose EVERY change was a conflicted path now kept at upstream becomes
 *     EMPTY; `rebase --continue` refuses it, so a stop with NO unmerged files advances with
 *     `git rebase --skip` (the commit's content lives on in the export file);
 *   - a side that has no blob for the path (local deleted it → no stage 3: nothing to export;
 *     upstream deleted it → keep-upstream means `git rm -- <path>`).
 * On ANY unexpected failure mid-loop the rebase is ABORTED before rethrowing — the worktree is
 * never left mid-state on any path.
 *
 * Export files land at `<exportDir>/<relPath>` with the blob's exact bytes and a
 * `<relPath minus .md>.body.md` body-only companion for parseable concept docs; a repeat conflict
 * on a path with a saved copy lands beside it without replacing it (`saved-copies.ts`).
 * A conflict saves the pre-rebase local tip's bytes when it has the path. Otherwise it saves the
 * bytes at the replay stop before advancing, then retains the last stop's outcome. The caller passes a per-clone directory outside the
 * worktree and can guard access with its private filesystem policy.
 *
 * It refuses a rebase already in progress rather than driving one it did not start, and marks the
 * rebase as sync's own while it runs, so a later sync can tell a killed sync's rebase (healed)
 * from one a person started (refused).
 */
export function rebaseResolving(
  boardPath: string,
  exportDir: string,
  protectCopy?: <T>(save: () => T) => T,
  branch: string = boardBranchOf(boardPath),
): FetchRebaseResolvingOutcome {
  const gitDir = worktreeGitDir(boardPath);
  if (detectStaleRebase(boardPath, gitDir)) {
    throw new BoardGitError("CONFLICT", "a git rebase is already in progress in the board checkout; sync did not start another", {
      details: { reason: "rebase_in_progress" },
    });
  }
  const saveCopy = (relPath: string, bytes: Buffer, isDoc: boolean, onCreate?: (file: string) => void) => {
    const save = () => saveCopyWithBody(exportDir, relPath, bytes, isDoc, onCreate);
    return protectCopy ? protectCopy(save) : save();
  };
  const marker = path.join(gitDir, SYNC_REBASE_MARKER);
  writeFileSync(marker, `${process.pid}\n`);
  try {
    return rebaseResolvingMarked(boardPath, branch, saveCopy, protectCopy);
  } finally {
    // A rebase still in progress here is one a later sync heals; it keeps the marker that says so.
    if (!detectStaleRebase(boardPath, gitDir)) rmSync(marker, { force: true });
  }
}

/**
 * Stop unless the rebase that just ran rebased `branch` alone. Git ends one by giving the branch
 * whatever HEAD holds, so another branch checked out while it ran, which HEAD's reflog shows, leaves
 * that branch's commits on the board. The board then gets `localTip` back; HEAD and every file stay
 * as they are, off the board.
 */
function requireRebasedBoard(boardPath: string, branch: string, localTip: string): void {
  const { head } = requireBoardBranch(boardPath, branch);
  if (head === localTip) return;
  const moves = runGit(boardPath, ["log", "-g", "--format=%H %gs", "HEAD"]).stdout.split("\n");
  // Newest first, down to the board as it was: older entries belong to someone's own work.
  const since = moves.slice(0, moves.findIndex((move) => move.startsWith(localTip)));
  const finish = since.findIndex((move) => move.includes(" rebase (finish)"));
  if (finish < 0 || !since.slice(finish).some((move) => move.includes(" checkout: moving "))) return;
  mustGit(boardPath, ["update-ref", "--no-deref", "HEAD", head]);
  mustGit(boardPath, ["update-ref", `refs/heads/${branch}`, localTip, head]);
  throw boardBranchMoved(boardPath, branch);
}

function rebaseResolvingMarked(
  boardPath: string,
  branch: string,
  saveCopy: (relPath: string, bytes: Buffer, isDoc: boolean, onCreate?: (file: string) => void) => {
    exportPath: string; bodyExportPath: string | null;
  },
  protectCopy?: <T>(save: () => T) => T,
): FetchRebaseResolvingOutcome {
  // The fetch above is a LIVE view of origin, but there is no `origin/board` to rebase onto —
  // checked structurally (not by parsing rebase's failure prose) so this never collides with the
  // conflict-detection loop below. One commit from here on: another fetch can move the ref.
  const upstream = runGit(boardPath, ["rev-parse", "--verify", "--quiet", `refs/remotes/${BOARD_REMOTE}/${branch}`]);
  if (upstream.status !== 0) return { status: "no_upstream" };
  const boardRef = upstream.stdout.trim();
  if (protectCopy) {
    const [ahead = 0, behind = 0] = mustGit(boardPath, ["rev-list", "--left-right", "--count", `refs/heads/${branch}...${boardRef}`])
      .trim().split(/\s+/).map(Number);
    if (ahead > 0 && behind > 0) protectCopy(() => {});
  }
  // Computed ONCE and reused for every rebase invocation in this function (never `--abort`, which
  // commits nothing): a replayed commit needs COMMITTER identity too, the same failure class as a
  // plain commit — see porcelain.ts's module header site map.
  const idFlags = identityFlags(boardPath);
  const { head: localTip } = requireBoardBranch(boardPath, branch);
  const r = runGit(boardPath, [...idFlags, "rebase", ...REBASE_BY_PATH, boardRef], { rebase: true, timeoutMs: NETWORK_TIMEOUT_MS });
  if (r.status === 0) {
    requireRebasedBoard(boardPath, branch, localTip);
    return { status: "clean" };
  }
  if (!detectStaleRebase(boardPath)) {
    requireBoardBranch(boardPath, branch);
    throw classifyGitError(failureOf(["rebase", boardRef], r));
  }

  // `-z` NUL framing: the conflict list is the one parse whose corruption
  // means a STUCK LOOP (a mis-parsed path fails `show :3:`/`checkout`/`rm` on every iteration),
  // so it must be robust even against names the tab/newline-split parsers can't express — NUL
  // output is raw and unquoted BY DEFINITION, independent of any quotepath setting.
  const byPath = new Map<string, ResolvedConflict>();
  const historicalCopies = new Set<string>();
  // Git replays onto whatever HEAD holds, so another branch checked out at a stop must not be continued on.
  const advance = (step: "--skip" | "--continue"): GitRunResult => {
    if (currentBranch(boardPath) !== "HEAD") throw boardBranchMoved(boardPath, branch);
    return runGit(boardPath, [...idFlags, "rebase", step], { rebase: true });
  };
  try {
    if (rebaseStartBranch(boardPath) !== branch) throw boardBranchMoved(boardPath, branch);
    let stops = 0;
    while (detectStaleRebase(boardPath)) {
      if (++stops > MAX_REBASE_STOPS) {
        throw new BoardGitError(
          "RUNTIME",
          `sync's converging rebase did not terminate after ${MAX_REBASE_STOPS} stops — aborting to leave the board unchanged`,
        );
      }
      const conflicted = conflictedPaths(boardPath);
      if (conflicted.length === 0) {
        // No unmerged files at this stop: the replayed commit became EMPTY (every change it
        // carried was a conflicted path kept at upstream) — drop it. `--skip` may itself stop on
        // the NEXT commit's conflict (tolerated nonzero); the loop handles that stop normally.
        advance("--skip");
        continue;
      }
      for (const relPath of conflicted) {
        // Export before changing the index or continuing. Prefer the pre-rebase tip's
        // final bytes. If the tip deleted the path, preserve bytes from the current stop
        // before the replay can drop them.
        const isDoc = isConceptDocPath(relPath);
        const final = runGitBytes(boardPath, ["show", `${localTip}:${relPath}`]);
        const local = final.status === 0 ? final : runGitBytes(boardPath, ["show", `:3:${relPath}`]);
        const { exportPath, bodyExportPath } = local.status === 0
          ? saveCopy(relPath, local.stdout, isDoc, final.status === 0 ? undefined : (file) => historicalCopies.add(file))
          : { exportPath: null, bodyExportPath: null };
        // 2+3. Keep the UPSTREAM (teammate's) version — explicit ref, never --ours/--theirs. An
        // upstream-side DELETION keeps upstream's state by removing the path instead.
        if (runGit(boardPath, ["cat-file", "-e", `${boardRef}:${relPath}`]).status === 0) {
          mustGit(boardPath, ["checkout", boardRef, "--", relPath]);
          mustGit(boardPath, ["add", "--", relPath]);
        } else {
          mustGit(boardPath, ["rm", "-f", "--", relPath]);
        }
        byPath.set(relPath, {
          relPath,
          entry: isDoc ? conceptIdFromPath(relPath) : relPath,
          isDoc,
          exportPath,
          bodyExportPath,
        });
      }
      // Advance non-interactively. A nonzero exit that leaves the rebase state behind is a NEW
      // stop (the next commit's conflict, or an empty commit) — the loop resolves it; a nonzero
      // exit with NO rebase state left is a genuine failure.
      const cont = advance("--continue");
      if (cont.status !== 0 && !detectStaleRebase(boardPath)) {
        throw classifyGitError(failureOf(["rebase", "--continue"], cont));
      }
    }
  } catch (err) {
    // NEVER leave the worktree mid-state: restore the pre-rebase board, then rethrow.
    try {
      abortStaleRebase(boardPath);
    } catch {
      /* best-effort — the original error is the one that matters */
    }
    throw err;
  }
  requireRebasedBoard(boardPath, branch, localTip);
  // Earlier replay stops were saved before discarding them. Keep the final stop as the
  // user-facing copy and never remove a copy that was already there before this rebase.
  const conflicts = [...byPath.values()];
  for (const { exportPath, bodyExportPath } of conflicts) {
    if (exportPath) historicalCopies.delete(exportPath);
    if (bodyExportPath) historicalCopies.delete(bodyExportPath);
  }
  for (const file of historicalCopies) {
    try {
      rmSync(file, { force: true });
    } catch {
      // A retained historical copy is safer than failing after a completed rebase.
    }
  }
  return { status: "resolved", conflicts };
}

// ── private state: the publication backstop (specification F8) ───────────────

/**
 * Private state among the worktree files `git add -A` would stage in the board worktree (every
 * changed or untracked file, no renames), read from the worktree before anything is staged: sync
 * refuses on a finding, so a refusal never leaves the index staged or a commit made.
 */
export function privateStateInOutgoingWorktree(boardPath: string): PrivateStateFinding[] {
  const found: PrivateStateFinding[] = [];
  for (const { status: code, path: relPath } of readStatusRows(boardPath, { allUntracked: true })) {
    if (code.includes("D")) continue;
    const finding = privateStateFinding(relPath, readPrivateStateCandidate(path.join(boardPath, relPath)));
    if (finding) found.push(finding);
  }
  return sortPrivateStateFindings(found);
}

/** Bytes git's `cat-file --batch` is asked for at once, well under the spawn wrapper's buffer. */
const PRIVATE_STATE_BATCH_BYTES = 16 * 1024 * 1024;

/**
 * Private state among the objects pushing `head` would send: every blob reachable from `head` and
 * from no `origin` remote-tracking ref, so an unpushed commit made by hand, a blob added and then
 * deleted in an unpushed commit, or a snapshot commit's whole tree are all judged on the bytes Git
 * would transmit. Blobs are matched by path first, then (when small enough to be a record) by
 * content, read in bounded `cat-file --batch` rounds.
 */
export function privateStateInOutgoingCommits(dir: string, head: string): PrivateStateFinding[] {
  const listed = runGit(dir, ["rev-list", "--objects", head, "--not", `--remotes=${BOARD_REMOTE}`]);
  if (listed.status !== 0) throw classifyGitError(failureOf(["rev-list", "--objects"], listed));
  const named = new Map<string, string>();
  for (const line of listed.stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const relPath = line.slice(space + 1);
    if (relPath.length > 0 && !named.has(line.slice(0, space))) named.set(line.slice(0, space), relPath);
  }
  if (named.size === 0) return [];
  const checked = runGit(dir, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
    input: `${[...named.keys()].join("\n")}\n`,
  });
  if (checked.status !== 0) throw classifyGitError(failureOf(["cat-file", "--batch-check"], checked));
  const found = new Map<string, PrivateStateFinding>();
  const toRead: { sha: string; size: number }[] = [];
  for (const line of checked.stdout.split("\n")) {
    const [sha, type, sizeText] = line.split(" ");
    if (!sha) continue;
    if (type === "tree") {
      // A new tree named like a guarded root is refused by its path even when every blob under it
      // is already on the remote (rev-list names a shared blob only at its first path).
      const treePath = named.get(sha)!;
      const folder = privateStatePathEvidence(`${treePath}/-`);
      if (folder?.evidence === "state_folder") found.set(treePath, { path: treePath, evidence: "state_folder", remove: folder.remove });
      continue;
    }
    if (type !== "blob") continue;
    const relPath = named.get(sha)!;
    const byName = privateStateFinding(relPath, null);
    if (byName) {
      found.set(relPath, byName);
      continue;
    }
    const size = Number(sizeText);
    if (size > 0 && size <= PRIVATE_STATE_MAX_RECORD_BYTES) toRead.push({ sha, size });
  }
  for (let start = 0; start < toRead.length;) {
    const batch: { sha: string; size: number }[] = [];
    let bytes = 0;
    while (start < toRead.length && (batch.length === 0 || bytes + toRead[start]!.size <= PRIVATE_STATE_BATCH_BYTES)) {
      bytes += toRead[start]!.size;
      batch.push(toRead[start]!);
      start += 1;
    }
    const read = runGitBytes(dir, ["cat-file", "--batch"], { input: `${batch.map((row) => row.sha).join("\n")}\n` });
    if (read.status !== 0) throw classifyGitError({ args: ["cat-file", "--batch"], status: read.status, stdout: "", stderr: read.stderr });
    let offset = 0;
    for (const row of batch) {
      const newline = read.stdout.indexOf(0x0a, offset);
      if (newline === -1) break;
      const header = read.stdout.subarray(offset, newline).toString("utf8").split(" ");
      const size = Number(header[2]);
      const content = read.stdout.subarray(newline + 1, newline + 1 + size);
      offset = newline + 1 + size + 1;
      if (header[0] !== row.sha || header[1] !== "blob") continue;
      const relPath = named.get(row.sha)!;
      const finding = privateStateFinding(relPath, content);
      if (finding) found.set(relPath, finding);
    }
  }
  return sortPrivateStateFindings(found.values());
}

/**
 * The backstop every board push runs before it sends anything: refuse (CONFLICT) when the objects
 * the push would transmit carry private state. `base` names the remote ref those commits sit on,
 * for the remedy.
 */
export function assertNoPrivateStateOutgoing(
  dir: string,
  head: string,
  context: { operation: string; rerun: string; base?: string | null },
): void {
  const found = privateStateInOutgoingCommits(dir, head);
  if (found.length === 0) return;
  throw privateStateRefusalError(found, { operation: context.operation, root: dir, stage: "commits", base: context.base ?? null, rerun: context.rerun });
}

const PUSH_BACKSTOP = { operation: "publishing the board", rerun: "re-run the command" } as const;

function remoteRefIfPresent(dir: string, branch: string): string | null {
  const ref = `refs/remotes/${BOARD_REMOTE}/${branch}`;
  return runGit(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0 ? `${BOARD_REMOTE}/${branch}` : null;
}

// ── push ──────────────────────────────────────────────────────────────────────

/**
 * `git push origin <board branch>`, or, given `commit`, exactly that commit as the board branch
 * (`<commit>:refs/heads/<board branch>`) — what a caller judged is what is published, even if the
 * branch moved since. A caller that resolved the board branch earlier passes it, so nothing that
 * ran in between (a gate, a hook) can change where the push goes. Failures classify (AUTH exit 4 vs network exit 1, best-effort).
 * Every push first runs the private-state backstop on exactly what it would send.
 */
export function push(
  boardPath: string,
  commit?: string,
  branch: string = boardBranchOf(boardPath),
  timeoutMs: number = PUSH_TIMEOUT_MS,
): void {
  const refspec = commit === undefined ? branch : `${commit}:refs/heads/${branch}`;
  assertNoPrivateStateOutgoing(boardPath, commit ?? `refs/heads/${branch}`, { ...PUSH_BACKSTOP, base: remoteRefIfPresent(boardPath, branch) });
  mustGit(boardPath, ["push", BOARD_REMOTE, refspec], { timeoutMs });
}

/**
 * The committed-folder establishment publishes the freshly created `board` branch WITH TRACKING —
 * `git push -u origin board`, run from the repo TOP (during establishment the branch exists only
 * as a ref; it is not checked out anywhere). The `-u` is LOAD-BEARING: without it
 * the establishing machine's fresh `board` branch has no tracking config at all — sync itself
 * always uses EXPLICIT `origin/board` refs precisely because that state exists, but the humans'
 * own git (`status`, `branch -vv`) reads the tracking config, and this is the one moment the
 * config can be written for free.
 */
export function pushBoardUpstream(top: string): void {
  assertNoPrivateStateOutgoing(top, `refs/heads/${BOARD_BRANCH}`, { ...PUSH_BACKSTOP, base: remoteRefIfPresent(top, BOARD_BRANCH) });
  mustGit(top, ["push", "-u", BOARD_REMOTE, BOARD_BRANCH], { timeoutMs: PUSH_TIMEOUT_MS });
}

/**
 * Publish an exact, already-built root commit as `origin/board` without first creating a local
 * `board` ref. This is the snapshot-first establishment write: a failed push leaves the source
 * folder, code worktree, code index, and branch namespace untouched.
 */
export function pushBoardCommit(top: string, commit: string): void {
  assertNoPrivateStateOutgoing(top, commit, PUSH_BACKSTOP);
  mustGit(top, ["push", BOARD_REMOTE, `${commit}:refs/heads/${BOARD_BRANCH}`], {
    timeoutMs: PUSH_TIMEOUT_MS,
  });
}

/** Set the provisioned local board branch's upstream without another network write. */
export function setBoardUpstream(boardPath: string): void {
  mustGit(boardPath, ["branch", "--set-upstream-to", BOARD_REF, BOARD_BRANCH]);
}

/**
 * `git fetch origin`, returning whether it succeeded (nonzero tolerated at THIS layer — the
 * caller decides what a dead fetch means). The committed-folder establish path refuses on false:
 * the act cannot complete offline anyway — the mandatory `push -u`
 * would fail — and tolerating a dead fetch is exactly what would let a stale clone establish while
 * a teammate's board commit sat unseen on origin (the behind-origin freshness guard needs a LIVE
 * origin to be worth anything). Renamed from `fetchOriginTolerated`: the old name described a
 * tolerance its one real consumer no longer extends.
 */
export function fetchOrigin(top: string): boolean {
  // `--prune` matters here: a stale
  // `refs/remotes/origin/board/<x>` tracking ref — left behind after the remote offender was
  // deleted — would block the push's own local `refs/remotes/origin/board` tracking-ref update.
  // Pruning against the live remote clears it before the namespace check even runs.
  return runGit(top, ["fetch", "--prune", BOARD_REMOTE], { timeoutMs: NETWORK_TIMEOUT_MS }).status === 0;
}

/** Fetch `origin` with pruning, preserving the classified auth/network failure for strict paths. */
export function fetchOriginRequired(top: string): void {
  mustGit(top, ["fetch", "--prune", BOARD_REMOTE], { timeoutMs: NETWORK_TIMEOUT_MS });
}

/**
 * Branch names under the `board/` namespace make
 * `refs/heads/board` UNCREATABLE — git refs form a directory tree, so `refs/heads/board/<x>`
 * (a directory) and `refs/heads/board` (a file) conflict, and the establishment's `push -u` is
 * rejected by the remote. This lists the REMOTE offenders (`ls-remote --heads origin board/*`)
 * as short branch names; a failure to ask the remote throws classified (the committed-folder
 * establish path treats the remote as mandatory — see {@link fetchOrigin}).
 */
export function remoteBoardNamespaceBranches(top: string): string[] {
  const r = runGit(top, ["ls-remote", "--heads", BOARD_REMOTE, `${BOARD_BRANCH}/*`], {
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (r.status !== 0) throw classifyGitError(failureOf(["ls-remote"], r));
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => l.split("\t")[1] ?? "")
    .filter((ref) => ref.startsWith("refs/heads/"))
    .map((ref) => ref.slice("refs/heads/".length));
}

/**
 * Branches under the `board/` namespace — locally OR on the remote — make `refs/heads/board`
 * UNCREATABLE (a ref directory/file conflict; empirically confirmed against this repo's own
 * origin, which once carried `board/sync-verb-tasks`). Both establish cases share this guard.
 */
export function boardNamespaceConflicts(top: string): string[] {
  const local = runGit(top, ["for-each-ref", "--format=%(refname:short)", `refs/heads/${BOARD_BRANCH}/`]);
  const localNames =
    local.status === 0
      ? local.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
          .map((n) => `${n} (local)`)
      : [];
  const remoteNames = remoteBoardNamespaceBranches(top).map((n) => `${n} (on ${BOARD_REMOTE})`);
  return [...localNames, ...remoteNames];
}

// ── gitignore entry (both establish cases share the ONE idempotent transform) ──

/** Every conventional bundle spelling that must stay out of the code branch's own index. */
export const GITIGNORE_ENTRIES = BUNDLE_DIRS.map((name) => `${name}/`);

/**
 * Plan the content and actual additions needed to ignore every conventional bundle directory.
 * Existing exact spellings (with or without leading/trailing slash) are respected; only missing
 * names are appended. Establish and ordinary provisioning share this idempotent transform.
 */
function boardIgnoreUpdate(content: string): { content: string; entries: string[] } {
  const lines = content.split("\n").map((line) => line.trim());
  const missing = BUNDLE_DIRS.filter((bundleDir) =>
    !lines.some((line) =>
      line === bundleDir || line === `${bundleDir}/` || line === `/${bundleDir}` || line === `/${bundleDir}/`
    ),
  );
  if (missing.length === 0) return { content, entries: [] };
  let out = content;
  if (out.length > 0 && !out.endsWith("\n")) out += "\n";
  if (out.length > 0) out += "\n";
  out += `# shared boards — managed on the '${BOARD_BRANCH}' branch by superbee sync\n`;
  out += `${missing.map((bundleDir) => `${bundleDir}/`).join("\n")}\n`;
  return { content: out, entries: missing.map((bundleDir) => `${bundleDir}/`) };
}

/** Apply the shared ignore plan without needing its mutation receipt. */
export function withIgnoreEntries(content: string): string {
  return boardIgnoreUpdate(content).content;
}

/**
 * Ensure all {@link GITIGNORE_ENTRIES} in
 * `<top>/.gitignore` in the WORKING TREE ONLY — never committed to the code branch (unlike the
 * committed case's version of this transform, which writes an object-database blob INTO the
 * prepared cleanup commit). Idempotent via {@link withIgnoreEntries}; a call that changes nothing reports
 * `changed: false`. Read/write failures are NOT swallowed — a caller that cannot write
 * `.gitignore` needs to know, since the receipt promises to announce it.
 */
export interface GitignoreUpdate {
  changed: boolean;
  path: string;
  /** Entries appended by this edit; empty when the file already covers both names. */
  entries: string[];
}

export function ensureBoardGitignoreWorkingTree(top: string): GitignoreUpdate {
  const gitignorePath = path.join(top, ".gitignore");
  let content = "";
  try {
    content = readFileSync(gitignorePath, "utf8");
  } catch {
    /* absent .gitignore reads as empty */
  }
  const { content: updated, entries } = boardIgnoreUpdate(content);
  if (updated === content) return { changed: false, path: gitignorePath, entries };
  writeFileSync(gitignorePath, updated);
  return { changed: true, path: gitignorePath, entries };
}

// ── ff-only pull (the fail-soft SessionStart path) ────────────────────────────

export interface FfPullResult {
  /** True when `origin/board` fast-forwarded the local board HEAD. */
  updated: boolean;
  /**
   * Present when a nonzero exit was SWALLOWED (the fail-soft matrix): `not-a-repo`,
   * `detached-head`, `no-upstream`, `diverged`, `dirty`, `auth`, `network`, `busy`, `git-missing`,
   * `conflict`, `branch-moved` (the checkout is not on its board branch), or `runtime`. A successful
   * merge after a failed fetch still reports the fetch's reason (best-effort freshness: the merge
   * ran against the last-known `origin/board`).
   */
  swallowed?: string;
}

export interface FfPullHeads {
  before: string;
  target: string;
  after: string;
}

/** Map a classified BoardGitError code to the ff-pull swallow-reason vocabulary. */
function swallowReason(err: BoardGitError): string {
  switch (err.code) {
    case "GIT_MISSING":
      return "git-missing";
    case "NO_UPSTREAM":
      return "no-upstream";
    case "GIT_BUSY":
      return "busy";
    case "AUTH_REQUIRED":
      return "auth";
    case "TRANSIENT":
      // A stopped step is not evidence the host is unreachable.
      return err.details?.reason === "timeout" ? "timeout" : "network";
    case "CONFLICT":
      return err.details?.state === "board-branch-moved" ? "branch-moved" : "conflict";
    default:
      return "runtime";
  }
}

/**
 * `git fetch origin` → `git merge --ff-only origin/board`, SWALLOWING every nonzero exit — the
 * fail-soft matrix: not-a-repo, no-remote/no-upstream, detached HEAD, divergence, dirty
 * refusal, auth/network, a held lock, even a missing git binary. This is the SessionStart pull's
 * primitive: it must never throw and never block a render on repo state.
 */
export function ffPull(boardPath: string, branch?: string): FfPullResult {
  const { after: _after, branch: _branch, ...result } = pullFastForward(boardPath, {}, false, branch);
  return result;
}

/** The explicit pull receipt needs the checkout commits observed by the merge operation. */
export function ffPullWithHeads(boardPath: string, branch?: string): FfPullResult & { heads?: FfPullHeads } {
  const { after: _after, branch: _branch, ...result } = pullFastForward(boardPath, {}, true, branch);
  return result;
}

/**
 * {@link ffPull} plus `branch`, the board branch pulled, and `after`, its commit once the merge
 * finished; both set whenever the merge ran. A caller that already knows its board passes `onBranch`.
 */
export function pullFastForward(
  boardPath: string, budget: NetworkBudgetOptions, captureHeads: boolean, onBranch?: string,
): FfPullResult & { heads?: FfPullHeads; after?: string; branch?: string } {
  try {
    const checkout = checkoutFacts(boardPath);
    if (!checkout) return { updated: false, swallowed: "not-a-repo" };
    // Detached HEAD: an ff merge would move the detached HEAD, not the board branch — skip.
    if (checkout.branch === "HEAD") return { updated: false, swallowed: "detached-head" };
    const branch = onBranch ?? boardBranchOf(boardPath, checkout.branch ?? "HEAD");

    let fetchReason: string | undefined;
    const fetched = runGit(boardPath, ["fetch", "--prune", BOARD_REMOTE], {
      timeoutMs: budget.fetchTimeoutMs ?? NETWORK_TIMEOUT_MS,
      connectTimeoutSeconds: budget.connectTimeoutSeconds,
    });
    if (fetched.status !== 0) {
      // Keep going: origin/board may exist from an earlier fetch; the merge is still meaningful.
      fetchReason = swallowReason(classifyGitError(failureOf(["fetch", "--prune"], fetched)));
    }

    const ref = `refs/remotes/${BOARD_REMOTE}/${branch}`;
    // Pin the receipt target before the merge. Hooks can move HEAD or the tracking ref.
    const resolved = captureHeads
      ? runGit(boardPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
      : undefined;
    const target = resolved?.status === 0 ? resolved.stdout.trim() : undefined;
    const { head: before } = requireBoardBranch(boardPath, branch);
    const merged = runGit(boardPath, ["merge", "--ff-only", target ?? ref]);
    if (merged.status !== 0) {
      const text = `${merged.stderr}\n${merged.stdout}`;
      if (/Not possible to fast-forward/i.test(text) || /have diverged/i.test(text)) {
        return { updated: false, swallowed: "diverged" };
      }
      if (/local changes .* would be overwritten|Please commit your changes or stash/i.test(text)) {
        return { updated: false, swallowed: "dirty" };
      }
      return { updated: false, swallowed: swallowReason(classifyGitError(failureOf(["merge"], merged))) };
    }

    const after = boardTip(boardPath, branch);
    if (after === before && merged.stdout.startsWith("Updating ")) requireBoardBranch(boardPath, branch);
    const result: ReturnType<typeof pullFastForward> = { updated: after !== before, after, branch };
    if (target !== undefined) result.heads = { before, target, after };
    if (fetchReason !== undefined) result.swallowed = fetchReason;
    return result;
  } catch (err) {
    // Fail-soft to the last defense: even a spawn-level failure is swallowed here.
    if (isBoardGitError(err)) return { updated: false, swallowed: swallowReason(err) };
    return { updated: false, swallowed: "runtime" };
  }
}

// ── unpushed count ────────────────────────────────────────────────────────────

/**
 * Local board commits ahead of the explicit `origin/board` ref, or `null` when no such ref exists
 * (no remote / never fetched) — the caller distinguishes "0 unpushed" from "no upstream to count
 * against" (the awareness backstop needs both).
 */
export function unpushedCount(boardPath: string, branch: string = boardBranchOf(boardPath)): number | null {
  const ref = `refs/remotes/${BOARD_REMOTE}/${branch}`;
  const args = ["rev-list", "--count", `${ref}..refs/heads/${branch}`];
  const counted = runGit(boardPath, args);
  if (counted.status !== 0) {
    if (runGit(boardPath, ["rev-parse", "--verify", "--quiet", ref]).status !== 0) return null;
    throw classifyGitError(failureOf(args, counted));
  }
  const n = Number.parseInt(counted.stdout.trim(), 10);
  return Number.isFinite(n) ? n : 0;
}

// ── small named ops the flow layer composes (promoted from commands/sync.ts, A0) ─

/** The board worktree's current HEAD sha; a failure throws classified. */
export function currentHead(boardPath: string): string {
  const r = runGit(boardPath, ["rev-parse", "HEAD"]);
  if (r.status !== 0) {
    throw classifyGitError({ args: ["rev-parse", "HEAD"], status: r.status, stdout: r.stdout, stderr: r.stderr });
  }
  return r.stdout.trim();
}

/** The checked-out branch, or `"HEAD"` when detached or before the first commit (never throws). */
export function currentBranch(top: string): string {
  return checkoutFacts(top)?.branch ?? "HEAD";
}

/** One `git status --porcelain` row: its two-letter status code and repo-relative path. */
export interface StatusRow {
  status: string;
  path: string;
  /** Exact source path for a detected rename/copy; `path` is its destination. */
  originalPath?: string;
}

/** A temp file a filesystem replacement writes beside its target, by its last segment. */
function isWriteTemp(relPath: string): boolean {
  return isIdentityTempName(relPath.split("/").pop() ?? "");
}

/**
 * True when an untracked folder status lists as one row holds nothing but write temps, so a crash
 * temp in a new folder does not read as a local change. Its files are listed one by one.
 */
function holdsOnlyWriteTemps(dir: string, folder: string): boolean {
  const r = runGit(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", `:(top,literal)${folder}`]);
  if (r.status !== 0) return false;
  const files = nulFields(r.stdout).map((record) => record.slice(3));
  return files.length > 0 && files.every(isWriteTemp);
}

/** NUL-framed fields preserve path whitespace and avoid Git's human-output C quoting. */
function nulFields(out: string): string[] {
  const fields = out.split("\0");
  if (fields.at(-1) === "") fields.pop();
  return fields;
}

/**
 * One status reader. Outgoing checks disable renames (board identity is its path); awareness and
 * dirty receipts retain configured rename detection and its one-row count. In porcelain -z,
 * a rename/copy carries destination first and source as a second NUL field, with no arrow text.
 */
function readStatusRows(
  dir: string,
  opts: { prefix?: string; allUntracked?: boolean; tolerateFailure?: boolean; renamePolicy?: "configured" | "disabled" } = {},
): StatusRow[] {
  const args = ["status", "--porcelain=v1", "-z",
    ...(opts.renamePolicy === "configured" ? [] : ["--no-renames"]),
    ...(opts.allUntracked ? ["--untracked-files=all"] : []),
    ...(opts.prefix ? ["--", opts.prefix] : [])];
  const r = runGit(dir, args);
  if (r.status !== 0) {
    if (opts.tolerateFailure) return [];
    throw classifyGitError(failureOf(args, r));
  }
  const fields = nulFields(r.stdout);
  const rows: StatusRow[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const record = fields[i]!;
    if (record.length < 4) continue;
    const status = record.slice(0, 2).trim();
    const row: StatusRow = { status, path: record.slice(3) };
    if (status.includes("R") || status.includes("C")) row.originalPath = fields[++i]!;
    if (status === "??" && (isWriteTemp(row.path) || (row.path.endsWith("/") && holdsOnlyWriteTemps(dir, row.path)))) continue;
    rows.push(row);
  }
  return rows;
}

/** Both rebase policies consume the same exact unmerged path identities. */
function conflictedPaths(dir: string): string[] {
  return nulFields(mustGit(dir, ["diff", "--name-only", "--no-renames", "-z", "--diff-filter=U"]));
}

/** NUL-framed status rows; nonzero Git exits remain tolerated as `[]`. Spawn failures still throw. */
export function statusRows(dir: string, prefix?: string): StatusRow[] {
  return readStatusRows(dir, { prefix, tolerateFailure: true, renamePolicy: "configured" });
}

/**
 * Count of lines in `git status --porcelain` — uncommitted (staged or not) changes in the
 * worktree. `prefix` (board-git PR C) scopes the count to one pathspec — the in-tree backstop's
 * variant, so a dirty CODE tree never inflates the board's uncommitted count; branch-mode callers
 * omit it (the board worktree carries only the bundle, so repo-wide IS bundle-wide there).
 */
export function countUncommitted(boardPath: string, prefix?: string): number {
  return statusRows(boardPath, prefix).length;
}

/**
 * Read a path's exact bytes at `ref`, or `null` when absent. Absence is checked STRUCTURALLY
 * (`cat-file -e`) before the read — never inferred from `show`'s failure prose, which drifts
 * across git versions — so a path that genuinely exists but fails to `show` is a real
 * (classified) error, not a swallowed absence.
 */
export function readDocBytesAtRef(dir: string, ref: string, relPath: string): Buffer | null {
  if (runGit(dir, ["cat-file", "-e", `${ref}:${relPath}`]).status !== 0) return null;
  const shown = runGitBytes(dir, ["show", `${ref}:${relPath}`]);
  if (shown.status !== 0) {
    throw classifyGitError({ args: ["show"], status: shown.status, stdout: "", stderr: shown.stderr });
  }
  return shown.stdout;
}
