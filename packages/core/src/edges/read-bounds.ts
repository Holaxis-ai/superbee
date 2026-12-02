/** What every source's `edges` shares: its argument check. */
import type { EdgePositionV1 } from "./source.js";

/** `limit` is absent, `Infinity` or a non-negative integer, and `after` is absent or a position
 * with a string `from` and a non-negative integer `ordinal`; a `TypeError` otherwise. */
export function assertEdgeReadBounds(limit: number | undefined, after: EdgePositionV1 | undefined): void {
  if (!(limit === undefined || limit === Infinity || (Number.isSafeInteger(limit) && limit >= 0)))
    throw new TypeError("An edge read's limit must be a non-negative integer");
  if (
    after !== undefined &&
    (typeof after !== "object" ||
      after === null ||
      typeof after.from !== "string" ||
      !(Number.isSafeInteger(after.ordinal) && after.ordinal >= 0))
  )
    throw new TypeError("An edge read's after must be a position: a from id and a non-negative integer ordinal");
}
