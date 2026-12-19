/** Pair each runtime's error with its stack overflow message so unrelated failures propagate. */
export function isStackExhaustion(error: unknown): boolean {
  if (error instanceof RangeError) return /call stack/i.test(error.message);
  return error instanceof Error && error.name === "InternalError" && /recursion/i.test(error.message);
}
