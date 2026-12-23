import { currentBoardHost } from "./runtime-context.js";
// `autopull.ts` — the opportunistic-freshness trigger's CLI WIRING (board-git A1).
//
// The mechanic (staleness window, fs-only pre-gate, attempt throttle, the shared
// pull-and-record step) lives in `@superbee/board-git`; this module binds its two
// injected seams to the CLI's own facts — `defaultSyncStore` (the platform-native private sync
// credentials discipline) and `findBundleRoot` (the conventional-folder discovery walk) — and
// re-exports the trigger under its historical signatures so every call site (list, doc read,
// status, home, link show, session-start) stays unchanged.
import {
  maybeAutoPull as maybeAutoPullWith,
  pullBoardAndRecord as pullBoardAndRecordWith,
  type BoardFolderLock,
  type AutoPullOptions,
  type BoardPullRecordResult,
  type NetworkBudgetOptions,
} from "@superbee/board-git";

import { homedir } from "node:os";
import { realpath } from "node:fs/promises";
import path from "node:path";

import { defaultSyncStore } from "./cursor.js";
import { cliFilesystemRuntime } from "./filesystem-runtime.js";
import { findBundleRoot, resolveLocalBundleRoute, type ResolvedLocalRoute } from "./bundle.js";
import { cliInvocation } from "./invocation.js";
import { commandToken } from "./command-text.js";
import { bindingForPath, type CheckoutBinding } from "./hosted/binding.js";
import {
  ageMs,
  backgroundSyncDeps,
  describeAge,
  HOSTED_AUTOPULL_BUDGET_MS,
  HOSTED_AUTOPULL_STALE_MS,
  HOSTED_STALE_WARNING_MS,
  readFreshness,
  recordPullAttempt,
} from "./hosted/freshness.js";
import type { HostedPullResult, HostedSyncDeps } from "./hosted/sync.js";
import { SUPERBEE_NO_AUTOPULL_ENV as NO_AUTOPULL } from "@superbee/board-git";
import { retiredEnvNames } from "./deprecation-notices.js";

export {
  AUTO_PULL_BUDGET_MS,
  AUTO_PULL_CONNECT_TIMEOUT_SECONDS,
  AUTO_PULL_STALE_MS,
  SUPERBEE_NO_AUTOPULL_ENV,
  findBoardCandidate,
  type AutoPullOptions,
  type AutoPullOutcome,
  type BoardPullRecordResult,
} from "@superbee/board-git";

/**
 * The hosted checkout a read targets: the folder (`--dir`, else the cwd) or its nearest ancestor
 * that is a live checkout, else the bundle discovery finds from there (a project's conventional
 * `.superbee/` that is a checkout). Filesystem reads only, no process spawns; null for everything else.
 */
export async function hostedCheckoutAt(dir: string | undefined, home: string = homedir()): Promise<CheckoutBinding | null> {
  let current: string;
  try {
    current = await realpath(path.resolve(dir ?? process.cwd()));
  } catch {
    return null;
  }
  const start = current;
  for (;;) {
    const binding = await bindingForPath(home, current).catch(() => null);
    if (binding) return binding;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // A project whose conventional bundle (`.superbee/`) is itself a hosted checkout, as `publish`
  // leaves a published project board: the bundle every command here resolves to.
  const discovered = await findBundleRoot(start).catch(() => null);
  return discovered ? bindingForPath(home, discovered).catch(() => null) : null;
}

/** What the automatic pull did in a hosted checkout. Diagnostic only, like {@link AutoPullOutcome}. */
export type HostedAutoPullOutcome = "disabled" | "fresh" | "throttled" | "pulled" | "signed-out" | "busy" | "skipped";

export interface HostedAutoPullOptions {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  staleMs?: number;
  budgetMs?: number;
  /** Where the notes go (default: stderr, so a read's stdout stays its own record). */
  stderr?: (text: string) => void;
  /** The pull-only pass (default {@link hostedPull}). */
  pull?: (binding: CheckoutBinding, deps: Partial<HostedSyncDeps>) => Promise<HostedPullResult>;
  /** Sync seams for the default pull (tests pass the fake host's fetch and auth). */
  sync?: Partial<HostedSyncDeps>;
}

/**
 * True when the person turned the automatic pulls off, or a retired setting is still unresolved
 * (only the hook path gets that far). A preference, not an access check.
 */
export function hostedAutoPullOptedOut(env: Record<string, string | undefined>): boolean {
  return Boolean(env[NO_AUTOPULL]) || retiredEnvNames(env).length > 0;
}

/**
 * The hosted checkout's automatic pull: a read pulls first once the last pull is over five
 * minutes old, within a two-second budget that also bounds every lock it takes, and never more
 * than once per five minutes whether or not the attempt completed. It never starts or clears a
 * sign-in, never sends, and never fails the read. A skipped pull (signed out, or a busy lock)
 * leaves one note on stderr; past thirty minutes since the last completed pull (or with none), one
 * line says the copy may be out of date and names the sync command.
 */
export async function maybeHostedAutoPull(binding: CheckoutBinding, opts: HostedAutoPullOptions = {}): Promise<HostedAutoPullOutcome> {
  const now = opts.now ?? (() => new Date());
  const home = opts.sync?.auth?.home ?? homedir();
  const stderr = opts.stderr ?? ((text: string) => void process.stderr.write(text));
  const sync = `${cliInvocation()} sync --dir ${commandToken(binding.path)}`;
  const outcome = await attemptHostedPull(binding, opts, home, now).catch((): HostedAutoPullOutcome => "skipped");
  if (outcome === "signed-out") stderr(`superbee: note: not signed in to ${binding.origin}, so the automatic pull was skipped. Run: ${sync}\n`);
  if (outcome === "busy") stderr(`superbee: note: another superbee command is using ${binding.path}, so the automatic pull was skipped\n`);
  try {
    const age = ageMs((await readFreshness(home, binding.checkout_id)).pulled_at, now());
    if (age === null || age > HOSTED_STALE_WARNING_MS) {
      const since = age === null ? "has not been pulled since checkout" : `was last pulled ${describeAge(age)} ago`;
      stderr(`superbee: warning: hosted checkout ${binding.path} ${since}; it may be out of date. Run: ${sync}\n`);
    }
  } catch {
    // The warning is advisory.
  }
  return outcome;
}

async function attemptHostedPull(binding: CheckoutBinding, opts: HostedAutoPullOptions, home: string, now: () => Date): Promise<HostedAutoPullOutcome> {
  if (hostedAutoPullOptedOut(opts.env ?? process.env)) return "disabled";
  const freshness = await readFreshness(home, binding.checkout_id);
  const staleMs = opts.staleMs ?? HOSTED_AUTOPULL_STALE_MS;
  const pulledAge = ageMs(freshness.pulled_at, now());
  if (pulledAge !== null && pulledAge <= staleMs) return "fresh";
  const attemptAge = ageMs(freshness.attempt_at, now());
  if (attemptAge !== null && attemptAge <= staleMs) return "throttled";
  await recordPullAttempt(home, binding.checkout_id, now());
  const deadline = Date.now() + (opts.budgetMs ?? HOSTED_AUTOPULL_BUDGET_MS);
  // Loaded only here, so a read outside a hosted checkout never loads the sync engine.
  const pullOnce = opts.pull ?? (await import("./hosted/sync.js")).hostedPull;
  // A read never waits on a running sync (it only tries the checkout lock), so the one lock it may
  // wait on, the sign-in session's, keeps the whole pull inside the budget.
  const result = await pullOnce(binding, backgroundSyncDeps(opts.sync, home, deadline, { checkoutLockWaitMs: 0 }));
  return result.state === "pulled" ? "pulled" : result.state === "busy" ? "busy" : "signed-out";
}

/** A pull beside another command gives up on a folder that stays busy this long. */
const BACKGROUND_LOCK_WAIT_MS = 250;
const lock: BoardFolderLock = (boardPath, body) =>
  cliFilesystemRuntime().withRootMutationLock(boardPath, async () => body(), BACKGROUND_LOCK_WAIT_MS);

/** See the package's `maybeAutoPull` — this binds the CLI's store + bundle discovery. */
export async function maybeAutoPull(
  dir?: string,
  opts: AutoPullOptions & {
    route?: ResolvedLocalRoute;
    /** How a bare read resolves its route, so the caller can open the same one. */
    resolveRoute?: () => Promise<ResolvedLocalRoute>;
    hosted?: HostedAutoPullOptions;
  } = {},
) {
  // A retired setting still unresolved (only the hook path gets this far) fails closed: no network.
  if (retiredEnvNames(opts.env ?? process.env).length) return "disabled";
  // A hosted checkout is never a Git board: its reads pull from the host instead.
  if (opts.route === undefined || opts.route.kind === "unbound") {
    try {
      const binding = await hostedCheckoutAt(dir, opts.hosted?.sync?.auth?.home);
      if (binding) return maybeHostedAutoPull(binding, { ...(opts.env ? { env: opts.env } : {}), ...(opts.now ? { now: opts.now } : {}), ...opts.hosted });
    } catch {
      return "error";
    }
  }
  let route = opts.route;
  // A bare binding is resolved once before board-git's candidate walk can inspect a cwd-derived
  // checkout.  A plain binding remains an ordinary selected bundle; only a proven owner receives
  // private-board routing. Resolution failure preserves autopull's fail-soft contract.
  if (!route && dir === undefined) {
    try {
      route = await (opts.resolveRoute ?? (() => resolveLocalBundleRoute(undefined)))();
    } catch {
      // Preserve autopull's fail-soft contract; the command boundary renders any binding error.
      return "error";
    }
  }
  if (route?.kind === "bound-local") return "no-board";
  if (route?.kind === "bound-board") {
    if (route.readiness !== "ready") return "no-board";
    const { bundleRoot, stateKey } = route.owner;
    return maybeAutoPullWith(
      { hostPolicy: currentBoardHost(), store: defaultSyncStore, lock, resolveBundleRoot: async () => bundleRoot, stateKey },
      bundleRoot,
      // The proven key belongs to this root only, so the pull must target it and nothing else.
      { ...opts, requireBoardBundle: true },
    );
  }
  return maybeAutoPullWith({ hostPolicy: currentBoardHost(), store: defaultSyncStore, lock, resolveBundleRoot: findBundleRoot }, dir, opts);
}

/** See the package's `pullBoardAndRecord` — this binds the CLI's `defaultSyncStore`. */
export async function pullBoardAndRecord(
  boardPath: string,
  key: string,
  budget: NetworkBudgetOptions = {},
  now: () => Date = () => new Date(),
): Promise<BoardPullRecordResult> {
  return pullBoardAndRecordWith(defaultSyncStore, boardPath, key, budget, now, lock);
}
