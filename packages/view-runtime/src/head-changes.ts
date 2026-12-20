import { isDeepStrictEqual } from "node:util";
import type { DocumentHead, Frontmatter } from "@superbee/core";

type Head = DocumentHead & { frontmatter?: Frontmatter };

/** Both local hosts compare snapshots in Core ID order. Only the shell also tracks decoded metadata. */
export function diffDocumentHeads(prev: readonly Head[], next: readonly Head[]) {
  const docsChanged: { id: string; version: string }[] = [];
  const docsRemoved: string[] = [];
  let reset = false;
  let i = 0;
  for (const { id, version, frontmatter } of next) {
    while (i < prev.length && prev[i]!.id < id) docsRemoved.push(prev[i++]!.id);
    const prior = prev[i]?.id === id ? prev[i++] : undefined;
    if (!prior || prior.version !== version) docsChanged.push({ id, version });
    // An edition change during decoding can reinterpret the same bytes.
    else if (!reset && !isDeepStrictEqual(prior.frontmatter, frontmatter)) reset = true;
  }
  while (i < prev.length) docsRemoved.push(prev[i++]!.id);
  return { changed: docsChanged, removed: docsRemoved, reset };
}
