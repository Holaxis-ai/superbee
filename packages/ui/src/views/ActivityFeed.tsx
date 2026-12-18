import { useEffect, useMemo, useRef } from "react";
import type { Listing } from "../query/useListing.js";
import type { ModelKind } from "../api/pages.js";
import type { DocHead } from "../api/types.js";
import { navigate } from "../routing.js";
import { formatWhen } from "./format.js";
import { meaningfulChangeTimeValue } from "@superbee/core/meaningful-change-time";
import { mutationActorFromFrontmatter } from "@superbee/core/mutation-attribution";
import { projectLogicalKindFields } from "@superbee/core/kinds";
import { resolveOkfEdition } from "@superbee/core/okf-authoring";

export interface FeedRow {
  id: string;
  version: string;
  kind: string;
  title: string;
  /** Advisory attribution for the latest attributed mutation; never ownership or authentication. */
  actor?: string;
  /** Lifecycle state, when the doc's kind declares one (e.g. a Task's `status`). */
  status?: string;
  /** Who the work belongs to, when declared — the field a reader means by "who is on this". */
  assignee?: string;
  when: string | null;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Home supplies the newest documents. Interpret their display fields with the current Kind model. */
export function feedRows(heads: DocHead[], okfVersion: string, kinds: readonly ModelKind[]): FeedRow[] {
  const kindsByType = new Map(kinds.map((kind) => [kind.governs, kind]));
  return heads.map((h) => {
    const title = stringField(h.frontmatter.title) ?? h.id;
    const timestamp = stringField(meaningfulChangeTimeValue(h.frontmatter)) ?? "";
    const kindName = String(h.frontmatter.type ?? "Doc");
    const kind = kindsByType.get(kindName);
    const projected = kind
      ? projectLogicalKindFields(okfVersion, kind, h.frontmatter)
      : h.frontmatter;
    return {
      id: h.id,
      version: h.version,
      kind: kindName,
      title,
      actor: mutationActorFromFrontmatter(h.frontmatter),
      // Workflow progress is Kind-aware and edition-neutral. In current bundles a lifecycle
      // `status` is never mistaken for task progress; legacy bundles project their declared
      // status coordinate through the same logical field.
      status: stringField(projected.progress_status),
      assignee: stringField(h.frontmatter.assignee),
      when: formatWhen(timestamp),
    };
  });
}

/** Ids whose row is NEW or CHANGED relative to the previous snapshot (best-effort freshness marker). `null` previous = first load, nothing is "fresh". Pure. */
export function freshIds(rows: FeedRow[], previous: Map<string, string> | null): Set<string> {
  const fresh = new Set<string>();
  if (previous === null) return fresh;
  for (const row of rows) {
    if (previous.get(row.id) !== row.version) fresh.add(row.id);
  }
  return fresh;
}

export function ActivityFeed({ homeQuery, kindsQuery }: Listing) {
  const previousRef = useRef<Map<string, string> | null>(null);
  const rows = useMemo(() => homeQuery.data && kindsQuery.data
    ? feedRows(homeQuery.data.activity, resolveOkfEdition(kindsQuery.data.okfVersion), kindsQuery.data.kinds)
    : [], [homeQuery.data, kindsQuery.data]);
  const fresh = freshIds(rows, previousRef.current);

  useEffect(() => {
    if (homeQuery.data && kindsQuery.data) previousRef.current = new Map(rows.map((r) => [r.id, r.version]));
  }, [rows, homeQuery.data, kindsQuery.data]);

  if (homeQuery.isPending || kindsQuery.isPending) return <p className="view-status">Loading activity…</p>;
  if (homeQuery.isError) {
    return <p className="view-status view-status-error">Could not load activity: {homeQuery.error.message}</p>;
  }
  if (rows.length === 0) {
    return (
      <p className="feed-empty">
        You don’t have any activity in this bundle yet. Think of this feed like Superbee's pulse; it shows you who is
        working on what. For example it might show you that a task was created by a Claude agent on behalf of a human
        user, or that a Codex agent wrote up how a part of the system works.
      </p>
    );
  }
  return (
    <ul className="feed-list">
      {rows.map((row) => (
        <li key={row.id} className={fresh.has(row.id) ? "feed-item feed-row-fresh" : "feed-item"}>
          {/* The reader is the row's destination (designs/doc-reader): the feed announces a doc, clicking reads it. */}
          <button type="button" className="feed-row" onClick={() => navigate({ view: "doc", id: row.id })}>
            <span className="feed-meta">
              <span className="feed-kind">{row.kind}</span>
              {row.status && (
                <>
                  <span className="feed-sep"> · </span>
                  <span className="feed-status">{row.status}</span>
                </>
              )}
              {row.assignee && (
                <>
                  <span className="feed-sep"> · </span>
                  <span className="feed-assignee">for {row.assignee}</span>
                </>
              )}
            </span>
            <span className="feed-title">“{row.title}”</span>
            {(row.actor || row.when) && (
              <span className="feed-provenance">
                {row.actor && (
                  <>
                    attributed to <span className="feed-actor">{row.actor}</span>
                  </>
                )}
                {row.actor && row.when && <span className="feed-sep"> · </span>}
                {row.when && <span className="feed-when">{row.when}</span>}
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}
