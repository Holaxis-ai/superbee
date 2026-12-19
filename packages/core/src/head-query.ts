import { okfVersionOfStoredRoot } from "./portable-frontmatter.js";
import type { StorageBackend } from "./types.js";

// Only the exact filesystem store or its own catalog reader can supply captured reads.
// A wrapper with access checks keeps its own dispatch.
export const queryReaders = new WeakMap<StorageBackend, () => StorageBackend>();

/** Acquire a reader for one head query, including convention selection and ordering. */
export function headQueryStore(store: StorageBackend): StorageBackend {
  return queryReaders.get(store)?.() ?? store;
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
