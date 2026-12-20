/**
 * The doc reader page: one concept doc rendered in the SHELL —
 * frontmatter as a header card (kind pill, kind-declared field chips, actor, freshness), the body
 * through the bounded AST→React pipeline (`markdown.tsx` — the security boundary lives there), and
 * the derived "Cited by" list off the edges endpoint. OUTBOUND edges are not a separate section:
 * they are the doc's own body links, rendered IN PLACE — a bare concept-link block becomes an
 * inline "verb → target-title" edge list (markdown.tsx). Blue bar = shell surface (PageFrame's
 * teal bar means "inside a sandboxed View"; this page is trusted chrome).
 *
 * Live: SSE doc changes for THIS id invalidate-and-refetch (the stream carries no frontmatter);
 * resync refetches unconditionally. A doc REMOVED while open lands in an honest terminal state
 * (PageFrame's revoke posture); an id that never existed renders not-found with a way home.
 * Kind-declared chips and the inline edge titles are display-only projections of the bundle's own
 * docs — mechanism in the shell, meaning from the bundle.
 */
import { useEffect, useMemo, useState } from "react";
import { refreshAfterRead } from "../query/queryClient.js";
import { useReaderListing } from "../query/useListing.js";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getDoc, ApiError } from "../api/client.js";
import { fetchDocumentOpenCommand, fetchEdges } from "../api/pages.js";
import { subscribeToChanges, subscribeToResync } from "../pages/pageEvents.js";
import { navigate } from "../routing.js";
import { formatWhen } from "./format.js";
import { renderMarkdown, type RenderedMarkdown } from "@superbee/markdown-renderer";
import { meaningfulChangeTimeValue } from "@superbee/core/meaningful-change-time";
import {
  mutationActorFromFrontmatter,
  SUPERBEE_UPDATED_BY_FIELD,
} from "@superbee/core/mutation-attribution";
import { trustTier } from "@superbee/core/verification";

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function canRetainLastDocument(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof ApiError && error.status >= 500);
}

/** Frontmatter fields the header card shows as chips: kind-DECLARED fields with scalar values (status and friends), excluding the standard identity fields the card already presents. */
const STANDARD_FIELDS = new Set([
  "type",
  "title",
  "actor",
  "updated_by",
  SUPERBEE_UPDATED_BY_FIELD,
  "timestamp",
  "description",
  "tags",
]);

function renderBody(id: string, body: string, titleFor: (target: string) => string | undefined) {
  return renderMarkdown(body, {
    fromId: id,
    onNavigateDoc: (target) => navigate({ view: "doc", id: target }),
    titleFor,
    externalLinks: "https",
  });
}

function DocBody({ id, rendered }: { id: string; rendered: RenderedMarkdown }) {
  return (
    <>
      <div className="doc-body">{rendered.element}</div>
      {rendered.bounded && (
        <p className="doc-bounded-note">
          This document is shown in a limited form. The full content is in the bundle
          (read it with <code>superbee doc read {id}</code>).
        </p>
      )}
    </>
  );
}

export function DocPage({ docId }: { docId: string }) {
  const queryClient = useQueryClient();
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const docQuery = useQuery({
    queryKey: ["doc", docId],
    queryFn: () => getDoc(docId),
    retry: false,
  });
  const openCommandQuery = useQuery({
    queryKey: ["doc-open-command", docId],
    queryFn: () => fetchDocumentOpenCommand(docId),
    retry: false,
    refetchInterval: false,
  });
  const refreshFailed =
    docQuery.isRefetchError && docQuery.data !== undefined && canRetainLastDocument(docQuery.error);
  const visibleDoc = docQuery.isError && !refreshFailed ? undefined : docQuery.data?.doc;
  const id = visibleDoc?.id ?? docId;
  const body = visibleDoc?.body ?? "";
  // Only the bounded renderer knows which links actually display a target title.
  const initial = useMemo(() => {
    const targets = new Set<string>();
    const rendered = renderBody(id, body, (target) => {
      targets.add(target);
      return undefined;
    });
    return { rendered, targets: [...targets] };
  }, [id, body]);
  const { titlesQuery, kindsQuery } = useReaderListing(initial.targets);
  const pairs = titlesQuery.isError ? undefined : titlesQuery.data;
  const rendered = useMemo(() => {
    if (!pairs?.length) return initial.rendered;
    const titles = new Map(pairs);
    return renderBody(id, body, (target) => titles.get(target));
  }, [id, body, initial, pairs]);
  const backlinksQuery = useQuery({
    queryKey: ["doc-backlinks", docId],
    queryFn: ({ signal }) => fetchEdges({ to: docId }, signal),
  });

  useEffect(() => {
    return subscribeToChanges((e) => {
      if (e.readerReset || e.docs.changed.some((c) => c.id === docId) || e.docs.removed.includes(docId)) {
        void refreshAfterRead(queryClient, { queryKey: ["doc", docId] });
      }
      if (e.docs.changed.length > 0 || e.docs.removed.length > 0) {
        void queryClient.invalidateQueries({ queryKey: ["doc-backlinks", docId] });
      }
    });
  }, [queryClient, docId]);

  useEffect(() => setCopyStatus("idle"), [docId]);

  async function copyOpenCommand(command: string): Promise<void> {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(command);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }

  useEffect(() => {
    return subscribeToResync(() => {
      void refreshAfterRead(queryClient, { queryKey: ["doc", docId] });
      void queryClient.invalidateQueries({ queryKey: ["doc-backlinks", docId] });
    });
  }, [queryClient, docId]);

  const bar = (
    <div className="page-frame-bar doc-bar">
      <button type="button" className="page-back" onClick={() => navigate({ view: "launcher" })}>
        ← Home
      </button>
      <span className="page-frame-title">{docId}</span>
    </div>
  );

  if (docQuery.isPending) {
    return (
      <div className="page-frame">
        {bar}
        <p className="view-status">Loading doc…</p>
      </div>
    );
  }

  if (docQuery.isError && !refreshFailed) {
    const err = docQuery.error;
    const gone = err instanceof ApiError && err.status === 404;
    return (
      <div className="page-frame">
        {bar}
        <div className="doc-terminal">
          <p className="view-status view-status-error">
            {gone
              ? `No doc '${docId}' exists in this bundle${docQuery.isRefetchError ? " — it may have been removed" : ""}.`
              : `Could not load '${docId}': ${err instanceof Error ? err.message : String(err)}`}
          </p>
          {!gone && <button type="button" onClick={() => void docQuery.refetch()}>Retry</button>}
          <button type="button" className="page-back" onClick={() => navigate({ view: "launcher" })}>
            Back to home
          </button>
        </div>
      </div>
    );
  }

  const { doc } = docQuery.data;
  const fm = doc.frontmatter;
  const kind = String(fm.type ?? "Doc");
  const title = stringField(fm.title) ?? doc.id;
  const actor = mutationActorFromFrontmatter(fm);
  const when = formatWhen(stringField(meaningfulChangeTimeValue(fm)));
  const edition = kindsQuery.data?.okfVersion;
  const trust = edition === undefined ? undefined : trustTier(fm, edition);
  // Chips show the KIND-DECLARED fields present on this doc (required first, then optional) —
  // mechanism in the shell, meaning from the bundle's own conventions. An ungoverned doc shows
  // no chips (its identity fields are already on the card).
  const declared = kindsQuery.data?.kinds.find((k) => k.governs === kind);
  const chips: Array<[string, string]> = [];
  for (const key of declared ? [...declared.fields.required, ...declared.fields.optional] : []) {
    if (STANDARD_FIELDS.has(key)) continue;
    const value = fm[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      chips.push([key, String(value)]);
    }
    if (chips.length >= 6) break;
  }

  const backlinks = backlinksQuery.data;

  return (
    <div className="page-frame">
      {bar}
      <article className="doc-page">
        {refreshFailed && (
          <aside className="doc-refresh-warning" role="status">
            <div className="doc-refresh-summary">
              <p>Could not refresh; displaying the last loaded version.</p>
              <button type="button" onClick={() => void docQuery.refetch()}>
                Retry
              </button>
            </div>
            {openCommandQuery.data && (
              <div className="doc-refresh-command">
                <span>Reopen from a terminal:</span>
                <code>{openCommandQuery.data}</code>
                <button
                  type="button"
                  aria-label="Copy document reopen command"
                  onClick={() => void copyOpenCommand(openCommandQuery.data!)}
                >
                  {copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : "Copy"}
                </button>
              </div>
            )}
          </aside>
        )}
        <header className="doc-head">
          <h1>{title}</h1>
          <p className="doc-head-meta">
            <span className="pill">{kind}</span>
            <span className="doc-id">{doc.id}</span>
            {chips.map(([key, value]) => (
              <span key={key} className="doc-chip">
                {key}: {value}
              </span>
            ))}
            {trust !== undefined && (
              <span className={`doc-chip doc-trust doc-trust-${trust}`} title="OKF trust tier derived from verified events">
                trust: {trust}
              </span>
            )}
            {actor && <span>{actor}</span>}
            {when && <span className="doc-when">{when}</span>}
          </p>
        </header>
        <DocBody id={doc.id} rendered={rendered} />
        {/* Outbound edges render inline in the body above (markdown.tsx). Only "Cited by" —
            backlinks from OTHER docs, which are not in this body — needs a section. */}
        <section className="doc-relationships">
          <div className="doc-backlinks">
            <h2>Cited by</h2>
            {backlinksQuery.isError ? (
              <p role="status">
                Could not load citations.{" "}
                <button type="button" onClick={() => void backlinksQuery.refetch()}>Retry</button>
              </p>
            ) : !backlinks ? (
              <p role="status">Loading citations…</p>
            ) : backlinks.length === 0 ? (
              <p className="doc-backlinks-empty">Nothing cites this doc yet.</p>
            ) : (
              <ul>
                {backlinks.map((edge, index) => (
                  // Index-suffixed key: one doc may cite a target twice with identical link text.
                  <li key={`${edge.from}:${edge.text}:${index}`}>
                    <a
                      href={`?view=doc&id=${encodeURIComponent(edge.from)}`}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate({ view: "doc", id: edge.from });
                      }}
                    >
                      {edge.from}
                    </a>
                    {edge.text && <span className="doc-bl-text"> — {edge.text}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </article>
    </div>
  );
}
