// How the board folder reaches another commit, and how a move that stopped is undone. Whole syncs
// killed at each step are in packages/cli/test/sync-live-edits.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { moveBoard, settleStoppedMove, stageAndCommit } from "../src/index.js";
import { beforeChange } from "./before-change.mjs";
import { BOARD_BRANCH, git, withActionAtGitCall } from "./git-harness.js";
import { pullBoard } from "./pull.js";
import { LONG, kept, posix, read, status, withScene, withStoppedMove } from "./move-scene.js";

test("settleStoppedMove: after whichever step it stopped, the folder is the last commit again", posix, async () => {
  await withStoppedMove(({ board, gitDir, stop }) => {
    for (let steps = 0; steps <= 6; steps += 1) {
      stop(steps);
      settleStoppedMove(board);
      assert.equal(status(board), "", `${steps} steps`);
      assert.equal(read(board, "plan"), LONG("OLD plan"), `${steps} steps`);
      assert.equal(existsSync(path.join(board, "new")), false, `no empty folder either: ${steps} steps`);
      assert.deepEqual(kept(gitDir), [], `${steps} steps`);
    }
    assert.equal(pullBoard(board).updated, true);
    assert.equal(read(board, "plan/x.txt"), LONG("NEW x"));
  });
});

test("settleStoppedMove: what a person did to an arriving file since then stays as they left it", posix, async () => {
  const changes: Record<string, [act: (board: string) => void, left: string]> = {
    shortened: [(board) => writeFileSync(path.join(board, "old.txt"), LONG("NEW old.txt").slice(0, 100)), " M old.txt\n"],
    emptied: [(board) => writeFileSync(path.join(board, "old.txt"), ""), " M old.txt\n"],
    rewritten: [(board) => writeFileSync(path.join(board, "new/new.txt"), "MY OWN\n"), "?? new/\n"],
    deleted: [(board) => rmSync(path.join(board, "old.txt")), " D old.txt\n"],
    renamed: [(board) => renameSync(path.join(board, "old.txt"), path.join(board, "mine.txt")), " D old.txt\n?? mine.txt\n"],
    "deleted before it arrived": [(board) => { git(board, ["checkout", "-q", "HEAD", "--", "old.txt"]); rmSync(path.join(board, "old.txt")); }, " D old.txt\n"],
    // The branch has this one now, so it is no longer the move's.
    committed: [(board) => { git(board, ["add", "old.txt"]); git(board, ["commit", "-qm", "by hand", "--", "old.txt"]); }, ""],
  };
  for (const [what, [act, left]] of Object.entries(changes)) {
    await withStoppedMove(({ board, stop }) => {
      stop(5);
      act(board);
      const mine = ["old.txt", "new/new.txt", "mine.txt"].map((file) => (existsSync(path.join(board, file)) ? read(board, file) : null));
      settleStoppedMove(board);
      assert.equal(status(board), left, what);
      const now = ["old.txt", "new/new.txt", "mine.txt"].map((file) => (existsSync(path.join(board, file)) ? read(board, file) : null));
      if (what !== "rewritten") mine[1] = null;
      else mine[0] = LONG("OLD old.txt");
      assert.deepEqual(now, mine, what);
      assert.equal(read(board, "gone.txt"), LONG("OLD gone.txt"), `and the rest goes back: ${what}`);
    });
  }
});

test("settleStoppedMove: a file of any size goes back, or stays if a person has shortened it", posix, async () => {
  await withScene(({ theirs, board, gitDir, push }) => {
    // More than one Git command may print at once here.
    const whole = Buffer.alloc(33 * 1024 * 1024, "arriving ");
    writeFileSync(path.join(theirs, "first.txt"), "first\n");
    const from = push("first");
    assert.equal(pullBoard(board).updated, true);
    writeFileSync(path.join(theirs, "large.bin"), whole);
    const to = push("large");
    git(board, ["fetch", "-q", "origin"]);
    for (const [bytes, left] of [[whole.length, ""], [1000, "?? large.bin\n"]] as const) {
      writeFileSync(path.join(gitDir, "superbee-move"), `${BOARD_BRANCH} ${from} ${to}\n`);
      writeFileSync(path.join(board, "large.bin"), whole.subarray(0, bytes));
      settleStoppedMove(board);
      assert.equal(status(board), left);
      assert.deepEqual(kept(gitDir), []);
    }
  });
});

test("settleStoppedMove: a record that is damaged, or about commits that are gone, is dropped and touches nothing", posix, async () => {
  await withStoppedMove(({ board, record, stop }) => {
    stop(5);
    const before = status(board);
    const text = read(path.dirname(record), "superbee-move");
    for (const damaged of ["", "board\n", text.slice(0, 60), text.replace(/ \w+/, ` ${"0123456789".repeat(4)}`), "\0\0\0"]) {
      writeFileSync(record, damaged);
      settleStoppedMove(board);
      assert.equal(status(board), before, JSON.stringify(damaged));
      assert.equal(existsSync(record), false, JSON.stringify(damaged));
    }
  });
});

test("settleStoppedMove: on another branch, or in a rebase, the record waits and nothing is touched", posix, async () => {
  await withStoppedMove(({ board, record, stop }) => {
    git(board, ["branch", "side"]);
    stop(5);
    git(board, ["checkout", "-q", "side"]);
    const before = status(board);
    settleStoppedMove(board);
    assert.equal(status(board), before, "these could be the other branch's own changes by now");
    git(board, ["checkout", "-q", BOARD_BRANCH]);
    const state = path.join(path.dirname(record), "rebase-merge");
    mkdirSync(state);
    settleStoppedMove(board);
    assert.equal(status(board), before, "someone's rebase");
    assert.equal(existsSync(record), true);
    rmSync(state, { recursive: true });
    settleStoppedMove(board);
    assert.equal(status(board), "");
    assert.equal(existsSync(record), false);
  });
});

test("settleStoppedMove: what a killed run left in the Git directory stops nothing", posix, async () => {
  await withStoppedMove(({ board, gitDir, stop }) => {
    const work = path.join(gitDir, "superbee-move.d");
    // Killed while its Git prepared files.
    stop(5);
    mkdirSync(path.join(work, "arriving"), { recursive: true });
    writeFileSync(path.join(work, "arriving", "old.txt"), "part");
    writeFileSync(path.join(work, "index"), readFileSync(path.join(gitDir, "index")));
    writeFileSync(path.join(work, "index.lock"), "");
    settleStoppedMove(board);
    assert.equal(status(board), "");
    assert.deepEqual(kept(gitDir), []);
    // While another Git holds the index the files go back all the same, and the next command does the rest.
    // Until then nothing moves or is committed: the index is the teammate's, so the old files look like edits.
    stop(6);
    writeFileSync(path.join(gitDir, "index.lock"), "");
    settleStoppedMove(board);
    assert.equal(read(board, "old.txt"), LONG("OLD old.txt"));
    assert.deepEqual(kept(gitDir), ["index.lock", "superbee-move"]);
    assert.equal(pullBoard(board).swallowed, "busy");
    rmSync(path.join(gitDir, "index.lock"));
    const head = git(board, ["rev-parse", "HEAD"]);
    assert.equal(pullBoard(board).swallowed, "busy");
    assert.throws(() => stageAndCommit(board), { code: "GIT_BUSY" });
    assert.throws(() => moveBoard(board, BOARD_BRANCH, head.trim(), git(board, ["rev-parse", `origin/${BOARD_BRANCH}`]).trim()), { code: "GIT_BUSY" });
    assert.equal(git(board, ["rev-parse", "HEAD"]), head);
    settleStoppedMove(board);
    assert.equal(status(board), "");
    assert.deepEqual(kept(gitDir), []);
    // Left while the files were still being prepared, with no record.
    mkdirSync(work);
    assert.equal(pullBoard(board).updated, true);
    assert.deepEqual(kept(gitDir), []);
  });
});

test("settleStoppedMove: with no record it starts no process", posix, async () => {
  await withScene(async ({ board, topo }) => {
    const { calls } = await withActionAtGitCall(":", 0, () => {
      settleStoppedMove(board);
      settleStoppedMove(topo.b.root);
      settleStoppedMove(path.join(board, "no-such-folder"));
    });
    assert.deepEqual(calls, []);
  });
});

test("pull: a file saved between any two of its steps is kept, and only the pull is put off", posix, async () => {
  await withStoppedMove(({ board, gitDir, record }) => {
    rmSync(record, { force: true });
    const from = git(board, ["rev-parse", "HEAD"]).trim();
    // In the order the pull takes them; `plan/x.txt` is the fifth.
    const turns = ["gone.txt", "plan", "new/new.txt", "old.txt"];
    for (let at = 1; at <= 5; at += 1) {
      for (const [index, file] of turns.entries()) {
        if (index + 1 === at || (file === "plan" && at === 5)) continue;
        const where = `${file} before step ${at}`;
        let changes = 0;
        const undo = beforeChange(board, (count: number) => {
          changes = Math.max(changes, count);
          if (count !== at) return;
          mkdirSync(path.dirname(path.join(board, file)), { recursive: true });
          writeFileSync(path.join(board, file), "MINE\n");
        });
        const { updated, swallowed } = pullBoard(board);
        undo();
        assert.ok(changes >= at, where);
        assert.equal(read(board, file), "MINE\n", where);
        assert.deepEqual(kept(gitDir), [], where);
        // Saved after its own turn it is an edit of what had arrived, unless it stands where a folder belongs.
        const stopped = index + 1 > at || file === "plan";
        assert.equal(updated, !stopped, `${where}: ${swallowed}`);
        assert.equal(git(board, ["rev-parse", "HEAD"]).trim() === from, stopped, where);
        assert.deepEqual(status(board).trimEnd().split("\n").map((row) => row.replace(/^[ ?MD]+/, "").replace(/^new\/$/, "new/new.txt")), [file], `nothing else is changed: ${where}`);
        git(board, ["reset", "-q", "--hard", from]);
        git(board, ["clean", "-qfd"]);
      }
    }
  });
});

test("pull: an edit made on top of the teammate's version, staged from origin, is left alone as Git leaves it", posix, async () => {
  await withStoppedMove(({ board, record }) => {
    rmSync(record, { force: true });
    git(board, ["checkout", `origin/${BOARD_BRANCH}`, "--", "old.txt"]);
    writeFileSync(path.join(board, "old.txt"), "MINE ON TOP\n");
    assert.equal(pullBoard(board).updated, true);
    assert.equal(read(board, "old.txt"), "MINE ON TOP\n");
    assert.equal(status(board), " M old.txt\n");
  });
});

test("pull: an edit in a file Git is told not to look at is not replaced", posix, async () => {
  for (const mark of ["--assume-unchanged", "--skip-worktree", "sparse"]) {
    await withStoppedMove(({ board, record }) => {
      rmSync(record, { force: true });
      if (mark === "sparse") {
        git(board, ["update-index", "--refresh"]);
        git(board, ["sparse-checkout", "set", "--no-cone", "/*", "!/old.txt"]);
        assert.equal(existsSync(path.join(board, "old.txt")), false);
      } else {
        git(board, ["update-index", mark, "old.txt"]);
      }
      writeFileSync(path.join(board, "old.txt"), "MINE ONLY\n");
      const { updated } = pullBoard(board);
      assert.equal(read(board, "old.txt"), "MINE ONLY\n", mark);
      assert.equal(updated, false, mark);
      assert.equal(read(board, "gone.txt"), LONG("OLD gone.txt"), mark);
    });
  }
});

test("pull: when the files have moved and the branch cannot, the files go back", posix, async () => {
  await withStoppedMove(async ({ board, gitDir, topo }) => {
    const lock = path.join(topo.b.root, ".git/refs/heads", `${BOARD_BRANCH}.lock`);
    const { result, acted } = await withActionAtGitCall(`: > '${lock}'`, " update-ref -m superbee ", () => pullBoard(board));
    assert.ok(acted > 0);
    assert.equal(result.updated, false);
    assert.equal(status(board), "");
    assert.deepEqual(kept(gitDir), []);
    rmSync(lock);
    assert.equal(pullBoard(board).updated, true);
  });
});

test("pull: what arrives outside a sparse folder stays out of it", posix, async () => {
  await withStoppedMove(({ board, record }) => {
    rmSync(record, { force: true });
    git(board, ["update-index", "--refresh"]);
    git(board, ["sparse-checkout", "set", "--no-cone", "/*", "!/old.txt", "!/new/"]);
    assert.equal(pullBoard(board).updated, true);
    for (const file of ["old.txt", "new"]) assert.equal(existsSync(path.join(board, file)), false, file);
    assert.equal(read(board, "plan/x.txt"), LONG("NEW x"));
    assert.equal(status(board), "");
    assert.equal(stageAndCommit(board).committed, false);
  });
});

test("pull: a sparse folder keeps what is a person's outside its area, and an unchanged copy there goes", posix, async () => {
  for (const area of [["--cone", "plan"], ["--no-cone", "/*", "!/far/"]]) {
    await withScene(({ theirs, board, push }) => {
      mkdirSync(path.join(theirs, "far"));
      for (const file of [".gitignore", "far/x.txt", "far/y.txt"]) writeFileSync(path.join(theirs, file), "*.local\n");
      push("far");
      assert.equal(pullBoard(board).updated, true);
      git(board, ["sparse-checkout", "set", ...area]);
      mkdirSync(path.join(board, "far/mine.local"), { recursive: true });
      for (const file of ["far/a.local", "far/mine.local/deep.txt"]) writeFileSync(path.join(board, file), "mine");
      writeFileSync(path.join(board, "far/x.txt"), "*.local\n");
      for (const file of ["index.md", "far/x.txt", "far/y.txt", "far/new.txt"]) writeFileSync(path.join(theirs, file), "newer\n");
      push("newer");
      assert.equal(pullBoard(board).updated, true, area[0]);
      assert.equal(read(board, "index.md"), "newer\n");
      assert.deepEqual(readdirSync(path.join(board, "far")).sort(), ["a.local", "mine.local"], area[0]);
      assert.equal(read(board, "far/mine.local/deep.txt"), "mine");
      assert.equal(status(board), "", area[0]);
    });
  }
});

test("stageAndCommit: what a stopped move of another branch left is not committed on this one", posix, async () => {
  await withStoppedMove(({ board, record, stop }) => {
    git(board, ["branch", "side"]);
    stop(5);
    git(board, ["checkout", "-q", "side"]);
    const before = status(board);
    const refusal = (gone: boolean) => (error: { code?: string; help?: string }) =>
      error.code === "CONFLICT" && error.help!.includes(`checkout ${BOARD_BRANCH}`) && error.help!.includes(`branch ${BOARD_BRANCH} `) === gone;
    settleStoppedMove(board);
    assert.throws(() => stageAndCommit(board, { branch: "side" }), refusal(false));
    assert.equal(status(board), before);
    // The way out the help gives also works when someone deleted the branch.
    git(board, ["branch", "-qD", BOARD_BRANCH]);
    assert.throws(() => stageAndCommit(board, { branch: "side" }), refusal(true));
    git(board, ["branch", BOARD_BRANCH, readFileSync(record, "utf8").split(" ")[1]!]);
    git(board, ["checkout", "-q", BOARD_BRANCH]);
    settleStoppedMove(board);
    assert.equal(status(board), "");
    git(board, ["checkout", "-q", "side"]);
    assert.equal(stageAndCommit(board, { branch: "side" }).committed, false);
  });
});

test("pull: outside a sparse area too, an edit Git does not look at is left alone", posix, async () => {
  for (const area of [["--cone", "plan"], ["--no-cone", "/*", "!/far/"]]) {
    // Git before 2.36 keeps the mark of a file outside the area that is there, and so never looks at it.
    await withScene(({ theirs, board, push }) => {
      mkdirSync(path.join(theirs, "far"));
      // Two names that a list with one name per line would misread, so that x got the answer for q.
      const odd = ['far/"r.txt', "far/p", "far/p\nq"];
      for (const file of ["q", ...odd, "far/x.txt", "far/y.txt"]) writeFileSync(path.join(theirs, file), "older\n");
      push("far");
      assert.equal(pullBoard(board).updated, true);
      git(board, ["update-index", "--refresh"]);
      git(board, ["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
      git(board, ["sparse-checkout", "set", ...area]);
      mkdirSync(path.join(board, "far"), { recursive: true });
      writeFileSync(path.join(board, "far/x.txt"), "MINE\n");
      for (const file of [...odd, "far/y.txt"]) writeFileSync(path.join(board, file), "older\n");
      assert.match(git(board, ["ls-files", "-t", "far"]), /^S far\/x.txt$/m);
      for (const file of [...odd, "far/x.txt", "far/y.txt"]) writeFileSync(path.join(theirs, file), "newer\n");
      push("newer");
      assert.equal(pullBoard(board).updated, true, area[0]);
      assert.equal(read(board, "far/x.txt"), "MINE\n", area[0]);
      assert.deepEqual(readdirSync(path.join(board, "far")).sort(), ["p\nq", "x.txt"], "an unchanged one goes");
    });
    for (const mine of ["MINE ON TOP\n", "newer\n"]) {
      await withScene(({ theirs, board, push }) => {
        mkdirSync(path.join(theirs, "far"));
        writeFileSync(path.join(theirs, "far/x.txt"), "older\n");
        push("far");
        assert.equal(pullBoard(board).updated, true);
        git(board, ["sparse-checkout", "set", ...area]);
        writeFileSync(path.join(theirs, "far/x.txt"), "newer\n");
        push("newer");
        git(board, ["fetch", "-q", "origin"]);
        git(board, ["checkout", "-q", "--ignore-skip-worktree-bits", `origin/${BOARD_BRANCH}`, "--", "far/x.txt"]);
        writeFileSync(path.join(board, "far/x.txt"), mine);
        assert.equal(pullBoard(board).updated, true, area[0]);
        assert.equal(read(board, "far/x.txt"), mine, area[0]);
      });
    }
  }
});

const failing = (code: string) => Object.assign(new Error(`${code}: made up`), { code });

test("pull: with the Git directory on another disk each file is copied beside its place first, under a name sync never shares", posix, async () => {
  await withStoppedMove(({ board, gitDir }) => {
    const beside: string[] = [];
    const undo = beforeChange(board, (_count: number, changing: string, source: string) => {
      if (source.startsWith(gitDir)) throw failing("EXDEV");
      if (source !== changing) beside.push(source);
    });
    const { updated } = pullBoard(board);
    undo();
    assert.equal(updated, true);
    assert.equal(status(board), "");
    assert.equal(read(board, "old.txt"), LONG("NEW old.txt"));
    assert.equal(beside.length, 3);
    // Killed right after the copy, it stays; no commit takes it in.
    writeFileSync(beside[0]!, "part");
    assert.equal(stageAndCommit(board).committed, false);
  });
});

test("pull: a save made while a file waits to be replaced, or is copied from another disk, is kept", posix, async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  for (const code of ["EBUSY", "EXDEV"]) {
    await withStoppedMove(({ board, gitDir }) => {
      let saved = false;
      const undo = beforeChange(board, (_count: number, changing: string, source: string) => {
        if (saved || !changing.endsWith("old.txt") || source === changing) return;
        saved = true;
        writeFileSync(changing, "MINE\n");
        throw failing(code);
      });
      if (code === "EBUSY") Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      try {
        assert.equal(pullBoard(board).updated, false, code);
      } finally {
        Object.defineProperty(process, "platform", platform);
        undo();
      }
      assert.equal(read(board, "old.txt"), "MINE\n", code);
      assert.equal(status(board), " M old.txt\n", code);
      assert.deepEqual(kept(gitDir), [], code);
    });
  }
});

test("pull: on Windows a read-only file is replaced, one another program holds open is waited for briefly, and otherwise nothing has moved", posix, async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  for (const refusals of [2, Infinity]) {
    await withStoppedMove(({ board, gitDir }) => {
      let left = refusals;
      const undo = beforeChange(board, (_count: number, changing: string, source: string) => {
        if (!changing.endsWith("old.txt") || source === changing) return;
        if (left > 0) {
          left -= 1;
          throw failing("EBUSY");
        }
        if ((lstatSync(changing).mode & 0o200) === 0) throw failing("EPERM");
      });
      chmodSync(path.join(board, "old.txt"), 0o444);
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      try {
        const { updated, failure } = pullBoard(board);
        assert.equal(updated, refusals === 2, failure?.message);
        assert.equal(failure?.details?.reason, refusals === 2 ? undefined : "move_failed");
      } finally {
        Object.defineProperty(process, "platform", platform);
        undo();
      }
      assert.equal(status(board), "");
      assert.deepEqual(kept(gitDir), []);
    });
  }
});
