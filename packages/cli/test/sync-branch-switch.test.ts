// Another process switches the board checkout to someone's own branch while `superbee sync` runs. Sync
// serves one branch: it stops with `board-branch-moved`, sends nothing of the other branch, and takes
// nothing back from it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sync } from "../src/commands/sync.js";
import { CliError } from "../src/errors.js";
import { withIsolatedUserEnv } from "./support/user-env.js";
import {
  BOARD_BRANCH,
  PRIVATE_BRANCH,
  commitBoard,
  isMidRebase,
  git,
  gitTry,
  makeTwoCloneTopology,
  plantPrivateBranch,
  publishNamedBoard,
  readBoardFile,
  wedgeMidRebase,
  withBranchSwitch,
  worktreeGitPath,
  writeBoardDoc,
  type BoardRepo,
  type TwoCloneTopology,
} from "../../board-git/test/git-harness.js";

const posix = { skip: process.platform === "win32" };
const NAMED = "board-fairport";
type Shape = "worktree" | "standalone" | "named";

interface Scene {
  topo: TwoCloneTopology;
  home: string;
  /** The clone that syncs, and a teammate's clone of the same board. */
  mine: BoardRepo;
  theirs: BoardRepo;
  branch: string;
}

const doc = (title: string, body: string): string => `---\ntype: Note\ntitle: ${title}\n---\n${body}\n`;

/** A board with one earlier commit still to push, one new document, and a teammate's push to pull. */
async function withScene(shape: Shape, body: (scene: Scene) => Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-switch-home-"));
  try {
    const branch = shape === "named" ? NAMED : BOARD_BRANCH;
    if (shape === "named") publishNamedBoard(topo, NAMED);
    const clone = (name: string): BoardRepo => {
      const root = path.join(topo.dir, name);
      git(topo.dir, ["clone", "-q", "--no-local", "--branch", branch, topo.origin, root]);
      return { name, root, board: root };
    };
    const [mine, theirs] = shape === "worktree" ? [topo.a, topo.b] : [clone("mine"), clone("theirs")];
    const note = (repo: BoardRepo, id: string) => writeBoardDoc(repo, id, { frontmatter: { type: "Note", title: id }, body: `# ${id}\n` });
    await note(theirs, "notes/theirs");
    commitBoard(theirs, "teammate");
    git(theirs.board, ["push", "-q", "origin", branch]);
    await note(mine, "notes/earlier");
    commitBoard(mine, "earlier");
    await note(mine, "notes/mine");
    await body({ topo, home, mine, theirs, branch });
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
}

async function runSync(scene: Scene, ...flags: string[]): Promise<{ out: string; err?: CliError }> {
  const chunks: string[] = [];
  try {
    await withIsolatedUserEnv(scene.home, () => sync(["--dir", scene.mine.board, ...flags], { stdout: (s) => chunks.push(s), hookInstalled: () => true }));
    return { out: chunks.join("") };
  } catch (err) {
    if (err instanceof CliError) return { out: chunks.join(""), err };
    throw err;
  }
}

const has = (repo: string, ref: string, file: string): boolean => gitTry(repo, ["cat-file", "-e", `${ref}:${file}`]).status === 0;
const originRefs = (scene: Scene): string => git(scene.topo.origin, ["for-each-ref"]);
const originFiles = (scene: Scene): string => git(scene.topo.origin, ["log", "--branches", "--name-only", "--format="]);

function assertStopped(scene: Scene, err: CliError | undefined, committed: boolean): void {
  assert.equal(err?.code, "CONFLICT", err?.message);
  assert.equal(err?.exitCode, 5);
  assert.equal(err?.details?.state, "board-branch-moved");
  assert.equal(err?.details?.branch, scene.branch);
  assert.equal(
    err?.message,
    `${committed ? "Committed to the board locally. Your work is saved. " : ""}the board checkout left '${scene.branch}' during sync; nothing more was pushed`,
  );
  assert.match(err?.help ?? "", new RegExp(`^check out '${scene.branch}' in ${scene.mine.board}, then .*superbee sync$`));
}

/**
 * Every document is somewhere safe, and the other branch holds exactly its commit; after a `rebase`
 * that Git ran on it, its work on top of the teammate's.
 */
function assertKept(scene: Scene, privateTip: string, step?: string): void {
  const { board } = scene.mine;
  if (step === "rebase") assert.ok(has(board, PRIVATE_BRANCH, "private-note.md"), "the other branch keeps its work");
  else assert.equal(git(board, ["rev-parse", `refs/heads/${PRIVATE_BRANCH}`]).trim(), privateTip, "the other branch did not move");
  // Once the board holds the commit, its staged copy is what lets a checkout go back to the board.
  if (step !== "record") assert.equal(git(board, ["diff", "--cached", "--name-only"]), "", "nothing is left staged");
  assert.ok(existsSync(path.join(board, "private-draft.md")), "the untracked draft is still there");
  assert.ok(has(board, `refs/heads/${scene.branch}`, "notes/earlier.md"), "the board keeps its earlier commit");
  assert.ok(has(board, `refs/heads/${scene.branch}`, "notes/mine.md") || existsSync(path.join(board, "notes/mine.md")), "the new document is kept");
  assert.equal(git(board, ["log", "--name-only", "--format=", `refs/heads/${scene.branch}`]).includes("private-"), false, "the board has none of the other branch");
}

/** Following the error's help shares the board's own work and nothing else. */
async function assertRecovers(scene: Scene): Promise<void> {
  await rm(path.join(scene.mine.board, "private-draft.md"));
  git(scene.mine.board, ["checkout", "-q", scene.branch]);
  const again = await runSync(scene);
  assert.equal(again.err, undefined, again.err?.message);
  for (const file of ["notes/earlier.md", "notes/mine.md", "notes/theirs.md"]) assert.ok(has(scene.topo.origin, scene.branch, file), file);
  assert.equal(originFiles(scene).includes("private-"), false);
}

const STOPS = [
  { step: "add", at: { when: "before", call: " add -A " }, committed: false },
  { step: "commit", at: { when: "before", call: " write-tree " }, committed: false },
  { step: "record", at: { when: "before", call: " update-ref " }, committed: true },
  { step: "fetch", at: { when: "after", call: " fetch --prune origin " }, committed: true },
  { step: "rebase", at: { when: "before", call: " rebase -X " }, committed: true },
  { step: "gate", at: { when: "before", call: " superbee.syncGate " }, committed: true },
] as const;

for (const shape of ["worktree", "standalone", "named"] as const) {
  for (const { step, at, committed } of STOPS) {
    test(`sync: a branch switch at the ${step} step stops a ${shape} board and publishes nothing`, posix, async () => {
      await withScene(shape, async (scene) => {
        const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n" });
        git(scene.mine.root, ["config", "superbee.syncGate", "true"]);
        const before = originRefs(scene);
        const { err } = await withBranchSwitch(scene.mine.board, at, () => runSync(scene));
        assertStopped(scene, err, committed);
        assert.equal(originRefs(scene), before, "nothing was pushed");
        assertKept(scene, privateTip, step);
        await assertRecovers(scene);
      });
    });
  }

  test(`sync: a branch switch as the push starts sends exactly the ${shape} board's own commits`, posix, async () => {
    await withScene(shape, async (scene) => {
      const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n" });
      const defaultBoard = git(scene.topo.origin, ["rev-parse", BOARD_BRANCH]).trim();
      const { err } = await withBranchSwitch(scene.mine.board, { when: "before", call: " push origin " }, () => runSync(scene));
      assert.equal(err, undefined, err?.message);
      const pushed = git(scene.topo.origin, ["rev-parse", scene.branch]).trim();
      assert.equal(pushed, git(scene.mine.board, ["rev-parse", `refs/heads/${scene.branch}`]).trim());
      assert.ok(has(scene.topo.origin, scene.branch, "notes/mine.md"));
      assert.equal(originFiles(scene).includes("private-"), false);
      if (shape === "named") assert.equal(git(scene.topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), defaultBoard);
      assertKept(scene, privateTip);
    });
  });
}

test("sync: a switch seen before the commit or the rebase means neither touches the other branch", posix, async () => {
  for (const { call, committed } of [{ call: " diff --cached --name-status ", committed: false }, { call: " rev-list --left-right ", committed: true }]) {
    await withScene("worktree", async (scene) => {
      const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n" });
      const history = () => git(scene.mine.board, ["log", "-g", "--format=%H %gs", PRIVATE_BRANCH]);
      const before = history();
      const { err } = await withBranchSwitch(scene.mine.board, { when: "after", call }, () => runSync(scene));
      assertStopped(scene, err, committed);
      assertKept(scene, privateTip);
      assert.equal(history(), before);
    });
  }
});

test("sync: a rebase a killed sync left is dropped without touching a branch checked out since", posix, async () => {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-switch-home-"));
  try {
    const { board } = topo.b;
    const boardTip = (await wedgeMidRebase(topo)).bHead;
    git(board, ["checkout", "-q", "-f", "--no-track", "-b", PRIVATE_BRANCH]);
    writeFileSync(path.join(board, "tasks", "seed-two.md"), doc("two", "not committed yet"));
    const { err } = await runSync({ topo, home, mine: topo.b, theirs: topo.a, branch: BOARD_BRANCH });
    assert.match(err?.message ?? "", /not checked out to the 'board' branch/);
    assert.equal(isMidRebase(topo.b), false);
    assert.equal(git(board, ["symbolic-ref", "--short", "HEAD"]).trim(), PRIVATE_BRANCH);
    assert.match(await readBoardFile(topo.b, "tasks/seed-two.md"), /not committed yet/);
    assert.equal(git(board, ["rev-parse", BOARD_BRANCH]).trim(), boardTip);
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
});

test("sync: what someone staged on the other branch stays staged", posix, async () => {
  await withScene("worktree", async (scene) => {
    const { board } = scene.mine;
    plantPrivateBranch(board, { "private-note.md": "secret\n" });
    const { err } = await withBranchSwitch(board, { when: "after", call: " fetch --prune origin ", then: "add private-draft.md" }, () => runSync(scene));
    assertStopped(scene, err, true);
    assert.equal(git(board, ["diff", "--cached", "--name-only"]).trim(), "private-draft.md");
  });
});

test("sync: a named clone switched as soon as sync has proved its board still names that board", posix, async () => {
  await withScene("named", async (scene) => {
    const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n" });
    const before = originRefs(scene);
    // The second history check is the last thing that proves a standalone clone.
    const { err } = await withBranchSwitch(scene.mine.board, { when: "after", call: ` merge-base refs/heads/${NAMED} `, nth: 2 }, () => runSync(scene));
    assertStopped(scene, err, false);
    assert.equal(originRefs(scene), before, "nothing was pushed");
    assertKept(scene, privateTip);
  });
});

test("sync: a switch while the gate runs holds the push", posix, async () => {
  await withScene("worktree", async (scene) => {
    const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n" });
    git(scene.mine.root, ["config", "superbee.syncGate", `git checkout -q ${PRIVATE_BRANCH} && echo draft > private-draft.md`]);
    const before = originRefs(scene);
    const { err } = await runSync(scene);
    assert.equal(err?.code, "GATE_FAILED");
    assert.equal(err?.exitCode, 5);
    assert.equal(originRefs(scene), before, "nothing was pushed");
    assertKept(scene, privateTip);
  });
});

test("sync: a switch before the retry of a lost push race stops it", posix, async () => {
  await withScene("worktree", async (scene) => {
    const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n" });
    // The hook makes the teammate win the race; the switch lands while sync pauses before its retry.
    const hook = path.join(scene.mine.root, ".git", "hooks", "pre-push");
    const teammate = `cd '${scene.theirs.board}' && echo x > notes/race.txt && git add -A && git commit -qm race && git push -q origin ${scene.branch}`;
    writeFileSync(hook, `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n${teammate}\nexit 0\n`);
    await chmod(hook, 0o755);
    const { err } = await withBranchSwitch(scene.mine.board, { when: "after", call: " push origin " }, () => runSync(scene));
    assertStopped(scene, err, true);
    assert.equal(originFiles(scene).includes("private-"), false);
    assertKept(scene, privateTip);
  });
});

test("sync: a switch while Git replays the board's commits never puts the other branch on the board", posix, async () => {
  await withScene("worktree", async (scene) => {
    const { board } = scene.mine;
    const privateTip = plantPrivateBranch(board, { "private-note.md": "secret\n" });
    // Git gives the board whatever HEAD holds when a rebase ends; the hook runs after the last replay.
    const last = "notes/mine.md";
    const hook = path.join(scene.mine.root, ".git", "hooks", "post-commit");
    writeFileSync(hook, `#!/bin/sh
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_REFLOG_ACTION
[ -d '${worktreeGitPath(scene.mine, "rebase-merge")}' ] && git cat-file -e HEAD:${last} 2>/dev/null || exit 0
git checkout -q ${PRIVATE_BRANCH}; echo draft > private-draft.md
`);
    await chmod(hook, 0o755);
    const before = originRefs(scene);
    const ambient = process.env.GIT_REFLOG_ACTION;
    process.env.GIT_REFLOG_ACTION = "someone's script";
    try {
      const { err } = await runSync(scene);
      assertStopped(scene, err, true);
    } finally {
      if (ambient === undefined) delete process.env.GIT_REFLOG_ACTION;
      else process.env.GIT_REFLOG_ACTION = ambient;
    }
    assert.ok(existsSync(path.join(board, "private-draft.md")), "the hook switched the branch");
    assert.equal(originRefs(scene), before, "nothing was pushed");
    assertKept(scene, privateTip);
    await rm(hook);
    await assertRecovers(scene);
  });
});

test("sync: a switch right before a rebase that conflicts restores the other branch", posix, async () => {
  await withScene("worktree", async (scene) => {
    const privateTip = plantPrivateBranch(scene.mine.board, { "private-note.md": "secret\n", "notes/theirs.md": doc("private", "my own version") });
    const before = originRefs(scene);
    const { err } = await withBranchSwitch(scene.mine.board, { when: "before", call: " rebase -X " }, () => runSync(scene));
    assertStopped(scene, err, true);
    assert.equal(originRefs(scene), before, "nothing was pushed");
    assertKept(scene, privateTip);
    await assertRecovers(scene);
  });
});

test("sync: a switch while sync resolves a conflict leaves the board and the other branch alone", posix, async () => {
  await withScene("worktree", async (scene) => {
    const { board } = scene.mine;
    writeFileSync(path.join(scene.theirs.board, "tasks", "seed-one.md"), doc("theirs", "their version"));
    commitBoard(scene.theirs, "their edit");
    git(scene.theirs.board, ["push", "-q", "origin", scene.branch]);
    writeFileSync(path.join(board, "tasks", "seed-one.md"), doc("mine", "my version"));
    commitBoard(scene.mine, "my edit");
    const boardTip = git(board, ["rev-parse", BOARD_BRANCH]).trim();
    // Git lets a checkout carry the resolved file only where the branch has the version being replaced.
    git(board, ["fetch", "-q", "origin"]);
    git(board, ["branch", "-q", "--no-track", PRIVATE_BRANCH, `origin/${BOARD_BRANCH}`]);
    const before = originRefs(scene);
    const { err } = await withBranchSwitch(board, { when: "after", call: " add -- tasks/seed-one.md " }, () => runSync(scene));
    assertStopped(scene, err, false);
    assert.equal(originRefs(scene), before, "nothing was pushed");
    assert.equal(git(board, ["rev-parse", BOARD_BRANCH]).trim(), boardTip, "the board holds what it held");
    assert.equal(git(board, ["symbolic-ref", "--short", "HEAD"]).trim(), PRIVATE_BRANCH, "the checkout stays where the person put it");
    assert.ok(existsSync(path.join(board, "private-draft.md")));
  });
});

test("sync --pull-only: a branch switch during the pull is reported, and a pull never runs past a switch it can see", posix, async () => {
  for (const at of [{ when: "after", call: " fetch --prune origin " }, { when: "before", call: " merge --ff-only " }] as const) {
    await withScene("standalone", async (scene) => {
      const { board } = scene.mine;
      git(board, ["reset", "-q", "--hard", "HEAD~1"]);
      // The other branch could itself fast-forward to the board, so nothing but the check stops that.
      const privateTip = plantPrivateBranch(board, {});
      const { err } = await withBranchSwitch(board, at, () => runSync(scene, "--pull-only"));
      assertStopped(scene, err, false);
      assert.equal(git(board, ["rev-parse", scene.branch]).trim(), privateTip, "the board did not move");
      // Past the last check Git has the other branch, and moves it forward onto the teammate's commit.
      if (at.when === "after") assert.equal(git(board, ["rev-parse", PRIVATE_BRANCH]).trim(), privateTip);
    });
  }
});

test("sync: a branch checked out during a rebase someone finished by hand is not a switch", posix, async () => {
  await withScene("worktree", async (scene) => {
    const { board } = scene.mine;
    commitBoard(scene.mine, "mine");
    git(board, ["fetch", "-q", "origin"]);
    git(board, ["-c", "sequence.editor=sed -i.bak '1s/^pick/edit/'", "rebase", "-i", "origin/board"]);
    git(board, ["checkout", "-q", "-b", PRIVATE_BRANCH]);
    git(board, ["checkout", "-q", "--detach"]);
    git(board, ["rebase", "--continue"]);
    const tip = git(board, ["rev-parse", BOARD_BRANCH]).trim();
    for (let run = 0; run < 2; run += 1) {
      const { err } = await runSync(scene);
      assert.equal(err, undefined, err?.message);
      assert.equal(git(board, ["symbolic-ref", "--short", "HEAD"]).trim(), BOARD_BRANCH);
      assert.equal(git(scene.topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), tip);
    }
  });
});
