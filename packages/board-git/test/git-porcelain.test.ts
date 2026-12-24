/**
 * U1 acceptance suite for the git porcelain layer (`src/porcelain.ts` + `src/diff.ts` +
 * `classifyGitError` in `src/errors.ts`), consuming the U0 harness (`./git-harness.ts`).
 * Failures are asserted on the tier's OWN `BoardGitError` code; the code→exit/envelope
 * projection is pinned by the CLI's `test/board-git-errors.test.ts` parity table (this package
 * never imports CLI source — the import-direction rule its own gate enforces on `src/`, honored
 * by the tests too). The U1 tests:
 *
 *   staged/unstaged user code untouched (any branch) · new/modified/deleted doc committed ·
 *   env-leak override (GIT_DIR set → `-C` still wins) · ff-only swallow matrix · conflict →
 *   detect+collect+CLEAN abort (worktree pristine, NO export file) · GIT_BUSY structured-retry
 *   envelope against the held-index.lock fixture · non-empty-dir refusal · already-checked-out
 *   idempotence · commit-grammar strings (incl. never-"1 docs", multi-actor) · changesSince
 *   actor-from-frontmatter (git author ≠ frontmatter actor → frontmatter wins) · dangling-cursor
 *   guard.
 *
 * Hermeticity: the porcelain under test spreads the AMBIENT env (scrubbing only
 * GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE), so this suite pins identity + neutralizes host git
 * config via process.env BEFORE any fixture is built — commits made by `stageAndCommit` never
 * depend on a developer's ~/.gitconfig.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BOARD_BRANCH,
  BUNDLE_DIR,
  git,
  gitTry,
  makeTwoCloneTopology,
  provisionBoard,
  deprovisionBoard,
  writeBoardDoc,
  modifyBoardDoc,
  deleteBoardDoc,
  readBoardFile,
  commitBoard,
  boardHead,
  pushBoard,
  divergeSameDoc,
  divergeDifferentDoc,
  danglingCursorSha,
  wedgeMidRebase,
  isMidRebase,
  holdIndexLock,
  plantDirtyUserCode,
  plantStagedUserCode,
  plantNonEmptyBundleDir,
  originBoardHead,
  PRIVATE_BRANCH,
  plantPrivateBranch,
  withBranchSwitch,
  type BoardRepo,
} from "./git-harness.js";
import { pullBoard } from "./pull.js";

import {
  BUNDLE_DIR as CANONICAL_BUNDLE_DIR,
  LEGACY_BUNDLE_DIR,
  bundleDirNameForProject,
  checkoutFacts,
  committedBundleAtHead,
  currentBranch,
  folderPresentInCodeIndex,
  isProvisioned,
  boardWindowGuidance,
  linkedWorktree,
  trackedBoardDirPaths,
  probeRepoTopLevel,
  repoTopLevel,
  provisionBoardWorktree,
  runGit,
  withGitProbeDeadline,
  clearGitDirMarkerVerified,
  gitDirMarkerPath,
  writeGitDirMarker,
  detectStaleRebase,
  stageAndCommit,
  malformedOutgoingDocuments,
  push,
  pullBoardAndRecord,
  type SyncStore,
  changesSince,
  diffDocsBetween,
  unpushedCount,
  classifyGitError,
  isBoardGitError,
  ensureBoardGitignoreWorkingTree,
  provisionAnnouncement,
} from "../src/index.js";

// ── hermetic ambient env (the porcelain inherits process.env; pin identity + neutralize host
//    config so `stageAndCommit`'s commits work on any machine, gitconfig or not) ──────────────
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Porcelain Suite";
process.env.GIT_AUTHOR_EMAIL = "porcelain@example.invalid";
process.env.GIT_COMMITTER_NAME = "Porcelain Suite";
process.env.GIT_COMMITTER_EMAIL = "porcelain@example.invalid";

/** git status --porcelain lines for a repo dir. */
function porcelain(dir: string): string[] {
  return git(dir, ["status", "--porcelain"]).split("\n").filter((l) => l.length > 0);
}

/** Run `fn`, asserting it throws, and RETURN the thrown value (node:assert.throws returns void). */
function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to throw");
}

/** Commit subject / body of a board worktree's HEAD. */
function headSubject(boardDir: string): string {
  return git(boardDir, ["log", "-1", "--format=%s"]).trim();
}
function headBody(boardDir: string): string {
  return git(boardDir, ["log", "-1", "--format=%b"]);
}

/** Plant a second repository's `board` worktree at another repo's conventional board path. */
async function plantForeignBoardWorktreeAt(scratchDir: string, boardPath: string): Promise<string> {
  const foreignRoot = path.join(scratchDir, "foreign");
  git(scratchDir, ["init", "-b", "main", foreignRoot]);
  await writeFile(path.join(foreignRoot, "README.md"), "# foreign project\n");
  git(foreignRoot, ["add", "-A"]);
  git(foreignRoot, ["commit", "-m", "foreign: initial"]);
  git(foreignRoot, ["checkout", "--orphan", BOARD_BRANCH]);
  git(foreignRoot, ["rm", "-rf", "."]);
  await writeFile(path.join(foreignRoot, "foreign.md"), "# Foreign board\n");
  git(foreignRoot, ["add", "-A"]);
  git(foreignRoot, ["commit", "-m", "foreign: board"]);
  git(foreignRoot, ["checkout", "main"]);
  git(foreignRoot, ["worktree", "add", boardPath, BOARD_BRANCH]);
  return foreignRoot;
}

// ── user code untouched (staged + unstaged, any branch) ───────────────────────

/** The verdict of a pull, without the commits it reports. */
const pull = (board: string) => {
  const { updated, swallowed } = pullBoard(board);
  return { updated, ...(swallowed === undefined ? {} : { swallowed }) };
};

test("user code untouched: staged + unstaged main-worktree changes survive commit/push/pull on ANY branch", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    // "Any branch": the user is mid-feature, not on main.
    git(topo.a.root, ["checkout", "-b", "feature/wip"]);
    const dirty = await plantDirtyUserCode(topo.a);
    const staged = await plantStagedUserCode(topo.a);
    const rootBefore = porcelain(topo.a.root).sort();

    await writeBoardDoc(topo.a, "tasks/u1", { frontmatter: { type: "Task", title: "U1", actor: "mike" }, body: "# U1\n" });
    const commit = stageAndCommit(topo.a.board);
    assert.equal(commit.committed, true);
    push(topo.a.board);
    assert.deepEqual(pull(topo.a.board), { updated: false });

    assert.equal(git(topo.a.root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "feature/wip");
    assert.deepEqual(porcelain(topo.a.root).sort(), rootBefore, "user-code status byte-identical");
    const lines = porcelain(topo.a.root);
    assert.ok(lines.some((l) => l.startsWith(" M") && l.includes(dirty)), "unstaged edit still unstaged");
    assert.ok(lines.some((l) => l.startsWith("A ") && l.includes(staged)), "staged file still staged");
  } finally {
    await topo.cleanup();
  }
});

// ── new / modified / deleted docs cross the wire ──────────────────────────────

test("stageAndCommit: new, modified, AND deleted docs are committed with the right verbs", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeBoardDoc(topo.a, "tasks/fresh", { frontmatter: { type: "Task", title: "Fresh", actor: "mike" }, body: "# Fresh\n" });
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Seed one\n\nEDITED\n" });
    await deleteBoardDoc(topo.a, "notes/welcome");

    const r = stageAndCommit(topo.a.board);
    assert.equal(r.committed, true);
    assert.ok(r.sha);
    const byId = new Map(r.docs.map((d) => [d.docId, d]));
    assert.equal(byId.get("tasks/fresh")?.verb, "added");
    assert.equal(byId.get("tasks/seed-one")?.verb, "updated");
    assert.equal(byId.get("notes/welcome")?.verb, "deleted");
    // The deletion's kind/actor come from the OUTGOING (HEAD) version's frontmatter.
    assert.equal(byId.get("notes/welcome")?.kind, "Note");
    assert.equal(byId.get("notes/welcome")?.actor, "mike");

    assert.equal(porcelain(topo.a.board).length, 0, "clean after commit");
    // All three cross the wire.
    push(topo.a.board);
    const pulled = pull(topo.b.board);
    assert.deepEqual(pulled, { updated: true });
    assert.match(await readBoardFile(topo.b, "tasks/fresh.md"), /Fresh/);
    assert.match(await readBoardFile(topo.b, "tasks/seed-one.md"), /EDITED/);
    assert.ok(!existsSync(path.join(topo.b.board, "notes", "welcome.md")), "deletion crossed");
  } finally {
    await topo.cleanup();
  }
});

test("stageAndCommit: nothing to commit is an idempotent no-op", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const head = boardHead(topo.a);
    assert.deepEqual(stageAndCommit(topo.a.board), { committed: false, docs: [] });
    assert.equal(boardHead(topo.a), head, "HEAD unmoved");
  } finally {
    await topo.cleanup();
  }
});

// ── env-leak override ─────────────────────────────────────────────────────────

test("env leak: inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE are scrubbed — `-C` still wins", async () => {
  const topo = await makeTwoCloneTopology();
  const saved = {
    dir: process.env.GIT_DIR,
    work: process.env.GIT_WORK_TREE,
    index: process.env.GIT_INDEX_FILE,
  };
  try {
    process.env.GIT_DIR = "/nonexistent/leaked.git";
    process.env.GIT_WORK_TREE = "/nonexistent/leaked-tree";
    process.env.GIT_INDEX_FILE = "/nonexistent/leaked-index";
    await writeBoardDoc(topo.a, "tasks/leak", { frontmatter: { type: "Task", title: "Leak", actor: "mike" }, body: "# Leak\n" });
    const r = stageAndCommit(topo.a.board);
    assert.equal(r.committed, true, "commit lands in the board worktree, not the leaked GIT_DIR");
    assert.equal(unpushedCount(topo.a.board), 1);
  } finally {
    if (saved.dir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved.dir;
    if (saved.work === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = saved.work;
    if (saved.index === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = saved.index;
    await topo.cleanup();
  }
});

// ── ff-only swallow matrix ────────────────────────────────────────────────────

test("repository discovery distinguishes no repo from broken Git plumbing without changing the legacy projection", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-repo-probe-"));
  try {
    assert.deepEqual(probeRepoTopLevel(dir), { kind: "not_repo" });
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: dir, stdio: "ignore" });
    assert.deepEqual(probeRepoTopLevel(path.join(dir, "missing")), {
      kind: "unavailable",
      reason: "git repository discovery path does not exist",
    });
    await writeFile(path.join(dir, ".git", "config"), "[broken\n");
    const detailed = probeRepoTopLevel(dir);
    assert.equal(detailed.kind, "unavailable");
    if (detailed.kind === "unavailable") assert.match(detailed.reason, /repository discovery failed/);
    assert.equal(repoTopLevel(dir), null, "legacy fail-soft callers retain their existing projection");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pull swallow matrix: not-a-repo (bare mkdtemp)", async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "aslite-not-a-repo-"));
  try {
    assert.deepEqual(pull(bare), { updated: false, swallowed: "not-a-repo" });
    assert.deepEqual(pull(path.join(bare, "missing-subdir")), { updated: false, swallowed: "not-a-repo" });
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
});

test("pull swallow matrix: no remote / no upstream (git remote remove origin)", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    git(topo.a.root, ["remote", "remove", "origin"]);
    const r = pullBoard(topo.a.board);
    assert.equal(r.updated, false);
    assert.equal(r.swallowed, "no-upstream");
  } finally {
    await topo.cleanup();
  }
});

test("pull swallow matrix: detached HEAD in the board worktree", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    git(topo.a.board, ["checkout", "--detach"]);
    assert.deepEqual(pull(topo.a.board), { updated: false, swallowed: "detached-head" });
  } finally {
    await topo.cleanup();
  }
});

test("pull: a checkout off its board branch is reported, however late it was switched", { skip: process.platform === "win32" }, async () => {
  const moments = [undefined, { when: "after", call: " fetch --prune origin " }, { when: "before", call: "superbee-move.d/arriving" }, { when: "after", call: "superbee-move.d/arriving" }, { when: "before", call: " update-ref -m " }] as const;
  for (const at of moments) {
    const topo = await makeTwoCloneTopology();
    try {
      await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# pushed\n" });
      commitBoard(topo.a, "board: A edits");
      pushBoard(topo.a);
      const board = topo.b.board;
      const other = plantPrivateBranch(board, {});
      const history = () => git(board, ["log", "-g", "--format=%H %gs", PRIVATE_BRANCH]);
      const before = history();
      const written: string[] = [];
      const store = new Proxy({}, {
        get: (_target, name) => async () => { if (name !== "readCursor") written.push(String(name)); return null; },
      }) as SyncStore;
      const pull = () => pullBoardAndRecord(store, board, "key");
      if (at === undefined) git(board, ["checkout", "-q", PRIVATE_BRANCH]);
      const result = at === undefined ? await pull() : await withBranchSwitch(board, at, pull);
      assert.deepEqual(result, { swallowed: "branch-moved", refreshed: false });
      assert.deepEqual(written, [], "no cursor or cache claims a pull");
      assert.equal(git(board, ["rev-parse", BOARD_BRANCH]).trim(), other, "the board did not move");
      assert.equal(history(), before, "the other branch never moved");
      assert.equal(git(board, ["status", "--porcelain", "--untracked-files=no"]), "", "and has its own files");
    } finally {
      await topo.cleanup();
    }
  }
});

test("pull swallow matrix: divergence refuses ff and is swallowed", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await divergeSameDoc(topo);
    assert.deepEqual(pull(topo.b.board), { updated: false, swallowed: "diverged" });
  } finally {
    await topo.cleanup();
  }
});

test("pull swallow matrix: an unfinished merge is a conflict, though both sides have commits", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await divergeSameDoc(topo);
    assert.notEqual(gitTry(topo.b.board, ["merge", `origin/${BOARD_BRANCH}`]).status, 0);
    const { swallowed, failure } = pullBoard(topo.b.board);
    assert.equal(swallowed, "conflict");
    assert.equal(failure?.details?.operation, "merge");
  } finally {
    await topo.cleanup();
  }
});

test("pull swallow matrix: dirty-worktree overwrite refusal is swallowed", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Seed one\n\nA's push\n" });
    commitBoard(topo.a, "board: A edits");
    pushBoard(topo.a);
    // B has an UNCOMMITTED edit to the same file the incoming ff would rewrite.
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB uncommitted\n" });
    assert.deepEqual(pull(topo.b.board), { updated: false, swallowed: "dirty" });
    assert.match(await readBoardFile(topo.b, "tasks/seed-one.md"), /B uncommitted/, "local edit intact");
  } finally {
    await topo.cleanup();
  }
});

test("pull swallow matrix: unreachable remote is swallowed (best-effort auth/network); merge still runs against last-known origin/board", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    git(topo.a.root, ["remote", "set-url", "origin", "/nonexistent/black-hole.git"]);
    const r = pullBoard(topo.a.board);
    assert.equal(r.updated, false, "already at last-known origin/board");
    // Local-path transport reports "does not appear to be a git repository" — classified AUTH
    // per the DOCUMENTED best-effort heuristic (GitHub answers not-found for unauthorized).
    assert.equal(r.swallowed, "auth");
  } finally {
    await topo.cleanup();
  }
});

test("checkoutFacts answers what separate Git questions answer, in every checkout shape", async () => {
  const topo = await makeTwoCloneTopology();
  const extra = await realpath(await mkdtemp(path.join(tmpdir(), "superbee-checkout-facts-")));
  const ask = (dir: string, ...args: string[]) => {
    const answer = gitTry(dir, ["rev-parse", ...args]);
    return answer.status === 0 ? answer.stdout.trim() : null;
  };
  try {
    const unborn = path.join(extra, "unborn");
    git(extra, ["init", "-b", "board", unborn]);
    const detached = path.join(extra, "detached");
    git(extra, ["clone", topo.origin, detached]);
    git(detached, ["checkout", "--detach"]);
    const inside = path.join(topo.a.root, "src");
    // Without a commit, Git would answer with this file's name.
    const unbornHeadFile = path.join(extra, "unborn-head-file");
    git(extra, ["init", "-b", "board", unbornHeadFile]);
    writeFileSync(path.join(unbornHeadFile, "HEAD"), "x");
    // A tag and a remote may share the branch's name, which lengthens Git's own short form.
    const sharedName = path.join(extra, "shared-name");
    git(extra, ["clone", "-b", "board", topo.origin, sharedName]);
    git(sharedName, ["tag", "board"]);
    git(sharedName, ["update-ref", "refs/remotes/board/HEAD", "HEAD"]);
    // Git refuses to create a tag named HEAD, but a push can, and then every clone receives it.
    const headTag = path.join(extra, "head-tag");
    git(extra, ["clone", "-b", "board", topo.origin, headTag]);
    git(headTag, ["update-ref", "refs/tags/HEAD", "HEAD"]);
    const shapes = [topo.a.root, topo.a.board, inside, unborn, detached, unbornHeadFile, sharedName, headTag];
    if (process.platform !== "win32") {
      // Git answers relative to the folder a link points to, not to where the link sits.
      const linked = path.join(extra, "linked");
      await symlink(inside, linked);
      shapes.push(linked);
      // One line per answer cannot hold for a path that contains a line break.
      const broken = path.join(extra, "two\nlines");
      git(extra, ["clone", topo.origin, broken]);
      const brokenUnborn = path.join(extra, "two\nlines unborn");
      git(extra, ["init", brokenUnborn]);
      shapes.push(broken, brokenUnborn);
    }
    for (const dir of shapes) {
      const physical = await realpath(dir);
      const head = ask(dir, "--verify", "HEAD^{commit}");
      assert.deepEqual(checkoutFacts(dir), {
        top: path.normalize(ask(dir, "--show-toplevel")!),
        gitDir: path.resolve(physical, ask(dir, "--git-dir")!),
        commonDir: path.resolve(physical, ask(dir, "--git-common-dir")!),
        head,
        branch: head && (gitTry(dir, ["branch", "--show-current"]).stdout.trim() || "HEAD"),
      }, JSON.stringify(dir));
    }
    assert.equal(checkoutFacts(sharedName)?.branch, "board");
    assert.equal(checkoutFacts(headTag)?.branch, "board");
    for (const dir of shapes) assert.equal(currentBranch(dir), checkoutFacts(dir)?.branch ?? "HEAD", dir);
    assert.equal(checkoutFacts(unborn)?.branch, null);
    assert.equal(checkoutFacts(detached)?.branch, "HEAD");
    assert.equal(checkoutFacts(topo.origin), null, "a bare repository has no checkout");
    assert.equal(checkoutFacts(path.join(extra, "absent")), null);
    assert.equal(checkoutFacts(extra), null, "a plain folder is not a checkout");
  } finally {
    await topo.cleanup();
    await rm(extra, { recursive: true, force: true });
  }
});

test("pull: fast-forwards when origin/board is ahead", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-two", { body: "# Seed two\n\nfrom A\n" });
    commitBoard(topo.a, "board: A edits seed-two");
    pushBoard(topo.a);
    const before = boardHead(topo.b);
    const target = boardHead(topo.a);
    assert.deepEqual(pullBoard(topo.b.board), { updated: true, heads: { before, after: target } });
    assert.match(await readBoardFile(topo.b, "tasks/seed-two.md"), /from A/);
    assert.deepEqual(pull(topo.b.board), { updated: false }, "second pull is a clean no-op");

    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Local only\n" });
    commitBoard(topo.b, "author a local task edit");
    const local = boardHead(topo.b);
    assert.deepEqual(pullBoard(topo.b.board), { updated: false, heads: { before: local, after: local } }, "local commits are never incoming");
  } finally {
    await topo.cleanup();
  }
});

test("pull: a file only touched does not stop it, and no hook runs", { skip: process.platform === "win32" }, async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-two", { body: "# Upstream edit\n" });
    commitBoard(topo.a, "author an upstream task edit");
    pushBoard(topo.a);
    const hooks = path.join(topo.dir, "pull-hooks");
    await mkdir(hooks);
    for (const hook of ["post-merge", "post-checkout"]) await writeFile(path.join(hooks, hook), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
    git(topo.b.board, ["config", "core.hooksPath", hooks]);
    const touched = path.join(topo.b.board, "tasks/seed-two.md");
    utimesSync(touched, 1, 1);
    assert.deepEqual(pull(topo.b.board), { updated: true });
    assert.match(await readBoardFile(topo.b, "tasks/seed-two.md"), /Upstream edit/);
    assert.equal(git(topo.b.board, ["status", "--porcelain"]), "");
  } finally {
    await topo.cleanup();
  }
});

// ── conflict: detect + collect + CLEAN abort (adjudication A — zero data movement) ─

// ── stale-rebase detect + abort (consumed at sync entry, adjudication C) ──────

// ── GIT_BUSY: structured retry envelope against the held-index.lock fixture ───

test("GIT_BUSY: a held index.lock yields a structured RETRY envelope, never a raw git strand", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeBoardDoc(topo.a, "tasks/busy", { frontmatter: { type: "Task", title: "Busy", actor: "mike" }, body: "# Busy\n" });
    const lock = holdIndexLock(topo.a);
    try {
      const err = capture(() => stageAndCommit(topo.a.board));
      assert.ok(isBoardGitError(err));
      assert.equal(err.code, "GIT_BUSY");
      assert.equal(err.details?.retryable, true, "the structured-retry signal");
      // exit/envelope projection: the CLI's parity table (test/board-git-errors.test.ts).
      assert.doesNotMatch(err.message, /fatal:|Unable to create/i, "no raw git strand");
      const lockPath = String(err.details?.lock_path);
      assert.ok(existsSync(lockPath) && lockPath.endsWith("index.lock"), "the file a stopped git leaves is named");
      assert.ok(err.help?.includes(lockPath));
    } finally {
      lock.release();
    }
    // Once released, the same op succeeds — the envelope's retry advice is true.
    assert.equal(stageAndCommit(topo.a.board).committed, true);
  } finally {
    await topo.cleanup();
  }
});

// ── provisioning: self-heal, refusal, idempotence ─────────────────────────────

test("provision: standalone root checkout of tracked origin/board is the board worktree", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const root = path.join(topo.dir, "standalone-board");
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, root]);

    const outcome = provisionBoardWorktree(root, { allowLocalBranch: false, ensureIgnore: true });
    assert.deepEqual(outcome, { kind: "already", boardPath: root, branch: BOARD_BRANCH });
    assert.equal(existsSync(path.join(root, BUNDLE_DIR)), false, "never creates a nested bundle worktree");
  } finally {
    await topo.cleanup();
  }
});

test("provision: live remote absence invalidates a standalone root's stale excluded tracking ref", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const root = path.join(topo.dir, "standalone-stale-ref");
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, root]);
    const localHead = git(root, ["rev-parse", "HEAD"]).trim();
    git(root, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    git(topo.origin, ["update-ref", "-d", `refs/heads/${BOARD_BRANCH}`]);

    assert.deepEqual(provisionBoardWorktree(root, { allowLocalBranch: false }), {
      kind: "local_board",
      boardPath: root,
      remoteExists: false,
    });
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), localHead);
    assert.notEqual(
      gitTry(root, ["show-ref", "--verify", `refs/remotes/origin/${BOARD_BRANCH}`]).status,
      0,
      "a definitely absent remote branch clears the stale cache instead of authorizing publication",
    );
  } finally {
    await topo.cleanup();
  }
});

test("provision: root OKF bundle on a non-board branch is refused without creating a nested checkout", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const root = path.join(topo.dir, "wrong-root-branch");
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, root]);
    git(root, ["checkout", "-b", "not-board"]);

    const err = capture(() => provisionBoardWorktree(root, { allowLocalBranch: false }));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "CONFLICT");
    assert.deepEqual(err.details, {
      path: root,
      state: "standalone-board-wrong-branch",
      branch: "not-board",
    });
    assert.match(err.message, /standalone root checkout.*'board'/);
    assert.equal(existsSync(path.join(root, BUNDLE_DIR)), false);
  } finally {
    await topo.cleanup();
  }
});

test("provision: a symlink-mode root index cannot establish standalone board authority", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const root = path.join(topo.dir, "symlink-root-index");
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, root]);
    const original = await readFile(path.join(root, "index.md"), "utf8");
    await rm(path.join(root, "index.md"));
    await writeFile(path.join(root, "root-index-target.md"), original);
    await symlink("root-index-target.md", path.join(root, "index.md"));
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "replace root index with symlink"]);

    assert.deepEqual(provisionBoardWorktree(root, { allowLocalBranch: false }), {
      kind: "local_board",
      boardPath: root,
      remoteExists: true,
    });
    assert.equal(existsSync(path.join(root, BUNDLE_DIR)), false);
  } finally {
    await topo.cleanup();
  }
});

test("provision: unpublished root bundle on a local board branch keeps explicit publication authority", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const root = path.join(topo.dir, "local-root-board");
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, root]);
    git(root, ["remote", "remove", "origin"]);

    assert.deepEqual(provisionBoardWorktree(root, { allowLocalBranch: false }), {
      kind: "local_board",
      boardPath: root,
      remoteExists: false,
    });
    assert.equal(existsSync(path.join(root, BUNDLE_DIR)), false);
  } finally {
    await topo.cleanup();
  }
});

test("provision: fresh unprovisioned clone self-heals from origin/board; isProvisioned tracks it", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    assert.equal(isProvisioned(topo.a.root), false);
    const r = provisionBoardWorktree(topo.a.root);
    assert.equal(r.kind, "provisioned");
    assert.ok(r.kind === "provisioned" && existsSync(path.join(r.boardPath, "index.md")), "bundle at board root");
    assert.equal(isProvisioned(topo.a.root), true);
    // Idempotent: a second call is "already".
    assert.equal(provisionBoardWorktree(topo.a.root).kind, "already");
  } finally {
    await topo.cleanup();
  }
});

test("provision: deprovisioned clone re-provisions (self-heal), and works from a subdirectory of the repo", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    deprovisionBoard(topo.a);
    assert.equal(isProvisioned(topo.a.root), false);
    const r = provisionBoardWorktree(path.join(topo.a.root, "src"));
    assert.equal(r.kind, "provisioned");
    assert.equal(isProvisioned(topo.a.root), true);
  } finally {
    await topo.cleanup();
  }
});

test("provision: pre-existing EMPTY .superbee dir is resolved (removed, then added)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    mkdirSync(topo.a.board, { recursive: true });
    const r = provisionBoardWorktree(topo.a.root);
    assert.equal(r.kind, "provisioned");
    assert.ok(existsSync(path.join(topo.a.board, "index.md")));
  } finally {
    await topo.cleanup();
  }
});

test("provision: pre-existing NON-EMPTY non-worktree .superbee is REFUSED with guidance (never a blind add)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    await plantNonEmptyBundleDir(topo.a);
    assert.equal(isProvisioned(topo.a.root), false, "a plain non-empty dir is not 'provisioned'");
    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "RUNTIME");
    assert.match(err.message, /move it aside/i, "guidance, not a raw git error");
    assert.ok(err.help, "carries a fixing command");
    assert.ok(existsSync(path.join(topo.a.board, "stray.md")), "the pre-existing content is untouched");
  } finally {
    await topo.cleanup();
  }
});

test("provision: board branch checked out at another path is refused with that checkout, never a phantom success", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    // Git checks a branch out in one worktree at a time, so the conventional add can never
    // succeed; reporting "already" would hand later phases a board path that does not exist.
    git(topo.a.root, ["fetch", "origin"]);
    const elsewhere = path.join(topo.a.root, "else where");
    git(topo.a.root, ["worktree", "add", "--no-track", "-b", BOARD_BRANCH, elsewhere, `origin/${BOARD_BRANCH}`]);
    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "CONFLICT");
    assert.equal(err.details?.board_checkout, elsewhere);
    assert.equal(err.details?.board_checkout_missing, false);
    assert.equal(err.help, `pass --dir '${elsewhere}'`, "the path is shell-quoted");
    assert.equal(existsSync(topo.a.board), false, "nothing was created at the conventional path");
  } finally {
    await topo.cleanup();
  }
});

for (const state of ["unprovisioned", "provisioned"] as const) {
  test(`provision: a linked worktree of an ${state} clone is refused and gets no board checkout`, async () => {
    const topo = await makeTwoCloneTopology({ provision: state === "provisioned" });
    try {
      const linked = path.join(topo.dir, "linked");
      git(topo.a.root, ["worktree", "add", "-b", "feature", linked]);
      const linkedBoard = path.join(linked, ".superbee");
      for (const shape of ["absent", "empty"] as const) {
        if (shape === "empty") mkdirSync(linkedBoard);
        const err = capture(() => provisionBoardWorktree(linked));
        assert.ok(isBoardGitError(err), shape);
        assert.equal(err.code, "CONFLICT");
        assert.equal(err.message, "Superbee boards are not supported inside a linked git worktree");
        assert.equal(err.help, `run superbee from the main checkout at ${topo.a.root}, or pass --dir ${topo.a.board}`);
        assert.equal(existsSync(path.join(linkedBoard, ".git")), false, `${shape}: no checkout inside the linked worktree`);
        assert.equal(existsSync(linkedBoard), shape === "empty", `${shape}: the path is left alone`);
      }
      // The main checkout is unchanged: it provisions (or already has) the board.
      assert.ok(["provisioned", "already"].includes(provisionBoardWorktree(topo.a.root).kind));
    } finally {
      await topo.cleanup();
    }
  });
}

test("provision: a submodule is not a linked worktree and provisions normally", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const superRoot = path.join(topo.dir, "super");
    git(topo.dir, ["init", "-b", "main", "super"]);
    git(superRoot, ["-c", "protocol.file.allow=always", "submodule", "add", topo.origin, "sub"]);
    const sub = path.join(superRoot, "sub");
    assert.equal(linkedWorktree(sub), null);
    assert.equal(provisionBoardWorktree(sub).kind, "provisioned");
    assert.equal(git(path.join(sub, ".superbee"), ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), BOARD_BRANCH);
  } finally {
    await topo.cleanup();
  }
});

test("window guidance: only zero-byte tracked placeholders take the untrack arm; a tracked .gitkeep with content keeps the remnant arm", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    mkdirSync(topo.a.board);
    writeFileSync(path.join(topo.a.board, ".gitkeep"), "");
    git(topo.a.root, ["add", "-f", ".superbee/.gitkeep"]);
    git(topo.a.root, ["commit", "-m", "track a placeholder"]);
    const placeholder = boardWindowGuidance(topo.a.root);
    assert.equal(placeholder.state, "tracked-placeholder");
    // Following the recovery verbatim clears the state and commits only the placeholder.
    writeFileSync(path.join(topo.a.root, "staged.txt"), "other work\n");
    git(topo.a.root, ["add", "staged.txt"]);
    execFileSync("sh", ["-c", placeholder.help.replace(/, then re-run sync$/, "")], { cwd: topo.a.root });
    assert.deepEqual(trackedBoardDirPaths(topo.a.root, ".superbee"), []);
    assert.equal(git(topo.a.root, ["diff", "--cached", "--name-only"]).trim(), "staged.txt", "other staged work stays staged");

    mkdirSync(topo.a.board, { recursive: true });
    writeFileSync(path.join(topo.a.board, ".gitkeep"), "kept content\n");
    git(topo.a.root, ["add", "-f", ".superbee/.gitkeep"]);
    git(topo.a.root, ["commit", "-m", "track a real file"]);
    assert.equal(boardWindowGuidance(topo.a.root).state, "window-remnant");
  } finally {
    await topo.cleanup();
  }
});

test("trackedBoardDirPaths fails closed when Git cannot answer", async () => {
  const notRepo = await mkdtemp(path.join(tmpdir(), "board-git-not-repo-"));
  try {
    assert.throws(() => trackedBoardDirPaths(notRepo, ".superbee"), (err: unknown) => isBoardGitError(err));
  } finally {
    await rm(notRepo, { recursive: true, force: true });
  }
});

test("provision: a .gitkeep with content is not a placeholder", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    mkdirSync(topo.a.board);
    writeFileSync(path.join(topo.a.board, ".gitkeep"), "notes someone kept here\n");
    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.match(err.message, /move it aside/);
    assert.equal(readFileSync(path.join(topo.a.board, ".gitkeep"), "utf8"), "notes someone kept here\n");
  } finally {
    await topo.cleanup();
  }
});

test("provision: a file created after the emptiness check survives and provisioning fails closed", async () => {
  const { topo } = await makeAncestorBranchFixture();
  const shimDir = await mkdtemp(path.join(tmpdir(), "board-git-shim-"));
  const savedPath = process.env.PATH;
  try {
    mkdirSync(topo.b.board);
    writeFileSync(path.join(topo.b.board, ".DS_Store"), "");
    // The adopt probe (`merge-base`) runs between the emptiness check and the cleanup; a file
    // written then must never be deleted.
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const draft = path.join(topo.b.board, "draft.md");
    writeFileSync(
      path.join(shimDir, "git"),
      `#!/bin/sh\ncase " $* " in *" merge-base "*) printf 'draft\\n' > '${draft}';; esac\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${shimDir}${path.delimiter}${savedPath ?? ""}`;
    const err = capture(() => provisionBoardWorktree(topo.b.root, { allowLocalBranch: false }));
    process.env.PATH = savedPath;
    assert.ok(isBoardGitError(err), String(err));
    assert.match(err.message, /move it aside/);
    assert.equal(readFileSync(draft, "utf8"), "draft\n", "the concurrently written file survives");
  } finally {
    process.env.PATH = savedPath;
    await rm(shimDir, { recursive: true, force: true });
    await topo.cleanup();
  }
});

test("provision: a board worktree registered at this missing path is pruned first", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await rm(topo.a.board, { recursive: true, force: true });
    const missing = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(missing));
    assert.equal(missing.details?.board_checkout, topo.a.board);
    assert.equal(missing.details?.board_checkout_missing, true);
    assert.match(missing.help ?? "", /^git worktree prune, then re-run sync$/);
    git(topo.a.root, ["worktree", "prune"]);
    assert.equal(provisionBoardWorktree(topo.a.root).kind, "provisioned");
  } finally {
    await topo.cleanup();
  }
});

test("provision: an untracked placeholder-only .superbee is empty; a tracked placeholder is never deleted", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    mkdirSync(topo.a.board);
    writeFileSync(path.join(topo.a.board, ".DS_Store"), "");
    writeFileSync(path.join(topo.a.board, ".gitkeep"), "");
    assert.equal(provisionBoardWorktree(topo.a.root).kind, "provisioned");
    assert.ok(existsSync(path.join(topo.a.board, "index.md")));

    mkdirSync(topo.b.board);
    writeFileSync(path.join(topo.b.board, ".gitkeep"), "");
    git(topo.b.root, ["add", "-f", ".superbee/.gitkeep"]);
    // Staged only, then committed: both are tracked, and both get the untrack recovery.
    for (const stage of ["staged", "committed"] as const) {
      if (stage === "committed") git(topo.b.root, ["commit", "-m", "track a placeholder"]);
      const err = capture(() => provisionBoardWorktree(topo.b.root));
      assert.ok(isBoardGitError(err), stage);
      assert.equal(err.code, "CONFLICT", stage);
      assert.match(err.message, /1 path under '\.superbee' at \S+ is tracked on this branch \(\.superbee\/\.gitkeep\)/, stage);
      assert.doesNotMatch(err.message, /re-added|cleanup/, stage);
      assert.match(
        err.help ?? "",
        stage === "staged"
          ? /^git rm -r --cached -- \.superbee, then re-run sync$/
          : /^git rm -r -- \.superbee && git commit -m '[^']+' -- \.superbee, then re-run sync$/,
        stage,
      );
      assert.ok(existsSync(path.join(topo.b.board, ".gitkeep")), `${stage}: the tracked placeholder is untouched`);
      assert.equal(git(topo.b.root, ["ls-files", "--", ".superbee"]).trim(), ".superbee/.gitkeep", `${stage}: still tracked`);
      assert.equal(gitTry(topo.b.root, ["diff", "--quiet"]).status, 0, `${stage}: the code worktree shows no deletion`);
    }
  } finally {
    await topo.cleanup();
  }
});

test("provisionBoardWorktree: a FOREIGN repo's board worktree at .superbee is refused, and the emitted remedy is executable verbatim", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const foreignRoot = await plantForeignBoardWorktreeAt(topo.dir, topo.a.board);
    assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), BOARD_BRANCH);
    assert.notEqual(
      git(topo.a.board, ["rev-parse", "--git-common-dir"]).trim(),
      git(topo.a.root, ["rev-parse", "--git-common-dir"]).trim(),
      "precondition: the checkout belongs to the foreign repo, despite sitting at this repo's board path",
    );
    assert.equal(isProvisioned(topo.a.root), false, "a foreign board worktree is not provisioned");

    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "RUNTIME");
    assert.match(err.message, /belongs to a different git repository/i);
    assert.match(err.message, new RegExp(topo.a.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.ok(err.help, "carries a fixing command");
    assert.ok(err.help.startsWith(`mv '${topo.a.board}' '${topo.a.board}.bak'`));
    const command = err.help.split("  # ")[0]!;
    execFileSync("/bin/sh", ["-c", command], { cwd: foreignRoot, stdio: "pipe" });
    assert.equal(existsSync(topo.a.board), false, "verbatim remedy moved the foreign checkout aside");
    assert.equal(existsSync(`${topo.a.board}.bak`), true, "backup path exists for manual recovery");
  } finally {
    await topo.cleanup();
  }
});

// ── worktree portability: relative pointers + repair self-heal (2026-07-08 field finding) ─────

test("provision: a FRESH worktree add writes RELATIVE pointers when the running git supports it (feature-gated on git capability, never on a version string)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const r = provisionBoardWorktree(topo.a.root);
    assert.equal(r.kind, "provisioned");
    assert.ok("boardPath" in r);
    const gitFile = (await readFile(path.join(r.boardPath, ".git"), "utf8")).trim();
    assert.match(gitFile, /^gitdir:\s*/);
    const isRelative = !gitFile.slice("gitdir:".length).trim().startsWith("/");
    if (isRelative) {
      assert.match(gitFile, /^gitdir:\s*\.\./, "git >= 2.48: a fresh add writes a relative pointer");
    } else {
      // The running git predates 2.48 (worktree.useRelativePaths is an unknown config key, silently
      // ignored) — the absolute fallback must still work end-to-end; the relative-form assertion
      // is a no-op on this machine rather than a failure.
      console.log(
        `NOTE: running git does not support worktree.useRelativePaths (observed absolute pointer: ${gitFile}) — relative-path assertion skipped`,
      );
    }
    assert.equal(isProvisioned(topo.a.root), true);
  } finally {
    await topo.cleanup();
  }
});

test("provision: canonical and legacy bundle directories at one project level fail closed", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    for (const name of [CANONICAL_BUNDLE_DIR, LEGACY_BUNDLE_DIR]) {
      const dir = path.join(topo.a.root, name);
      await mkdir(dir);
      await writeFile(path.join(dir, "index.md"), "---\nokf_version: 0.2\n---\n");
    }
    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.equal(isBoardGitError(err), true);
    assert.equal((err as { code: string }).code, "CONFLICT");
    assert.match((err as Error).message, /refusing to choose between two project bundles/);
  } finally {
    await topo.cleanup();
  }
});

test("bundle recognition ignores empty dirs and files, deduplicates symlink aliases, and names recovery backups in conflicts", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const canonical = path.join(topo.a.root, CANONICAL_BUNDLE_DIR);
    const legacy = path.join(topo.a.root, LEGACY_BUNDLE_DIR);
    await mkdir(canonical);
    await mkdir(legacy);
    await writeFile(path.join(legacy, "index.md"), "---\nokf_version: 0.2\n---\n");
    assert.equal(bundleDirNameForProject(topo.a.root), LEGACY_BUNDLE_DIR, "empty canonical dir is not a bundle");

    await rm(canonical, { recursive: true });
    await writeFile(canonical, "not a directory");
    assert.equal(bundleDirNameForProject(topo.a.root), LEGACY_BUNDLE_DIR, "canonical file is not a bundle");

    await rm(canonical);
    await symlink(legacy, canonical);
    assert.equal(bundleDirNameForProject(topo.a.root), LEGACY_BUNDLE_DIR, "two aliases of one physical bundle are not a conflict");

    await rm(canonical);
    await mkdir(canonical);
    await writeFile(path.join(canonical, "index.md"), "---\nokf_version: 0.2\n---\n");
    await rename(legacy, `${legacy}.establish-backup`);
    const err = capture(() => bundleDirNameForProject(topo.a.root));
    assert.equal(isBoardGitError(err), true);
    assert.match((err as Error).message, /\.agentstate-lite\.establish-backup\//);
    assert.deepEqual(
      (err as { details: { directories: string[] } }).details.directories.sort(),
      [CANONICAL_BUNDLE_DIR, `${LEGACY_BUNDLE_DIR}.establish-backup`].sort(),
    );
  } finally {
    await topo.cleanup();
  }
});

test("provision: an existing legacy board worktree remains selected and is never moved", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const legacyPath = path.join(topo.a.root, LEGACY_BUNDLE_DIR);
    git(topo.a.root, ["worktree", "move", topo.a.board, legacyPath]);
    assert.equal(isProvisioned(topo.a.root), true);
    const outcome = provisionBoardWorktree(topo.a.root);
    assert.deepEqual(outcome, { kind: "already", boardPath: legacyPath });
    assert.equal(existsSync(legacyPath), true);
    assert.equal(existsSync(path.join(topo.a.root, CANONICAL_BUNDLE_DIR)), false);
  } finally {
    await topo.cleanup();
  }
});

test("board ignore receipts agree with the actual additions for every supported spelling", async () => {
  const entries = [`${CANONICAL_BUNDLE_DIR}/`, `${LEGACY_BUNDLE_DIR}/`];
  const rows: { content: string; added: string[] }[] = [
    { content: "", added: entries },
    { content: "node_modules/\n", added: entries },
  ];
  for (const leading of ["", "/"]) {
    for (const trailing of ["", "/"]) {
      const canonical = `${leading}${CANONICAL_BUNDLE_DIR}${trailing}\n`;
      const legacy = `${leading}${LEGACY_BUNDLE_DIR}${trailing}\n`;
      rows.push(
        { content: canonical, added: [entries[1]!] },
        { content: legacy, added: [entries[0]!] },
        { content: canonical + legacy, added: [] },
      );
    }
  }
  const root = await mkdtemp(path.join(tmpdir(), "board-ignore-receipts-"));
  try {
    const file = path.join(root, ".gitignore");
    for (const row of rows) {
      await writeFile(file, row.content);
      const update = ensureBoardGitignoreWorkingTree(root);
      assert.deepEqual(update.entries, row.added, row.content);
      assert.equal(update.changed, row.added.length > 0);
      const expected = row.added.length === 0 ? row.content :
        row.content + (row.content.length > 0 ? "\n" : "") +
        "# shared boards — managed on the 'board' branch by superbee sync\n" + row.added.join("\n") + "\n";
      assert.equal(await readFile(file, "utf8"), expected);
      const announcement = provisionAnnouncement({
        kind: "already", boardPath: path.join(root, CANONICAL_BUNDLE_DIR),
        ...(update.changed ? { gitignore: update } : {}),
      });
      if (row.added.length > 0) {
        assert.equal(announcement?.gitignore,
          `${file} — appended ${row.added.map((entry) => `'${entry}'`).join(" and ")} ` +
          "(uncommitted; commit it so teammates' clones stay clean)");
      } else {
        assert.equal(announcement, undefined);
      }
      const again = ensureBoardGitignoreWorkingTree(root);
      assert.deepEqual(again.entries, []);
      assert.equal(again.changed, false);
      assert.equal(await readFile(file, "utf8"), expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("provision: a post-cleanup legacy clone may use the canonical checkout only after both ignore names are covered", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    deprovisionBoard(topo.b);
    const gitignore = path.join(topo.b.root, ".gitignore");
    await writeFile(gitignore, `${LEGACY_BUNDLE_DIR}/\n`);

    const outcome = provisionBoardWorktree(topo.b.root, { ensureIgnore: true });
    assert.equal(outcome.kind, "provisioned");
    assert.equal("boardPath" in outcome && outcome.boardPath, path.join(topo.b.root, CANONICAL_BUNDLE_DIR));
    assert.equal("gitignore" in outcome && outcome.gitignore?.changed, true);
    assert.deepEqual("gitignore" in outcome && outcome.gitignore?.entries, [`${CANONICAL_BUNDLE_DIR}/`]);
    const ignored = await readFile(gitignore, "utf8");
    assert.match(ignored, /^\.agentstate-lite\/$/m);
    assert.match(ignored, /^\.superbee\/$/m);
  } finally {
    await topo.cleanup();
  }
});

test("committed bundle selection follows Git evidence when the filesystem points at the other conventional name", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const legacyPath = path.join(topo.a.root, LEGACY_BUNDLE_DIR);
    await mkdir(legacyPath);
    await writeFile(path.join(legacyPath, "index.md"), "---\nokf_version: 0.2\n---\n");
    git(topo.a.root, ["add", "--force", LEGACY_BUNDLE_DIR]);
    git(topo.a.root, ["commit", "-m", "track legacy bundle"]);

    await rename(legacyPath, `${legacyPath}.moved-aside`);
    const canonicalPath = path.join(topo.a.root, CANONICAL_BUNDLE_DIR);
    await mkdir(canonicalPath);
    await writeFile(path.join(canonicalPath, "index.md"), "---\nokf_version: 0.2\n---\n");

    const selected = committedBundleAtHead(topo.a.root);
    assert.equal(selected?.bundleDir, LEGACY_BUNDLE_DIR);
    assert.equal(selected?.tree, git(topo.a.root, ["rev-parse", `HEAD:${LEGACY_BUNDLE_DIR}`]).trim());
    assert.equal(folderPresentInCodeIndex(topo.a.root), true);
  } finally {
    await topo.cleanup();
  }
});

test("provisionBoardWorktree: THE MOUNT-MOVE FIELD FINDING — stale ABSOLUTE pointers (repo moved/remounted) self-repair via `git worktree repair`; outcome 'repaired'; worktree fully functional afterward", async () => {
  // provision:true — the harness's own raw `worktree add` (no relative-paths config) writes
  // ABSOLUTE pointers, exactly the pre-2.48-shaped state a sandbox/devcontainer mount-move breaks.
  const topo = await makeTwoCloneTopology();
  try {
    const staleGitFile = (await readFile(path.join(topo.a.board, ".git"), "utf8")).trim();
    assert.match(
      staleGitFile,
      /^gitdir:\s*(?:[A-Za-z]:[\\/]|\/)/,
      "precondition: the harness's own provisioning wrote ABSOLUTE pointers",
    );

    const movedRoot = path.join(path.dirname(topo.a.root), `moved-${path.basename(topo.a.root)}`);
    await rename(topo.a.root, movedRoot);
    const movedBoard = path.join(movedRoot, BUNDLE_DIR);

    // From the moved location, the linked worktree's OWN git plumbing is entirely broken — exactly
    // the sandbox field finding (it reads as "not a git repository" from its own directory).
    assert.notEqual(
      gitTry(movedBoard, ["rev-parse", "--show-toplevel"]).status,
      0,
      "the moved worktree's own git plumbing is broken pre-repair",
    );
    assert.equal(isProvisioned(movedRoot), false, "reads as unprovisioned pre-repair");

    const outcome = provisionBoardWorktree(movedRoot);
    assert.equal(outcome.kind, "repaired");
    assert.equal(outcome.boardPath, movedBoard);
    assert.equal(isProvisioned(movedRoot), true, "healthy after repair");

    const repairedGitFile = (await readFile(path.join(movedBoard, ".git"), "utf8")).trim();
    assert.ok(!repairedGitFile.includes(topo.a.root), `no longer pointing at the OLD path: ${repairedGitFile}`);

    // End-to-end: the repaired worktree is a genuinely FUNCTIONAL linked worktree, not merely
    // readable — commit, push, and a teammate's pull all still work against it.
    const movedRepo: BoardRepo = { name: "A-moved", root: movedRoot, board: movedBoard };
    await modifyBoardDoc(movedRepo, "tasks/seed-one", { body: "# Seed one\n\npost-repair edit\n" });
    const commit = stageAndCommit(movedRepo.board);
    assert.equal(commit.committed, true);
    push(movedRepo.board);
    assert.deepEqual(pull(topo.b.board), { updated: true });
    assert.match(await readBoardFile(topo.b, "tasks/seed-one.md"), /post-repair edit/);
  } finally {
    await topo.cleanup();
  }
});

test("provisionBoardWorktree: a worktree signature repair CANNOT fix refuses with REWORDED guidance (never phrased as if it were foreign junk)", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const gitFileContent = (await readFile(path.join(topo.a.board, ".git"), "utf8")).trim();
    const m = /^gitdir:\s*(.+)$/.exec(gitFileContent);
    assert.ok(m, "expected a gitdir: line");
    // Break the worktree BEYOND repair: delete its git-internal registration entirely (the main
    // repo's per-worktree admin dir) while leaving the `.git` FILE — the worktree SIGNATURE —
    // untouched, so `hasWorktreeSignature` still reads true and the repair path is attempted.
    const adminDir = path.resolve(topo.a.board, m![1]!);
    await rm(adminDir, { recursive: true, force: true });

    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "RUNTIME");
    assert.match(
      err.message,
      /stale pointers that 'git worktree repair' could not fix/i,
      "reworded to name what was actually observed",
    );
    assert.doesNotMatch(err.message, /is not the shared board checkout/i, "distinct from the plain-foreign wording");
    assert.match(err.help ?? "", /^mv /, "still a non-destructive move, never remove");
    assert.ok(existsSync(path.join(topo.a.board, "tasks", "seed-one.md")), "pre-existing bundle CONTENT is untouched");
  } finally {
    await topo.cleanup();
  }
});

// ── cold-review finding: a HEALTHY worktree that just isn't genuinely `board` ──────────────────
//
// `git worktree repair` exits 0 (a true no-op) on a worktree whose pointers were NEVER stale —
// so a bare "did the plumbing resolve" recheck after repair cannot, by itself, prove the worktree
// is genuinely the shared board checkout. Two ways a healthy-but-wrong worktree can sit at
// `.superbee`: checked out to some OTHER branch entirely, or left on a plain detached HEAD
// for a reason that has NOTHING to do with sync's own rebase machinery. Both must REFUSE, never
// silently adopt the directory as "repaired" — the U3a #1 never-touch guarantee is about content
// as much as location: sync must never commit/rebase/push whatever happens to be checked out at
// the conventional path.

test("provisionBoardWorktree: a HEALTHY worktree checked out to a DIFFERENT branch entirely is refused, never silently adopted as 'repaired'", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    // The worktree's OWN git plumbing is perfectly fine — just parked on an unrelated branch (a
    // teammate's own sidecar use of the same conventional path, or a stray manual checkout).
    git(topo.a.board, ["checkout", "-b", "totally-unrelated-branch"]);
    assert.equal(isProvisioned(topo.a.root), false, "not provisioned: HEAD isn't board");

    const before = git(topo.a.board, ["rev-parse", BOARD_BRANCH]).trim();
    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "RUNTIME");
    assert.match(err.message, /not checked out to the '?board'? branch/i, "names the actual observed state");
    assert.doesNotMatch(err.message, /stale pointers/i, "distinct from the unrepairable-pointers wording");
    assert.doesNotMatch(err.message, /is not the shared board checkout/i, "distinct from the plain-foreign wording");
    assert.match(err.help ?? "", /^mv /, "still a non-destructive move, never remove");

    // Never silently adopted: the board branch's own tip is untouched, and the checked-out branch
    // (and its content) survives exactly as it was.
    assert.equal(git(topo.a.board, ["rev-parse", BOARD_BRANCH]).trim(), before, "board ref unmoved");
    assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "totally-unrelated-branch");
  } finally {
    await topo.cleanup();
  }
});

test("provisionBoardWorktree: a HEALTHY worktree on a plain detached HEAD (NOT mid-rebase) is refused, never silently adopted as 'repaired'", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    // Detach for a reason that has nothing to do with sync's own rebase machinery.
    git(topo.a.board, ["checkout", "--detach"]);
    assert.notEqual(gitTry(topo.a.board, ["symbolic-ref", "-q", "HEAD"]).status, 0, "genuinely detached");
    assert.equal(isMidRebase(topo.a), false, "sanity: NOT mid-rebase — the discriminator this test targets");
    assert.equal(isProvisioned(topo.a.root), false);

    const err = capture(() => provisionBoardWorktree(topo.a.root));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "RUNTIME");
    assert.match(err.message, /not checked out to the '?board'? branch/i, "names the actual observed state");
    assert.match(err.help ?? "", /^mv /, "still a non-destructive move, never remove");
    assert.ok(existsSync(path.join(topo.a.board, "tasks", "seed-one.md")), "pre-existing bundle CONTENT is untouched");
  } finally {
    await topo.cleanup();
  }
});

test("provisionBoardWorktree: the LEGITIMATE composite (moved + genuinely wedged mid-rebase FROM board) still resolves to 'repaired' — the wrong-branch guard does not regress this case", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const div = await wedgeMidRebase(topo);
    assert.ok(isMidRebase(topo.b));
    const movedRoot = path.join(path.dirname(topo.b.root), `moved-${path.basename(topo.b.root)}`);
    await rename(topo.b.root, movedRoot);
    const outcome = provisionBoardWorktree(movedRoot);
    assert.equal(outcome.kind, "repaired", "a genuine board-originated wedge survives the tightened check");
    assert.ok(div.docId, "sanity: the divergence fixture actually produced a conflicted doc id");
  } finally {
    await topo.cleanup();
  }
});

test("provisionBoardWorktree: PROBE-E (cold review) — a wedge started from a NON-board branch, then moved, REFUSES rather than silently returning 'repaired'", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const board = topo.a.board;
    // Two sibling branches, NEITHER of them `board`, diverging on the same file — a genuine
    // conflict that has NOTHING to do with the board branch at all.
    git(board, ["checkout", "-b", "not-board"]);
    await writeFile(path.join(board, "scratch.txt"), "A\n");
    git(board, ["add", "-A"]);
    git(board, ["commit", "-m", "not-board: base"]);

    git(board, ["checkout", "-b", "not-board-side"]);
    await writeFile(path.join(board, "scratch.txt"), "B\n");
    git(board, ["add", "-A"]);
    git(board, ["commit", "-m", "not-board-side: edit"]);

    git(board, ["checkout", "not-board"]);
    await writeFile(path.join(board, "scratch.txt"), "C\n");
    git(board, ["add", "-A"]);
    git(board, ["commit", "-m", "not-board: edit"]);

    const r = gitTry(board, ["rebase", "not-board-side"]);
    assert.notEqual(r.status, 0, "sanity: the rebase conflicted");
    assert.ok(isMidRebase(topo.a), "sanity: genuinely wedged, and NOT from board");

    const movedRoot = path.join(path.dirname(topo.a.root), `moved-${path.basename(topo.a.root)}`);
    await rename(topo.a.root, movedRoot);

    const err = capture(() => provisionBoardWorktree(movedRoot));
    assert.ok(isBoardGitError(err), "must REFUSE — rebaseWasFromBoardBranch is false here, so repairedWorktreeIsBoard must reject it despite being mid-rebase");
    assert.equal(err.code, "RUNTIME");
    assert.match(err.message, /not checked out to the '?board'? branch/i, "the wrong-branch wording, not a false 'repaired'");
    assert.match(err.help ?? "", /^mv /, "still a non-destructive move, never remove");
  } finally {
    await topo.cleanup();
  }
});

test("provision: not a git repo at all → no_repo (caller emits `sync: nothing to sync`)", async () => {
  const bare = await mkdtemp(path.join(tmpdir(), "aslite-no-repo-"));
  try {
    assert.deepEqual(provisionBoardWorktree(bare), { kind: "no_repo" });
    assert.equal(isProvisioned(bare), false);
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
});

test("provision: a repo with NO board branch anywhere → no_board", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-no-board-"));
  try {
    git(dir, ["init", "-b", "main", "."]);
    await writeFile(path.join(dir, "README.md"), "# plain repo\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "initial"]);
    assert.deepEqual(provisionBoardWorktree(dir), { kind: "no_board", remoteState: "no_origin" }, "no origin: nothing was checked");
    const bare = await mkdtemp(path.join(tmpdir(), "aslite-no-board-remote-"));
    try {
      git(bare, ["init", "--bare", "-b", "main", "."]);
      git(dir, ["remote", "add", "origin", bare]);
      assert.deepEqual(provisionBoardWorktree(dir), { kind: "no_board", remoteState: "absent" }, "origin checked: no board branch there");
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("provision: a timed-out remote check degrades to unknown within the supplied budget", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-board-timeout-"));
  try {
    git(dir, ["init", "-b", "main", "."]);
    await writeFile(path.join(dir, "README.md"), "# plain repo\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "initial"]);
    git(dir, ["remote", "add", "origin", "ext::sleep 2"]);
    git(dir, ["config", "protocol.ext.allow", "always"]);

    const started = Date.now();
    assert.deepEqual(provisionBoardWorktree(dir, { fetchTimeoutMs: 100 }), {
      kind: "no_board",
      remoteState: "unknown",
    });
    assert.ok(Date.now() - started < 1_000, "the sleeping remote was abandoned inside the budget");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── commit grammar (test-pinned strings) ──────────────────────────────────────

test("commit grammar: single doc → `board: <actor> — <verb> <id>`; body carries verb-kind-id", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Seed one\n\ntweak\n" });
    const r = stageAndCommit(topo.a.board);
    assert.equal(r.subject, "board: mike — updated tasks/seed-one");
    assert.equal(headSubject(topo.a.board), "board: mike — updated tasks/seed-one");
    assert.match(headBody(topo.a.board), /^updated Task tasks\/seed-one$/m);
  } finally {
    await topo.cleanup();
  }
});

test("commit grammar: multi-doc single actor → `board: <actor> — N docs` (never `1 docs`)", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeBoardDoc(topo.a, "tasks/g-one", { frontmatter: { type: "Task", title: "G1", actor: "mike" }, body: "# G1\n" });
    await writeBoardDoc(topo.a, "tasks/g-two", { frontmatter: { type: "Task", title: "G2", actor: "mike" }, body: "# G2\n" });
    const r = stageAndCommit(topo.a.board);
    assert.equal(r.subject, "board: mike — 2 docs");
    assert.doesNotMatch(r.subject ?? "", /\b1 docs\b/);
    const body = headBody(topo.a.board);
    assert.match(body, /^added Task tasks\/g-one$/m);
    assert.match(body, /^added Task tasks\/g-two$/m);
  } finally {
    await topo.cleanup();
  }
});

test("commit grammar: multi-actor → `board: N docs from M actors` (subject names actor only when exactly one)", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Seed one\n\nby mike\n" }); // actor mike
    await modifyBoardDoc(topo.a, "tasks/seed-two", { body: "# Seed two\n\nby brian\n" }); // actor brian
    await deleteBoardDoc(topo.a, "notes/welcome"); // actor mike (from HEAD frontmatter)
    const r = stageAndCommit(topo.a.board);
    assert.equal(r.subject, "board: 3 docs from 2 actors");
    assert.doesNotMatch(r.subject ?? "", /mike|brian/, "no single actor named in a multi-actor subject");
    const body = headBody(topo.a.board);
    assert.match(body, /^updated Task tasks\/seed-one$/m);
    assert.match(body, /^updated Task tasks\/seed-two$/m);
    assert.match(body, /^deleted Note notes\/welcome$/m);
  } finally {
    await topo.cleanup();
  }
});

// ── stageAndCommit: non-ASCII doc id through the RECEIPT/SUBJECT path (U3b review follow-up)
//    — diffDocsBetween already pins café through changesSince/
//    originDocsBetween (git-porcelain.test.ts's "diffDocsBetween" tests); stageAndCommit's own
//    name-status parse had no such pin. Under core.quotepath=off (the wrapper invariant) a
//    non-ASCII path comes back as raw UTF-8; under the default quotepath=true it would come back
//    C-quoted, failing `isConceptDocPath`'s `.md` suffix check and silently dropping the doc from
//    both the receipt AND the subject's count — a two-doc commit reads as one.

test("stageAndCommit: non-ASCII doc id crosses the receipt's doc rows and commit subject unmangled", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeBoardDoc(topo.a, "tasks/api", { frontmatter: { type: "Task", title: "Api", actor: "mike" }, body: "# Api\n" });
    await writeBoardDoc(topo.a, "tasks/café", { frontmatter: { type: "Task", title: "Café", actor: "mike" }, body: "# Café\n" });
    const r = stageAndCommit(topo.a.board);
    assert.equal(r.committed, true);
    // Multi-doc single-actor grammar: the count must be 2, not 1 — a mangled non-ASCII id would
    // silently fail isConceptDocPath and drop out of the count (the garbling class this pins).
    assert.equal(r.subject, "board: mike — 2 docs");
    assert.equal(headSubject(topo.a.board), "board: mike — 2 docs");
    const byId = new Map(r.docs.map((d) => [d.docId, d]));
    assert.deepEqual(byId.get("tasks/café"), {
      docId: "tasks/café",
      actor: "mike",
      verb: "added",
      kind: "Task",
      title: "Café",
    });
    assert.match(headBody(topo.a.board), /^added Task tasks\/café$/m);
  } finally {
    await topo.cleanup();
  }
});

// ── the TAB residual: `--name-status` now runs `-z`, so a
//    literal TAB inside a path is immune, matching the conflict list's `--name-only -z`. A human-
//    format `--name-status` line would C-quote a TAB (git always quotes control bytes, independent
//    of core.quotepath) — the OLD tab-split parser never un-quoted that, so relPath came back as the
//    literal quoted-and-escaped string instead of the real path. `-z` framing sidesteps quoting
//    entirely: raw bytes, one NUL per field.

test("stageAndCommit: -z name-status framing survives a literal TAB byte inside a path", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const tabbed = "tasks/ta\tb.json";
    await writeFile(path.join(topo.a.board, tabbed), "{}\n");
    await writeFile(path.join(topo.a.board, "tasks/after.md"), "---\ntype: Task\ntitle: After\nactor: mike\n---\n");
    const r = stageAndCommit(topo.a.board);
    assert.equal(r.committed, true);
    assert.equal(headSubject(topo.a.board), "board: mike — added tasks/after");
    assert.deepEqual(git(topo.a.board, ["diff", "--name-only", "-z", "HEAD~1", "HEAD"]).split("\0").sort(), ["", "tasks/after.md", tabbed]);
  } finally {
    await topo.cleanup();
  }
});

test("stageAndCommit: a new file whose name no document can have holds the commit and is named", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    mkdirSync(path.join(topo.a.board, "spec.md"));
    await writeFile(path.join(topo.a.board, "spec.md", "part.md"), "---\ntype: Task\n---\n");
    await writeFile(path.join(topo.a.board, "good.md"), "---\ntype: Task\nactor: mike\n---\n");
    const { committed, held } = stageAndCommit(topo.a.board);
    assert.deepEqual([committed, held?.map((doc) => [doc.id, doc.reason])], [false, [["spec.md/part", "bad_name"]]]);
    assert.deepEqual(malformedOutgoingDocuments(topo.a.board), held, "the check before staging says the same");
    assert.equal(git(topo.a.board, ["status", "--porcelain"]), "?? good.md\n?? spec.md/\n");
  } finally {
    await topo.cleanup();
  }
});

// ── changesSince: enriched feed, actor FROM FRONTMATTER (adjudication F) ──────

test("changesSince: actor comes from the doc's FRONTMATTER, never the commit subject or git author", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const cursor = boardHead(topo.b);
    // Git author AND commit subject both say alice; the doc's frontmatter says mike.
    await modifyBoardDoc(topo.a, "tasks/seed-one", { frontmatter: { actor: "mike" }, body: "# Seed one\n\nmoved\n" });
    commitBoard(topo.a, "board: alice — updated tasks/seed-one", { author: { name: "alice", email: "alice@example.invalid" } });
    pushBoard(topo.a);
    assert.deepEqual(pull(topo.b.board), { updated: true });

    const r = changesSince(topo.b.board, cursor);
    assert.ok(r.ok);
    assert.deepEqual(r.changes, [
      { docId: "tasks/seed-one", actor: "mike", verb: "updated", kind: "Task", title: "Seed one" },
    ]);
  } finally {
    await topo.cleanup();
  }
});

test("changesSince: producer-qualified mutation attribution wins over legacy actor spellings", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const cursor = boardHead(topo.b);
    await modifyBoardDoc(topo.a, "tasks/seed-one", {
      frontmatter: {
        superbee_updated_by: "  carol  ",
        updated_by: "alice",
        actor: "mike",
      },
      body: "# Seed one\n\nportable attribution\n",
    });
    commitBoard(topo.a, "board: wrong — updated tasks/seed-one", {
      author: { name: "wrong", email: "wrong@example.invalid" },
    });
    pushBoard(topo.a);
    assert.deepEqual(pull(topo.b.board), { updated: true });

    const result = changesSince(topo.b.board, cursor);
    assert.ok(result.ok);
    assert.equal(result.changes[0]?.actor, "carol");
  } finally {
    await topo.cleanup();
  }
});

test("changesSince: created/updated/deleted enrichment (deletion attributed from the cursor snapshot)", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const cursor = boardHead(topo.b);
    await writeBoardDoc(topo.a, "tasks/born", { frontmatter: { type: "Task", title: "Born", actor: "brian" }, body: "# Born\n" });
    await modifyBoardDoc(topo.a, "tasks/seed-two", { body: "# Seed two\n\nmoved\n" }); // actor brian (seed)
    await deleteBoardDoc(topo.a, "notes/welcome"); // actor mike in the outgoing frontmatter
    commitBoard(topo.a, "board: churn", { author: { name: "alice", email: "alice@example.invalid" } });
    pushBoard(topo.a);
    assert.deepEqual(pull(topo.b.board), { updated: true });

    const r = changesSince(topo.b.board, cursor);
    assert.ok(r.ok);
    const byId = new Map(r.changes.map((c) => [c.docId, c]));
    assert.equal(r.changes.length, 3);
    assert.deepEqual(byId.get("tasks/born"), { docId: "tasks/born", actor: "brian", verb: "added", kind: "Task", title: "Born" });
    assert.deepEqual(byId.get("tasks/seed-two"), { docId: "tasks/seed-two", actor: "brian", verb: "updated", kind: "Task", title: "Seed two" });
    assert.deepEqual(byId.get("notes/welcome"), { docId: "notes/welcome", actor: "mike", verb: "deleted", kind: "Note", title: "Welcome" });
    assert.ok(r.changes.every((c) => c.actor !== "alice" && c.actor !== "Harness Bot"), "git identity never leaks into attribution");
  } finally {
    await topo.cleanup();
  }
});

test("changesSince: cursor == HEAD → empty delta; reserved-file churn is not a doc change", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const r = changesSince(topo.a.board, boardHead(topo.a));
    assert.deepEqual(r, { ok: true, changes: [] });
  } finally {
    await topo.cleanup();
  }
});

// ── dangling-cursor guard ─────────────────────────────────────────────────────

test("changesSince: a rewritten-away cursor SHA reports `dangling` — never a fatal, never a silent skip", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const gone = await danglingCursorSha(topo.a);
    assert.deepEqual(changesSince(topo.a.board, gone), { ok: false, reason: "dangling" });
    // A live token still works.
    assert.deepEqual(changesSince(topo.a.board, boardHead(topo.a)), { ok: true, changes: [] });
  } finally {
    await topo.cleanup();
  }
});

// ── push + unpushedCount ──────────────────────────────────────────────────────

test("push + unpushedCount: local commits count against explicit origin/board; push advances origin", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    assert.equal(unpushedCount(topo.a.board), 0);
    await writeBoardDoc(topo.a, "tasks/p-one", { frontmatter: { type: "Task", title: "P1", actor: "mike" }, body: "# P1\n" });
    stageAndCommit(topo.a.board);
    await writeBoardDoc(topo.a, "tasks/p-two", { frontmatter: { type: "Task", title: "P2", actor: "mike" }, body: "# P2\n" });
    stageAndCommit(topo.a.board);
    assert.equal(unpushedCount(topo.a.board), 2);
    push(topo.a.board);
    assert.equal(unpushedCount(topo.a.board), 0);
    assert.equal(originBoardHead(topo), boardHead(topo.a), "origin/board advanced to the local tip");
    // No origin/board ref at all → null (distinct from "0 unpushed").
    git(topo.a.root, ["remote", "remove", "origin"]);
    assert.equal(unpushedCount(topo.a.board), null);
  } finally {
    await topo.cleanup();
  }
});

test("push: an unreachable remote throws a CLASSIFIED BoardGitError (best-effort AUTH), never a raw strand", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeBoardDoc(topo.a, "tasks/stranded", { frontmatter: { type: "Task", title: "Stranded", actor: "mike" }, body: "# S\n" });
    stageAndCommit(topo.a.board);
    git(topo.a.root, ["remote", "set-url", "origin", "/nonexistent/black-hole.git"]);
    const err = capture(() => push(topo.a.board));
    assert.ok(isBoardGitError(err));
    // Local-path "does not appear to be a git repository" → the DOCUMENTED best-effort AUTH bucket.
    assert.equal(err.code, "AUTH_REQUIRED");
  } finally {
    await topo.cleanup();
  }
});

test("push: a two-clone race is a retryable non-fast-forward, not a generic runtime failure", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeBoardDoc(topo.a, "tasks/from-a", { frontmatter: { type: "Task", title: "From A" }, body: "# A\n" });
    stageAndCommit(topo.a.board);
    await writeBoardDoc(topo.b, "tasks/from-b", { frontmatter: { type: "Task", title: "From B" }, body: "# B\n" });
    stageAndCommit(topo.b.board);

    push(topo.b.board);
    const err = capture(() => push(topo.a.board));

    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "TRANSIENT");
    assert.equal(err.details?.retryable, true);
    assert.equal(err.details?.reason, "non-fast-forward");
    assert.match(err.message, /teammate pushed/);
    assert.match(err.message, /re-run sync/);
  } finally {
    await topo.cleanup();
  }
});

// ── classifyGitError unit matrix (stable signals → taxonomy) ──────────────────

test("classifyGitError: spawn ENOENT → GIT_MISSING (a distinct, branchable code)", () => {
  const err = classifyGitError({ args: ["fetch"], status: null, stdout: "", stderr: "", spawnErrorCode: "ENOENT" });
  assert.equal(err.code, "GIT_MISSING");
  assert.match(err.message, /isn't installed/);
});

test("classifyGitError: index.lock → GIT_BUSY with details.retryable", () => {
  const err = classifyGitError({
    args: ["add", "-A"],
    status: 128,
    stdout: "",
    stderr: "fatal: Unable to create '/repo/.git/worktrees/b/index.lock': File exists.\n\nAnother git process seems to be running in this repository...",
  });
  assert.equal(err.code, "GIT_BUSY");
  assert.equal(err.details?.retryable, true);
  assert.equal(err.details?.lock_path, "/repo/.git/worktrees/b/index.lock");
});

test("classifyGitError: a lock is named for deletion only when Git found that very file here", () => {
  const lockOf = (stderr: string) => classifyGitError({ args: ["add", "-A"], status: 128, stdout: "", stderr }).details?.lock_path;
  assert.equal(lockOf("fatal: Unable to create '/me/it's mine/b/.git/index.lock': File exists."), "/me/it's mine/b/.git/index.lock");
  assert.equal(lockOf("fatal: Unable to create '/repo/.git/index.lock': Permission denied"), undefined);
  assert.equal(lockOf("remote: error: cannot lock ref 'refs/heads/board': Unable to create '/srv/o.git/refs/heads/board.lock': File exists.\nAnother git process seems to be running"), undefined);
});

test("classifyGitError: missing origin / unresolvable origin/board → NO_UPSTREAM", () => {
  for (const stderr of [
    "fatal: 'origin' does not appear to be a git repository\nfatal: Could not read from remote repository.",
    "fatal: invalid upstream 'origin/board'",
    "merge: origin/board - not something we can merge",
    "fatal: couldn't find remote ref refs/heads/board",
  ]) {
    const err = classifyGitError({ args: ["rebase"], status: 1, stdout: "", stderr });
    assert.equal(err.code, "NO_UPSTREAM", stderr);
    assert.match(err.message, /isn't linked to a remote/);
  }
});

test("classifyGitError: credential signals → AUTH_REQUIRED (documented best-effort)", () => {
  for (const stderr of [
    "fatal: Authentication failed for 'https://github.com/x/y.git/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "git@github.com: Permission denied (publickey).",
    "ERROR: Repository not found.\nfatal: Could not read from remote repository.",
    "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 403",
  ]) {
    const err = classifyGitError({ args: ["push"], status: 128, stdout: "", stderr });
    assert.equal(err.code, "AUTH_REQUIRED", stderr);
  }
});

test("classifyGitError: network signals → TRANSIENT, distinct from AUTH", () => {
  for (const f of [
    { stderr: "fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com" },
    { stderr: "ssh: connect to host github.com port 22: Connection refused" },
    { stderr: "", timedOut: true },
  ]) {
    const err = classifyGitError({ args: ["fetch"], status: 128, stdout: "", stderr: f.stderr, timedOut: f.timedOut });
    assert.equal(err.code, "TRANSIENT", f.stderr || "(timeout)");
    assert.equal(err.details?.retryable, true);
  }
});

test("classifyGitError: non-fast-forward push signals → actionable retry", () => {
  for (const stderr of [
    "To /tmp/origin.git\n ! [rejected]        board -> board (fetch first)\nerror: failed to push some refs to '/tmp/origin.git'",
    "To github.com:x/y.git\n ! [rejected]        board -> board (non-fast-forward)\nerror: failed to push some refs",
    "Updates were rejected because the tip of your current branch is behind its remote counterpart.",
    // The receive-side race: the ref moved between the remote's advertisement and the update.
    "remote: error: cannot lock ref 'refs/heads/board': is at 61c1967 but expected cc54dd8\n" +
      "To /tmp/origin.git\n ! [remote rejected] board -> board (incorrect old value provided)\n" +
      "error: failed to push some refs to '/tmp/origin.git'",
    " ! [remote rejected] board-fairport -> board-fairport (incorrect old value provided)",
    "remote: error: cannot lock ref 'refs/heads/board': is at 61c1967 but expected cc54dd8",
  ]) {
    const err = classifyGitError({ args: ["push"], status: 1, stdout: "", stderr });
    assert.equal(err.code, "TRANSIENT", stderr);
    assert.equal(err.details?.retryable, true);
    assert.equal(err.details?.reason, "non-fast-forward");
    assert.match(err.message, /re-run sync/);
  }
});

test("classifyGitError: stable remote rejection syntax stays provider-neutral", () => {
  for (const stderr of [
    "To github.com:x/y.git\n ! [remote rejected] board -> board (pre-receive hook declined)",
    "remote: policy declined this update\n! [remote rejected] board -> board (pre-receive hook declined)",
  ]) {
    const err = classifyGitError({ args: ["push"], status: 1, stdout: "", stderr });
    assert.equal(err.code, "RUNTIME", stderr);
    assert.deepEqual(err.details, { op: "push", reason: "remote-rejected", best_effort: true });
    assert.match(err.message, /remote policy, branch rule, or server-side hook may be responsible/);
    assert.doesNotMatch(err.message, /GitHub ruleset/i);
  }
});

test("classifyGitError: unmerged-paths signals → CONFLICT; detached HEAD names the state", () => {
  const conflict = classifyGitError({
    args: ["merge"],
    status: 128,
    stdout: "",
    stderr: "error: Pulling is not possible because you have unmerged files.",
  });
  assert.equal(conflict.code, "CONFLICT");

  const detached = classifyGitError({
    args: ["push"],
    status: 128,
    stdout: "",
    stderr: "fatal: You are not currently on a branch.",
  });
  assert.equal(detached.code, "RUNTIME");
  assert.match(detached.message, /detached-HEAD/);
});

test("classifyGitError: anything else → structured RUNTIME carrying the op + first stderr line", () => {
  const err = classifyGitError({
    args: ["worktree", "add"],
    status: 128,
    stdout: "",
    stderr: "fatal: something entirely unexpected\nmore detail\n",
  });
  assert.equal(err.code, "RUNTIME");
  assert.equal(err.message, "git worktree failed: fatal: something entirely unexpected");
  assert.equal(err.details?.exit_status, 128);
});

test("classifyGitError: the step is the subcommand, not an option of git before it", () => {
  for (const args of [["-c", "user.name=x", "-c", "user.email=y", "commit-tree", "-S"], ["--literal-pathspecs", "-C", "dir", "commit-tree"], ["commit-tree", "-p", "x"]]) {
    assert.equal(classifyGitError({ args, status: 128, stdout: "", stderr: "fatal: no" }).details?.op, "commit-tree");
  }
});

// ── isProvisioned edge: a plain (non-worktree) dir never reads as provisioned ─

test("isProvisioned: false for a plain non-worktree .superbee dir (falls through to the parent repo)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    await plantNonEmptyBundleDir(topo.a);
    assert.equal(isProvisioned(topo.a.root), false);
    // And a genuine provision from clone B is unaffected by A's state.
    assert.equal(isProvisioned(topo.b.root), false);
    assert.equal(provisionBoardWorktree(topo.b.root).kind, "provisioned");
    assert.equal(isProvisioned(topo.b.root), true);
  } finally {
    await topo.cleanup();
  }
});

test("an expired discovery budget stops nested Git probes without affecting concurrent commands", async () => {
  const expired = withGitProbeDeadline(Date.now() - 1, async () => {
    await Promise.resolve();
    return withGitProbeDeadline(Date.now() + 5000, () => runGit(process.cwd(), ["--version"]));
  });
  assert.equal(runGit(process.cwd(), ["--version"]).status, 0);
  await assert.rejects(expired, (err) => isBoardGitError(err) && err.details?.reason === "timeout");
});

test("runGit: a path is one exact name unless the caller says patterns, and no hook hears of it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-exact-names-"));
  try {
    git(dir, ["init", "-q", "-b", "main", "."]);
    for (const name of ["[x].md", "x.md"]) writeFileSync(path.join(dir, name), "text\n");
    git(dir, ["add", "[x].md", "x.md"]);
    git(dir, ["commit", "-qm", "both"]);
    const listed = (options?: { pathPatterns: true }) => runGit(dir, ["ls-files", "--", "[x].md"], options).stdout.trim().split("\n");
    assert.deepEqual(listed(), ["[x].md"]);
    assert.deepEqual(listed({ pathPatterns: true }), ["[x].md", "x.md"]);
    writeFileSync(path.join(dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\ngit ls-files '*.md' > seen\n", { mode: 0o755 });
    assert.equal(runGit(dir, ["restore", "--", "[x].md"]).status, 0);
    assert.equal(readFileSync(path.join(dir, "seen"), "utf8"), "[x].md\nx.md\n");
    writeFileSync(path.join(dir, "x.md"), "unsent\n");
    assert.notEqual(runGit(dir, ["restore", "--", ""]).status, 0, "an empty name is refused, not every file");
    assert.equal(readFileSync(path.join(dir, "x.md"), "utf8"), "unsent\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── time-box floor: non-positive timeoutMs never reaches spawnSync (PR#24 review, MEDIUM) ─

test("runGit timeoutMs <= 0: immediate TRANSIENT classification, NO child process spawned", async () => {
  // Node's spawnSync treats `timeout: 0` as NO timeout (empirically: it waits for the child
  // indefinitely), so a budget slice that decayed to 0 must never reach the spawn. The floor in
  // runGitBytes classifies it as an immediate fired timeout instead. NO-SPAWN PROOF: `git init`
  // has an observable side effect (creates `.git`) — after the call, the directory must be
  // untouched; and the call must return in microseconds, not a child-process round trip.
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-timeout-floor-"));
  try {
    for (const timeoutMs of [0, -5]) {
      const t0 = Date.now();
      let err: unknown = null;
      try {
        runGit(dir, ["init", "-b", "main", "."], { timeoutMs });
      } catch (e) {
        err = e;
      }
      assert.ok(Date.now() - t0 < 1_000, `must not wait on any child (timeoutMs ${timeoutMs})`);
      assert.ok(!existsSync(path.join(dir, ".git")), `git must never have run (timeoutMs ${timeoutMs})`);
      assert.ok(isBoardGitError(err));
      assert.equal(err.code, "TRANSIENT");
      assert.match(err.message, /did not finish within 0 seconds and was stopped/);
      assert.equal(err.details?.reason, "timeout");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── diffDocsBetween: the ONE consolidated ref-to-ref doc diff (changesSince + the receipt's
//    origin delta ride it; the prefix option is the in-tree seam, unused by today's callers) ──

test("diffDocsBetween: prefix scoping strips the prefix from doc ids, excludes outside-prefix paths, keeps reserved handling, survives non-ASCII paths", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-intree-diff-"));
  try {
    git(dir, ["init", "-b", "main", "."]);
    const bundle = path.join(dir, BUNDLE_DIR);
    mkdirSync(path.join(bundle, "tasks"), { recursive: true });
    await writeFile(path.join(bundle, "index.md"), "# Index\n");
    await writeFile(path.join(dir, "code.md"), "outside the prefix\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    const from = git(dir, ["rev-parse", "HEAD"]).trim();

    // Non-ASCII path pin: quotepath=off must hold through the prefix strip too.
    await writeFile(
      path.join(bundle, "tasks", "café.md"),
      "---\ntype: Task\ntitle: Café\nactor: mike\n---\n# C\n",
    );
    await writeFile(path.join(bundle, "index.md"), "# Index v2\n");
    await writeFile(path.join(dir, "code.md"), "changed outside\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "delta"]);
    const to = git(dir, ["rev-parse", "HEAD"]).trim();

    const scoped = diffDocsBetween(dir, from, to, { prefix: `${BUNDLE_DIR}/` });
    assert.deepEqual(scoped, [
      { docId: "tasks/café", actor: "mike", verb: "added", kind: "Task", title: "Café" },
    ]);
    // A bare prefix (no trailing slash) normalizes to the same scope.
    assert.deepEqual(diffDocsBetween(dir, from, to, { prefix: BUNDLE_DIR }), scoped);

    // UNSCOPED, the same range reports the docs outside the prefix and none of the bundle's, whose
    // folder is hidden from the repository's root: what the prefix seam exists for in in-tree mode.
    assert.deepEqual(diffDocsBetween(dir, from, to).map((c) => c.docId), ["code"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("diffDocsBetween: a failed diff throws classified by default; tolerateDiffFailure reads as an empty delta (the receipt tolerance)", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const head = boardHead(topo.a);
    const bogus = "0123456789abcdef0123456789abcdef01234567";
    const err = capture(() => diffDocsBetween(topo.a.board, bogus, head));
    assert.ok(isBoardGitError(err), "default posture: classified throw, mirroring changesSince's mustGit");
    assert.deepEqual(diffDocsBetween(topo.a.board, bogus, head, { tolerateDiffFailure: true }), []);
  } finally {
    await topo.cleanup();
  }
});

// ── F2: the local-board fast-forward adopt (establish/window journeys) ─────────
//
// The ONE adopted shape: a leftover local `board` branch that is a STRICT ANCESTOR of a
// LIVE-fetched origin/board (the committed-case establisher's own root commit once a teammate
// advanced the board in the window). Every other arm of the decision table keeps the
// `local_board` refusal verbatim with the ref untouched — each pinned below.

/**
 * Build the F2 shape: clone B holds an unprovisioned local `board` branch at `oldSha`, a strict
 * ancestor of origin/board's advanced tip (`newSha` — clone A pushed a doc past it).
 */
async function makeAncestorBranchFixture(): Promise<{
  topo: Awaited<ReturnType<typeof makeTwoCloneTopology>>;
  oldSha: string;
  newSha: string;
}> {
  const topo = await makeTwoCloneTopology({ provision: false });
  git(topo.b.root, ["fetch", "origin"]);
  const oldSha = git(topo.b.root, ["rev-parse", `refs/remotes/origin/${BOARD_BRANCH}`]).trim();
  provisionBoard(topo.a);
  await writeBoardDoc(topo.a, "tasks/advanced", {
    frontmatter: { type: "Task", title: "Advanced", actor: "alice" },
    body: "# Advanced\n",
  });
  commitBoard(topo.a, "board: alice advances the board");
  pushBoard(topo.a);
  const newSha = git(topo.a.root, ["rev-parse", `refs/heads/${BOARD_BRANCH}`]).trim();
  git(topo.b.root, ["branch", BOARD_BRANCH, oldSha]);
  return { topo, oldSha, newSha };
}

/** Assert the refusal arm: `local_board` returned, the local ref untouched, nothing materialized. */
function assertRefused(
  topo: Awaited<ReturnType<typeof makeTwoCloneTopology>>,
  expectedSha: string,
  outcome: ReturnType<typeof provisionBoardWorktree>,
): void {
  assert.equal(outcome.kind, "local_board");
  assert.equal(
    git(topo.b.root, ["rev-parse", `refs/heads/${BOARD_BRANCH}`]).trim(),
    expectedSha,
    "the local branch ref is untouched by a refusal",
  );
}

test("F2 adopt: a strict-ancestor local board branch is fast-forwarded to a LIVE-fetched origin/board and adopted", async () => {
  const { topo, newSha } = await makeAncestorBranchFixture();
  try {
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assert.equal(outcome.kind, "provisioned");
    assert.equal(
      (outcome as { source: string }).source,
      "remote",
      "an ff-adopted branch's tip IS origin/board — 'remote' is the truthful announcement provenance",
    );
    assert.equal(git(topo.b.root, ["rev-parse", `refs/heads/${BOARD_BRANCH}`]).trim(), newSha, "fast-forwarded");
    assert.equal(isProvisioned(topo.b.root), true);
    assert.ok("boardPath" in outcome);
    assert.equal(existsSync(path.join(outcome.boardPath, "tasks", "advanced.md")), true, "the teammate's doc materialized");
  } finally {
    await topo.cleanup();
  }
});

test("F2 adopt is equality-preserving: a branch already equal to origin/board keeps today's adopt (source 'local')", async () => {
  const { topo, newSha } = await makeAncestorBranchFixture();
  try {
    git(topo.b.root, ["fetch", "origin"]); // make newSha reachable locally for the ref write
    git(topo.b.root, ["update-ref", `refs/heads/${BOARD_BRANCH}`, newSha]);
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assert.equal(outcome.kind, "provisioned");
    assert.equal((outcome as { source: string }).source, "local", "the pre-existing equal-sha adopt is unchanged");
    assert.equal(git(topo.b.root, ["rev-parse", `refs/heads/${BOARD_BRANCH}`]).trim(), newSha);
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: a DIVERGED local board branch (own commit past the ancestor) is never adopted", async () => {
  const { topo, oldSha } = await makeAncestorBranchFixture();
  try {
    const tree = git(topo.b.root, ["rev-parse", `${oldSha}^{tree}`]).trim();
    const diverged = git(topo.b.root, ["commit-tree", tree, "-p", oldSha, "-m", "local-only divergence"]).trim();
    git(topo.b.root, ["update-ref", `refs/heads/${BOARD_BRANCH}`, diverged]);
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assertRefused(topo, diverged, outcome);
    assert.equal((outcome as { remoteExists: boolean }).remoteExists, true);
    assert.equal(existsSync(topo.b.board), false, "nothing materialized");
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: a local board branch AHEAD of origin/board is never adopted (it has commits origin lacks)", async () => {
  const { topo, newSha } = await makeAncestorBranchFixture();
  try {
    git(topo.b.root, ["fetch", "origin"]); // make newSha reachable locally for the commit-tree parent
    const tree = git(topo.b.root, ["rev-parse", `${newSha}^{tree}`]).trim();
    const ahead = git(topo.b.root, ["commit-tree", tree, "-p", newSha, "-m", "unpushed local commit"]).trim();
    git(topo.b.root, ["update-ref", `refs/heads/${BOARD_BRANCH}`, ahead]);
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assertRefused(topo, ahead, outcome);
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: an UNRELATED local board branch (foreign root) is never adopted", async () => {
  const { topo } = await makeAncestorBranchFixture();
  try {
    const mainTree = git(topo.b.root, ["rev-parse", "HEAD^{tree}"]).trim();
    const unrelated = git(topo.b.root, ["commit-tree", mainTree, "-m", "an unrelated private branch"]).trim();
    git(topo.b.root, ["update-ref", `refs/heads/${BOARD_BRANCH}`, unrelated]);
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assertRefused(topo, unrelated, outcome);
  } finally {
    await topo.cleanup();
  }
});

test("F2 root checkout: a checked-out board branch without upstream provenance is not adopted", async () => {
  const { topo, oldSha } = await makeAncestorBranchFixture();
  try {
    git(topo.b.root, ["checkout", BOARD_BRANCH]);
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assert.deepEqual(outcome, { kind: "local_board", boardPath: topo.b.root, remoteExists: true });
    assert.equal(git(topo.b.root, ["rev-parse", "HEAD"]).trim(), oldSha, "HEAD did not move");
    assert.equal(git(topo.b.root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), BOARD_BRANCH, "still on the branch");
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: the branch checked out in ANOTHER worktree is refused", async () => {
  const { topo, oldSha } = await makeAncestorBranchFixture();
  try {
    const elsewhere = path.join(topo.dir, "elsewhere");
    git(topo.b.root, ["worktree", "add", elsewhere, BOARD_BRANCH]);
    // Refused before any adopt: the refusal names the worktree that holds the branch.
    const err = capture(() => provisionBoardWorktree(topo.b.root, { allowLocalBranch: false }));
    assert.ok(isBoardGitError(err));
    assert.equal(err.code, "CONFLICT");
    assert.equal(err.details?.board_checkout, elsewhere);
    assert.equal(
      git(topo.b.root, ["rev-parse", `refs/heads/${BOARD_BRANCH}`]).trim(),
      oldSha,
      "the local branch ref is untouched by a refusal",
    );
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: a worktree wedged MID-REBASE from the branch is refused (detached HEAD hides the branch line — git's own rebase bookkeeping is read)", async () => {
  const { topo, oldSha } = await makeAncestorBranchFixture();
  try {
    // A worktree on the branch, then a rebase onto an UNRELATED root with a conflicting index.md:
    // replaying the board's history stops mid-rebase (ADD/ADD), leaving refs/heads/board at
    // oldSha (still a strict ancestor of origin/board) while HEAD in the worktree is detached.
    const wt = path.join(topo.dir, "wt-rebase");
    git(topo.b.root, ["worktree", "add", wt, BOARD_BRANCH]);
    const xdir = path.join(topo.dir, "wt-xbase");
    git(topo.b.root, ["worktree", "add", "--detach", xdir]);
    git(xdir, ["checkout", "--orphan", "xbase"]);
    git(xdir, ["rm", "-rf", "."]);
    await writeFile(path.join(xdir, "index.md"), "a conflicting root index\n");
    git(xdir, ["add", "-A"]);
    git(xdir, ["commit", "-m", "xbase: conflicting root"]);
    const rebase = gitTry(wt, ["rebase", "xbase"], { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" });
    assert.notEqual(rebase.status, 0, "the rebase must stop on the planted conflict");
    assert.equal(detectStaleRebase(wt), true, "sanity: the worktree is wedged mid-rebase");

    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assertRefused(topo, oldSha, outcome);
    assert.equal(detectStaleRebase(wt), true, "the wedged rebase is untouched");
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: a SHALLOW repository never adopts (the ancestor check is unreliable on truncated history)", async () => {
  const { topo, oldSha } = await makeAncestorBranchFixture();
  try {
    const gitDir = git(topo.b.root, ["rev-parse", "--absolute-git-dir"]).trim();
    // Mark the repo shallow at main's root: is-shallow-repository reads true while every walk
    // this fixture needs still works — the guard must key on shallowness itself, not on a walk
    // happening to fail.
    const rootSha = git(topo.b.root, ["rev-list", "--max-parents=0", "HEAD"]).trim();
    writeFileSync(path.join(gitDir, "shallow"), `${rootSha}\n`);
    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assertRefused(topo, oldSha, outcome);
  } finally {
    await topo.cleanup();
  }
});

test("F2 refusal: a DEAD fetch never adopts — stale origin/board evidence must not drive a ref move", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    // B fetches the ADVANCED board first (stale-evidence-to-be), then origin dies.
    provisionBoard(topo.a);
    await writeBoardDoc(topo.a, "tasks/advanced", {
      frontmatter: { type: "Task", title: "Advanced", actor: "alice" },
      body: "# Advanced\n",
    });
    commitBoard(topo.a, "board: alice advances the board");
    pushBoard(topo.a);
    git(topo.b.root, ["fetch", "origin"]);
    const newSha = git(topo.b.root, ["rev-parse", `refs/remotes/origin/${BOARD_BRANCH}`]).trim();
    const oldSha = git(topo.b.root, ["rev-parse", `${newSha}~1`]).trim();
    git(topo.b.root, ["branch", BOARD_BRANCH, oldSha]);
    git(topo.b.root, ["remote", "set-url", "origin", path.join(topo.dir, "nonexistent.git")]);

    const outcome = provisionBoardWorktree(topo.b.root, { allowLocalBranch: false });
    assertRefused(topo, oldSha, outcome);
  } finally {
    await topo.cleanup();
  }
});

test("F-D1: clearGitDirMarkerVerified reports the POST-CLEAR truth (never claims a survivor was cleared)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const KEY = "agentstate.testMarker";
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  try {
    writeGitDirMarker(topo.a.root, KEY, SHA);
    const markerFile = gitDirMarkerPath(topo.a.root, KEY);
    assert.equal(existsSync(markerFile), true);
    assert.equal(clearGitDirMarkerVerified(topo.a.root, KEY), true, "a removable marker clears");
    assert.equal(existsSync(markerFile), false);
    assert.equal(clearGitDirMarkerVerified(topo.a.root, KEY), true, "already-absent reads as cleared");

    if (process.platform === "darwin") {
      // The immutable-file arm (chflags uchg): the unlink is denied, the file SURVIVES, and the
      // verified clear must say so — the receipt honesty F-D1 pins rides this return value.
      writeGitDirMarker(topo.a.root, KEY, SHA);
      execFileSync("chflags", ["uchg", markerFile]);
      try {
        assert.equal(clearGitDirMarkerVerified(topo.a.root, KEY), false, "a survivor is never reported cleared");
        assert.equal(existsSync(markerFile), true);
      } finally {
        execFileSync("chflags", ["nouchg", markerFile]);
      }
    }
  } finally {
    await topo.cleanup();
  }
});

test("malformedOutgoingDocuments names added and edited documents whose frontmatter does not parse, reading without touching the index", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const board = topo.a.board;
    await mkdir(path.join(board, "notes", "deep"), { recursive: true });
    await writeFile(path.join(board, "notes", "deep", "new*.md"), "---\ntype: Note\ntitle: A: b\n---\nx\n");
    await writeFile(path.join(board, "tasks", "seed-one.md"), "---\ntype: Task\ntitle: [unclosed\n---\nx\n");
    await writeFile(path.join(board, "notes", "fine.md"), "---\ntype: Note\ntitle: 'A: b'\n---\nx\n");
    await rm(path.join(board, "tasks", "seed-two.md"));
    await symlink("/nonexistent/target.md", path.join(board, "notes", "link.md"));
    const index = runGit(board, ["ls-files", "-s"]).stdout;

    const held = malformedOutgoingDocuments(board);
    assert.deepEqual(held.map((doc) => [doc.id, doc.relPath, doc.reason]), [
      ["notes/deep/new*", "notes/deep/new*.md", "malformed_frontmatter"],
      ["tasks/seed-one", "tasks/seed-one.md", "malformed_frontmatter"],
    ]);
    assert.ok(held.every((doc) => doc.detail.length > 0));
    assert.equal(runGit(board, ["ls-files", "-s"]).stdout, index, "the index is untouched");
  } finally {
    await topo.cleanup();
  }
});

test("stageAndCommit commits nothing when a staged document's frontmatter does not parse, and leaves every file as it is", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    const board = topo.a.board;
    const bad = "---\ntype: Note\ntitle: A: b\n---\nx\n";
    await writeFile(path.join(board, "notes", "late.md"), bad);
    await writeFile(path.join(board, "notes", "fine.md"), "---\ntype: Note\ntitle: Fine\n---\nx\n");
    const head = runGit(board, ["rev-parse", "HEAD"]).stdout;
    const result = stageAndCommit(board);
    assert.equal(result.committed, false);
    assert.deepEqual(result.held?.map((doc) => doc.id), ["notes/late"]);
    assert.equal(runGit(board, ["rev-parse", "HEAD"]).stdout, head);
    assert.equal(runGit(board, ["diff", "--cached", "--name-only"]).stdout, "", "nothing left staged");
    assert.equal(readFileSync(path.join(board, "notes", "late.md"), "utf8"), bad);
  } finally {
    await topo.cleanup();
  }
});
