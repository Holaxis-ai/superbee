// The record a move of the board folder keeps while Git writes, and what is made of it afterwards.
// Whole syncs stopped inside the write are in packages/cli/test/sync-live-edits.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ffPull, settleStoppedMove } from "../src/index.js";
import { BOARD_BRANCH, commitBoard, git, makeTwoCloneTopology, pushBoard, withActionAtGitCall, type TwoCloneTopology } from "./git-harness.js";

const posix = { skip: process.platform === "win32" };
const LONG = (first: string): string => `${first}\n${"a line of text\n".repeat(200)}`;

interface Stopped { topo: TwoCloneTopology; board: string; record: string; from: string; to: string }

/** `old.txt` and `gone.txt` are on the board; the teammate changed one, deleted the other, turned the file `plan` into a folder, and added `new/new.txt`. A record says a move to that has begun. */
async function withRecord(body: (scene: Stopped) => void | Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  try {
    const [a, board] = [topo.a.board, topo.b.board];
    for (const file of ["old.txt", "gone.txt", "plan"]) writeFileSync(path.join(a, file), LONG(`OLD ${file}`));
    commitBoard(topo.a, "old");
    pushBoard(topo.a);
    assert.equal(ffPull(board).updated, true);
    const from = git(board, ["rev-parse", "HEAD"]).trim();
    writeFileSync(path.join(a, "old.txt"), LONG("NEW old.txt"));
    for (const file of ["gone.txt", "plan"]) rmSync(path.join(a, file));
    for (const folder of ["plan", "new"]) mkdirSync(path.join(a, folder));
    writeFileSync(path.join(a, "plan/x.txt"), LONG("NEW x"));
    writeFileSync(path.join(a, "new/new.txt"), LONG("NEW new"));
    commitBoard(topo.a, "new");
    pushBoard(topo.a);
    git(board, ["fetch", "-q", "origin"]);
    const to = git(board, ["rev-parse", `origin/${BOARD_BRANCH}`]).trim();
    const record = path.join(git(board, ["rev-parse", "--absolute-git-dir"]).trim(), "superbee-move");
    writeFileSync(record, `${BOARD_BRANCH} ${from} ${to}\n`);
    await body({ topo, board, record, from, to });
  } finally {
    await topo.cleanup();
  }
}
const read = (board: string, file: string): string => readFileSync(path.join(board, file), "utf8");
const status = (board: string): string => git(board, ["status", "--porcelain"]);

test("settleStoppedMove: wherever the write stopped, the folder is the last commit again", posix, async () => {
  await withRecord(({ board, record, from, to }) => {
    const states: Record<string, () => void> = {
      "nothing written": () => {},
      "part of it": () => {
        writeFileSync(path.join(board, "old.txt"), LONG("NEW old.txt").slice(0, 100));
        rmSync(path.join(board, "gone.txt"));
        rmSync(path.join(board, "plan"));
        mkdirSync(path.join(board, "plan"));
        writeFileSync(path.join(board, "plan/x.txt"), "");
      },
      "every file, and the index": () => git(board, ["read-tree", "-m", "-u", from, to]),
    };
    for (const [what, stop] of Object.entries(states)) {
      writeFileSync(record, `${BOARD_BRANCH} ${from} ${to}\n`);
      stop();
      settleStoppedMove(board);
      assert.equal(status(board), "", what);
      assert.equal(read(board, "plan"), LONG("OLD plan"), what);
      assert.equal(existsSync(path.join(board, "new")), false, `no empty folder either: ${what}`);
      assert.equal(existsSync(record), false, what);
    }
  });
});

test("settleStoppedMove: a person's own text, and what the board has committed since, stay", posix, async () => {
  await withRecord(({ board }) => {
    writeFileSync(path.join(board, "old.txt"), "MY OWN\n");
    mkdirSync(path.join(board, "new"));
    writeFileSync(path.join(board, "new/new.txt"), "MY OWN TOO\n");
    // Committed by hand after the stop: this one is the board's now, though the arriving text begins with it.
    rmSync(path.join(board, "gone.txt"));
    git(board, ["commit", "-qm", "by hand", "--", "gone.txt"]);
    settleStoppedMove(board);
    assert.equal(read(board, "old.txt"), "MY OWN\n");
    assert.equal(read(board, "new/new.txt"), "MY OWN TOO\n");
    assert.equal(status(board), " M old.txt\n?? new/\n");
  });
});

test("settleStoppedMove: a record that is damaged, or about commits that are gone, is dropped and touches nothing", posix, async () => {
  await withRecord(({ board, record, from }) => {
    const damaged = () => writeFileSync(path.join(board, "old.txt"), "NEW");
    const records: Array<string | null> = ["", "board\n", `${BOARD_BRANCH} ${from}`, `${BOARD_BRANCH} ${from} ${"0123456789".repeat(4)}\n`, "\0\0\0", null];
    for (const text of records) {
      damaged();
      rmSync(record, { recursive: true, force: true });
      if (text === null) mkdirSync(record);
      else writeFileSync(record, text);
      settleStoppedMove(board);
      assert.equal(read(board, "old.txt"), "NEW", JSON.stringify(text));
      assert.equal(existsSync(record), false, JSON.stringify(text));
    }
  });
});

test("settleStoppedMove: while another branch is checked out nothing is touched, and the board is settled once it is back", posix, async () => {
  await withRecord(({ board, record }) => {
    writeFileSync(path.join(board, "old.txt"), LONG("NEW old.txt").slice(0, 100));
    git(board, ["checkout", "-q", "-b", "side"]);
    settleStoppedMove(board);
    assert.equal(read(board, "old.txt").length, 100);
    git(board, ["checkout", "-q", BOARD_BRANCH]);
    settleStoppedMove(board);
    assert.equal(status(board), "");
    assert.equal(existsSync(record), false);
  });
});

test("ffPull: when the files have moved and the branch cannot, the files go back", posix, async () => {
  await withRecord(async ({ board, record, topo }) => {
    rmSync(record);
    const lock = path.join(topo.b.root, ".git/refs/heads", `${BOARD_BRANCH}.lock`);
    const { result, acted } = await withActionAtGitCall(`: > '${lock}'`, " update-ref -m superbee ", () => ffPull(board));
    assert.ok(acted > 0);
    assert.equal(result.updated, false);
    assert.equal(status(board), "");
    assert.equal(existsSync(record), false);
    rmSync(lock);
    assert.equal(ffPull(board).updated, true);
  });
});

test("settleStoppedMove: with no record it starts no process, and a finished pull leaves none", posix, async () => {
  await withRecord(async ({ board, record }) => {
    settleStoppedMove(board);
    const { calls } = await withActionAtGitCall(":", 0, () => settleStoppedMove(board));
    assert.deepEqual(calls, []);
    assert.equal(ffPull(board).updated, true);
    assert.deepEqual(readdirSync(path.dirname(record)).filter((name) => name.startsWith("superbee-")), []);
    settleStoppedMove(path.join(board, "no-such-folder"));
  });
});
