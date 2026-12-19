import type { HomeListing, HomeRequest } from "./home.js";
import type { HeadResult } from "@superbee/core/storage";

export const MAX_TRUSTED_ACTION_BODY_BYTES = 512 * 1024;
export const QUERY_PAGE = 100;

/** A page-only host answers either presentation request with page one. */
export type ListingRequest = { home: HomeRequest & { revision?: string } } | { titles: readonly string[] } | { after: string };
export type ListingData = { home: HomeListing } | { unchanged: string } | { titles: [string, string][] } | HeadPage;

export interface HeadsListing {
  heads: HeadResult[];
  skipped: { id: string; reason: string }[];
}

export interface HeadPage {
  documents: HeadResult[];
  skipped?: HeadsListing["skipped"];
  revision?: string;
}

// The watcher and documents.query both use code-unit id order.
function headIndex(heads: readonly HeadResult[], id: string): number {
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
