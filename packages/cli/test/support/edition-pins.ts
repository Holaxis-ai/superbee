import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

/**
 * Pins the clock and generated ids for the edition comparison worker, with no product seam.
 *
 * Import this module before the CLI so every later module sees the pinned globals. The clock is
 * fixed for the whole of one operation and moved by the worker between operations, so a change
 * in how often the engine reads the clock never shows up as a difference; only what it does with
 * the time does. `randomUUID` restarts its sequence at each operation for the same reason.
 */
const RealDate = Date;
let pinnedMs = 0;
let uuidSequence = 0;

export function pinOperation(ms: number): void {
  pinnedMs = ms;
  uuidSequence = 0;
}

function PinnedDate(this: unknown, ...args: unknown[]): unknown {
  if (new.target === undefined) return new RealDate(pinnedMs).toString();
  return args.length === 0 ? new RealDate(pinnedMs) : Reflect.construct(RealDate, args, new.target);
}
PinnedDate.prototype = RealDate.prototype;
Object.setPrototypeOf(PinnedDate, RealDate);
Object.defineProperty(PinnedDate, "now", { value: () => pinnedMs, writable: true, configurable: true });
globalThis.Date = PinnedDate as unknown as DateConstructor;

const pinnedUuid = (): `${string}-${string}-${string}-${string}-${string}` => {
  uuidSequence += 1;
  return `00000000-0000-4000-8000-${uuidSequence.toString(16).padStart(12, "0")}`;
};
crypto.randomUUID = pinnedUuid;
syncBuiltinESMExports();
Object.defineProperty(globalThis.crypto, "randomUUID", { value: pinnedUuid, writable: true, configurable: true });
