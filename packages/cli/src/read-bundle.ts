import { localReader } from "./local-search.js";
import { maybeAutoPull } from "./autopull.js";
import type { Bundle } from "@superbee/core";
import { hasEnclosingGitMarker } from "@superbee/board-git";
import { existingGitBoardRoute, openBundle, resolveExistingGitBoardRoute, resolveLocalBundleRoute, type ResolvedLocalRoute } from "./bundle.js";
import type { CommandText } from "./command-text.js";
import { currentExistingGitBoard } from "./runtime-context.js";
import { resolveOnboardingRoute, scopedHostedCheckoutRoute } from "./local-onboarding.js";

/** The automatic pull a read runs first; a bare read hands it the resolver whose route it will open. */
export type ReadAutoPull = (dir?: string, opts?: { resolveRoute: () => Promise<ResolvedLocalRoute> }) => Promise<unknown>;

/**
 * The automatic-pull outcomes that confirm the resolved route. Any other one either ran a pull or
 * found that the folder is not the board the route was proved to be, so the read proves it again.
 */
const ROUTE_STILL_PROVED: ReadonlySet<unknown> = new Set(["disabled", "fresh", "throttled"]);

/**
 * Pull if a pull is due, then open the bundle this read serves. The route is resolved again after a
 * pull ran: pulled commits can add, change or remove the binding or index that selected it.
 */
export async function openAfterAutoPull(dir: string | undefined, autoPull: ReadAutoPull = maybeAutoPull): Promise<Bundle> {
  let route: ResolvedLocalRoute | undefined;
  const outcome = await autoPull(dir, { resolveRoute: async () => (route = await resolveLocalBundleRoute(undefined)) });
  return openBundle(dir, ROUTE_STILL_PROVED.has(outcome) ? route : undefined);
}

export async function openReadBundle(...args: Parameters<typeof openFreshBundle>) {
  return localReader(await openFreshBundle(...args));
}

export async function openFreshBundle(
  dir: string | undefined,
  usage: CommandText,
  autoPull?: ReadAutoPull,
  allowLocal = false,
) {
  const scope = currentExistingGitBoard();
  if (allowLocal || scope?.hostedOnboarding) {
    // An already qualified board read works even when private user state is inaccessible.
    const board = dir && hasEnclosingGitMarker(dir) ? await existingGitBoardRoute(dir) : null;
    if (board) return board.bundle;
    const hosted = await scopedHostedCheckoutRoute(dir);
    if (hosted) return hosted.route.bundle;
    if (allowLocal) return (await resolveOnboardingRoute(dir, usage)).bundle;
  }
  if (scope) return (await resolveExistingGitBoardRoute(dir, usage)).bundle;

  return openAfterAutoPull(dir, autoPull);
}
