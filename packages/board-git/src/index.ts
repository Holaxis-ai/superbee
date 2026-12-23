// `@superbee/board-git` — the board's git channel (see README.md for the public-boundary
// acceptance bar). ONE barrel: the CLI consumes the package root; module structure is internal.
export * from "./errors.js";
export * from "./porcelain.js";
export * from "./move.js";
export * from "./replay.js";
export * from "./saved-copies.js";
export * from "./channel.js";
export * from "./diff.js";
export * from "./cursor.js";
export * from "./engine.js";
export * from "./flow.js";
export * from "./autopull.js";
export * from "./intree.js";
export * from "./private-state.js";

export { captureBoardHostPolicy } from "./host-policy.js";
export type { BoardHostPolicy } from "./host-policy.js";
