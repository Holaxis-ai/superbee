// Another process switches the board checkout to someone's own branch while `superbee sync` runs. Sync
// serves one branch: it stops with `board-branch-moved`, sends nothing of the other branch, and takes
// nothing back from it.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sync } from "../src/commands/sync.js";
import { CliError } from "../src/errors.js";
import { isolatedUserEnv, withIsolatedUserEnv } from "./support/user-env.js";
import {
  BOARD_BRANCH,
  PRIVATE_BRANCH,
  commitBoard,
  git,
  gitTry,
  makeTwoCloneTopology,
  plantPrivateBranch,
  publishNamedBoard,
  withActionAtGitCall,
  withBranchSwitch,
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
  assert.match(err?.help ?? "", new RegExp(`^run \`git -C \\S*${scene.mine.board}\\S* checkout ${scene.branch}\`, then re-run sync$`));
}

/** Every document is somewhere safe, and the other branch holds exactly its commit. */
function assertKept(scene: Scene, privateTip: string, step?: string): void {
  const { board } = scene.mine;
  assert.equal(git(board, ["rev-parse", `refs/heads/${PRIVATE_BRANCH}`]).trim(), privateTip, "the other branch did not move");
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
  { step: "merge", at: { when: "before", call: " merge-base --all " }, committed: true },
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

for (const shape of ["worktree", "standalone", "named"] as const) {
  for (const at of [{ when: "before", call: " update-index -z --index-info " }, { when: "after", call: " commit-tree " }, { when: "before", call: " update-ref -m superbee " }] as const) {
    test(`sync: a switch ${at.when}${at.call}of a conflict leaves a ${shape} board and the other branch alone`, posix, async () => {
      await withScene(shape, async (scene) => {
        const { board } = scene.mine;
        writeFileSync(path.join(scene.theirs.board, "tasks", "seed-one.md"), doc("theirs", "their version"));
        commitBoard(scene.theirs, "their edit");
        git(scene.theirs.board, ["push", "-q", "origin", scene.branch]);
        writeFileSync(path.join(board, "tasks", "seed-one.md"), doc("mine", "my version"));
        commitBoard(scene.mine, "my edit");
        // Shares the resolved file with the shared board, so Git would carry a resolution over to it.
        const privateTip = plantPrivateBranch(board, { "private-note.md": "secret\n", "tasks/seed-one.md": doc("theirs", "their version") });
        const boardTip = git(board, ["rev-parse", `refs/heads/${scene.branch}`]).trim();
        const before = originRefs(scene);
        const { err } = await withBranchSwitch(board, at, () => runSync(scene));
        assertStopped(scene, err, false);
        assert.equal(originRefs(scene), before, "nothing was pushed");
        assert.equal(git(board, ["rev-parse", `refs/heads/${scene.branch}`]).trim(), boardTip, "the board holds what it held");
        assert.equal(git(board, ["symbolic-ref", "--short", "HEAD"]).trim(), PRIVATE_BRANCH, "the checkout stays where the person put it");
        assert.equal(git(board, ["status", "--porcelain"]), "?? private-draft.md\n", "its files are its own");
        assertKept(scene, privateTip);
      });
    });
  }
}

test("sync: a switch seen before the commit or the merge means neither touches the other branch", posix, async () => {
  for (const { call, committed } of [{ call: " diff --cached --raw ", committed: false }, { call: " rev-list --left-right ", committed: true }]) {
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

test("sync: with an update of another board stopped part way it shares nothing here, and following the message gets everything through", posix, async () => {
  for (const isGone of [false, true]) {
    await withScene("named", async (scene) => {
      const { mine, topo } = scene;
      const board = mine.board;
      const SEED = "tasks/seed-one.md";
      git(board, ["checkout", "-q", "-b", BOARD_BRANCH, "--track", `origin/${BOARD_BRANCH}`]);
      writeFileSync(path.join(board, SEED), doc("one", "differs between the boards"));
      git(board, ["commit", "-qm", "differs", "--", SEED]);
      git(board, ["push", "-q", "origin", BOARD_BRANCH]);
      git(board, ["checkout", "-q", NAMED]);

      // Stopped with the files and the index in place, then switched away, which carries them along.
      const killed = await withActionAtGitCall("kill -9 $CALLER $PPID", "update-ref -m superbee", () =>
        spawnSync("node", [path.resolve("../superbee/dist/superbee.mjs"), "sync", "--dir", board], { env: isolatedUserEnv(scene.home, { PATH: process.env.PATH }) }).signal);
      assert.equal(killed.result, "SIGKILL");
      git(board, ["checkout", "-q", BOARD_BRANCH]);
      if (isGone) git(board, ["branch", "-qD", NAMED]);
      const own = { [SEED]: doc("one", "an edit of mine"), "notes/fair.md": doc("fair", "new and mine") };
      for (const [file, text] of Object.entries(own)) writeFileSync(path.join(board, file), text);

      const before = originRefs(scene);
      for (const flags of [[], ["--pull-only"]]) {
        const { err } = await runSync(scene, ...flags);
        assert.equal(err?.exitCode, 5, err?.message);
        assert.equal(err!.details?.reason, "stopped_update_waits");
        assert.equal(originRefs(scene), before, "nothing was pushed");
      }
      const { err } = await runSync(scene);
      assert.match(err!.help!, /^if a merge is in progress, finish it first.* commit every other change of your own here, naming each file in both `git add` and `git commit`/);
      git(board, ["add", "--", ...Object.keys(own)]);
      git(board, ["commit", "-qm", "mine", "--", ...Object.keys(own)]);
      const commands = [...err!.help!.matchAll(/`(git -C [^`]+)`/g)].map((match) => match[1]!);
      assert.equal(commands.length, isGone ? 3 : 1);
      for (const command of commands) execFileSync("sh", ["-c", command], { stdio: "pipe" });
      assert.equal((await runSync(scene)).err, undefined);
      for (const file of ["notes/earlier.md", "notes/mine.md", "notes/theirs.md"]) assert.equal(has(topo.origin, NAMED, file), true, file);
      assert.equal(has(topo.origin, NAMED, "notes/fair.md"), false);
      git(board, ["checkout", "-q", BOARD_BRANCH]);
      assert.equal((await runSync(scene)).err, undefined);
      for (const [file, text] of Object.entries(own)) assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]), text);
      assert.equal(has(topo.origin, BOARD_BRANCH, "notes/theirs.md"), false, "the other board's document was never shared here");
    });
  }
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

test("sync --pull-only: a branch switch at any step of the pull is reported, and moves neither branch", posix, async () => {
  for (const at of [{ when: "after", call: " fetch --prune origin " }, { when: "before", call: "superbee-move.d/arriving" }] as const) {
    await withScene("standalone", async (scene) => {
      const { board } = scene.mine;
      git(board, ["reset", "-q", "--hard", "HEAD~1"]);
      // The other branch could itself fast-forward to the board, so nothing but the check stops that.
      const privateTip = plantPrivateBranch(board, {});
      const { err } = await withBranchSwitch(board, at, () => runSync(scene, "--pull-only"));
      assertStopped(scene, err, false);
      assert.equal(git(board, ["rev-parse", scene.branch]).trim(), privateTip, "the board did not move");
      assert.equal(git(board, ["rev-parse", PRIVATE_BRANCH]).trim(), privateTip);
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
