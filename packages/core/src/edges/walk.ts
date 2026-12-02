/** What every source's `walk` shares: its argument check, and the step a path continues from. */
import type { EdgeStepV1 } from "./source.js";

/** `hops` and `limit` are non-negative integers; a `TypeError` otherwise. */
export function assertWalkBounds(start: readonly string[], hops: number, limit: number): void {
  if (!Array.isArray(start) || start.some((id) => typeof id !== "string"))
    throw new TypeError("A walk's start is a list of document ids");
  if (!(Number.isSafeInteger(hops) && hops >= 0)) throw new TypeError("A walk's hops must be a non-negative integer");
  if (!(Number.isSafeInteger(limit) && limit >= 0)) throw new TypeError("A walk's limit must be a non-negative integer");
}

/** The document `step` was reached from: a start, or a step listed before it. */
export function reachedFrom(step: Pick<EdgeStepV1, "direction" | "link">): string {
  return step.direction === "outgoing" ? step.link.from : step.link.to;
}
