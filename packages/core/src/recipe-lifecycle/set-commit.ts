// A planned set of document writes that a caller commits all at once: what recipe evolution and
// recipe installation hand a door that admits one guarded commit per write.
import type { ConceptId, OkfDocument, StorageBackend, Version } from "../types.js";
import { VersionConflict } from "../versioning.js";

/** One write of a planned set: the whole document as it is to be stored, and the version it
 * replaces: a version, `null` when the document must be absent, or left out for a write that
 * holds whatever is there. */
export interface DocumentSetWrite {
  doc: OkfDocument;
  expectedVersion?: Version | null;
}

/**
 * Commits a planned set of writes all at once or not at all, checking every given
 * `expectedVersion` (a `VersionConflict` when one has moved). Answers each write's new version, in
 * order, and a backend that reads the bundle after the commit. A throw that is not a
 * `VersionConflict` may have saved the set, unless the caller's own error type says otherwise.
 * The set names no writer: the commit attributes it to the caller its door admitted.
 */
export type DocumentSetCommit = (
  writes: readonly DocumentSetWrite[],
) => Promise<{ versions: readonly Version[]; after: StorageBackend }>;

/** The writes a set cannot carry: only documents travel in a `DocumentSetCommit`. */
const UNSTAGED_WRITES = new Set<PropertyKey>(["writeBlob", "writeReserved", "delete"]);

/**
 * A backend that reads through `backend` and keeps each document write in `writes` instead of
 * saving it. A write that must find the document absent (`expectedVersion: null`) is refused here,
 * as the commit would refuse it, when `backend` already holds it, so an installer that treats an
 * existing document as already installed decides the same way it would writing directly. Any other
 * kind of write throws: nothing reaches `backend`, except, with `files`, a file (`writeBlob`),
 * which goes to `backend` as it is; that backend may hold it for the caller's set.
 */
export function stagingBackend(backend: StorageBackend, writes: DocumentSetWrite[], options: { files?: boolean } = {}): StorageBackend {
  return new Proxy(backend, {
    get(target, property) {
      if (property === "writeBlob" && options.files) return target.writeBlob.bind(target);
      if (property === "write") {
        return async (id: ConceptId, doc: OkfDocument, options?: { expectedVersion?: Version | null }) => {
          const expected = options?.expectedVersion;
          if (expected === null && (await target.exists(id))) {
            throw new VersionConflict(id, null, (await target.read(id)).version);
          }
          writes.push({ doc: structuredClone(doc), ...(expected === undefined ? {} : { expectedVersion: expected }) });
          return "";
        };
      }
      if (UNSTAGED_WRITES.has(property)) {
        return async () => {
          throw new TypeError(`a set commit carries documents only; ${String(property)} is not staged`);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
