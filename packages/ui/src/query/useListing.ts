import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listAllHeadsReport } from "../api/client.js";
import type { HeadsListing } from "../api/types.js";
import { fetchKindContext } from "../api/pages.js";
import { POLL_INTERVAL_MS } from "./queryClient.js";
import { getInterceptorStatus } from "./interceptor.js";
import { subscribeToChanges, subscribeToResync } from "../pages/pageEvents.js";

const heads = { queryKey: ["all-heads"] };
const kinds = { queryKey: ["kinds"] };
export const REFRESH_DELAY_MS = 300;

/** One observer per screen. Browse and Activity render the same completed listing. */
export function useListing({ headsEnabled = true, modelRevision }: { headsEnabled?: boolean; modelRevision?: string } = {}) {
  const client = useQueryClient();
  const headsQuery = useQuery({
    ...heads,
    enabled: headsEnabled,
    queryFn: () => listAllHeadsReport(client.getQueryData<HeadsListing>(heads.queryKey)),
  });
  // The normal document poll also detects a missed convention change. Avoid
  // reloading an unchanged model, and recover a failed best-effort read.
  const observed = modelRevision ?? (headsEnabled ? headsQuery.data?.modelRevision : undefined);
  const kindsQuery = useQuery({
    ...kinds,
    queryFn: fetchKindContext,
    refetchInterval: ({ state }) => getInterceptorStatus() === "ok" &&
      (!observed || observed !== state.data?.modelRevision) ? POLL_INTERVAL_MS : false,
  });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Join an outstanding poll, then check once more for changes since it started.
    // Concurrent notifications share that follow-up through Query's in-flight promise.
    async function refresh(query: typeof heads) {
      const options = { cancelRefetch: false };
      if (client.isFetching(query)) await client.refetchQueries({ ...query, type: "active" }, options);
      // The next screen may have joined the same read. Only active queries refetch.
      if (getInterceptorStatus() === "ok") await client.invalidateQueries(query, options);
    }
    const stop = subscribeToChanges(({ docs }) => {
      if (!docs.changed.length && !docs.removed.length) return;
      if (docs.changed.some(({ id }) => id.startsWith("conventions/")) || docs.removed.some((id) => id.startsWith("conventions/"))) {
        void refresh(kinds);
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        void refresh(heads);
      }, REFRESH_DELAY_MS);
    });
    const resync = subscribeToResync(() => {
      clearTimeout(timer);
      timer = undefined;
      void refresh(kinds);
      void refresh(heads);
    });
    return () => {
      clearTimeout(timer);
      stop();
      resync();
    };
  }, [client]);
  return { headsQuery, kindsQuery };
}

export type Listing = ReturnType<typeof useListing>;
