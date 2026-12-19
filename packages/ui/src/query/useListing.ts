import { useEffect, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HomeListing, HomeRequest } from "@superbee/ui-server/home";
import { getLinkTitles, listHome } from "../api/client.js";
import { fetchKindContext } from "../api/pages.js";
import { POLL_INTERVAL_MS, refreshAfterRead, recoverDiscoveryReads } from "./queryClient.js";
import { getInterceptorStatus } from "./interceptor.js";
import { subscribeToChanges, subscribeToResync } from "../pages/pageEvents.js";

const listings = { queryKey: ["listing"] };
const kinds = { queryKey: ["kinds"] };
export const REFRESH_DELAY_MS = 300;

/** Browse and Activity share one completed Home response, including during page changes. */
export function useListing() {
  const [request, setRequest] = useState<HomeRequest>({});
  const client = useQueryClient();
  const queryKey = [...listings.queryKey, "home", request];
  const homeQuery = useQuery({
    queryKey,
    queryFn: () => listHome(request, client.getQueryData<HomeListing>(queryKey), async () => {
      // Page-only hosts share the Kind lookup Browse already needs, including in-flight reads.
      const model = await client.fetchQuery({ ...kinds, queryFn: fetchKindContext, staleTime: POLL_INTERVAL_MS });
      return model.okfVersion;
    }),
    placeholderData: keepPreviousData,
    // Do not retain a collection of old filters and pages across the session.
    gcTime: 0,
  });
  const kindsQuery = useKindsAndListingRefresh();
  return { homeQuery, kindsQuery, request, setRequest };
}

/** Link titles can target documents outside the Home projection. */
export function useReaderListing(ids: string[]) {
  const titlesQuery = useQuery({
    queryKey: [...listings.queryKey, "titles", ids],
    enabled: ids.length > 0,
    queryFn: () => getLinkTitles(ids),
    gcTime: 0,
  });
  const kindsQuery = useKindsAndListingRefresh();
  return { titlesQuery, kindsQuery };
}

function useKindsAndListingRefresh() {
  const client = useQueryClient();
  // A live model read can see a temporary change between identical watcher
  // snapshots. Reconcile independently even when no event arrives.
  const kindsQuery = useQuery({
    ...kinds,
    queryFn: fetchKindContext,
    refetchInterval: ({ state }) => {
      if (getInterceptorStatus() !== "ok") return false;
      return state.data?.okfVersion ? 60_000 : POLL_INTERVAL_MS;
    },
  });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = subscribeToChanges(({ docs, readerReset }) => {
      if (readerReset) recoverDiscoveryReads(client);
      if (!docs.changed.length && !docs.removed.length) return;
      if (docs.changed.some(({ id }) => id.startsWith("conventions/")) || docs.removed.some((id) => id.startsWith("conventions/"))) {
        void refreshAfterRead(client, kinds);
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        void refreshAfterRead(client, listings);
      }, REFRESH_DELAY_MS);
    });
    const resync = subscribeToResync(() => {
      clearTimeout(timer);
      timer = undefined;
      void refreshAfterRead(client, kinds);
      void refreshAfterRead(client, listings);
    });
    return () => {
      clearTimeout(timer);
      stop();
      resync();
    };
  }, [client]);
  return kindsQuery;
}

export type Listing = ReturnType<typeof useListing>;
