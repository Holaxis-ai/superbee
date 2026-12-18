import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isPermissionDeniedSkip } from "@superbee/core/skip-reasons";
import { GROUP_CAP, GROUP_PAGE_SIZE, type BrowseGroup, type BrowseRow } from "@superbee/ui-server/home";
import type { Listing } from "../query/useListing.js";
import type { SkippedDoc } from "../api/types.js";
import { navigate } from "../routing.js";
import { formatWhen } from "./format.js";

const FILTER_DELAY_MS = 200;

export function DocumentBrowser({ homeQuery, kindsQuery, request, setRequest }: Listing) {
  const [query, setQuery] = useState(request.filter ?? "");
  const filter = query.trim();
  useEffect(() => {
    if (!filter || filter === request.filter) return;
    const timer = setTimeout(() => setRequest({ filter }), FILTER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [filter, request.filter, setRequest]);

  const { isPlaceholderData } = homeQuery;
  const data = homeQuery.isError ? undefined : homeQuery.data;
  const groups = useMemo(() => {
    const collapsed = new Set((kindsQuery.data?.kinds ?? []).filter((k) => k.browseCollapsed).map((k) => k.governs));
    return (data?.groups ?? [])
      .map((group) => ({ ...group, collapsed: !!group.own || collapsed.has(group.kind) }))
      .sort((a, b) => Number(!!a.own) - Number(!!b.own) || Number(a.collapsed) - Number(b.collapsed)
        || b.total - a.total || a.kind.localeCompare(b.kind));
  }, [data, kindsQuery.data]);

  // A group's initial state depends on the Kind registry. Wait for both reads before mounting it.
  if (kindsQuery.isPending || (homeQuery.isPending && !query)) return <p className="view-status">Loading documents…</p>;
  const total = groups.reduce((n, g) => n + (g.own ? 0 : g.total), 0);
  const unreadable = data?.skipped.length ? <UnreadableDocs skipped={data.skipped} total={data.skippedTotal} /> : null;
  if (data && !total && !query) {
    return (
      <>
        {unreadable}
        <p className="browse-empty">No documents yet. Everything your agents write shows up here, grouped by kind.</p>
      </>
    );
  }

  // Keep the input mounted and Activity visible while a different query is in flight.
  const search = data?.search;
  const waitingForFilter = filter !== (request.filter ?? "") || (isPlaceholderData && !!(filter || search));
  return (
    <div className="browse">
      {unreadable}
      <input
        type="search"
        className="browse-filter"
        placeholder={data ? `Filter ${total} documents…` : "Filter documents…"}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          if (!e.target.value.trim() && request.filter) setRequest({});
        }}
        aria-label="Filter documents"
      />
      {homeQuery.isError ? (
        <p className="view-status view-status-error">
          Could not load documents: {homeQuery.error.message}
          {request.group && <button type="button" onClick={() => setRequest({})}>Back to groups</button>}
        </p>
      ) : waitingForFilter ? (
        <p className="view-status">Loading documents…</p>
      ) : search ? (
        search.total === 0 ? (
          <p className="browse-empty">No documents match “{filter}”.</p>
        ) : (
          <div className="browse-results">
            <p className="browse-results-count">
              {search.total > search.rows.length ? `${search.rows.length} of ${search.total} matches` : `${search.total} match${search.total === 1 ? "" : "es"}`}
            </p>
            <ul className="browse-rows">
              {search.rows.map((row) => (
                <DocRow key={row.id} row={row} showKind />
              ))}
            </ul>
          </div>
        )
      ) : (
        <div className="browse-groups">
          {groups.map((group) => (
            <KindGroup
              key={group.own ? "own" : "kind:" + group.kind}
              group={group}
              paging={request.group?.kind === group.kind && !!request.group.own === !!group.own}
              loading={isPlaceholderData}
              setRequest={setRequest}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function KindGroup({ group, paging, loading, setRequest }: {
  group: BrowseGroup & { collapsed: boolean };
  paging: boolean;
  loading: boolean;
  setRequest: Listing["setRequest"];
}) {
  const [open, setOpen] = useState(paging || !group.collapsed);
  const heading = useRef<HTMLButtonElement>(null);
  const { kind, own, rows, offset, total } = group;
  const end = offset + rows.length;
  // The incoming page can also replace a different group's previously expanded page.
  const changingPage = loading && (paging || offset > 0 || rows.length > GROUP_CAP);
  // The paging button can disappear. Return keyboard users to the first row via the heading,
  // then position the new page once its rows have laid out unless focus has moved elsewhere.
  useLayoutEffect(() => {
    if (paging && !loading && heading.current === document.activeElement) {
      heading.current?.scrollIntoView?.({ block: "start" });
    }
  }, [paging, loading, offset]);

  function page(offset: number) {
    heading.current?.focus();
    setRequest({ group: { kind, own, offset } });
  }
  return (
    <section className="browse-group">
      <h4>
        <button ref={heading} type="button" className="browse-group-head" aria-expanded={open} onClick={() => {
          if (open && paging) setRequest({});
          setOpen(!open);
        }}>
          <span className="browse-group-kind">{kind}</span>
          <span className="browse-count">{total}</span>
          <span className="browse-caret" aria-hidden="true">{open ? "−" : "+"}</span>
        </button>
      </h4>
      {open && (changingPage ? <p className="view-status">Loading…</p> : (
        <>
          <ul className="browse-rows">
            {rows.map((row) => (
              <DocRow key={row.id} row={row} showKind={own} />
            ))}
          </ul>
          {paging && total > GROUP_PAGE_SIZE && <span className="browse-results-count">{offset + 1}–{end} of {total} </span>}
          {offset > 0 && (
            <button type="button" className="browse-show-all" onClick={() => page(Math.max(0, offset - GROUP_PAGE_SIZE))}>
              previous
            </button>
          )}
          {end < total && (
            <button type="button" className="browse-show-all" onClick={() => page(paging ? end : 0)}>
              {paging ? "next" : total <= GROUP_PAGE_SIZE ? `show all ${total}` : "show more"}
            </button>
          )}
        </>
      ))}
    </section>
  );
}

function DocRow({ row, showKind = false }: { row: BrowseRow; showKind?: boolean }) {
  return (
    <li className="browse-item">
      <button type="button" className="browse-row" onClick={() => navigate({ view: "doc", id: row.id })}>
        {showKind && <span className="browse-row-kind">{row.kind}</span>}
        <span className="browse-title">{row.title}</span>
        {row.timestamp && <span className="browse-when">{formatWhen(row.timestamp)}</span>}
      </button>
    </li>
  );
}

/**
 * Documents the listing left out because their frontmatter does not parse or the host denied
 * reading them. One bad file never hides the rest of the bundle; it is named here, with its
 * reason, so it can be fixed. The YAML advice is shown only when some reason is a parse failure.
 */
function UnreadableDocs({ skipped, total = skipped.length }: { skipped: SkippedDoc[]; total?: number }) {
  const anyMalformed = skipped.some((row) => !isPermissionDeniedSkip(row));
  return (
    <div className="view-status view-status-error browse-unreadable" role="alert">
      <p>
        {total === 1 ? "1 document" : `${total} documents`} could not be read and
        {" "}{total === 1 ? "is" : "are"} left out below.
        {total > skipped.length && <> Showing the first {skipped.length}. Run <code>superbee list</code> for the full list.</>}
        {anyMalformed && (
          <>
            {" "}For invalid frontmatter, fix the YAML between the <code>---</code> lines; a value
            containing <code>: </code> must be quoted.
          </>
        )}
      </p>
      <ul>
        {skipped.map((row) => (
          <li key={row.id}>
            <code>{row.id}</code>: {row.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}
