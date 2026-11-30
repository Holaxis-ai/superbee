/**
 * The serialization operations measure and hash: keys sorted at every level, `undefined` members
 * dropped, and a bound on nodes and depth so a hostile value cannot run the serializer away. An
 * operation's byte bound is measured over this form, and the read identities operations compute
 * (`modelVersion`, `readIdentity`) are `versionOfBytes` over it, so a host that recomputes one of
 * those identities must use this function. Core keeps other serializers for its own identities
 * (search cursors, recipe stamps); they are not interchangeable with this one.
 */
export class ResultTooLargeError extends Error {
  constructor() {
    super("result too large");
    this.name = "ResultTooLargeError";
  }
}

const encoder = new TextEncoder();

export function canonicalJson(value: unknown, lossless = false): string {
  return serialize(value, lossless, 10_000);
}

/** Input sizing uses the same traversal and encoding as canonical identities. The original
 * value stays authoritative for validation; callers must not substitute a normalized clone. */
export function canonicalJsonByteLength(value: unknown): number {
  return encoder.encode(canonicalJson(value)).byteLength;
}

/** Bundle graphs aggregate many individually bounded records and relationships. Keep their
 * traversal bounded independently of ordinary operation inputs; the graph readers and the runner
 * still enforce the graph's byte, document and relationship ceilings. Encoding is identical. */
export function canonicalGraphJson(value: unknown): string {
  return serialize(value, false, 100_000);
}

function serialize(value: unknown, lossless: boolean, maxNodes: number): string {
  const active = new Set<object>();
  let nodes = 0;
  const normalize = (candidate: unknown, depth = 0): unknown => {
    nodes += 1;
    if (nodes > maxNodes || depth > 16) throw new ResultTooLargeError();
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") return candidate;
    if (typeof candidate === "number" && Number.isFinite(candidate) && !(lossless && Object.is(candidate, -0)))
      return candidate;
    if (Array.isArray(candidate)) {
      if (
        lossless &&
        (Reflect.ownKeys(candidate).length !== candidate.length + 1 ||
          Object.getPrototypeOf(candidate) !== Array.prototype ||
          Array.from({ length: candidate.length }, (_, i) => i).some((i) => {
            const descriptor = Object.getOwnPropertyDescriptor(candidate, i);
            return !descriptor || !descriptor.enumerable || !("value" in descriptor);
          }))
      )
        throw new ResultTooLargeError();
      if (active.has(candidate)) throw new ResultTooLargeError();
      active.add(candidate);
      const result = candidate.map((child) => normalize(child, depth + 1));
      active.delete(candidate);
      return result;
    }
    if (candidate && typeof candidate === "object" && Object.getPrototypeOf(candidate) === Object.prototype) {
      if (
        lossless &&
        Reflect.ownKeys(candidate).some((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(candidate, key)!;
          return typeof key !== "string" || !descriptor.enumerable || !("value" in descriptor);
        })
      )
        throw new ResultTooLargeError();
      if (active.has(candidate)) throw new ResultTooLargeError();
      active.add(candidate);
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(candidate as Record<string, unknown>).sort()) {
        const child = (candidate as Record<string, unknown>)[key];
        if (lossless && child === undefined) throw new ResultTooLargeError();
        if (child !== undefined)
          Object.defineProperty(result, key, { value: normalize(child, depth + 1), enumerable: true });
      }
      active.delete(candidate);
      return result;
    }
    throw new ResultTooLargeError();
  };
  return JSON.stringify(normalize(value));
}
