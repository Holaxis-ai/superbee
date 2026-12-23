// How the board folder reaches another commit, and how a move that stopped is undone. Whole syncs
// killed at each step are in packages/cli/test/sync-live-edits.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { moveBoard, settleStoppedMove, stageAndCommit } from "../src/index.js";
import { beforeChange } from "./before-change.mjs";
import { BOARD_BRANCH, commitBoard, git, makeTwoCloneTopology, pushBoard, withActionAtGitCall, type TwoCloneTopology } from "./git-harness.js";
import { pullBoard } from "./pull.js";

const posix = { skip: process.platform === "win32" };
const LONG = (first: string): string => `${first}\n${"a line of text\n".repeat(200)}`;

interface Scene {
  topo: TwoCloneTopology;
  /** The teammate's folder, and the one that pulls. */
  theirs: string;
  board: string;
  gitDir: string;
  push(message: string): string;
}

async function withScene(body: (scene: Scene) => void | Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  try {
    const board = topo.b.board;
    const push = (message: string): string => {
      git(topo.a.board, ["add", "-Af"]);
      commitBoard(topo.a, message);
      pushBoard(topo.a);
      return git(topo.a.board, ["rev-parse", "HEAD"]).trim();
    };
    await body({ topo, theirs: topo.a.board, board, gitDir: git(board, ["rev-parse", "--absolute-git-dir"]).trim(), push });
  } finally {
    await topo.cleanup();
  }
}

/**
 * `old.txt`, `gone.txt` and `plan` are on the board. The teammate changed one, deleted another, made
 * `plan` a folder, and added `new/new.txt`. `stop(n)` leaves the first `n` of the steps a move takes.
 */
async function withStoppedMove(body: (scene: Scene & { stop(steps: number): void; record: string }) => void | Promise<void>): Promise<void> {
  await withScene(async (scene) => {
    const { theirs, board, gitDir, push } = scene;
    for (const file of ["old.txt", "gone.txt", "plan"]) writeFileSync(path.join(theirs, file), LONG(`OLD ${file}`));
    const from = push("old");
    assert.equal(pullBoard(board).updated, true);
    writeFileSync(path.join(theirs, "old.txt"), LONG("NEW old.txt"));
    for (const file of ["gone.txt", "plan"]) rmSync(path.join(theirs, file));
    for (const folder of ["plan", "new"]) mkdirSync(path.join(theirs, folder));
    writeFileSync(path.join(theirs, "plan/x.txt"), LONG("NEW x"));
    writeFileSync(path.join(theirs, "new/new.txt"), LONG("NEW new"));
    const to = push("new");
    git(board, ["fetch", "-q", "origin"]);
    const record = path.join(gitDir, "superbee-move");
    const arrive = (file: string) => () => {
      mkdirSync(path.dirname(path.join(board, file)), { recursive: true });
      writeFileSync(path.join(board, file), readFileSync(path.join(theirs, file)));
    };
    const steps = [() => rmSync(path.join(board, "gone.txt")), () => rmSync(path.join(board, "plan")), arrive("new/new.txt"), arrive("old.txt"), arrive("plan/x.txt"), () => git(board, ["read-tree", to])];
    const stop = (count: number): void => {
      writeFileSync(record, `${BOARD_BRANCH} ${from} ${to}\n`);
      for (const step of steps.slice(0, count)) step();
    };
    await body({ ...scene, stop, record });
  });
}

const read = (board: string, file: string): string => readFileSync(path.join(board, file), "utf8");
const status = (board: string): string => git(board, ["status", "--porcelain"]);
/** What a move keeps beside the index, which is nothing once it has ended. */
const kept = (gitDir: string): string[] => readdirSync(gitDir).filter((name) => name.startsWith("superbee-") || name === "index.lock");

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

test("settleStoppedMove: a file that cannot be read, and any name, slow nothing down and keep nothing from going back", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withScene(async ({ theirs, board, gitDir, push }) => {
    const names = ['"quoted".txt', "two\nlines.txt", " space .txt", "caf\u00e9.txt", ...Array.from({ length: 60 }, (_, index) => `f${index}.txt`)];
    for (const name of names) writeFileSync(path.join(theirs, name), LONG("OLD"));
    const from = push("old");
    assert.equal(pullBoard(board).updated, true);
    for (const name of names) writeFileSync(path.join(theirs, name), LONG("NEW"));
    const to = push("new");
    git(board, ["fetch", "-q", "origin"]);
    writeFileSync(path.join(gitDir, "superbee-move"), `${BOARD_BRANCH} ${from} ${to}\n`);
    for (const name of names) writeFileSync(path.join(board, name), LONG("NEW"));
    chmodSync(path.join(board, "f0.txt"), 0o000);
    const { calls } = await withActionAtGitCall(":", 0, () => settleStoppedMove(board));
    chmodSync(path.join(board, "f0.txt"), 0o644);
    assert.ok(calls.length < 12, `${calls.length} Git calls for ${names.length} files`);
    assert.deepEqual(names.filter((name) => read(board, name) !== LONG("OLD")), ["f0.txt"]);
  });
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

test("pull: a save of the same length in the same second as the last commit is seen", posix, async () => {
  await withStoppedMove(({ board, record }) => {
    rmSync(record, { force: true });
    const file = path.join(board, "old.txt");
    const second = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, second, second);
    git(board, ["update-index", "--refresh"]);
    utimesSync(path.join(path.dirname(record), "index"), second, second);
    writeFileSync(file, LONG("0LD old.txt"));
    utimesSync(file, second, second);
    // The stamp Git keeps for the file also has the time it was last changed in any way, in seconds.
    git(board, ["config", "core.trustctime", "false"]);
    assert.equal(pullBoard(board).swallowed, "dirty");
    assert.equal(read(board, "old.txt"), LONG("0LD old.txt"));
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

test("move: a file only touched is not called changed, however often", posix, async () => {
  await withStoppedMove(async ({ board, record }) => {
    rmSync(record, { force: true });
    const touch = `touch -t 2001010000.$(printf '%02d' $(( $(cat '${board}/../n' 2>/dev/null || echo 0) % 60 ))) '${board}/old.txt'; echo $(( $(cat '${board}/../n' 2>/dev/null || echo 0) + 1 )) > '${board}/../n'`;
    const [from, to] = git(board, ["rev-parse", "HEAD", `origin/${BOARD_BRANCH}`]).split("\n") as [string, string];
    const once = await withActionAtGitCall(`[ -e '${board}/../n' ] || { ${touch}; }`, " read-tree -n ", () => moveBoard(board, BOARD_BRANCH, from, to));
    assert.equal(once.result, null, "one touch does not stop it");
    git(board, ["reset", "-q", "--hard", from]);
    const always = await withActionAtGitCall(touch, " read-tree -n ", () => moveBoard(board, BOARD_BRANCH, from, to));
    assert.deepEqual(always.result, { status: "edited" }, "the caller says that the file is still being edited");
  });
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

test("pull: files arrive as Git itself checks them out", posix, async () => {
  await withScene(({ theirs, board, topo, push }) => {
    const at = (file: string) => path.join(theirs, file);
    for (const file of ["Name.txt", "run.sh", "was-link", "tree/deep/a.txt"]) {
      mkdirSync(path.dirname(at(file)), { recursive: true });
      writeFileSync(at(file), `${file}\n`);
    }
    symlinkSync("run.sh", at("link"));
    push("first");
    assert.equal(pullBoard(board).updated, true);
    // An empty folder is no obstacle, as it is none for Git.
    mkdirSync(path.join(board, "empty/inner"), { recursive: true });
    git(topo.b.root, ["config", "filter.up.smudge", "tr a-z A-Z"]);
    git(topo.b.root, ["config", "filter.up.clean", "tr A-Z a-z"]);

    git(theirs, ["mv", "Name.txt", "name.txt"]);
    chmodSync(at("run.sh"), 0o755);
    rmSync(at("link"));
    writeFileSync(at("link"), "a file now\n");
    rmSync(at("was-link"));
    symlinkSync("run.sh", at("was-link"));
    rmSync(at("tree"), { recursive: true });
    writeFileSync(at("tree"), "a file where a folder was\n");
    writeFileSync(at("empty"), "a file where an empty folder is\n");
    // Arrives together with the file it is about.
    writeFileSync(at(".gitattributes"), "*.up filter=up\n");
    writeFileSync(at("loud.up"), "loud\n");
    const sub = path.join(topo.dir, "sub");
    git(topo.dir, ["init", "-q", sub]);
    git(sub, ["commit", "-q", "--allow-empty", "-m", "sub"]);
    git(theirs, ["update-index", "--add", "--cacheinfo", `160000,${git(sub, ["rev-parse", "HEAD"]).trim()},module`]);
    mkdirSync(at("module"));
    git(theirs, ["add", "--", "name.txt", "run.sh", "link", "was-link", "tree", "empty", ".gitattributes", "loud.up"]);
    git(theirs, ["commit", "-q", "-m", "second"]);
    pushBoard(topo.a);
    assert.equal(pullBoard(board).updated, true);

    assert.equal(status(board), "");
    assert.ok(readdirSync(board).includes("name.txt") && !readdirSync(board).includes("Name.txt"));
    assert.equal(lstatSync(path.join(board, "run.sh")).mode & 0o111, 0o111);
    assert.equal(read(board, "link"), "a file now\n");
    assert.equal(readlinkSync(path.join(board, "was-link")), "run.sh");
    assert.equal(read(board, "tree"), "a file where a folder was\n");
    assert.equal(read(board, "empty"), "a file where an empty folder is\n");
    assert.equal(read(board, "loud.up"), "LOUD\n");
    assert.ok(lstatSync(path.join(board, "module")).isDirectory());
  });
});

test("pull: a teammate's file whose name differs from one here only in letter case replaces nothing", posix, async (t) => {
  await withScene(({ theirs, board, push }) => {
    writeFileSync(path.join(board, "probe"), "");
    const ignoresCase = existsSync(path.join(board, "PROBE"));
    rmSync(path.join(board, "probe"));
    if (!ignoresCase) return t.skip("this disk tells the two names apart");
    writeFileSync(path.join(theirs, "readme.txt"), "ONE\n");
    push("one");
    assert.equal(pullBoard(board).updated, true);
    const other = git(theirs, ["hash-object", "-w", path.join(theirs, "tasks/seed-one.md")]).trim();
    git(theirs, ["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", `100644,${other},README.txt`]);
    git(theirs, ["commit", "-q", "-m", "two"]);
    git(theirs, ["push", "-q", "origin", BOARD_BRANCH]);
    git(board, ["fetch", "-q", "origin"]);
    const [from, to] = git(board, ["rev-parse", "HEAD", `origin/${BOARD_BRANCH}`]).split("\n") as [string, string];
    const shared = moveBoard(board, BOARD_BRANCH, from, to)?.refusal;
    assert.deepEqual(shared?.details, { reason: "path_taken", path: "README.txt" });
    assert.equal(shared?.help, "rename one of the two files, on either side, then re-run sync", "moved out, it would be deleted for everyone");
    git(board, ["rm", "-q", "--cached", "readme.txt"]);
    git(board, ["commit", "-q", "-m", "not on the board"]);
    const own = moveBoard(board, BOARD_BRANCH, git(board, ["rev-parse", "HEAD"]).trim(), to)?.refusal;
    assert.match(own?.help ?? "", /^move README\.txt out of the board folder, or, if Git does not ignore it, run a full sync/);
    git(board, ["reset", "-q", "--hard", from]);
    assert.equal(pullBoard(board).failure?.details?.reason, "path_taken");
    assert.equal(read(board, "readme.txt"), "ONE\n");
    assert.equal(status(board), "");
  });
});

/** A folder outside the board, holding `x.txt` and an empty folder, and the check that it is still exactly so. */
function outsideOf(topo: TwoCloneTopology): { outside: string; untouched(what: string): void } {
  const outside = path.join(topo.dir, "outside");
  mkdirSync(path.join(outside, "empty"), { recursive: true });
  writeFileSync(path.join(outside, "x.txt"), "SAME\n");
  const listed = () => (readdirSync(outside, { recursive: true }) as string[]).sort().map((name) => `${name} ${lstatSync(path.join(outside, name)).ino}`);
  const before = listed();
  return { outside, untouched: (what) => assert.deepEqual(listed(), before, what) };
}

test("move: nothing is created, replaced or removed through a link", posix, async () => {
  // Each: what is on the board first, where the link then is, and what the teammate does.
  type Files = Record<string, string | null>;
  const cases: Record<string, { first?: Files; link: string; then: Files }> = {
    "a new file in it": { link: "box", then: { "box/new.txt": "NEW\n" } },
    "a new file further down": { link: "a/box", then: { "a/box/deep/new.txt": "NEW\n" } },
    "a changed file in a folder that became it": { first: { "box/x.txt": "SAME\n" }, link: "box", then: { "box/x.txt": "NEW\n" } },
    "a deleted file in a folder that became it": { first: { "box/x.txt": "SAME\n" }, link: "box", then: { "box/x.txt": null } },
    "a file where a folder holding it is": { link: "box/empty", then: { box: "NEW\n" } },
  };
  for (const [what, { first = {}, link, then }] of Object.entries(cases)) {
    await withScene(({ topo, theirs, board, gitDir, push }) => {
      const { outside, untouched } = outsideOf(topo);
      const save = (files: Files): void => {
        for (const [file, text] of Object.entries(files)) {
          if (text !== null) mkdirSync(path.dirname(path.join(theirs, file)), { recursive: true });
          if (text === null) rmSync(path.join(theirs, file));
          else writeFileSync(path.join(theirs, file), text);
        }
      };
      save({ "always.txt": "1\n", ...first });
      push("first");
      assert.equal(pullBoard(board).updated, true);
      save({ "always.txt": "2\n", ...then });
      push("then");
      rmSync(path.join(board, link), { recursive: true, force: true });
      mkdirSync(path.dirname(path.join(board, link)), { recursive: true });
      symlinkSync(link.endsWith("empty") ? path.join(outside, "empty") : outside, path.join(board, link));
      const { updated, swallowed, failure } = pullBoard(board);
      assert.equal(updated, false, what);
      // Git itself refuses to replace a folder of my own that holds something, and names it.
      if (link === "box/empty") assert.match(failure?.message ?? "", /'box' would lose untracked files/, what);
      else assert.equal(failure?.details?.reason, "path_taken", `${what} ${swallowed}`);
      assert.equal(read(board, "always.txt"), "1\n", what);
      assert.ok(lstatSync(path.join(board, link)).isSymbolicLink(), what);
      assert.deepEqual(kept(gitDir), [], what);
      untouched(what);
    });
  }
});

test("move: a link that appears between two steps stops it, and one that leaves in the same move does not", posix, async () => {
  await withScene(({ topo, theirs, board, push }) => {
    const { outside, untouched } = outsideOf(topo);
    symlinkSync(outside, path.join(theirs, "link"));
    for (const folder of ["in", "out"]) mkdirSync(path.join(theirs, folder));
    for (const file of ["in/x.txt", "out/x.txt"]) writeFileSync(path.join(theirs, file), "SAME\n");
    push("first");
    assert.equal(pullBoard(board).updated, true);
    rmSync(path.join(theirs, "link"));
    mkdirSync(path.join(theirs, "link"));
    for (const file of ["a.txt", "in/x.txt", "link/x.txt"]) writeFileSync(path.join(theirs, file), "NEW\n");
    rmSync(path.join(theirs, "out"), { recursive: true });
    push("then");
    for (const folder of ["in", "out"]) {
      const undo = beforeChange(board, (count: number) => {
        if (count !== 1) return;
        renameSync(path.join(board, folder), path.join(topo.dir, "aside"));
        symlinkSync(outside, path.join(board, folder));
      });
      const { updated } = pullBoard(board);
      undo();
      assert.equal(updated, false, folder);
      untouched(folder);
      rmSync(path.join(board, folder));
      renameSync(path.join(topo.dir, "aside"), path.join(board, folder));
      assert.equal(status(board), "", folder);
    }
    assert.equal(pullBoard(board).updated, true);
    assert.equal(read(board, "link/x.txt"), "NEW\n");
    assert.equal(lstatSync(path.join(board, "link")).isDirectory(), true);
    untouched("the link left");
  });
});

test("settleStoppedMove: undoing goes through no link either", posix, async () => {
  await withStoppedMove(({ topo, board, stop }) => {
    const { outside, untouched } = outsideOf(topo);
    writeFileSync(path.join(outside, "x.txt"), LONG("NEW x"));
    stop(5);
    // It holds exactly what the move put there, and what it deleted is not there.
    rmSync(path.join(board, "plan"), { recursive: true });
    symlinkSync(outside, path.join(board, "plan"));
    settleStoppedMove(board);
    untouched("the arriving version");
    assert.ok(lstatSync(path.join(board, "plan")).isSymbolicLink());
    assert.equal(read(board, "gone.txt"), LONG("OLD gone.txt"), "and the rest goes back");
  });
  await withScene(({ topo, theirs, board, gitDir, push }) => {
    const { outside, untouched } = outsideOf(topo);
    mkdirSync(path.join(theirs, "box"));
    writeFileSync(path.join(theirs, "box/gone.txt"), "OLD\n");
    const from = push("old");
    assert.equal(pullBoard(board).updated, true);
    rmSync(path.join(theirs, "box"), { recursive: true });
    writeFileSync(path.join(theirs, "other.txt"), "NEW\n");
    const to = push("new");
    git(board, ["fetch", "-q", "origin"]);
    writeFileSync(path.join(gitDir, "superbee-move"), `${BOARD_BRANCH} ${from} ${to}\n`);
    rmSync(path.join(board, "box"), { recursive: true });
    symlinkSync(outside, path.join(board, "box"));
    settleStoppedMove(board);
    untouched("a file to put back");
  });
});

/** A commit on `parent` whose tree also has `file`, which no Git command would write. */
function commitWith(repo: string, parent: string, file: string): string {
  const blob = git(repo, ["hash-object", "-w", path.join(repo, "index.md")]).trim();
  const tree = (rows: Array<[mode: string, name: string, id: string]>): string => {
    const raw = path.join(path.dirname(repo), "tree");
    const order = ([mode, name]: [string, string, string]) => Buffer.from(mode === "40000" ? `${name}/` : name);
    writeFileSync(raw, Buffer.concat(rows.sort((a, b) => order(a).compare(order(b))).map(([mode, name, id]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]))));
    return git(repo, ["hash-object", "-t", "tree", "-w", "--literally", raw]).trim();
  };
  const names = file.split("/");
  let row: [string, string, string] = ["100644", names.pop()!, blob];
  for (const name of names.reverse()) row = ["40000", name, tree([row])];
  const rows = git(repo, ["ls-tree", "-z", parent]).split("\0").filter(Boolean).map((line): [string, string, string] => {
    const [meta = "", name = ""] = line.split("\t");
    const [mode = "", , id = ""] = meta.split(" ");
    return [mode.replace(/^0/, ""), name, id];
  });
  return git(repo, ["commit-tree", "-p", parent, "-m", "made by hand", tree([...rows, row])]).trim();
}

test("move: a path Git does not check out is neither written nor removed", posix, async () => {
  const names = [".git/hooks/x", ".git/hooks/absent", ".GIT/hooks/x", ".g\u200cit/hooks/x", "git~1/hooks/x", "tasks/.git/x", ".git", "../beside.txt", "tasks/../../beside.txt", "tasks/../index.md", "./index.md"];
  await withScene(({ topo, board: linked }) => {
    const standalone = path.join(topo.dir, "standalone");
    git(topo.dir, ["clone", "-q", "--branch", BOARD_BRANCH, topo.origin, standalone]);
    for (const board of [linked, standalone]) {
      // Git refuses these two disks' own spellings of `.git` everywhere only when told to.
      for (const disk of ["HFS", "NTFS"]) git(board, ["config", `core.protect${disk}`, "true"]);
      const beside = path.join(path.dirname(board), "beside.txt");
      const hook = path.join(git(board, ["rev-parse", "--absolute-git-dir"]).trim(), "hooks", "x");
      mkdirSync(path.dirname(hook), { recursive: true });
      for (const file of [beside, hook]) writeFileSync(file, readFileSync(path.join(board, "index.md")));
      const everything = () => [status(board), read(board, "index.md"), read(path.dirname(beside), "beside.txt"), read(path.dirname(hook), "x"), git(board, ["config", "--list", "--local"])];
      const before = everything();
      const base = git(board, ["rev-parse", "HEAD"]).trim();
      for (const name of names) {
        const bad = commitWith(board, base, name);
        // The same file otherwise would be the only thing that moves.
        const good = git(board, ["commit-tree", "-p", bad, "-m", "without it", `${base}^{tree}`]).trim();
        const changes: number[] = [];
        for (const [from, to] of [[base, bad], [bad, good]] as const) {
          git(board, ["update-ref", `refs/heads/${BOARD_BRANCH}`, from]);
          const undo = beforeChange(board, (count: number) => changes.push(count));
          let moved: ReturnType<typeof moveBoard> = null;
          let refused = false;
          try {
            moved = moveBoard(board, BOARD_BRANCH, from, to);
          } catch (error) {
            assert.match(String(error), /outside repository|invalid path/i, name);
            assert.doesNotMatch((error as { help?: string }).help ?? "", /move .* out of|disk space/, name);
            refused = true;
          } finally {
            undo();
          }
          // One that leaves and is not there needs no step, so the board may move past it.
          if (from === base) assert.ok(refused || moved, name);
          assert.notEqual(moved?.refusal?.details?.reason, "path_taken", `nobody is asked to make room for ${name}`);
          git(board, ["update-ref", `refs/heads/${BOARD_BRANCH}`, base]);
          assert.deepEqual(everything(), before, `${name} ${from === base ? "arriving" : "leaving"}`);
        }
        assert.deepEqual(changes, [], `no file step was taken: ${name}`);
      }
      rmSync(hook);
      rmSync(beside);
    }
  });
});

test("move: two arriving names that are one file on this disk replace nothing", posix, async (t) => {
  await withScene(({ theirs, board, topo }) => {
    writeFileSync(path.join(board, "probe"), "");
    const ignoresCase = existsSync(path.join(board, "PROBE"));
    rmSync(path.join(board, "probe"));
    if (!ignoresCase) return t.skip("this disk tells the two names apart");
    const { outside, untouched } = outsideOf(topo);
    const text = git(theirs, ["hash-object", "-w", path.join(theirs, "index.md")]).trim();
    writeFileSync(path.join(topo.dir, "target"), outside);
    const link = git(theirs, ["hash-object", "-w", path.join(topo.dir, "target")]).trim();
    for (const rows of [[`100644,${text},pair.txt`, `100644,${text},PAIR.txt`], [`120000,${link},box`, `100644,${text},BOX/x.txt`]]) {
      const before = git(board, ["rev-parse", "HEAD"]);
      for (const row of rows) git(theirs, ["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", row]);
      git(theirs, ["commit", "-q", "-m", "two in one"]);
      git(theirs, ["push", "-q", "origin", BOARD_BRANCH]);
      assert.equal(pullBoard(board).updated, false);
      assert.equal(git(board, ["rev-parse", "HEAD"]), before);
      assert.equal(status(board), "");
      untouched(rows[0]!);
      git(theirs, ["reset", "-q", "--hard", "HEAD~1"]);
      git(theirs, ["push", "-q", "-f", "origin", BOARD_BRANCH]);
    }
  });
});

test("move: a submodule's folder is made and kept, and the folder a command was started in stays", posix, async () => {
  await withScene(({ topo, theirs, board, push }) => {
    const sub = path.join(topo.dir, "sub");
    git(topo.dir, ["init", "-q", sub]);
    git(sub, ["commit", "-q", "--allow-empty", "-m", "sub"]);
    const module = `160000,${git(sub, ["rev-parse", "HEAD"]).trim()}`;
    mkdirSync(path.join(theirs, "here"));
    for (const file of ["swap", "here/only.txt"]) writeFileSync(path.join(theirs, file), "1\n");
    push("first");
    assert.equal(pullBoard(board).updated, true);
    const move = (message: string): void => {
      git(theirs, ["commit", "-q", "-m", message]);
      git(theirs, ["push", "-q", "origin", BOARD_BRANCH]);
    };
    git(theirs, ["rm", "-q", "--cached", "swap"]);
    git(theirs, ["update-index", "--add", "--cacheinfo", `${module},swap`, "--cacheinfo", `${module},added`]);
    git(theirs, ["rm", "-q", "here/only.txt"]);
    move("submodules");
    const started = process.cwd();
    process.chdir(path.join(board, "here"));
    try {
      assert.equal(pullBoard(board).updated, true);
      assert.ok(existsSync(path.join(board, "here")), "Git keeps that folder too");
    } finally {
      process.chdir(started);
    }
    for (const folder of ["swap", "added"]) assert.ok(lstatSync(path.join(board, folder)).isDirectory(), folder);
    assert.equal(status(board), "");

    // Work in a submodule's folder is not removed for a file of that name.
    git(path.join(board, "added"), ["init", "-q"]);
    writeFileSync(path.join(board, "added/work.txt"), "WORK\n");
    const inside = () => (readdirSync(path.join(board, "added"), { recursive: true }) as string[]).sort();
    const all = inside();
    git(theirs, ["rm", "-q", "--cached", "added"]);
    git(theirs, ["update-index", "--add", "--cacheinfo", `100644,${git(theirs, ["rev-parse", "HEAD:index.md"]).trim()},added`]);
    move("a file again");
    assert.equal(pullBoard(board).updated, false);
    assert.deepEqual(inside(), all, "nor any empty folder in it");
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
