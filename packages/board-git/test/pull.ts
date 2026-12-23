import { fastForward, fetchForPull } from "../src/index.js";

/** A pull as every caller makes one: fetch, then move the board if it only has to go forward. */
export const pullBoard = (board: string, branch?: string) => fastForward(board, fetchForPull(board, {}, branch));
