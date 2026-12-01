// The CLI as a door to `@superbee/operations` over a local bundle: the ports built from Core over
// the bundle's store, and the request context a command runs an operation under. Nothing here
// decides who may read: a local bundle is the person's own folder, so the ports are the whole store.
//
// Unrelated to `local-operation.ts`, which runs trusted plugin code bound by `op bind --local`.
import { versionOfBytes, type Bundle } from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import type { OperationContext } from "@superbee/operations";
import { localPorts, type LocalPorts } from "@superbee/operations/local";
import { DEFAULT_SOURCES } from "./recipe-resolver.js";

/** A context with no deadline: a command runs until it finishes or `signal` aborts. */
export function cliOperationContext(signal: AbortSignal = new AbortController().signal): OperationContext {
  return { requestId: crypto.randomUUID(), now: new Date(), deadline: new Date(8.64e15), signal };
}

/** Every port the local operations take, over `bundle`'s store. A search cursor is bound to the
 * bundle's root, as `superbee search` binds it. Recipes resolve as `recipe evolve` resolves them
 * (registered plugins, built-ins, then a folder path), and writes are attributed to `actor`. */
export function localBundlePorts(bundle: Bundle, options: { readonly actor?: string } = {}): LocalPorts {
  return localPorts(backendFor(bundle), {
    searchScope: versionOfBytes(bundle.root),
    recipeSources: DEFAULT_SOURCES,
    ...(options.actor === undefined ? {} : { actor: options.actor }),
  });
}
