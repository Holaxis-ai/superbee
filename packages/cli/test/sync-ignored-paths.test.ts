// Git-ignored names can collide with tracked paths differently on each filesystem.
// Run these cases on both case-sensitive Linux and case-aliasing macOS.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { BOARD_BRANCH, commitBoard, git, makeTwoCloneTopology, pushBoard, withActionAtGitCall } from "../../board-git/test/git-harness.js";
import { list } from "../src/commands/list.js";
import { withIsolatedUserEnv } from "./support/user-env.js";
import { ONE, TWO, doc, posix, read, runSync, withConflict, type Scene } from "./support/sync-scene.js";

/** The teammate force-added a file the board's own rules ignore, and I have one of that name. */
async function withIgnoredFile(body: (scene: Scene) => Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
  try {
    writeFileSync(path.join(topo.a.board, ".gitignore"), "*.local\n");
    commitBoard(topo.a, "ignore");
    pushBoard(topo.a);
    git(topo.b.board, ["pull", "-q", "--ff-only", "origin", BOARD_BRANCH]);
    writeFileSync(path.join(topo.a.board, "plan.local"), "THEIRS\n");
    git(topo.a.board, ["add", "-f", "plan.local"]);
    commitBoard(topo.a, "theirs");
    pushBoard(topo.a);
    writeFileSync(path.join(topo.b.board, "plan.local"), "MY OWN\n");
    await body({ topo, board: topo.b.board, home, live: "" });
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
}

test("sync: a file Git ignores is never overwritten by a teammate's file of that name", posix, async () => {
  await withIgnoredFile(async (scene) => {
    const { board } = scene;
    const head = git(board, ["rev-parse", "HEAD"]);
    for (const flags of [[], ["--pull-only"]]) {
      const { err } = await runSync(scene, ...flags);
      assert.equal(err?.exitCode, 5, err?.message);
      assert.equal(err?.details?.reason, "ignored_file_in_the_way");
      assert.equal(err?.details?.path, "plan.local");
      assert.equal(err?.help, "move your plan.local out of the board folder, then re-run sync. A new name inside the folder is shared with your team unless Git ignores that name too");
      assert.equal(err?.message, "a teammate's change would replace plan.local, a file in the board folder that Git ignores; sync did not overwrite it, so nothing was pulled");
      assert.equal(read(board, "plan.local"), "MY OWN\n");
      assert.equal(git(board, ["rev-parse", "HEAD"]), head);
    }
    const out: string[] = [];
    await withIsolatedUserEnv(scene.home, () => list(["--dir", board], { stdout: (s: string) => void out.push(s) }));
    assert.match(out.join(""), /seed-one/, "the command beside a background pull still works");
    assert.equal(read(board, "plan.local"), "MY OWN\n");
    assert.equal(git(board, ["rev-parse", "HEAD"]), head, "and the pull did not move the board");
    assert.notEqual(git(board, ["rev-parse", `origin/${BOARD_BRANCH}`]), head, "though it did fetch");

    rmSync(path.join(board, "plan.local"));
    assert.equal((await runSync(scene)).err, undefined);
    assert.equal(read(board, "plan.local"), "THEIRS\n");
  });
});

test("sync: an ignored file is kept when a teammate turns its place into a folder, or its folder into a file", posix, async () => {
  const cases = [
    { mine: "drafts", ignore: "drafts\n", theirs: (board: string) => { mkdirSync(path.join(board, "drafts")); writeFileSync(path.join(board, "drafts/x.txt"), "THEIRS\n"); } },
    { mine: "feeds/keep.local", ignore: "*.local\n", theirs: (board: string) => { rmSync(path.join(board, "feeds"), { recursive: true }); writeFileSync(path.join(board, "feeds"), "THEIRS\n"); } },
  ];
  for (const { mine, ignore, theirs } of cases) {
    await withConflict(async (scene) => {
      const { board, topo } = scene;
      mkdirSync(path.join(topo.a.board, "feeds"));
      writeFileSync(path.join(topo.a.board, "feeds/a.txt"), "a\n");
      writeFileSync(path.join(topo.a.board, ".gitignore"), ignore);
      commitBoard(topo.a, "ignore");
      pushBoard(topo.a);
      git(board, ["fetch", "-q", "origin"]);
      git(board, ["reset", "-q", "--hard", `origin/${BOARD_BRANCH}`]);
      writeFileSync(path.join(board, mine), "MY OWN\n");
      theirs(topo.a.board);
      git(topo.a.board, ["add", "-Af"]);
      commitBoard(topo.a, "clash");
      pushBoard(topo.a);
      // With nothing of mine to send, on a pull, and with a commit to replay.
      for (const [flags, local] of [[[], false], [["--pull-only"], false], [[], true]] as const) {
        if (local) writeFileSync(path.join(board, TWO), doc("LOCAL"));
        const { err } = await runSync(scene, ...flags);
        assert.equal(err?.exitCode, 5, `${mine} ${flags.join()} ${err?.message}`);
        assert.equal(err?.details?.reason, "ignored_file_in_the_way", mine);
        assert.equal(err?.details?.path, mine);
        assert.equal(read(board, mine), "MY OWN\n");
      }
    });
  }
});

test("sync: an ignored file in the way is named even while saves keep the move from starting", posix, async () => {
  await withIgnoredFile(async (scene) => {
    const { board } = scene;
    // An older Git's own dry run refuses for the ignored file; a save it refuses for stands in for that here.
    writeFileSync(path.join(scene.topo.a.board, ONE), doc("THEIRS"));
    commitBoard(scene.topo.a, "one");
    pushBoard(scene.topo.a);
    const run = await withActionAtGitCall(`echo again >> '${path.join(board, ONE)}'`, " ls-files -z --others ", () => runSync(scene));
    assert.equal(run.acted, 1, "it does not try again");
    assert.equal(run.result.err?.exitCode, 5, run.result.err?.message);
    assert.equal(run.result.err?.details?.reason, "ignored_file_in_the_way");
    assert.equal(read(board, "plan.local"), "MY OWN\n");
  });
});

test("sync: an ignored file under another letter case is in the way only where the folder ignores case", posix, async () => {
  for (const { mine, add, theirs } of [
    { mine: "Plan.local", add: "plan.local", theirs: (board: string) => writeFileSync(path.join(board, "plan.local"), "THEIRS\n") },
    // Git ignores case in plain letters only, so this one is found when its place is taken.
    { mine: "\u00c9.local", add: "\u00e9.local", theirs: (board: string) => writeFileSync(path.join(board, "\u00e9.local"), "THEIRS\n") },
    { mine: "Feeds/keep.local", add: "feeds", theirs: (board: string) => { rmSync(path.join(board, "feeds"), { recursive: true }); writeFileSync(path.join(board, "feeds"), "THEIRS\n"); } },
  ]) {
    await withConflict(async (scene) => {
      const { board, topo } = scene;
      mkdirSync(path.join(topo.a.board, "feeds"));
      writeFileSync(path.join(topo.a.board, "feeds/a.txt"), "a\n");
      writeFileSync(path.join(topo.a.board, ".gitignore"), "*.local\n");
      commitBoard(topo.a, "ignore");
      pushBoard(topo.a);
      git(board, ["fetch", "-q", "origin"]);
      git(board, ["reset", "-q", "--hard", `origin/${BOARD_BRANCH}`]);
      const ignoresCase = existsSync(path.join(board, ".GITIGNORE"));
      mkdirSync(path.dirname(path.join(board, mine)), { recursive: true });
      writeFileSync(path.join(board, mine), "MY OWN\n");
      theirs(topo.a.board);
      git(topo.a.board, ["add", "-Af"]);
      commitBoard(topo.a, "clash");
      pushBoard(topo.a);
      const { err } = await runSync(scene);
      assert.equal(read(board, mine), "MY OWN\n");
      if (ignoresCase) {
        assert.equal(err?.details?.reason, mine.startsWith("\u00c9") ? "path_taken" : "ignored_file_in_the_way", mine);
      } else {
        assert.equal(err, undefined, `two different names: ${err?.message}`);
        assert.equal(read(board, add), "THEIRS\n");
      }
    });
  }
});
