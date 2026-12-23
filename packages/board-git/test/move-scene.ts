import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { BOARD_BRANCH, commitBoard, git, makeTwoCloneTopology, pushBoard, type TwoCloneTopology } from "./git-harness.js";
import { pullBoard } from "./pull.js";

export const posix = { skip: process.platform === "win32" };
export const LONG = (first: string): string => `${first}\n${"a line of text\n".repeat(200)}`;

interface Scene {
  topo: TwoCloneTopology;
  /** The teammate's folder, and the one that pulls. */
  theirs: string;
  board: string;
  gitDir: string;
  push(message: string): string;
}

export async function withScene(body: (scene: Scene) => void | Promise<void>): Promise<void> {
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
export async function withStoppedMove(body: (scene: Scene & { stop(steps: number): void; record: string }) => void | Promise<void>): Promise<void> {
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

export const read = (board: string, file: string): string => readFileSync(path.join(board, file), "utf8");
export const status = (board: string): string => git(board, ["status", "--porcelain"]);
/** What a move keeps beside the index, which is nothing once it has ended. */
export const kept = (gitDir: string): string[] => readdirSync(gitDir).filter((name) => name.startsWith("superbee-") || name === "index.lock");
