import type { HeadResult } from "@superbee/core/storage";

export const MAX_TRUSTED_ACTION_BODY_BYTES = 512 * 1024;
export const QUERY_PAGE = 100;

export interface HeadsListing {
  revision?: string;
  heads: HeadResult[];
  skipped: { id: string; reason: string }[];
}

export interface HeadPage {
  documents: HeadResult[];
  skipped?: HeadsListing["skipped"];
  token: string | null;
}

// The watcher and documents.query both use code-unit id order.
export function headIndex(heads: readonly HeadResult[], id: string): number {
  let lo = 0, hi = heads.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (heads[mid]!.id < id) lo = mid + 1;
    else hi = mid;
  }
  return heads[lo]?.id === id ? lo : -1;
}

export function requestedHeads(heads: readonly HeadResult[], ids: readonly string[]): HeadResult[] {
  const selected: HeadResult[] = [];
  for (const id of [...new Set(ids)].sort()) {
    const head = heads[headIndex(heads, id)];
    if (head) selected.push(head);
  }
  return selected;
}

/** Project only admitted rows, even if the runner answered from the full store. */
export function linkTitles(heads: readonly HeadResult[], ids: readonly string[]): [string, string][] {
  const wanted = new Set(ids);
  const titles: [string, string][] = [];
  for (const { id, frontmatter } of heads) {
    const title = frontmatter.title;
    if (wanted.has(id) && typeof title === "string" && title.trim()) titles.push([id, title]);
  }
  return titles;
}

/** Home and reader titles share the same revision checks. Return undefined on a moving walk.
 * Read page one even on a hit, so both the session and operation must still admit the read. */
export async function walkHeads<Refusal extends { ok: false } = never>(
  previous: HeadsListing | undefined,
  readPage: (after: string) => Promise<HeadPage | Refusal>,
): Promise<HeadsListing | Refusal | undefined> {
  let revision: string | null = null;
  const heads: HeadResult[] = [];
  const skipped = new Map<string, HeadsListing["skipped"][number]>();
  let after = "";
  for (;;) {
    const page = await readPage(after);
    if ("ok" in page) return page;
    if (!after) {
      revision = page.token;
      if (revision && previous?.revision === revision) return previous;
    } else if (revision !== page.token) return undefined;
    heads.push(...page.documents);
    for (const row of page.skipped ?? []) skipped.set(row.id, { id: row.id, reason: row.reason });
    // Left-out documents never count toward the limit, so a short page is the last one.
    if (page.documents.length < QUERY_PAGE) break;
    const next = page.documents[page.documents.length - 1]!.id;
    if (next <= after) throw new Error("Non-advancing document query");
    after = next;
  }
  return { heads, skipped: [...skipped.values()].sort((a, b) => a.id.localeCompare(b.id)), ...(revision ? { revision } : {}) };
}
