// People and tools save files in the board folder while `superbee sync` runs, and take no lock. Each
// test here does something at an exact Git call of a sync, then looks for every text anyone wrote.
//
// The tests that repeat a sync act around each call that changes something a person could see. Any other
// leaves the same state for the next, so SUPERBEE_TEST_EVERY_GIT_CALL=1 covers those too, by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sync } from "../src/commands/sync.js";
import { list } from "../src/commands/list.js";
import { CliError } from "../src/errors.js";
import { isolatedUserEnv, withIsolatedUserEnv } from "./support/user-env.js";
import {
  BOARD_BRANCH,
  PRIVATE_BRANCH,
  commitBoard,
  git,
  gitTry,
  isMidRebase,
  makeTwoCloneTopology,
  plantPrivateBranch,
  pushBoard,
  wedgeMidRebase,
  withActionAtGitCall,
  type TwoCloneTopology,
} from "../../board-git/test/git-harness.js";

const posix = { skip: process.platform === "win32" };
const doc = (text: string): string => `---\ntype: Note\ntitle: t\n---\n${text}\n`;
const ONE = "tasks/seed-one.md";
const TWO = "tasks/seed-two.md";

interface Scene {
  topo: TwoCloneTopology;
  /** The board folder that syncs. */
  board: string;
  home: string;
  /** A file outside the board holding a document whose text is `LIVE`. */
  live: string;
}

/**
 * The teammate changed ONE and added notes/theirs. I changed ONE and notes/kept in one commit not yet
 * sent, so a sync replays a commit that both conflicts and carries another change.
 */
async function withConflict(body: (scene: Scene) => Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
  try {
    const { board } = topo.b;
    writeFileSync(path.join(topo.a.board, ONE), doc("THEIRS"));
    writeFileSync(path.join(topo.a.board, "notes/theirs.md"), doc("THEIR-NEW"));
    commitBoard(topo.a, "theirs");
    pushBoard(topo.a);
    writeFileSync(path.join(board, ONE), doc("MINE"));
    writeFileSync(path.join(board, "notes/kept.md"), doc("KEPT"));
    commitBoard(topo.b, "mine");
    const live = path.join(home, "live.md");
    writeFileSync(live, doc("LIVE"));
    await body({ topo, board, home, live });
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
}

async function runSync(scene: Pick<Scene, "board" | "home">, ...flags: string[]): Promise<{ out: string; err?: CliError }> {
  const chunks: string[] = [];
  try {
    await withIsolatedUserEnv(scene.home, () => sync(["--dir", scene.board, ...flags], { stdout: (s) => chunks.push(s), hookInstalled: () => true }));
    return { out: chunks.join("") };
  } catch (err) {
    if (err instanceof CliError) return { out: chunks.join(""), err };
    throw err;
  }
}

/** Saved conflict copies, as `[file, text]`; body-only companions left out. */
function savedCopies(home: string): [string, string][] {
  return (readdirSync(home, { recursive: true }) as string[])
    .filter((file) => file.includes("exports") && file.endsWith(".md") && !file.endsWith(".body.md"))
    .map((file) => [path.join(home, file), readFileSync(path.join(home, file), "utf8")]);
}

const boardHas = (board: string, file: string, text: string): boolean =>
  gitTry(board, ["show", `refs/heads/${BOARD_BRANCH}:${file}`]).stdout.includes(text);
const read = (board: string, file: string): string => (existsSync(path.join(board, file)) ? readFileSync(path.join(board, file), "utf8") : "");

/** Nothing sync uses on the way is left for a person to find. */
function assertTidy({ topo, board }: Scene): void {
  assert.equal(isMidRebase(topo.b), false);
  assert.equal(git(board, ["worktree", "list"]).trim().split("\n").length, 2, "only the code checkout and the board");
  assert.equal(existsSync(path.join(topo.b.root, ".git", "superbee-replay")), false);
}

/** Put one built scene back as it was, so a test can run a sync per Git call without rebuilding it. */
async function repeatable(scene: Scene): Promise<() => Promise<void>> {
  const { root } = scene.topo.b;
  const pristine = `${root}.pristine`;
  const [origin, pristineOrigin] = [scene.topo.origin, `${scene.topo.origin}.pristine`];
  if (!existsSync(pristine)) {
    await cp(root, pristine, { recursive: true, preserveTimestamps: true });
    await cp(origin, pristineOrigin, { recursive: true });
  }
  return async () => {
    for (const [from, to] of [[pristine, root], [pristineOrigin, origin]] as const) {
      rmSync(to, { recursive: true, force: true });
      await cp(from, to, { recursive: true, preserveTimestamps: true });
    }
    for (const entry of readdirSync(scene.home)) if (entry !== "live.md") rmSync(path.join(scene.home, entry), { recursive: true, force: true });
  };
}

/** A call that changes the board folder, its branch or origin. Those in the private checkout change none of them. */
const changes = (call = ""): boolean =>
  / (add -A|commit --no-verify|fetch --prune|worktree add|rebase|checkout|merge|read-tree|update-ref|push) /.test(`${call} `) && !/^-C \S*superbee-replay /.test(call);

/** Run `trial` with `act` right before, and right after, every Git call that changes something. */
async function atEachCall(scene: Scene, act: string, trial: (run: { err?: CliError; acted: number; where: string }) => void): Promise<void> {
  const reset = await repeatable(scene);
  await reset();
  const { calls } = await withActionAtGitCall(":", 0, () => runSync(scene));
  const every = process.env.SUPERBEE_TEST_EVERY_GIT_CALL !== undefined;
  const due = calls.map((_, index) => index + 1).filter((at) => every || changes(calls[at - 1]) || changes(calls[at - 2]));
  assert.ok(due.length > 8, "the sync ran through the shim");
  for (const at of due) {
    await reset();
    const run = await withActionAtGitCall(act, at, () => runSync(scene));
    trial({ ...(run.result.err ? { err: run.result.err } : {}), acted: run.acted, where: `before call ${at}: git ${run.calls[at - 1]}` });
  }
}

test("sync: a file saved before any Git call of a conflicting sync is kept, and so is everything else", posix, async () => {
  await withConflict(async (scene) => {
    const { board, home, live } = scene;
    for (const file of [ONE, TWO]) {
      await atEachCall(scene, `cat '${live}' > '${path.join(board, file)}'`, ({ err, acted, where: call }) => {
        const where = `${file} saved ${call}`;
        assert.equal(acted, 1, where);
        const report = `${err?.message} ${JSON.stringify(err?.details)}`;
        const copies = savedCopies(home);
        const named = (text: string) => copies.some(([copy, saved]) => saved.includes(text) && report.includes(copy));

        assert.equal(err?.exitCode, 5, `${where}: ${report}`);
        const inPlace = read(board, file).includes("LIVE");
        assert.ok(inPlace || (file === ONE && named("LIVE")), `the save is lost: ${where}`);
        assert.ok(boardHas(board, ONE, "THEIRS"), `the shared version is on the board: ${where}`);
        assert.ok(named("MINE") || named("LIVE"), `my version is saved and named: ${where}`);
        assert.equal(copies.length, 1, `one conflict, one copy: ${where}`);
        assert.ok(boardHas(board, "notes/kept.md", "KEPT") && read(board, "notes/kept.md").includes("KEPT"), `my other change stays on the board: ${where}`);
        assertTidy(scene);
      });
    }
  });
});

test("sync: a branch switch before any Git call of a conflicting sync publishes, moves and loses nothing", posix, async () => {
  await withConflict(async (scene) => {
    const { board, home, topo } = scene;
    // Git would let the move land on this branch: it already has one of the files the move writes, and
    // lacks the others just as the board does.
    const privateTip = plantPrivateBranch(board, { [ONE]: doc("THEIRS"), "private-note.md": "secret\n" });
    const before = git(topo.origin, ["for-each-ref"]);
    let switches = 0;
    await atEachCall(scene, `git -C '${board}' checkout -q ${PRIVATE_BRANCH}`, ({ where }) => {
      assert.equal(git(topo.origin, ["for-each-ref"]), before, `nothing is published: ${where}`);
      assert.equal(git(board, ["rev-parse", PRIVATE_BRANCH]).trim(), privateTip, `the other branch did not move: ${where}`);
      if (git(board, ["symbolic-ref", "--short", "HEAD"]).trim() === PRIVATE_BRANCH) {
        switches += 1;
        assert.equal(git(board, ["status", "--porcelain"]), "", `its files are its own: ${where}`);
      }
      const mine = boardHas(board, ONE, "MINE") || savedCopies(home).some(([, saved]) => saved.includes("MINE"));
      assert.ok(mine && boardHas(board, "notes/kept.md", "KEPT"), `the board's work is kept: ${where}`);
      assert.equal(git(board, ["log", "--format=", "--name-only", BOARD_BRANCH]).includes("private"), false, where);
      assertTidy(scene);
    });
    assert.ok(switches > 8, `the checkout switched ${switches} times`);
  });
});

test("sync: a branch changed without a checkout, and with no reflog, is noticed all the same", posix, async () => {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    const privateTip = plantPrivateBranch(board, { "private-note.md": "secret\n" });
    git(board, ["config", "core.logAllRefUpdates", "false"]);
    rmSync(path.join(topo.b.root, ".git", "logs"), { recursive: true, force: true });
    const reset = await repeatable(scene);
    const boardTip = git(board, ["rev-parse", BOARD_BRANCH]);
    const published = git(topo.origin, ["for-each-ref"]);
    const act = `git -C '${board}' symbolic-ref HEAD refs/heads/${PRIVATE_BRANCH}; git -C '${board}' reset -q --hard`;
    for (const at of [" rebase -X ", " rebase --continue ", " read-tree -n ", " read-tree -m -u ", " update-ref -m superbee "]) {
      await reset();
      const run = await withActionAtGitCall(act, at, () => runSync(scene));
      assert.ok(run.acted > 0, at);
      assert.equal(run.result.err?.details?.state, "board-branch-moved", `${at}: ${run.result.err?.message}`);
      assert.equal(git(board, ["rev-parse", BOARD_BRANCH]), boardTip, `the board has only its own commits: ${at}`);
      assert.equal(git(board, ["rev-parse", PRIVATE_BRANCH]).trim(), privateTip, at);
      assert.equal(git(board, ["status", "--porcelain"]), "", at);
      assert.equal(git(topo.origin, ["for-each-ref"]), published, at);
      assertTidy(scene);
    }
  });
});

test("sync: a switch seen before the move means Git never writes into the other branch's files", posix, async () => {
  await withConflict(async (scene) => {
    plantPrivateBranch(scene.board, { "private-note.md": "secret\n" });
    const run = await withActionAtGitCall(`git -C '${scene.board}' checkout -q ${PRIVATE_BRANCH}`, " cat-file blob ", () => runSync(scene));
    assert.equal(run.acted, 1);
    assert.equal(run.result.err?.details?.state, "board-branch-moved");
    assert.deepEqual(run.calls.filter((call) => / read-tree -n /.test(call) || / update-ref /.test(call)), []);
    assertTidy(scene);
  });
});

test("sync: someone who switches branch and commits during the move keeps that commit and every file", posix, async () => {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    // The branch lacks what the move writes just as the board does, so Git lets the move land on it.
    plantPrivateBranch(board, { "private-note.md": "secret\n", [ONE]: doc("THEIRS") });
    const reset = await repeatable(scene);
    const published = git(topo.origin, ["for-each-ref"]);
    const boardTip = git(board, ["rev-parse", BOARD_BRANCH]);
    const replaying = path.join(topo.b.root, ".git", "superbee-replay");
    const work = `[ -e '${replaying}' ] || [ -e '${board}/own.txt' ] || {
      cd '${board}' && git checkout -q ${PRIVATE_BRANCH} && echo mine > own.txt && echo changed >> private-note.md && git add own.txt private-note.md && git commit -qm own &&
      git rev-parse HEAD > '${scene.home}/own' && echo unsaved >> private-note.md; }`;
    // Right before Git writes the files, and right after.
    for (const at of [" read-tree -m -u ", " update-ref -m "]) {
      await reset();
      const { result, acted } = await withActionAtGitCall(work, at, () => runSync(scene));
      assert.ok(acted > 0, at);
      assert.equal(result.err?.details?.state, "board-branch-moved", `${at}: ${result.err?.message}`);
      const own = readFileSync(path.join(scene.home, "own"), "utf8").trim();
      assert.equal(git(board, ["rev-parse", PRIVATE_BRANCH]).trim(), own, `their commit is still the tip of their branch: ${at}`);
      assert.equal(git(board, ["symbolic-ref", "--short", "HEAD"]).trim(), PRIVATE_BRANCH, at);
      assert.equal(read(board, "own.txt"), "mine\n", at);
      assert.equal(read(board, "private-note.md"), "secret\nchanged\nunsaved\n", at);
      assert.equal(git(board, ["status", "--porcelain"]), " M private-note.md\n", `only their own edit is pending: ${at}`);
      assert.equal(git(board, ["rev-parse", BOARD_BRANCH]), boardTip, `the board keeps its commit: ${at}`);
      assert.equal(git(topo.origin, ["for-each-ref"]), published, at);
    }
  });
});

test("sync: a late switch gives the other branch back only files its owner has not touched since", posix, async () => {
  await withConflict(async (scene) => {
    const { board } = scene;
    const privateTip = plantPrivateBranch(board, { "private-note.md": "secret\n" });
    const reset = await repeatable(scene);
    const NEW = "notes/theirs.md";
    const once = path.join(scene.home, "once");
    // The move has just written ONE and NEW into their folder. They change NEW and leave ONE.
    for (const [what, act] of Object.entries({
      edit: `echo THEIR-EDIT >> ${NEW}`,
      stage: `echo THEIR-EDIT >> ${NEW} && git add ${NEW}`,
      commit: `echo THEIR-EDIT >> ${NEW} && git add ${NEW} && git commit -qm theirs -- ${NEW}`,
      delete: `rm ${NEW}`,
    })) {
      await reset();
      const run = await withActionAtGitCall(`[ -e '${once}' ] || { : > '${once}'; cd '${board}' && git checkout -q ${PRIVATE_BRANCH} && ${act}; }`, " update-ref -m superbee ", () => runSync(scene));
      assert.equal(run.result.err?.details?.state, "board-branch-moved", what);
      assert.equal(existsSync(path.join(board, NEW)), what !== "delete", what);
      if (what !== "delete") assert.match(read(board, NEW), /THEIR-NEW\nTHEIR-EDIT\n$/, what);
      assert.match(read(board, ONE), /MINE/, `the file they left alone is their branch's own again: ${what}`);
      assert.equal(git(board, ["diff", "--name-only", "HEAD", "--", ONE]), "", what);
      const tip = git(board, ["rev-parse", PRIVATE_BRANCH]).trim();
      if (what === "commit") assert.equal(git(board, ["log", "-1", "--format=%s %P", tip]).trim(), `theirs ${privateTip}`);
      else assert.equal(tip, privateTip, what);
      assert.ok(boardHas(board, ONE, "MINE"), `the board keeps its commit: ${what}`);
    }
  });
});

test("sync: a merge with the teammate's commit finished by hand stands, and is sent as it is", posix, async () => {
  await withConflict(async (scene) => {
    const { board, topo, home } = scene;
    git(board, ["fetch", "-q", "origin"]);
    assert.notEqual(gitTry(board, ["merge", `origin/${BOARD_BRANCH}`]).status, 0);
    writeFileSync(path.join(board, ONE), doc("MERGED"));
    git(board, ["add", "-A"]);
    git(board, ["commit", "-q", "-m", "merged by hand"]);
    const merge = git(board, ["rev-parse", "HEAD"]).trim();
    assert.equal((await runSync(scene)).err, undefined);
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), merge);
    assert.match(read(board, ONE), /MERGED/);
    assert.deepEqual(savedCopies(home), []);
  });
});

test("sync: a commit made by hand between the move and the branch update is kept", posix, async () => {
  await withConflict(async (scene) => {
    const { board } = scene;
    const act = `cd '${board}' && printf 'by hand\\n' > notes/hand.txt && git add notes/hand.txt && git commit -qm hand`;
    const run = await withActionAtGitCall(`[ -e '${board}/notes/hand.txt' ] || { ${act}; }`, " update-ref -m ", () => runSync(scene));
    assert.ok(run.acted > 0);
    assert.equal(run.result.err?.exitCode, 5, run.result.err?.message);
    assert.ok(boardHas(board, "notes/hand.txt", "by hand"));
    const copies = savedCopies(scene.home);
    assert.equal(copies.length, 1);
    assert.ok(copies[0]![1].includes("MINE") && run.result.err!.message.includes(copies[0]![0]), "my version is the one saved and named");
    assert.ok(boardHas(board, ONE, "THEIRS") && boardHas(board, "notes/kept.md", "KEPT"));
    assertTidy(scene);
  });
});

test("sync: a sync killed part way leaves a board folder the next one finishes, with every text kept", posix, async () => {
  const cli = path.resolve("../superbee/dist/superbee.mjs");
  await withConflict(async (scene) => {
    const { board, home } = scene;
    const reset = await repeatable(scene);
    // While the private checkout exists, and between moving the files and moving the branch.
    for (const at of [" rebase -X ", " update-ref -m "]) {
      await reset();
      const killed = await withActionAtGitCall("kill -9 $CALLER $PPID", at, () =>
        spawnSync("node", [cli, "sync", "--dir", board], { env: isolatedUserEnv(home, { PATH: process.env.PATH }) }));
      assert.equal(killed.result.signal, "SIGKILL", at);
      assert.equal(isMidRebase(scene.topo.b), false, at);

      const { err, out } = await runSync(scene);
      assert.equal(err?.exitCode, 5, `${at}: ${err?.message ?? out}`);
      const copies = savedCopies(home);
      assert.equal(copies.length, 1, at);
      assert.ok(copies[0]![1].includes("MINE") && err!.message.includes(copies[0]![0]), `my version is saved and named: ${at}`);
      assert.ok(boardHas(board, ONE, "THEIRS") && boardHas(board, "notes/kept.md", "KEPT"), at);
      assertTidy(scene);
      assert.equal((await runSync(scene)).err, undefined, at);
    }
  });
});

test("sync: when saves never stop, it gives up after five tries with the newest save in place", posix, async () => {
  await withConflict(async (scene) => {
    const { board, home } = scene;
    const save = `n=$(cat '${home}/n' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${home}/n'; { cat '${scene.live}'; echo "save $n"; } > '${path.join(board, ONE)}'`;
    const run = await withActionAtGitCall(save, " read-tree -n ", () => runSync(scene));
    assert.equal(run.result.err?.exitCode, 1);
    assert.equal(run.result.err?.details?.reason, "folder_kept_changing");
    assert.match(run.result.err!.message, /^Committed to the board locally\. Your work is saved\. files in the board folder kept changing while sync ran, so it stopped before updating them \(5 attempts\); nothing was overwritten$/);
    assert.match(read(board, ONE), /save 5/);
    assert.deepEqual(savedCopies(home), []);
    assert.equal((await runSync(scene)).err?.exitCode, 5, "the next sync finishes");
  });
});

test("sync: a move that may have written part of a file commits nothing", posix, async () => {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    // Git stops half way through writing a file, as on a full disk.
    const before = git(topo.origin, ["for-each-ref"]);
    const replaying = path.join(topo.b.root, ".git", "superbee-replay");
    const torn = doc("THEIRS").slice(0, 15);
    const run = await withActionAtGitCall(`[ -e '${replaying}' ] || printf '%s' '${torn}' > '${path.join(board, ONE)}'`, " read-tree -m -u ", () => runSync(scene));
    assert.equal(run.result.err?.exitCode, 1);
    assert.equal(run.result.err?.details?.reason, "move_failed");
    assert.equal(read(board, ONE), torn);
    assert.notEqual(gitTry(board, ["cat-file", "-e", git(board, ["hash-object", ONE]).trim()]).status, 0, "no commit holds the damaged file");
    assert.ok(boardHas(board, ONE, "MINE"));
    assert.equal(git(topo.origin, ["for-each-ref"]), before);
  });
});

test("sync: a document saved mid-sync with broken frontmatter is left in place, not committed", posix, async () => {
  await withConflict(async (scene) => {
    const { board } = scene;
    const broken = "---\\ntitle: a: b: c\\n---\\nLIVE\\n";
    const run = await withActionAtGitCall(`printf '%b' '${broken}' > '${path.join(board, ONE)}'`, " fetch --prune ", () => runSync(scene));
    assert.equal(run.acted, 1);
    assert.equal(run.result.err?.exitCode, 5, run.result.err?.message);
    assert.match(run.result.err!.message, /tasks\/seed-one\.md changed while sync ran and its YAML frontmatter does not parse, so sync left it in place and did not pull/);
    assert.match(read(board, ONE), /LIVE/);
    assert.ok(boardHas(board, ONE, "MINE"));
  });
});

test("sync: a person's hooks do not run for the replay or the move", posix, async () => {
  await withConflict(async (scene) => {
    const { root } = scene.topo.b;
    const log = path.join(scene.home, "hooks");
    writeFileSync(log, "");
    for (const hook of ["pre-rebase", "post-checkout", "post-rewrite", "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-merge"]) {
      writeFileSync(path.join(root, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> '${log}'\nexit 1\n`, { mode: 0o755 });
    }
    assert.equal((await runSync(scene)).err?.exitCode, 5);
    assert.equal(readFileSync(log, "utf8"), "");
    assert.ok(boardHas(scene.board, ONE, "THEIRS"));
  });
});

/** The commands a refusal's help shows, in order. */
const commandsIn = (help: string | undefined): string[] => [...(help ?? "").matchAll(/`(git [^`]+)`/g)].map((match) => match[1]!);

test("sync: a rebase in the board folder is refused, and following the message gets every document through", posix, async () => {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-live home-"));
  try {
    const { board } = topo.b;
    // As an older version left it: killed at a conflict, with the marker it kept beside the rebase.
    await wedgeMidRebase(topo);
    writeFileSync(path.join(topo.b.root, ".git", "worktrees", path.basename(git(board, ["rev-parse", "--git-dir"]).trim()), "superbee-sync-rebase"), "1\n");
    writeFileSync(path.join(board, TWO), doc("EDITED SINCE"));
    const stopped = git(board, ["rev-parse", "HEAD"]);

    for (const flags of [[], ["--pull-only"]]) {
      const { err } = await runSync({ board, home }, ...flags);
      assert.equal(err?.exitCode, 5);
      assert.equal(err?.details?.reason, "rebase_in_progress");
      assert.equal(err?.message, `a git rebase is in progress in ${board}; sync stopped and left it as it is`);
      assert.match(err?.help ?? "", /^first copy any file you edited in the folder since the rebase began to somewhere else, because the next command discards those edits; then run `git /);
      assert.equal(git(board, ["rev-parse", "HEAD"]), stopped);
      assert.match(read(board, TWO), /EDITED SINCE/, "sync itself discards nothing");
    }

    const { err } = await runSync({ board, home });
    const copied = read(board, TWO);
    execFileSync("sh", ["-c", commandsIn(err?.help)[0]!], { cwd: home });
    writeFileSync(path.join(board, TWO), copied);
    const again = await runSync({ board, home });
    assert.match(again.err?.message ?? "", /teammate's version kept/, "the conflict the older version was killed in is now settled");
    assert.equal((await runSync({ board, home })).err, undefined);
    assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${TWO}`]), /EDITED SINCE/);
    assert.ok(savedCopies(home).some(([, saved]) => saved.includes("changed by B")));
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
});

test("sync: a rebase someone left by a checkout is dropped by the command shown, with no file changed", posix, async () => {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
  try {
    const { board } = topo.b;
    await wedgeMidRebase(topo);
    git(board, ["checkout", "-q", "-f", BOARD_BRANCH]);
    writeFileSync(path.join(board, TWO), doc("EDITED SINCE"));
    const { err } = await runSync({ board, home });
    assert.equal(err?.details?.reason, "rebase_in_progress");
    const [command, ...more] = commandsIn(err?.help);
    assert.match(command!, / rebase --quit$/);
    assert.deepEqual(more, []);
    execFileSync("sh", ["-c", command!]);
    assert.match(read(board, TWO), /EDITED SINCE/);
    await runSync({ board, home });
    assert.equal((await runSync({ board, home })).err, undefined);
    assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${TWO}`]), /EDITED SINCE/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
});

test("sync: a rebase a person starts at any Git call is never finished, committed into or published", posix, async () => {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    const started = path.join(scene.home, "started");
    const act = `cd '${board}' && git fetch -q && git rebase origin/${BOARD_BRANCH} >/dev/null 2>&1; [ -d "$(git rev-parse --git-dir)/rebase-merge" ] && git rev-parse HEAD > '${started}'`;
    const before = git(topo.origin, ["for-each-ref"]);
    let rebases = 0;
    await atEachCall(scene, act, ({ err, where }) => {
      if (!existsSync(started)) return;
      rebases += 1;
      assert.equal(err?.details?.reason, "rebase_in_progress", where);
      assert.equal(isMidRebase(topo.b), true, `the rebase is still theirs: ${where}`);
      assert.equal(git(board, ["rev-parse", "HEAD"]).trim(), readFileSync(started, "utf8").trim(), `no commit landed in it: ${where}`);
      assert.equal(git(topo.origin, ["for-each-ref"]), before, where);
    });
    assert.ok(rebases > 5, `a rebase started ${rebases} times`);
  });
});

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
      assert.equal(err?.message, "a teammate added plan.local, and the board folder already has a file there that Git ignores; sync did not overwrite it, so nothing was pulled");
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
