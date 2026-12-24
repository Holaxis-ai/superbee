// People and tools save files in the board folder while `superbee sync` runs, and take no lock. Each
// test here does something at an exact Git call of a sync, then looks for every text anyone wrote.
//
// The tests that repeat a sync act around each call that changes something a person could see. Any other
// leaves the same state for the next, so SUPERBEE_TEST_EVERY_GIT_CALL=1 covers those too, by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { maybeAutoPull } from "../src/autopull.js";
import { docUpdate } from "../src/commands/doc/update.js";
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
  stopGitAtFile,
  wedgeMidRebase,
  withActionAtGitCall,
} from "../../board-git/test/git-harness.js";
import { ONE, TWO, doc, posix, read, runSync, withConflict, type Scene } from "./support/sync-scene.js";
import { beforeChange } from "../../board-git/test/before-change.mjs";

/** Saved conflict copies, as `[file, text]`; body-only companions left out. */
function savedCopies(home: string): [string, string][] {
  return (readdirSync(home, { recursive: true }) as string[])
    .filter((file) => file.includes("exports") && file.endsWith(".md") && !file.endsWith(".body.md"))
    .map((file) => [path.join(home, file), readFileSync(path.join(home, file), "utf8")]);
}

const boardHas = (board: string, file: string, text: string): boolean =>
  gitTry(board, ["show", `refs/heads/${BOARD_BRANCH}:${file}`]).stdout.includes(text);
/** The commands a refusal's help shows, in order. */
const commandsIn = (help: string | undefined): string[] => [...(help ?? "").matchAll(/`(git [^`]+)`/g)].map((match) => match[1]!);

/** Nothing sync uses on the way is left for a person to find. */
function assertTidy({ topo, board }: Scene): void {
  assert.equal(isMidRebase(topo.b), false);
  assert.equal(git(board, ["worktree", "list"]).trim().split("\n").length, 2, "only the code checkout and the board");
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

/** A call that changes the board folder, its branch or origin, or that merges, which changes none of them. */
const changes = (call = ""): boolean => / (add -A|fetch --prune|merge-base --all|merge-tree|commit-tree|read-tree|update-ref|push) /.test(`${call} `);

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
    for (const at of [" merge-base --all ", " merge-tree ", " --index-info", " commit-tree ", " read-tree -m ", "superbee-move.d/arriving", " update-ref -m superbee "]) {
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
    const run = await withActionAtGitCall(`git -C '${scene.board}' checkout -q ${PRIVATE_BRANCH}`, `:${ONE}`, () => runSync(scene));
    assert.equal(run.acted, 1);
    assert.equal(run.result.err?.details?.state, "board-branch-moved");
    assert.deepEqual(run.calls.filter((call) => /superbee-move/.test(call) || / update-ref /.test(call)), []);
    execFileSync("sh", ["-c", commandsIn(run.result.err?.help)[0]!], { stdio: "pipe" });
    assert.match((await runSync(scene)).err?.message ?? "", /teammate's version kept/, "the command it shows brings the board back");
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
    const work = `[ -e '${board}/own.txt' ] || {
      cd '${board}' && git checkout -q ${PRIVATE_BRANCH} && echo mine > own.txt && echo changed >> private-note.md && git add own.txt private-note.md && git commit -qm own &&
      git rev-parse HEAD > '${scene.home}/own' && echo unsaved >> private-note.md; }`;
    // Right before Git writes the files, and right after.
    for (const at of ["superbee-move.d/arriving", " update-ref -m "]) {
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
    // Sync's own message gives the commands; they take in whatever else was edited meanwhile.
    writeFileSync(path.join(board, TWO), doc("EDITED DURING THE MERGE"));
    writeFileSync(path.join(board, "notes/fresh.md"), doc("NEW DURING THE MERGE"));
    const [add, commit] = commandsIn((await runSync(scene)).err?.help);
    for (const command of [add!, commit!]) execFileSync("sh", ["-c", command], { env: { ...process.env, GIT_AUTHOR_NAME: "m", GIT_AUTHOR_EMAIL: "m@example.invalid", GIT_COMMITTER_NAME: "m", GIT_COMMITTER_EMAIL: "m@example.invalid" }, stdio: "pipe" });
    const merge = git(board, ["rev-parse", "HEAD"]).trim();
    assert.equal((await runSync(scene)).err, undefined);
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), merge);
    assert.match(read(board, ONE), /MERGED/);
    assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${TWO}`]), /EDITED DURING THE MERGE/);
    assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:notes/fresh.md`]), /NEW DURING THE MERGE/);
    assert.deepEqual(savedCopies(home), []);
  });
});

test("sync: a commit made by hand at any step of the merge or the move is kept", posix, async () => {
  await withConflict(async (scene) => {
    const { board } = scene;
    const reset = await repeatable(scene);
    const act = `cd '${board}' && printf 'by hand\\n' > notes/hand.txt && git add notes/hand.txt && git commit -qm hand`;
    for (const at of [" merge-base --all ", " merge-tree ", " --index-info", " commit-tree ", `:${ONE}`, "superbee-move.d/arriving", " update-ref -m "]) {
      await reset();
      const run = await withActionAtGitCall(`[ -e '${board}/notes/hand.txt' ] || { ${act}; }`, at, () => runSync(scene));
      assert.ok(run.acted > 0, at);
      assert.equal(run.result.err?.exitCode, 5, `${at}: ${run.result.err?.message}`);
      assert.ok(boardHas(board, "notes/hand.txt", "by hand"), at);
      const copies = savedCopies(scene.home);
      assert.equal(copies.length, 1, at);
      assert.ok(copies[0]![1].includes("MINE") && run.result.err!.message.includes(copies[0]![0]), `my version is the one saved and named: ${at}`);
      assert.ok(boardHas(board, ONE, "THEIRS") && boardHas(board, "notes/kept.md", "KEPT"), at);
      assertTidy(scene);
    }
  });
});

test("sync: a sync killed part way leaves a board folder the next one finishes, with every text kept", posix, async () => {
  const cli = path.resolve("../superbee/dist/superbee.mjs");
  await withConflict(async (scene) => {
    const { board, home } = scene;
    const reset = await repeatable(scene);
    // At each step of the merge, and between moving the files and moving the branch.
    for (const at of [" merge-base --all ", " merge-tree ", " --index-info", " commit-tree ", `:${ONE}`, " update-ref -m "]) {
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
    const run = await withActionAtGitCall(save, " rev-list --left-right ", () => runSync(scene));
    assert.equal(run.result.err?.exitCode, 1);
    assert.equal(run.result.err?.details?.reason, "folder_kept_changing");
    assert.match(run.result.err!.message, /^Committed to the board locally\. Your work is saved\. files in the board folder kept changing while sync ran, so it stopped before updating them \(5 attempts\); nothing was overwritten$/);
    assert.match(read(board, ONE), /save 5/);
    assert.deepEqual(savedCopies(home), []);
    assert.equal((await runSync(scene)).err?.exitCode, 5, "the next sync finishes");
  });
});

const LONG = (first: string): string => doc(`${first}\n${"the rest of a long document\n".repeat(400)}`);
/** In the order a move takes them: what the teammate deletes, then what arrives. */
const MOVING = ["notes/gone.md", "notes/a.md", "notes/b.md", "notes/new.md", "tasks/c.md"];

const runDocUpdate = (scene: Pick<Scene, "home" | "board">, file: string) =>
  withIsolatedUserEnv(scene.home, () => docUpdate([file.replace(/\.md$/, ""), "--title", "RETITLED", "--dir", scene.board], { stdout: () => {} }));

/** The teammate changes a, b and c, deletes one and adds one. With `mine` I have a commit to send, which conflicts about another document. */
async function withMove(mine: boolean, body: (scene: Scene & { reset(): Promise<void>; push(text: string): void }) => Promise<void>): Promise<void> {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    const theirs = topo.a.board;
    const push = (text: string): void => {
      for (const file of MOVING.slice(1)) writeFileSync(path.join(theirs, file), LONG(`${text} ${file}`));
      commitBoard(topo.a, text);
      pushBoard(topo.a);
    };
    git(theirs, ["reset", "-q", "--hard", "HEAD~1"]);
    git(theirs, ["push", "-q", "-f", "origin", BOARD_BRANCH]);
    writeFileSync(path.join(theirs, "notes/gone.md"), LONG("OLD notes/gone.md"));
    push("OLD");
    rmSync(path.join(theirs, "notes/new.md"));
    commitBoard(topo.a, "not yet");
    pushBoard(topo.a);
    const own = git(board, ["rev-parse", "HEAD"]).trim();
    git(board, ["fetch", "-q", "origin"]);
    git(board, ["reset", "-q", "--hard", `origin/${BOARD_BRANCH}`]);
    git(board, ["clean", "-qfd"]);
    if (mine) git(board, ["cherry-pick", own]);
    rmSync(path.join(theirs, "notes/gone.md"));
    if (mine) writeFileSync(path.join(theirs, ONE), doc("THEIRS"));
    push("NEW");
    await body({ ...scene, reset: await repeatable(scene), push });
  });
}

const CLI = path.resolve("../superbee/dist/superbee.mjs");
const BEFORE_CHANGE = new URL("../../board-git/test/before-change.mjs", import.meta.url).href;

/** Run a command as a person does, killed with everything it started at one change to `target`, or when it ends. */
function killedBefore(scene: Scene, target: string, nth: number, ...args: string[]): NodeJS.Signals | null {
  return spawnSync("node", ["--import", BEFORE_CHANGE, CLI, ...args, "--dir", scene.board], {
    env: isolatedUserEnv(scene.home, { PATH: process.env.PATH, STOP_BEFORE: JSON.stringify({ target, nth }) }),
  }).signal;
}

test("sync: killed at any step of moving the folder, it leaves whole files, and the next command shares and loses nothing", posix, async () => {
  await withMove(true, async (scene) => {
    const { board, topo, home, reset, push } = scene;
    const gitDir = path.resolve(board, git(board, ["rev-parse", "--git-dir"]).trim());
    const kill = (at: number | string) => withActionAtGitCall("kill -9 $CALLER $PPID", at, () => killedBefore(scene, home, 0, "sync"));
    await reset();
    const { calls } = await withActionAtGitCall(":", 0, () => runSync(scene));
    const refMoved = calls.findIndex((call) => / update-ref -m superbee /.test(call)) + 1;
    const stops: Record<string, () => unknown> = {
      "while Git prepares the files": () => kill("superbee-move.d/arriving"),
      ...Object.fromEntries(Array.from({ length: MOVING.length + 1 }, (_, index) => [`before change ${index + 1}`, () => killedBefore(scene, board, index + 1, "sync")])),
      "before the index is replaced": () => kill(" read-tree -m -i "),
      "before the branch moves": () => kill(refMoved),
      "after the branch has moved": () => kill(refMoved + 1),
    };
    const every = process.env.SUPERBEE_TEST_EVERY_GIT_CALL !== undefined;
    for (const [where, stop] of Object.entries(stops)) {
      if (!every && /change [1356]$/.test(where)) continue;
      for (const inRepair of where === "before change 4" ? (every ? [0, 1, 2, 3, 4] : [0, 1, 3]) : [0]) {
        const at = `${where}${inRepair ? `, and the repair before its change ${inRepair}` : ""}`;
        await reset();
        const signal = await stop();
        assert.equal(typeof signal === "object" && signal !== null ? (signal as { result: unknown }).result : signal, "SIGKILL", at);
        for (const file of MOVING) {
          const text = read(board, file);
          assert.ok([LONG(`OLD ${file}`), LONG(`NEW ${file}`), ""].includes(text), `${file} is whole: ${at}`);
        }
        if (inRepair) assert.equal(killedBefore(scene, board, inRepair, "sync"), "SIGKILL", at);
        // The teammate changes the same documents again before I come back.
        git(topo.a.board, ["fetch", "-q", "origin"]);
        git(topo.a.board, ["reset", "-q", "--hard", `origin/${BOARD_BRANCH}`]);
        push("AGAIN");
        const { err } = await runSync(scene);
        const moved = where.startsWith("after");
        assert.equal(err?.exitCode, moved ? undefined : 5, `${at}: ${err?.message}`);
        assert.equal((await runSync(scene)).err, undefined, at);
        for (const file of MOVING.slice(1)) {
          assert.equal(read(board, file), LONG(`AGAIN ${file}`), `${file}: ${at}`);
          assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]), LONG(`AGAIN ${file}`), `${file} on the shared board: ${at}`);
        }
        assert.equal(existsSync(path.join(board, "notes/gone.md")), false, at);
        // Killed after the branch moved, the copy was already saved; otherwise the conflict is found again.
        assert.deepEqual([...new Set(savedCopies(home).map(([, text]) => text))], [doc("MINE")], `only what I wrote is saved: ${at}`);
        assert.deepEqual(git(topo.origin, ["diff", "--name-only", git(topo.a.board, ["rev-parse", "HEAD"]).trim(), BOARD_BRANCH]), "notes/kept.md\n", `only what I wrote is sent: ${at}`);
        assert.equal(git(board, ["status", "--porcelain"]), "", at);
        assert.deepEqual(readdirSync(gitDir).filter((name) => name.startsWith("superbee-")), [], at);
      }
    }
  });
});

test("sync: a file saved between two steps of the move joins the board, and everything still arrives", posix, async () => {
  await withMove(true, async (scene) => {
    const { board, topo, home, reset } = scene;
    for (const [file, at] of [["notes/b.md", 2], ["tasks/c.md", 4], [TWO, 3], ["notes/fresh.md", 4]] as const) {
      await reset();
      let saved = false;
      const undo = beforeChange(board, (count) => {
        if (count !== at || saved) return;
        saved = true;
        writeFileSync(path.join(board, file), doc("LIVE"));
      });
      let err: CliError | undefined;
      try {
        err = (await runSync(scene)).err;
      } finally {
        undo();
      }
      assert.ok(saved, file);
      assert.equal(err?.exitCode, 5, `${file}: ${err?.message}`);
      const copies = savedCopies(home).map(([, text]) => text);
      const conflicts = file === "notes/b.md" || file === "tasks/c.md";
      assert.deepEqual(copies.sort(), conflicts ? [doc("LIVE"), doc("MINE")] : [doc("MINE")], file);
      if (!conflicts) assert.equal(read(board, file), doc("LIVE"), file);
      assert.equal((await runSync(scene)).err, undefined, file);
      if (!conflicts) assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]), doc("LIVE"), file);
      for (const arrived of MOVING.slice(1)) assert.equal(read(board, arrived), LONG(`NEW ${arrived}`), `${arrived}, with ${file}`);
    }
  });
});

test("sync: after a stop the next command of any kind finds the last commit, and what a person has done since", posix, async () => {
  await withMove(false, async (scene) => {
    const { board, topo, home, reset } = scene;
    const stop = async () => {
      await reset();
      assert.equal(killedBefore(scene, board, 5, "sync", "--pull-only"), "SIGKILL");
      assert.equal(read(board, "notes/b.md"), LONG("NEW notes/b.md"));
    };
    await stop();
    await runDocUpdate(scene, "notes/b.md");
    assert.match(read(board, "notes/b.md"), /title: RETITLED[^]*OLD notes\/b\.md/, "a command changes the last commit's version");
    assert.equal(read(board, "notes/a.md"), LONG("OLD notes/a.md"), "and everything else is back");
    assert.equal(existsSync(path.join(board, "notes/new.md")), false);
    assert.equal((await runSync(scene)).err, undefined);
    const shared = git(topo.origin, ["show", `${BOARD_BRANCH}:notes/b.md`]);
    assert.match(shared, /title: RETITLED[^]*NEW notes\/b\.md/, "my change and the teammate's are both there");
    assert.equal(shared.match(/the rest of a long document/g)?.length, 400);

    await stop();
    await withIsolatedUserEnv(home, () => maybeAutoPull(board, { env: {} }));
    assert.equal(git(board, ["status", "--porcelain"]), "", "a background pull settles it and goes on");
    assert.equal(read(board, "tasks/c.md"), LONG("NEW tasks/c.md"));

    // Deleting, renaming, shortening or emptying a document that had arrived is a change like any other.
    await stop();
    rmSync(path.join(board, "notes/a.md"));
    renameSync(path.join(board, "notes/b.md"), path.join(board, "notes/renamed.md"));
    writeFileSync(path.join(board, "notes/new.md"), "");
    writeFileSync(path.join(board, "tasks/c.md"), LONG("OLD tasks/c.md").slice(0, 2000));
    const { err } = await runSync(scene);
    assert.equal(err?.exitCode, 5, err?.message);
    assert.match(err!.message, /doc notes\/a . teammate's version kept \(your side deleted it[^]*doc notes\/b . teammate's version kept \(your side deleted it/);
    assert.equal(git(board, ["show", "HEAD:notes/renamed.md"]), LONG("NEW notes/b.md"), "the new name is kept");
    // Their change to the top and mine to the end go together.
    assert.equal(git(board, ["show", "HEAD:tasks/c.md"]), LONG("NEW tasks/c.md").slice(0, 2000));
  });
});

test("sync: a move that fails is undone, and when even that fails the next command finishes undoing it", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withMove(false, async (scene) => {
    const { board, topo, reset } = scene;
    const before = git(topo.origin, ["for-each-ref"]);
    // Git fails while it prepares the files: nothing in the folder was touched.
    await reset();
    const full = await withActionAtGitCall("kill -TERM $PPID", "superbee-move.d/arriving", () => runSync(scene));
    assert.equal(full.result.err?.details?.reason, "move_failed", full.result.err?.message);
    assert.equal(git(board, ["status", "--porcelain"]), "");

    // The last folder cannot be written to; then neither can the one that was already done.
    for (const undoFails of [false, true]) {
      await reset();
      execFileSync("chmod", ["555", path.join(board, "tasks")]);
      const undo = beforeChange(board, (count) => {
        if (undoFails && count === MOVING.length) execFileSync("chmod", ["555", path.join(board, "notes")]);
      });
      try {
        const { err } = await runSync(scene);
        undo();
        assert.equal(err?.exitCode, 1, err?.message);
        assert.equal(err?.details?.reason, "move_failed");
        assert.match(err!.help ?? "", /make sure the board folder can be written to; then re-run sync\. Every file in the folder is whole$/);
        assert.equal(git(board, ["status", "--porcelain"]) === "", !undoFails);
        if (undoFails) {
          assert.match(err!.message, /could not undo that: EACCES/);
          await assert.rejects(runDocUpdate(scene, TWO), /could not undo that/, "nothing is built on half a move");
        }
      } finally {
        undo();
        for (const folder of ["tasks", "notes"]) execFileSync("chmod", ["755", path.join(board, folder)]);
      }
      assert.equal(git(topo.origin, ["for-each-ref"]), before);
      assert.equal((await runSync(scene)).err, undefined);
      for (const file of MOVING.slice(1)) assert.equal(read(board, file), LONG(`NEW ${file}`));
      assert.equal(git(topo.origin, ["for-each-ref"]), before, "nothing of the teammate's was sent as mine");
    }
  });
});

test("sync: after a stopped update, a merge a person began keeps everything the teammate wrote, whatever command comes next", posix, async () => {
  await withMove(true, async (scene) => {
    const { board, topo, home, reset } = scene;
    const next: [string, () => Promise<unknown>][] = [
      ["sync", () => runSync(scene)],
      ["a document write", () => runDocUpdate(scene, TWO)],
      ["a background pull", () => withIsolatedUserEnv(home, () => maybeAutoPull(board, { env: {} }))],
    ];
    for (const [what, command] of next) {
      await reset();
      assert.equal(killedBefore(scene, board, 3, "sync"), "SIGKILL");
      git(board, ["add", "-A"]);
      git(board, ["commit", "-qm", "wip"]);
      assert.notEqual(gitTry(board, ["merge", `origin/${BOARD_BRANCH}`]).status, 0);
      await command();
      writeFileSync(path.join(board, ONE), doc("MERGED"));
      const { err } = await runSync(scene);
      assert.equal(err?.details?.reason, "unfinished_git_operation", `${what}: ${err?.message}`);
      for (const line of commandsIn(err!.help).slice(0, 2)) execFileSync("sh", ["-c", line], { env: { ...process.env, GIT_AUTHOR_NAME: "m", GIT_AUTHOR_EMAIL: "m@example.invalid", GIT_COMMITTER_NAME: "m", GIT_COMMITTER_EMAIL: "m@example.invalid" }, stdio: "pipe" });
      assert.equal((await runSync(scene)).err, undefined, what);
      const shared = (file: string) => gitTry(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]).stdout;
      for (const file of MOVING.slice(1)) assert.equal(shared(file), LONG(`NEW ${file}`), `${file} after ${what}`);
      assert.equal(shared("notes/gone.md"), "", what);
      assert.equal(shared(ONE), doc("MERGED"), what);
      assertTidy(scene);
    }
  });
});

test("sync: the copy of my version stays until the folder is really back, and when only the last clean-up fails", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withMove(true, async (scene) => {
    const { board, home, reset } = scene;
    const mine = read(board, ONE);
    const copies = () => savedCopies(home).filter(([, text]) => text === mine).length;
    const record = path.join(path.resolve(board, git(board, ["rev-parse", "--git-dir"]).trim()), "superbee-move");
    // The board has moved, and only the record cannot be removed.
    let failed = 0;
    let undo = beforeChange(record, () => {
      if (!existsSync(record)) return;
      failed += 1;
      throw Object.assign(new Error("EBUSY: made up"), { code: "EBUSY" });
    });
    try {
      assert.equal((await runSync(scene)).err?.exitCode, 5);
    } finally {
      undo();
    }
    assert.equal(failed, 1);
    assert.equal(copies(), 1);
    assert.equal((await runSync(scene)).err, undefined);
    assert.equal(existsSync(record), false);
    assert.equal(copies(), 1);

    // The update fails and cannot be undone either.
    await reset();
    undo = beforeChange(board, (count: number) => {
      if (count === 3) execFileSync("chmod", ["555", path.join(board, "notes"), path.join(board, "tasks")]);
    });
    try {
      assert.equal((await runSync(scene)).err?.details?.reason, "move_failed");
    } finally {
      undo();
      execFileSync("chmod", ["755", path.join(board, "notes"), path.join(board, "tasks")]);
    }
    assert.equal(existsSync(record), true);
    assert.equal(copies(), 1, "the folder may hold the teammate's version by now");
  });
});

test("sync: a repeated conflict is settled when Git is set to remember resolutions", posix, async () => {
  for (const act of ["save", "kill"] as const) {
    await withConflict(async (scene) => {
      const { board, home, live } = scene;
      for (const key of ["rerere.enabled", "rerere.autoUpdate"]) git(board, ["config", key, "true"]);
      const once = `[ -e '${home}/once' ] || { : > '${home}/once'; ${act === "save" ? `cat '${live}' > '${path.join(board, ONE)}'` : "kill -9 $CALLER $PPID"}; }`;
      const cli = path.resolve("../superbee/dist/superbee.mjs");
      const first = await withActionAtGitCall(once, "superbee-move.d/arriving", async () => act === "save" ? (await runSync(scene)).err?.exitCode
        : spawnSync("node", [cli, "sync", "--dir", board], { env: isolatedUserEnv(home, { PATH: process.env.PATH }) }).signal);
      assert.equal(first.result, act === "save" ? 5 : "SIGKILL");
      if (act === "kill") assert.equal((await runSync(scene)).err?.exitCode, 5);
      assert.ok(savedCopies(home).some(([, saved]) => saved.includes(act === "save" ? "LIVE" : "MINE")), act);
      assert.ok(boardHas(board, ONE, "THEIRS") && boardHas(board, "notes/kept.md", "KEPT"), act);
      assert.equal((await runSync(scene)).err, undefined, act);
    });
  }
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

test("sync: a person's hooks do not run for the merge or the move", posix, async () => {
  await withConflict(async (scene) => {
    const { root } = scene.topo.b;
    const log = path.join(scene.home, "hooks");
    writeFileSync(log, "");
    for (const hook of ["pre-merge-commit", "post-checkout", "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-merge"]) {
      writeFileSync(path.join(root, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> '${log}'\nexit 1\n`, { mode: 0o755 });
    }
    assert.equal((await runSync(scene)).err?.exitCode, 5);
    assert.equal(readFileSync(log, "utf8"), "");
    assert.ok(boardHas(scene.board, ONE, "THEIRS"));
  });
});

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

test("sync: a rebase stopped while Git still writes the shared files is ended by the command shown, with nothing unsent lost", posix, async () => {
  for (const how of ["an older sync", "git pull --rebase by hand"]) {
    const topo = await makeTwoCloneTopology();
    const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
    try {
      const { board } = topo.b;
      writeFileSync(path.join(topo.a.board, "notes/theirs.md"), doc("THEIR-NEW"));
      writeFileSync(path.join(topo.a.board, ONE), doc("THEIRS"));
      writeFileSync(path.join(topo.a.board, TWO), doc("THEIRS"));
      commitBoard(topo.a, "theirs");
      pushBoard(topo.a);
      writeFileSync(path.join(board, "notes/unsent.md"), doc("UNSENT"));
      commitBoard(topo.b, "mine");
      stopGitAtFile(topo, topo.b, TWO, "kill -TERM $GIT");
      if (how === "an older sync") {
        git(board, ["fetch", "-q", "origin"]);
        writeFileSync(path.resolve(board, git(board, ["rev-parse", "--git-dir"]).trim(), "superbee-sync-rebase"), "1\n");
        gitTry(board, ["rebase", `origin/${BOARD_BRANCH}`]);
      } else {
        gitTry(board, ["pull", "-q", "--rebase", "origin", BOARD_BRANCH]);
      }
      assert.equal(git(board, ["symbolic-ref", "--short", "HEAD"]).trim(), BOARD_BRANCH, "Git had not left the branch yet");
      assert.equal(existsSync(path.join(board, "notes/unsent.md")), false, "but had begun to change the files");
      writeFileSync(path.join(board, "notes/since.md"), doc("SINCE"));

      const { err } = await runSync({ board, home });
      assert.equal(err?.details?.reason, "rebase_in_progress", how);
      assert.match(err?.help ?? "", /^first copy any file you edited in the folder since the rebase began to somewhere else/);
      const [command, ...more] = commandsIn(err?.help);
      assert.match(command!, / rebase --abort$/);
      assert.deepEqual(more, [], "there is nothing to continue yet");
      const copied = read(board, "notes/since.md");
      execFileSync("sh", ["-c", command!]);
      writeFileSync(path.join(board, "notes/since.md"), copied);
      assert.equal((await runSync({ board, home })).err, undefined, how);
      for (const [file, text] of [["notes/unsent.md", "UNSENT"], ["notes/since.md", "SINCE"], ["notes/theirs.md", "THEIR-NEW"], [ONE, "THEIRS"], [TWO, "THEIRS"]] as const) {
        assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]), doc(text), `${how}: ${file}`);
      }
      assert.equal(existsSync(path.resolve(board, git(board, ["rev-parse", "--git-dir"]).trim(), "superbee-sync-rebase")), false, "the older version's mark cannot cancel a person's next rebase");
    } finally {
      await rm(home, { recursive: true, force: true });
      await topo.cleanup();
    }
  }
});

test("sync: a rebase someone left by a checkout is dropped by the command shown, with no file or commit changed", posix, async () => {
  for (const to of [["-b", "side", BOARD_BRANCH], [BOARD_BRANCH]]) {
    const topo = await makeTwoCloneTopology();
    const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
    try {
      const { board } = topo.b;
      await wedgeMidRebase(topo);
      git(board, ["checkout", "-q", "-f", ...to]);
      if (to.length === 1) {
        writeFileSync(path.join(board, "notes/by-hand.md"), doc("COMMITTED SINCE"));
        commitBoard(topo.b, "by hand");
      }
      writeFileSync(path.join(board, TWO), doc("EDITED SINCE"));
      const { err } = await runSync({ board, home });
      assert.equal(err?.details?.reason, "rebase_in_progress");
      const [command, ...more] = commandsIn(err?.help);
      assert.match(command!, / rebase --quit$/);
      assert.deepEqual(more, []);
      execFileSync("sh", ["-c", command!]);
      assert.match(read(board, TWO), /EDITED SINCE/);
      git(board, ["checkout", "-q", BOARD_BRANCH]);
      await runSync({ board, home });
      assert.equal((await runSync({ board, home })).err, undefined);
      assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${TWO}`]), /EDITED SINCE/);
      if (to.length === 1) assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:notes/by-hand.md`]), /COMMITTED SINCE/);
    } finally {
      await rm(home, { recursive: true, force: true });
      await topo.cleanup();
    }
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

test("sync: text merged by hand is saved even when an earlier try already put the teammate's version in the folder", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  for (const how of ["the move fails on another file", "someone commits before the branch moves"]) {
    await withConflict(async (scene) => {
      const { board, topo, home } = scene;
      git(board, ["fetch", "-q", "origin"]);
      assert.notEqual(gitTry(board, ["merge", `origin/${BOARD_BRANCH}`]).status, 0);
      writeFileSync(path.join(board, ONE), doc("MERGED"));
      git(board, ["add", "-A"]);
      git(board, ["commit", "-q", "-m", "merged by hand"]);
      writeFileSync(path.join(topo.a.board, ONE), doc("THEIRS AGAIN"));
      writeFileSync(path.join(topo.a.board, "notes/theirs.md"), doc("THEIR-NEW AGAIN"));
      commitBoard(topo.a, "again");
      pushBoard(topo.a);
      const notes = path.join(board, "notes");
      let last;
      if (how.startsWith("the move")) {
        try {
          execFileSync("chmod", ["555", notes]);
          assert.equal((await runSync(scene)).err?.details?.reason, "move_failed", how);
        } finally {
          execFileSync("chmod", ["755", notes]);
        }
        last = await runSync(scene);
      } else {
        const act = `cd '${board}' && [ -e hand.txt ] || { echo hand > '${board}/hand.txt'; git -C '${board}' add hand.txt; git -C '${board}' commit -qm hand; }`;
        last = (await withActionAtGitCall(act, " update-ref -m superbee ", () => runSync(scene))).result;
      }
      assert.equal(last.err?.exitCode, 5, `${how}: ${last.err?.message}`);
      const [copy, ...more] = savedCopies(home);
      assert.deepEqual(more, [], how);
      assert.ok(copy![1].includes("MERGED") && last.err!.message.includes(copy![0]), how);
      assert.ok(boardHas(board, ONE, "THEIRS AGAIN") && boardHas(board, "notes/kept.md", "KEPT"), how);
      assert.equal((await runSync(scene)).err, undefined, how);
    });
  }
});

/** We both change the top of a long document, and I also delete one they change and add one; not yet committed on my side. */
async function withLongConflict(body: (scene: Pick<Scene, "topo" | "board" | "home"> & { reset(): Promise<void> }) => Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
  try {
    const { board } = topo.b;
    const push = (text: string) => {
      writeFileSync(path.join(topo.a.board, ONE), LONG(text));
      writeFileSync(path.join(topo.a.board, TWO), doc(text));
      commitBoard(topo.a, text);
      pushBoard(topo.a);
    };
    push("BASE");
    git(board, ["pull", "-q", "--ff-only", "origin", BOARD_BRANCH]);
    push("THEIRS");
    writeFileSync(path.join(board, ONE), LONG("MINE"));
    writeFileSync(path.join(board, "notes/own.md"), doc("OWN"));
    rmSync(path.join(board, TWO));
    await body({ topo, board, home, reset: await repeatable({ topo, board, home, live: "" }) });
  } finally {
    await rm(home, { recursive: true, force: true });
    await topo.cleanup();
  }
}

const conflictRowsOf = (err: CliError | undefined) => (err?.details as { conflicts: { rows: { id: string; yours: string }[] } }).conflicts.rows;
const COMMIT_BY_HAND = "git add -A && git commit -qm hand";

test("sync: my text is saved and named when a commit by hand takes in the arriving version, even with more edits on top", posix, async () => {
  await withLongConflict(async ({ topo, board, home, reset }) => {
    const added = `echo ADDED >> ${ONE}`;
    const acts: Record<string, string> = {
      "with nothing more": COMMIT_BY_HAND,
      "then an edit": `${COMMIT_BY_HAND}; ${added}`,
      "then a second commit": `${COMMIT_BY_HAND}; ${added}; ${COMMIT_BY_HAND}`,
    };
    for (const at of [" merge-base --all ", " merge-tree ", " --index-info", " commit-tree ", `:${ONE}`, "superbee-move.d/arriving", " read-tree -m -i ", " update-ref -m superbee "]) {
      // Until the files are in place, only one of the three is different from a commit of my own text.
      for (const [what, act] of Object.entries(acts).filter(([name]) => name === "then an edit" || / read-tree | update-ref /.test(at))) {
        const where = `${what}, at${at}`;
        await reset();
        const run = await withActionAtGitCall(`[ -e '${home}/once' ] || { : > '${home}/once'; cd '${board}'; ${act}; }`, at, () => runSync({ board, home }));
        assert.ok(run.acted > 0, where);
        const { err } = run.result;
        assert.equal(err?.exitCode, 5, `${where}: ${err?.message}`);
        const named = conflictRowsOf(err).filter(({ id }) => id === "tasks/seed-one").map(({ yours }) => readFileSync(yours, "utf8"));
        assert.ok(named.some((text) => text.includes("MINE")), `my text is in a copy the receipt names: ${where}`);
        assert.equal(new Set(conflictRowsOf(err).map(({ id, yours }) => `${id} ${yours}`)).size, conflictRowsOf(err).length, `each once: ${where}`);
        assert.equal(savedCopies(home).length, named.length, `and no copy is left unnamed: ${where}`);
        assert.ok(conflictRowsOf(err).some(({ id, yours }) => id === "tasks/seed-two" && yours.startsWith("deleted locally")), where);
        if (act !== COMMIT_BY_HAND) assert.ok([read(board, ONE), ...named].some((text) => text.includes("ADDED")), `the edit is kept: ${where}`);
        assert.match(read(board, ONE), /THEIRS/, where);
        assert.equal((await runSync({ board, home })).err, undefined, where);
        assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${ONE}`]), /THEIRS/, where);
      }
    }
  });
});

test("sync: a copy kept over several tries is named once", posix, async () => {
  await withLongConflict(async ({ board, home }) => {
    writeFileSync(path.join(home, "mine.md"), LONG("MINE"));
    // The first commit takes in their version, the second puts mine back, the third takes theirs in again.
    const act = `cd '${board}'; n=$(cat '${home}/n' 2>/dev/null || echo 0); echo $((n + 1)) > '${home}/n'
      case $n in 0|2) ${COMMIT_BY_HAND};; 1) cat '${home}/mine.md' > ${ONE}; ${COMMIT_BY_HAND};; esac`;
    const { result, acted } = await withActionAtGitCall(act, " update-ref -m superbee ", () => runSync({ board, home }));
    assert.ok(acted >= 3, `${acted} tries`);
    assert.equal(result.err?.exitCode, 5, result.err?.message);
    assert.equal(conflictRowsOf(result.err).filter(({ id }) => id === "tasks/seed-one").length, 1);
    assert.deepEqual(savedCopies(home).filter(([file]) => file.includes("exports")).map(([, text]) => text), [LONG("MINE")]);
  });
});

test("sync: the copy also stays when sync stops after such a commit, and the next sync lists it", posix, async () => {
  await withLongConflict(async ({ topo, board, home, reset }) => {
    const mine = () => savedCopies(home).filter(([, text]) => text.includes("MINE"));
    const cli = path.resolve("../superbee/dist/superbee.mjs");
    for (const how of ["a switch of branch", "a kill"]) {
      await reset();
      plantPrivateBranch(board, {});
      if (how === "a kill") {
        const killed = await withActionAtGitCall("kill -9 $CALLER $PPID", " update-ref -m superbee ", () =>
          spawnSync("node", [cli, "sync", "--dir", board], { env: isolatedUserEnv(home, { PATH: process.env.PATH }) }));
        assert.equal(killed.result.signal, "SIGKILL");
        execFileSync("sh", ["-c", COMMIT_BY_HAND], { cwd: board });
      } else {
        const act = `cd '${board}' && ${COMMIT_BY_HAND} && git checkout -q ${PRIVATE_BRANCH}`;
        const { result } = await withActionAtGitCall(`[ -e '${home}/once' ] || { : > '${home}/once'; ${act}; }`, " update-ref -m superbee ", () => runSync({ board, home }));
        assert.equal(result.err?.details?.state, "board-branch-moved", result.err?.message);
        git(board, ["checkout", "-q", BOARD_BRANCH]);
      }
      assert.match(read(board, ONE), /THEIRS/, `the commit took their version in: ${how}`);
      assert.equal(mine().length, 1, how);
      const { err, out } = await runSync({ board, home });
      assert.equal(err, undefined, how);
      assert.ok(out.includes("saved_conflicts") && out.includes("tasks/seed-one"), `${how}: ${out}`);
      assert.equal(mine().length, 1, how);
      assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${ONE}`]), /THEIRS/, how);
    }
  });
});

test("sync: a file and a folder of one name: the receipt says what the shared board has, and mine is saved", posix, async () => {
  for (const [theirs, mine, says] of [
    ["plan", "plan/x.md", "doc plan/x — the shared board has no such file, and that was kept; yours saved at "],
    ["plan/x.md", "plan", "plan — the shared board has no such file, and that was kept; yours saved at "],
  ] as const) {
    await withConflict(async ({ topo, board, home }) => {
      git(board, ["reset", "-q", "--hard", "HEAD~1"]);
      for (const [root, file, text] of [[topo.a.board, theirs, "THEIRS"], [board, mine, "MINE"]] as const) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), doc(text));
      }
      commitBoard(topo.a, "plan");
      pushBoard(topo.a);
      const { err } = await runSync({ board, home });
      assert.equal(err?.exitCode, 5, err?.message);
      assert.ok(err!.message.includes(says), err!.message);
      const [row] = (err!.details as { conflicts: { rows: { yours: string }[] } }).conflicts.rows;
      assert.equal(readFileSync(row!.yours, "utf8"), doc("MINE"));
      assert.equal((await runSync({ board, home })).err, undefined);
      assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${theirs}`]), doc("THEIRS"));
      assert.equal(read(board, theirs), doc("THEIRS"));
    });
  }
});

test("sync: a staged file where a teammate's document belongs drops neither of them, whichever pull comes first", posix, async () => {
  for (const first of [["--pull-only"], []]) {
    await withConflict(async ({ topo, board, home }) => {
      git(board, ["reset", "-q", "--hard", "HEAD~1"]);
      writeFileSync(path.join(topo.a.board, "plan"), doc("THEIRS"));
      commitBoard(topo.a, "plan");
      pushBoard(topo.a);
      mkdirSync(path.join(board, "plan"));
      writeFileSync(path.join(board, "plan/x.md"), doc("MINE"));
      git(board, ["add", "-A"]);
      if (first.length > 0) await runSync({ board, home }, ...first);
      const { err } = await runSync({ board, home });
      assert.equal(err?.exitCode, 5, err?.message);
      const [row] = (err!.details as { conflicts: { rows: { yours: string }[] } }).conflicts.rows;
      assert.equal(readFileSync(row!.yours, "utf8"), doc("MINE"));
      assert.equal((await runSync({ board, home })).err, undefined);
      assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:plan`]), doc("THEIRS"));
      assert.equal(read(board, "plan"), doc("THEIRS"));
    });
  }
});

test("sync: a teammate's version that is staged but not in the folder is not undone for everyone", posix, async () => {
  for (const first of [["--pull-only"], []]) {
    await withConflict(async ({ topo, board, home }) => {
      git(board, ["reset", "-q", "--hard", "HEAD~1"]);
      writeFileSync(path.join(topo.a.board, "new.md"), doc("THEIR NEW"));
      commitBoard(topo.a, "new");
      pushBoard(topo.a);
      git(board, ["fetch", "-q", "origin"]);
      git(board, ["reset", "-q", `origin/${BOARD_BRANCH}`, "--", ONE, "new.md"]);
      if (first.length > 0) assert.match((await runSync({ board, home }, ...first)).err!.message, /was not put in place/);
      assert.equal((await runSync({ board, home })).err, undefined);
      assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:${ONE}`]), /THEIRS/);
      assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:new.md`]), doc("THEIR NEW"));
      assert.equal(read(board, "new.md"), doc("THEIR NEW"));
    });
  }
});
