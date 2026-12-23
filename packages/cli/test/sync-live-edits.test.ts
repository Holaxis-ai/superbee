// People and tools save files in the board folder while `superbee sync` runs, and take no lock. Each
// test here does something at an exact Git call of a sync, then looks for every text anyone wrote.
//
// The tests that repeat a sync act around each call that changes something a person could see. Any other
// leaves the same state for the next, so SUPERBEE_TEST_EVERY_GIT_CALL=1 covers those too, by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sync } from "../src/commands/sync.js";
import { maybeAutoPull } from "../src/autopull.js";
import { list } from "../src/commands/list.js";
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

/** The commands a refusal's help shows, in order. */
const commandsIn = (help: string | undefined): string[] => [...(help ?? "").matchAll(/`(git [^`]+)`/g)].map((match) => match[1]!);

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

/** What the teammate sends, named for the state a stopped Git leaves it in. */
const ARRIVING = ["notes/a-whole.md", "notes/b-cut.md", "notes/c-missing.md", "notes/d-empty.md", "notes/e-new.md", "notes/f-new-cut.md", "tasks/a-stop.md", "tasks/z-later.md"];

const runDocUpdate = (scene: Pick<Scene, "home" | "board">, file: string) =>
  withIsolatedUserEnv(scene.home, () => docUpdate([file.replace(/\.md$/, ""), "--title", "RETITLED", "--dir", scene.board], { stdout: () => {} }));

/** The teammate sends new versions of all but the `-new` files, which are new. `mine`: I have a commit to send that conflicts too. */
async function withStoppedMove(mine: boolean, body: (scene: Scene, stop: (act: string, ...flags: string[]) => Promise<CliError | undefined>) => Promise<void>): Promise<void> {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    const a = topo.a.board;
    git(a, ["reset", "-q", "--hard", "HEAD~1"]);
    git(a, ["push", "-q", "-f", "origin", BOARD_BRANCH]);
    for (const file of ARRIVING) if (!file.includes("-new")) writeFileSync(path.join(a, file), TOP(`old ${file}`));
    commitBoard(topo.a, "old");
    pushBoard(topo.a);
    const own = git(board, ["rev-parse", "HEAD"]).trim();
    git(board, ["fetch", "-q", "origin"]);
    git(board, ["reset", "-q", "--hard", `origin/${BOARD_BRANCH}`]);
    git(board, ["clean", "-qfd"]);
    if (mine) git(board, ["cherry-pick", own]);
    for (const file of ARRIVING) writeFileSync(path.join(a, file), TOP(`NEW ${file}`));
    if (mine) writeFileSync(path.join(a, ONE), doc("THEIRS"));
    commitBoard(topo.a, "new");
    pushBoard(topo.a);
    const reset = await repeatable(scene);
    await body(scene, async (act, ...flags) => {
      await reset();
      const damage = "cut() { head -c $1 $2 > part; cat part > $2; rm part; }; cut 3000 notes/b-cut.md; cut 12 notes/f-new-cut.md; rm notes/c-missing.md; : > notes/d-empty.md";
      stopGitAtFile(topo, topo.b, "tasks/a-stop.md", `${damage}; ${act}`);
      let err: CliError | undefined;
      if (act.includes("$CLI")) {
        const cli = path.resolve("../superbee/dist/superbee.mjs");
        spawnSync("node", [cli, "sync", "--dir", board, ...flags], { env: isolatedUserEnv(scene.home, { PATH: process.env.PATH }) });
        assert.deepEqual(ARRIVING.map((file) => existsSync(path.join(board, file)) ? statSync(path.join(board, file)).size : -1).slice(0, 7), [TOP("NEW notes/a-whole.md").length, 3000, -1, 0, TOP("NEW notes/e-new.md").length, 12, -1], "the folder is as a stopped Git leaves it");
      } else {
        err = (await runSync(scene, ...flags)).err;
      }
      return err;
    });
  });
}

/** Both sides are complete, and nothing a stopped Git left was ever taken for something I wrote. */
function assertStoppedMoveSettled({ board, topo, home }: Scene, mine: boolean, where: string): void {
  for (const file of ARRIVING) {
    assert.equal(read(board, file), TOP(`NEW ${file}`), `${file} is whole: ${where}`);
    assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]), TOP(`NEW ${file}`), `${file} is whole on the shared board: ${where}`);
  }
  assert.deepEqual(savedCopies(home).map(([, saved]) => /MINE/.test(saved)), mine ? [true] : [], `only my own version is saved: ${where}`);
  const sent = git(topo.origin, ["diff", "--name-only", git(topo.a.board, ["rev-parse", "HEAD"]).trim(), BOARD_BRANCH]).split("\n").filter(Boolean);
  assert.deepEqual(sent, mine ? ["notes/kept.md"] : [], `only what I wrote was sent: ${where}`);
  assert.equal(git(board, ["status", "--porcelain"]), "", where);
}

const STOPS = { "Ctrl-C": "kill -INT $GIT $CLI", kill: "kill -TERM $CLI $GIT", "kill -9": "kill -9 $CLI $GIT", "Git alone": "kill -TERM $GIT" };

test("sync: stopped at any point while Git writes the files, it leaves nothing the next command shares or loses", posix, async () => {
  for (const mine of [true, false]) {
    await withStoppedMove(mine, async (scene, stop) => {
      const { board } = scene;
      const flags = mine ? [] : ["--pull-only"];
      for (const how of mine ? ["Ctrl-C", "kill", "kill -9", "Git alone"] as const : ["Ctrl-C", "Git alone"] as const) {
        const where = `${how}, sync ${flags.join()}`;
        const err = await stop(STOPS[how], ...flags);
        if (how === "Git alone") {
          assert.equal(err?.details?.reason, "move_failed", `${where}: ${err?.message}`);
          assert.equal(git(board, ["status", "--porcelain"]), "", `every file is back: ${where}`);
        }
        if (how === "kill -9") {
          // Git's own lock is left too. Sync stages nothing until it is gone, as ever.
          assert.equal((await runSync(scene)).err?.code, "GIT_BUSY", where);
          rmSync(path.resolve(board, git(board, ["rev-parse", "--git-path", "index.lock"]).trim()));
        }
        const next = await runSync(scene, ...flags);
        assert.equal(next.err?.exitCode, mine ? 5 : undefined, `${where}: ${next.err?.message}`);
        if (mine) assert.match(next.err!.message, /doc tasks\/seed-one . teammate's version kept/, `not about a document cut off inside its frontmatter: ${where}`);
        assert.equal((await runSync(scene)).err, undefined, where);
        assertStoppedMoveSettled(scene, mine, where);
      }
    });
  }
});

test("sync: a document changed by a command after a sync was stopped keeps its end", posix, async () => {
  await withStoppedMove(true, async (scene, stop) => {
    const { board, topo } = scene;
    const file = "notes/b-cut.md";
    await stop(STOPS["Ctrl-C"]);
    await runDocUpdate(scene, file);
    assert.match(read(board, file), /title: RETITLED/);
    assert.match(read(board, file), /old notes\/b-cut\.md/, "it changed the last committed version, not the cut-off one");
    assert.equal(read(board, "notes/c-missing.md"), TOP("old notes/c-missing.md"), "and everything else is back");
    assert.equal(read(board, "notes/f-new-cut.md"), "");
    assert.equal((await runSync(scene)).err?.exitCode, 5, "about the other document only");
    assert.equal((await runSync(scene)).err, undefined);
    const shared = git(topo.origin, ["show", `${BOARD_BRANCH}:${file}`]);
    assert.match(shared, /title: RETITLED[^]*NEW notes\/b-cut\.md/, "my change and the teammate's are both there");
    assert.equal(shared.match(/the rest of a long document/g)?.length, 400);

    // The pull beside a command that only reads settles it as well.
    await stop(STOPS["Ctrl-C"]);
    await withIsolatedUserEnv(scene.home, () => maybeAutoPull(board, { env: {} }));
    assert.equal(read(board, file), TOP(`old ${file}`));
  });
});

test("sync: a cut-off file a person has since written stays theirs", posix, async () => {
  await withStoppedMove(false, async (scene, stop) => {
    const { board, topo } = scene;
    await stop(STOPS["Ctrl-C"]);
    writeFileSync(path.join(board, "notes/b-cut.md"), doc("WRITTEN AGAIN"));
    writeFileSync(path.join(board, "notes/f-new-cut.md"), doc("WRITTEN AGAIN TOO"));
    const { err } = await runSync(scene);
    assert.equal(err?.exitCode, 5);
    const saved = savedCopies(scene.home).map(([, text]) => text);
    assert.deepEqual(saved.sort(), [doc("WRITTEN AGAIN"), doc("WRITTEN AGAIN TOO")].sort());
    assert.equal((await runSync(scene)).err, undefined);
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]), git(topo.a.board, ["rev-parse", "HEAD"]), "and nothing else came of it");
  });
});

const TOP = (first: string): string => doc(`${first}\n${"the rest of a long document\n".repeat(400)}`);

/** Leave `file` as a write Git could not finish leaves it, right before the move, which Git then refuses. */
const cutOff = (scene: Scene, files: Record<string, string>): string => {
  const replaying = path.join(scene.topo.b.root, ".git", "superbee-replay");
  const from = Object.entries(files).map(([file, text], index) => {
    const source = path.join(scene.home, `part-${index}`);
    writeFileSync(source, text);
    return `cat '${source}' > '${path.join(scene.board, file)}'`;
  });
  return `[ -e '${replaying}' ] || [ -e '${scene.home}/cut' ] || { : > '${scene.home}/cut'; ${from.join("; ")}; }`;
};

test("sync: a move that stops part way through a file publishes no damaged document", posix, async () => {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    // The teammate changed only the top of a long document, and appended to a short one.
    writeFileSync(path.join(topo.a.board, TWO), TOP("old top"));
    writeFileSync(path.join(topo.a.board, "notes/grows.md"), doc("start"));
    commitBoard(topo.a, "long");
    pushBoard(topo.a);
    assert.equal((await runSync(scene)).err?.exitCode, 5);
    assert.equal((await runSync(scene)).err, undefined);
    git(topo.a.board, ["pull", "-q", "--ff-only", "origin", BOARD_BRANCH]);
    writeFileSync(path.join(topo.a.board, TWO), TOP("NEW TOP"));
    writeFileSync(path.join(topo.a.board, "notes/grows.md"), doc("start\nmore"));
    writeFileSync(path.join(topo.a.board, "notes/arrives.md"), TOP("ARRIVES"));
    commitBoard(topo.a, "top");
    pushBoard(topo.a);

    const untouched = statSync(path.join(board, "notes/grows.md")).ino;
    const act = cutOff(scene, { [TWO]: TOP("NEW TOP").slice(0, 3000), "notes/arrives.md": TOP("ARRIVES").slice(0, 3000) });
    const { result: { err } } = await withActionAtGitCall(act, " read-tree -m -u ", () => runSync(scene));
    assert.equal(err?.exitCode, 1);
    assert.equal(err?.details?.reason, "move_failed");
    assert.equal(err?.details?.damaged_files, undefined);
    assert.equal(err?.help, "free some disk space if it is full, then re-run sync; every file in the folder is whole");
    assert.equal(read(board, TWO), TOP("old top"), "the committed version is back");
    assert.equal(existsSync(path.join(board, "notes/arrives.md")), false);
    assert.equal(read(board, "notes/grows.md"), doc("start"), "a file the move did not reach stays, though the new version begins with it");
    assert.equal(statSync(path.join(board, "notes/grows.md")).ino, untouched, "not even replaced by itself");
    assert.equal(git(board, ["status", "--porcelain"]), "");

    assert.equal((await runSync(scene)).err, undefined);
    assert.equal(read(board, TWO), TOP("NEW TOP"));
    assert.equal(git(topo.origin, ["show", `${BOARD_BRANCH}:${TWO}`]), TOP("NEW TOP"));
    assert.equal(read(board, "notes/arrives.md"), TOP("ARRIVES"));
  });
});

test("sync: when a cut-off file cannot be put back, the message names it, and the next sync puts it back first", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withConflict(async (scene) => {
    const { board, topo } = scene;
    // One file my last commit holds, and one that was arriving for the first time.
    const NEW = "tasks/arrives.md";
    writeFileSync(path.join(topo.a.board, NEW), doc("ARRIVES"));
    commitBoard(topo.a, "arrives");
    pushBoard(topo.a);
    const part = doc("THEIRS").slice(0, 15);
    const folder = path.join(board, "tasks");
    try {
      const { result: { err } } = await withActionAtGitCall(`${cutOff(scene, { [ONE]: part, [NEW]: part })}; [ ! -e '${scene.home}/cut' ] || chmod 555 '${folder}'`, " read-tree -m -u ", () => runSync(scene));
      assert.equal(err?.details?.reason, "move_failed", err?.message);
      assert.deepEqual(err?.details?.damaged_files, [NEW, ONE]);
      assert.match(err!.message, new RegExp(`These files are missing or cut off: ${NEW}, ${ONE}$`));
      assert.match(err!.help ?? "", /make sure the folder can be written to; then re-run sync, which puts them back before anything else$/);
      assert.equal(read(board, ONE), part);
      // Still so: neither a sync nor a write to a document goes on from here.
      assert.deepEqual((await runSync(scene)).err?.details?.damaged_files, [NEW, ONE]);
      await assert.rejects(runDocUpdate(scene, TWO), /These files are missing or cut off/);
      execFileSync("chmod", ["755", folder]);
      assert.equal((await runSync(scene)).err?.exitCode, 5, "the conflict it was about is now settled as usual");
      assert.equal(read(board, NEW), doc("ARRIVES"));
      assert.ok(savedCopies(scene.home).some(([, saved]) => saved.includes("MINE")));
      const damaged = git(board, ["hash-object", path.join(scene.home, "part-0")]).trim();
      for (const repo of [board, topo.origin]) assert.notEqual(gitTry(repo, ["cat-file", "-e", damaged]).status, 0, "no commit ever held it");
    } finally {
      execFileSync("chmod", ["755", folder]);
    }
  });
});

test("sync: a move that fails around a person's own save leaves that save alone", posix, async () => {
  await withConflict(async (scene) => {
    const { board } = scene;
    const act = cutOff(scene, { [ONE]: doc("THEIRS").slice(0, 15), "notes/theirs.md": doc("MY OWN TEXT") });
    const { result: { err } } = await withActionAtGitCall(act, " read-tree -m -u ", () => runSync(scene));
    assert.equal(err?.details?.reason, "move_failed");
    assert.match(read(board, "notes/theirs.md"), /MY OWN TEXT/);
    assert.match(read(board, ONE), /MINE/);
  });
});

test("sync: a repeated conflict is settled when Git is set to remember resolutions", posix, async () => {
  for (const act of ["save", "kill"] as const) {
    await withConflict(async (scene) => {
      const { board, home, live } = scene;
      for (const key of ["rerere.enabled", "rerere.autoUpdate"]) git(board, ["config", key, "true"]);
      const once = `[ -e '${home}/once' ] || { : > '${home}/once'; ${act === "save" ? `cat '${live}' > '${path.join(board, ONE)}'` : "kill -9 $CALLER $PPID"}; }`;
      const cli = path.resolve("../superbee/dist/superbee.mjs");
      const first = await withActionAtGitCall(once, " read-tree -n ", async () => act === "save" ? (await runSync(scene)).err?.exitCode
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

test("sync: a rebase someone left for another branch is dropped by the command shown, with no file changed", posix, async () => {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-live-home-"));
  try {
    const { board } = topo.b;
    await wedgeMidRebase(topo);
    git(board, ["checkout", "-q", "-f", "-b", "side", BOARD_BRANCH]);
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
    const run = await withActionAtGitCall(`echo again >> '${path.join(board, ONE)}'`, " read-tree -n ", () => runSync(scene));
    assert.equal(run.acted, 1, "it does not try again");
    assert.equal(run.result.err?.exitCode, 5, run.result.err?.message);
    assert.equal(run.result.err?.details?.reason, "ignored_file_in_the_way");
    assert.equal(read(board, "plan.local"), "MY OWN\n");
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

test("sync: an ignored file under another letter case is in the way only where the folder ignores case", posix, async () => {
  for (const { mine, add, theirs } of [
    { mine: "Plan.local", add: "plan.local", theirs: (board: string) => writeFileSync(path.join(board, "plan.local"), "THEIRS\n") },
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
        assert.equal(err?.details?.reason, "ignored_file_in_the_way", mine);
      } else {
        assert.equal(err, undefined, `two different names: ${err?.message}`);
        assert.equal(read(board, add), "THEIRS\n");
      }
    });
  }
});
