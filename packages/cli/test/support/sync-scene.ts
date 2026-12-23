import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { commitBoard, makeTwoCloneTopology, pushBoard, type TwoCloneTopology } from "../../../board-git/test/git-harness.js";
import { sync } from "../../src/commands/sync.js";
import { CliError } from "../../src/errors.js";
import { withIsolatedUserEnv } from "./user-env.js";

export const posix = { skip: process.platform === "win32" };
export const doc = (text: string): string => `---\ntype: Note\ntitle: t\n---\n${text}\n`;
export const ONE = "tasks/seed-one.md";
export const TWO = "tasks/seed-two.md";

export interface Scene {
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
export async function withConflict(body: (scene: Scene) => Promise<void>): Promise<void> {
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

export async function runSync(scene: Pick<Scene, "board" | "home">, ...flags: string[]): Promise<{ out: string; err?: CliError }> {
  const chunks: string[] = [];
  try {
    await withIsolatedUserEnv(scene.home, () => sync(["--dir", scene.board, ...flags], { stdout: (s) => chunks.push(s), hookInstalled: () => true }));
    return { out: chunks.join("") };
  } catch (err) {
    if (err instanceof CliError) return { out: chunks.join(""), err };
    throw err;
  }
}

export const read = (board: string, file: string): string => (existsSync(path.join(board, file)) ? readFileSync(path.join(board, file), "utf8") : "");
