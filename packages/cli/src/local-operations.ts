// The CLI as a door to `@superbee/operations` over a local bundle: the ports built from Core over
// the bundle's store, and the request context a command runs an operation under. Nothing here
// decides who may read: a local bundle is the person's own folder, so the ports are the whole store.
//
// Unrelated to `local-plugin-run.ts`, which runs trusted plugin code bound by `op bind --local`.
import { versionOfBytes, type Bundle } from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import type { OperationContext } from "@superbee/operations";
import { localPorts, type LocalPorts } from "@superbee/operations/local";
import { LocalSearch, type LocalSearchDeps } from "./local-search.js";
import { DEFAULT_SOURCES } from "./recipe-resolver.js";

/** A context with no deadline: a command runs until it finishes or `signal` aborts. */
export function cliOperationContext(signal: AbortSignal = new AbortController().signal): OperationContext {
  return { requestId: crypto.randomUUID(), now: new Date(), deadline: new Date(8.64e15), signal };
}

/** Every port the local operations take, over `bundle`'s store. Search goes through the same
 * local search as `superbee search` (the disk index, in memory only when it is unavailable), and a
 * search cursor is bound to the bundle's root, as `superbee search` binds it; `close()` releases the
 * index, which otherwise stays open for the ports' lifetime, one command. Recipes resolve as
 * `recipe evolve` resolves them (registered plugins, built-ins, then a folder path), and writes are
 * attributed to `actor`. */
export function localBundlePorts(
  bundle: Bundle,
  options: { readonly actor?: string; readonly search?: LocalSearchDeps } = {},
): LocalPorts & { readonly close: () => void } {
  const local = new LocalSearch(bundle, options.search);
  const ports = localPorts(backendFor(bundle), {
    searchScope: versionOfBytes(bundle.root),
    searchSource: async (store) => local.source(store),
    recipeSources: DEFAULT_SOURCES,
    ...(options.actor === undefined ? {} : { actor: options.actor }),
  });
  // Defined, not spread: `search` is a getter that hands each run its own source.
  return Object.defineProperty(ports, "close", { value: () => local.close(), enumerable: false }) as LocalPorts & {
    readonly close: () => void;
  };
}
