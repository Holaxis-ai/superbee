/**
 * The ONE query layer: a single
 * `QueryClient` whose `QueryCache.onError` is the primary writer to the global interceptor
 * (`interceptor.ts`) — every TanStack-managed query in the app funnels through it, so a
 * 401/403/429 anywhere trips the SAME terminal state, not a per-view copy of the same logic.
 *
 * Polling: `refetchInterval` fires only while `getInterceptorStatus() === "ok"`; `--dir` mode
 * never trips it (no auth surface), so polling there is simply continuous. `refetchIntervalInBackground`
 * is left at its default (`false`) — TanStack's own "visible-tab only" behavior (rev 3.2 /
 * rev 2 Realtime: "Polling via TanStack `refetchInterval` (visible-tab only)").
 */
import { QueryCache, QueryClient } from "@tanstack/react-query";
import { ReadTimeoutError } from "../api/read.js";
import { ApiError, ListingChangedError } from "../api/client.js";
import { getInterceptorStatus, setInterceptorStatus } from "./interceptor.js";

/** Launcher poll cadence (a fallback beneath the live SSE stream). A local dev tool over a single machine's bundle — no need to be aggressive. */
export const POLL_INTERVAL_MS = 5_000;

function onQueryError(err: unknown): void {
  if (!(err instanceof ApiError)) return;
  if (err.status === 401) setInterceptorStatus("unauthorized");
  // 403 on a shell route (`/__ui/*`, `/__page/mint`) is ALWAYS this ui server's
  // own session gate rejecting the cookie/token (see `interceptor.ts`'s doc comment for why this
  // can never be the page-bytes route's own, unrelated 403) — most commonly a stable-port
  // restart that minted a fresh secret out from under an already-open tab.
  else if (err.status === 403) setInterceptorStatus("session_expired");
  else if (err.status === 429) setInterceptorStatus("rate_limited");
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onQueryError }),
  defaultOptions: {
    queries: {
      retry: false,
      // A missing document can reappear without a native change notification.
      refetchInterval: ({ state, queryKey }) => getInterceptorStatus() === "ok" &&
        (state.status !== "error" || state.error instanceof ListingChangedError ||
          (queryKey[0] === "doc" && state.error instanceof ApiError && state.error.status === 404)) ? POLL_INTERVAL_MS : false,
    },
    mutations: {
      retry: false,
    },
  },
});

// Join an outstanding poll, then check once more for changes since it started.
// Concurrent notifications share that follow-up through Query's in-flight promise.
export async function refreshAfterRead(client: QueryClient, query: { queryKey: string[] }) {
  const options = { cancelRefetch: false };
  const active = { ...query, type: "active" as const };
  if (client.isFetching(active)) await client.refetchQueries(active, options);
  // The next screen may have joined the same read. Only active queries refetch.
  if (getInterceptorStatus() === "ok") await client.invalidateQueries(query, options);
}

// Discovery can outlast the first request. Follow only the attempt present at
// handoff, including a deadline that fires just after it. Never replay a
// successful read, a refusal, or the retry itself.
export function recoverDiscoveryReads(client: QueryClient) {
  for (const query of client.getQueryCache().findAll({ type: "active" })) {
    const [key] = query.queryKey;
    if (key !== "listing" && key !== "pages" && key !== "kinds" && key !== "doc-backlinks") continue;
    void query.promise?.catch(error => {
      if (error instanceof ReadTimeoutError && query.state.error === error && query.isActive() && getInterceptorStatus() === "ok") {
        return client.refetchQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
      }
    });
  }
}
