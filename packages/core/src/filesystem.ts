/** Explicit Node filesystem construction, independent of executable or CLI startup. */
import { FilesystemBackend, catalogContext, filesystemHeadQuery, withFilesystemRootMutationLock } from "./backend.js";
import { documentReaders } from "./head-query.js";
import { initBundle } from "./bundle.js";
import { captureFilesystemHostPolicy, type FilesystemHostPolicy } from "./filesystem-host.js";
import {
  filesystemMutationLockPath,
  withFilesystemMutationLock,
  type FilesystemMutationLockOptions,
} from "./filesystem-lock.js";
import type { Bundle, InitBundleOptions, StorageBackend } from "./types.js";

export { FilesystemBackend, localInventoryFingerprint } from "./backend.js";
export type { FilesystemBackendOptions, FilesystemHostPolicy } from "./filesystem-host.js";

/** Apply the same guard to each query's filesystem scan. A guarded folder does
 * not opt into catalog reuse, and other stores keep their own read behavior. */
export function guardFilesystemBackend(store: StorageBackend, guard: ProxyHandler<StorageBackend>): StorageBackend {
  const guarded = new Proxy(store, guard);
  if (catalogContext(store) && !store.queryHeads) {
    documentReaders.set(guarded, { heads: () => new Proxy(filesystemHeadQuery(store), guard) });
  }
  return guarded;
}

export interface FilesystemRuntime {
  backend(root: string): FilesystemBackend;
  initBundle(root: string, options?: InitBundleOptions): Promise<Bundle>;
  withMutationLock<T>(target: string, body: () => Promise<T>, options?: Omit<FilesystemMutationLockOptions, "hostPolicy">): Promise<T>;
  mutationLockPath(target: string, portableRoot?: string): string;
  /**
   * Run `body` holding the same root lock every document write to the bundle at `root` holds, so
   * an outside step that moves files under the bundle (a Git rebase, say) is ordered with writes.
   * `body` must not write through a backend for the same root: that write would wait on this lock.
   */
  withRootMutationLock<T>(root: string, body: () => Promise<T>): Promise<T>;
}

/** Each runtime retains its selected host; it never changes another consumer's defaults. */
export function createFilesystemRuntime(policy?: FilesystemHostPolicy): FilesystemRuntime {
  const hostPolicy = captureFilesystemHostPolicy(policy);
  return Object.freeze({
    backend: (root: string) => new FilesystemBackend(root, { hostPolicy }),
    initBundle: (root: string, options?: InitBundleOptions) => initBundle(root, options, { hostPolicy }),
    withMutationLock: <T>(target: string, body: () => Promise<T>, options?: Omit<FilesystemMutationLockOptions, "hostPolicy">) =>
      withFilesystemMutationLock(target, body, { ...options, hostPolicy }),
    mutationLockPath: (target: string, portableRoot?: string) => filesystemMutationLockPath(target, portableRoot, hostPolicy),
    withRootMutationLock: <T>(root: string, body: () => Promise<T>) =>
      withFilesystemRootMutationLock(root, body, hostPolicy),
  });
}

export { snapshotHostPolicy } from "./host-policy-snapshot.js";
