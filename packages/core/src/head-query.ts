import { okfVersionOfStoredRoot } from "./portable-frontmatter.js";
import type { DocumentHead } from "./heads-digest.js";
import type { QueryOptions } from "./document-scan.js";
import type { StorageBackend } from "./types.js";

/** A union of exact document names and lexical prefixes. */
export interface DocumentNames {
  readonly ids: readonly string[];
  readonly prefixes: readonly string[];
}

// Register the exact reader. A wrapper with access checks keeps its own dispatch.
interface DocumentReader {
  heads(): StorageBackend;
  versions?(options: QueryOptions): Promise<DocumentHead[]> | undefined;
  discover?(names: DocumentNames): Promise<{ ids: string[]; complete: boolean }> | undefined;
}
export const documentReaders = new WeakMap<Pick<StorageBackend, "list">, DocumentReader>();

/** Acquire a reader for one head query, including convention selection and ordering. */
export function headQueryStore(store: StorageBackend): StorageBackend {
  return documentReaders.get(store)?.heads() ?? store;
}

/** Keep the original bytes so strict consumers can still reject malformed declarations. */
export function queryRoot(store: StorageBackend) {
  let root: ReturnType<StorageBackend["readReserved"]> | undefined;
  let version: Promise<string | undefined> | undefined;
  const index = () => root ??= store.readReserved("", "index.md");
  const edition = () => version ??= index().then(okfVersionOfStoredRoot);
  return { index, edition };
}

/** Preserve the receiver of the filesystem store's private-field methods. */
export function withReads(store: StorageBackend, reads: Partial<Pick<StorageBackend, "read" | "readMany" | "readReserved" | "queryHeads">>) {
  return new Proxy(store, {
    get(target, key) {
      if (Object.hasOwn(reads, key)) return Reflect.get(reads, key);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
