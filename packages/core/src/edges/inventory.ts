import { documentReaders, type DocumentNames } from "../head-query.js";
import { compareStorageKeys } from "../paths.js";
import type { StorageBackend } from "../types.js";
import type { edgeScope } from "./find.js";

/** A folder can prune unrelated subtrees. Other stores retain their own
 * listing order and visibility. Never infer a full inventory from a pruned walk. */
export async function edgeInventory(backend: Pick<StorageBackend, "list" | "readReserved">, scope: ReturnType<typeof edgeScope>) {
  const discover = documentReaders.get(backend)?.discover;
  const list = async (names?: DocumentNames) =>
    (names && discover?.(names)) ?? { ids: await backend.list(), complete: true };
  const { ids: all, complete } = await list(scope?.names);
  const ids = scope ? all.filter(scope.includes) : all;
  if (!scope || (scope.outgoing && complete && ids.length === all.length)) return { ids };
  const { includes, outgoing, names: initial } = scope;
  if (!outgoing) return { ids, includes };
  return { ids, includes, outgoing, expand };

  async function expand(targets: Set<string>) {
    // A pruned folder needs a second walk for targets, including previously
    // missing ones. Combine the two disjoint lists in filesystem order.
    const names = { ids: [...targets], prefixes: [] };
    const other = !targets.size ? [] : (complete ? all : (await list(names)).ids).filter(id => targets.has(id));
    const covered = (id: string) => includes(id) || targets.has(id);
    const inventory = complete ? all.filter(covered) : ids.concat(other).sort(compareStorageKeys);
    const both = { ids: initial.ids.concat(names.ids), prefixes: initial.prefixes };
    const reader = {
      list: async () => (await list(both)).ids,
      readReserved: backend.readReserved.bind(backend),
    };
    return { other, covered, inventory, reader, names };
  }
}
