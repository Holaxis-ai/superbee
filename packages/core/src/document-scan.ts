/** Runtime-neutral document scan policy, shared by engine queries and backend-fed search. */
import { FilesystemIdentityAliasError, InvalidInputError } from "./errors.js";
import { MalformedDocumentError } from "./frontmatter-contract.js";
import { badDocumentName } from "./paths.js";
import { permissionDeniedReason } from "./skip-reasons.js";
import type { ConceptId, HeadResult, StorageBackend } from "./types.js";

/** A document a resilient scan skipped: malformed, denied by the host, or a file whose name no document can have. */
export interface SkippedDoc {
  id: ConceptId;
  reason: string;
}

/** Options for document and head scans. */
export interface QueryOptions {
  onSkip?: (skip: SkippedDoc) => void;
}

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

/**
 * The stable skip reason for a read the host refused, or `undefined` for any other failure. The
 * filesystem error's own message carries the absolute host path, so it is never the reason.
 */
function deniedReason(err: unknown): string | undefined {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return code === "EACCES" || code === "EPERM" ? permissionDeniedReason(code) : undefined;
}

/**
 * Delete-tolerant batch read: `readMany`, and when the batch fails because an id vanished (or,
 * with `onMalformed`, because one document is malformed, or, with `onAliased`, because one id is
 * spelled differently on disk, or, with `onDenied`, because the host refused to read one), the
 * same batch read again in halves until the failing ids stand alone. Absent ids are simply missing
 * from the result; a malformed, aliased or denied id is reported through its hook and skipped. An
 * id no document can have, which a listing gives for a badly named file, is never read: it is
 * reported through `onMalformed`, or fails the read without it. Any other failure still throws.
 * Halving keeps every surviving id inside a batch read, so one bad id costs about one more batch
 * rather than one unbatched read per id, which on a filesystem lists the document's directory for
 * every document. Shared by the scan path and the cross-bundle resolver, which issues one call per
 * bound alias.
 */
export async function readManyExisting<T>(
  backend: { read(id: ConceptId): Promise<T>; readMany(ids: ConceptId[]): Promise<T[]> },
  ids: ConceptId[],
  onMalformed?: (skip: SkippedDoc) => void,
  onAliased?: (skip: SkippedDoc) => void,
  onDenied?: (skip: SkippedDoc) => void,
): Promise<T[]> {
  const tolerated = (err: unknown): boolean =>
    isEnoent(err) ||
    (err instanceof MalformedDocumentError && onMalformed !== undefined) ||
    (err instanceof FilesystemIdentityAliasError && onAliased !== undefined) ||
    (deniedReason(err) !== undefined && onDenied !== undefined);
  const readOne = async (id: ConceptId): Promise<T[]> => {
    try {
      return [await backend.read(id)];
    } catch (candidate) {
      if (isEnoent(candidate)) return [];
      if (candidate instanceof MalformedDocumentError && onMalformed) {
        onMalformed({ id, reason: candidate.detail });
        return [];
      }
      if (candidate instanceof FilesystemIdentityAliasError && onAliased) {
        onAliased({ id, reason: candidate.message });
        return [];
      }
      const reason = deniedReason(candidate);
      if (reason !== undefined && onDenied) {
        onDenied({ id, reason });
        return [];
      }
      throw candidate;
    }
  };
  const readBatch = async (batch: ConceptId[]): Promise<T[]> => {
    try {
      return await backend.readMany(batch);
    } catch (err) {
      if (!tolerated(err)) throw err;
      if (batch.length === 1) return readOne(batch[0]!);
      const half = Math.ceil(batch.length / 2);
      return [...(await readBatch(batch.slice(0, half))), ...(await readBatch(batch.slice(half)))];
    }
  };
  const found: T[] = [];
  let start = 0;
  for (const [index, id] of ids.entries()) {
    const reason = badDocumentName(id);
    if (reason === undefined) continue;
    if (!onMalformed) throw new InvalidInputError(`'${id}.md': ${reason}`);
    if (index > start) found.push(...await readBatch(ids.slice(start, index)));
    onMalformed({ id, reason });
    start = index + 1;
  }
  return start === 0 ? readBatch(ids) : [...found, ...(start < ids.length ? await readBatch(ids.slice(start)) : [])];
}

/** Collect candidates only. The engine applies the same selection to every source. */
export async function scanDocuments(backend: StorageBackend, prefix: string | undefined, { onSkip }: QueryOptions, ids?: string[]) {
  return readManyExisting(backend, ids ?? await backend.list(prefix), onSkip, undefined, onSkip);
}

export async function scanHeads(backend: StorageBackend, prefix: string | undefined, options: QueryOptions, ids?: string[]): Promise<HeadResult[]> {
  return (await scanDocuments(backend, prefix, options, ids)).map(({ doc, version }) => ({
    id: doc.id, frontmatter: doc.frontmatter, version,
  }));
}
