/** The local shell's presentation of a completed document selection. No bodies or storage reads. */
import { meaningfulChangeTimeValue } from "@superbee/core/meaningful-change-time";
import type { HeadResult } from "@superbee/core/storage";
import type { HeadsListing } from "./listing.js";
import { sectionOf } from "@superbee/core/system-documents";

export const GROUP_CAP = 6;
export const GROUP_PAGE_SIZE = 50;
export const SEARCH_LIMIT = 40;
export const FEED_LIMIT = 8;
const SKIP_SAMPLE = 20;
export const OWN_RECORDS_GROUP = "Superbee's own records";

export interface HomeRequest {
  filter?: string;
  group?: { kind: string; own?: boolean; offset: number };
}

export interface BrowseRow {
  id: string;
  kind: string;
  title: string;
  timestamp: string;
}

export interface BrowseGroup {
  kind: string;
  own?: boolean;
  total: number;
  offset: number;
  rows: BrowseRow[];
}

/** Only the Activity rows include full heads for Kind-specific status and attribution. */
export interface HomeListing {
  revision?: string;
  skipped: HeadsListing["skipped"];
  skippedTotal?: number;
  activity: HeadResult[];
  groups: BrowseGroup[];
  search?: { rows: BrowseRow[]; total: number };
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function prepareHome(
  heads: readonly HeadResult[],
  skipped: HomeListing["skipped"] = [],
): (request?: HomeRequest) => HomeListing {
  const byKind = new Map<string | null, BrowseRow[]>();
  const activity: HeadResult[] = [];
  const documents: BrowseRow[] = [];
  const entries: { head: HeadResult; row: BrowseRow; own: boolean }[] = [];
  for (const head of heads) {
    const section = sectionOf(head);
    if (section !== "documents" && section !== "superbee") continue;
    const row = {
      id: head.id,
      kind: String(head.frontmatter.type ?? "Doc"),
      title: nonblank(head.frontmatter.title) ?? head.id,
      timestamp: nonblank(meaningfulChangeTimeValue(head.frontmatter)) ?? "",
    };
    entries.push({ head, row, own: section === "superbee" });
  }
  // Stable ties retain query id order. Browse, Activity and literal search share this ordering.
  entries.sort(({ row: a }, { row: b }) => b.timestamp.localeCompare(a.timestamp) || a.title.localeCompare(b.title));
  for (const { row, head, own } of entries) {
    const key = own ? null : row.kind;
    let rows = byKind.get(key);
    if (!rows) {
      rows = [];
      byKind.set(key, rows);
    }
    rows.push(row);
    if (own) continue;
    if (activity.length < FEED_LIMIT) activity.push(head);
    documents.push(row);
  }
  return ({ filter, group } = {}) => {
    const query = filter?.trim().toLowerCase();
    const search = query ? { rows: [] as BrowseRow[], total: 0 } : undefined;
    if (query && search) {
      for (const row of documents) {
        if (!row.title.toLowerCase().includes(query) && !row.id.toLowerCase().includes(query)) continue;
        if (search.total < SEARCH_LIMIT) search.rows.push(row);
        search.total++;
      }
    }
    const groups: BrowseGroup[] = [];
    for (const [key, rows] of byKind) {
      const kind = key ?? OWN_RECORDS_GROUP;
      const expanded = group?.kind === kind && !!group.own === (key === null);
      const offset = expanded && group.offset < rows.length ? group.offset : 0;
      groups.push({ kind, ...(key === null ? { own: true } : {}), offset, total: rows.length,
        rows: search ? [] : rows.slice(offset, offset + (expanded ? GROUP_PAGE_SIZE : GROUP_CAP)) });
    }
    return {
      groups, activity, skipped: skipped.slice(0, SKIP_SAMPLE),
      ...(skipped.length > SKIP_SAMPLE && { skippedTotal: skipped.length }),
      ...(search && { search }),
    };
  };
}
