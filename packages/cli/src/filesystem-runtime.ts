import {
  createFilesystemRuntime,
  FilesystemBackend,
  type FilesystemRuntime,
  type InitBundleOptions,
  type FilesystemMutationLockOptions,
  type Bundle,
} from "@superbee/core";
import { FileJournaledBackend, type FileJournaledBackendOptions } from "@superbee/core/file-journaled-backend";
import { filesystemPushRoleLocks, type FilesystemPushRoleOptions } from "@superbee/core/filesystem-push-role";
import { settleStoppedMove } from "@superbee/board-git";
import { currentFilesystemHost } from "./runtime-context.js";
const runtimes = new WeakMap<object, FilesystemRuntime>();
let defaultRuntime: FilesystemRuntime | undefined;
/** Whatever takes a root lock first puts back what a sync stopped part way left in that folder. */
export function cliFilesystemRuntime(): FilesystemRuntime {
  const host = currentFilesystemHost();
  if (!host) return (defaultRuntime ??= createFilesystemRuntime(undefined, settleStoppedMove));
  let runtime = runtimes.get(host);
  if (!runtime) {
    runtime = createFilesystemRuntime(host, settleStoppedMove);
    runtimes.set(host, runtime);
  }
  return runtime;
}
export function configuredBundle(root: string): Bundle {
  return { root, backend: cliFilesystemRuntime().backend(root) };
}
export function configuredInitBundle(
  root: string,
  options?: InitBundleOptions,
): Promise<Bundle> {
  return cliFilesystemRuntime().initBundle(root, options);
}
export function withCliFilesystemMutationLock<T>(
  target: string,
  body: () => Promise<T>,
  options?: FilesystemMutationLockOptions,
): Promise<T> {
  return cliFilesystemRuntime().withMutationLock(target, body, options);
}

/** Local byte access and egress checks apply to implicit and explicitly configured filesystems. */
export function isFilesystemBundle(bundle: Bundle): boolean {
  return !bundle.backend || bundle.backend instanceof FilesystemBackend;
}

/** Checkout readers, writers and synchronizers share the host's lock namespace. */
export function cliPushRoleLocks(options: FilesystemPushRoleOptions = {}) {
  const hostPolicy = currentFilesystemHost();
  return filesystemPushRoleLocks({ ...options, ...(hostPolicy ? { hostPolicy } : {}) });
}

export function openCliJournaledBackend(options: FileJournaledBackendOptions) {
  const hostPolicy = currentFilesystemHost();
  return FileJournaledBackend.open({ ...options, ...(hostPolicy ? { hostPolicy } : {}) });
}
