import { DocumentOffers } from "./document-offers.js";
// The reusable loopback UI node:http listener: one server, same origin. Every request
// passes the Host allowlist, then the token/cookie session check, then
// (for a mutation) the `X-Requested-With` check, before it ever reaches a route or the
// asset layer — see each helper module's own doc comment for why each gate exists.
//
// Both operation reads and UI listings pass through the consumer's admission checks.
//
// Bundle Views add a second privilege tier alongside the data API: the session-authed shell
// mints one immutable launch (`POST /__page/mint`), fetches that launch's exact HTML once through
// its single-use nonce (`GET /__page/<nonce>`), and hands the bytes to the static View host
// (`/__ui/view-host`), which mounts them in a sandboxed, opaque-origin self-contained frame. The View
// frame makes no request of its own and never holds the session. Data-bearing active HTML also
// requires an exact-byte local approval, and its bridge requests are resolved here against the
// immutable launch before and after each read. Plus an SSE `/events` stream (shell-only) fed by a
// version-token watcher. See `pages.ts`, `events.ts`, `watch.ts`.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { RequestBodyTooLargeError, requestFromIncomingMessage, writeResponseToServerResponse } from "./node-http.js";
import type { Bundle } from "@superbee/core";
import { LEGACY_PAGE_MIGRATION_HELP } from "@superbee/core/bundle-health";
import { isAllowedHost } from "./host.js";
import { observeResponseCompletion } from "./response-completion.js";
import { checkAuth, constantTimeEqual, mintSessionSecret, sessionCookieHeader } from "./session.js";
import {
  BROWSER_LAUNCH_MAX_BODY_BYTES, BROWSER_LAUNCH_PATH, BrowserLaunchTickets,
  browserLaunchDocument, browserLaunchHeaders, parseBrowserLaunchTarget,
} from "./browser-launch.js";
import type { UiAssetHandler } from "./assets.js";
import { pageCsp, viewChildCsp } from "./pages.js";
import {
  BRIDGE_HOST_CAPABILITIES,
  BRIDGE_SERVICE_CAPABILITIES,
  BRIDGE_SERVICE_LIMITS,
  BridgeService,
  createPageActionService,
  PageBridgeLaunchAuthority,
  PageLaunchRegistry,
  RegisteredViewLaunchError,
  SessionViewAuthorizationStore,
  type TrustedActionService,
  launchIsCurrent,
  mintActiveViewLaunch,
  pageLaunchAuthorizationSubject,
  resolvePageLaunchAuthorization,
  ViewNotFoundError,
  type ActionTerminalResult,
  type BridgeDocumentRenderer,
  type ViewReaders,
  type BridgeOutcome,
  type PageLaunch,
  type ViewAuthorizationStore,
} from "@superbee/view-runtime";
import { VIEW_HOST_PATH, viewHostCsp, viewHostDocument } from "@superbee/view-runtime/view-host";
import { SseHub } from "./events.js";
import { MAX_TRUSTED_ACTION_BODY_BYTES, QUERY_PAGE, linkTitles, type HeadsListing, type HeadPage, type ListingData, type ListingRequest } from "./listing.js";
import { prepareHome, type HomeRequest } from "./home.js";
import { observeBundle, type HeadSnapshot } from "./watch.js";

/** Always loopback: a network-exposed UI is a different feature and security boundary. */
const HOST = "127.0.0.1";

/**
 * The home surface's sharing-chip state (the 9-row truth table). Declared
 * HERE as a plain data shape — ui-server owns the vocabulary; the CLI maps its board-channel
 * detection into it (the import-direction test forbids even type-only CLI/board-git imports).
 * The SPA owns the WORDS; this enum owns the states.
 */
export type SharingStateKind =
  | "private"
  | "private_local_branch"
  | "private_intree_no_remote"
  | "private_intree_not_pushed"
  | "shared_branch"
  | "shared_intree"
  | "hosted"
  | "unavailable"
  | "unscoped";

/** One sharing-state reading, stamped with when it was computed (`as_of` — the loader is TTL-cached and offline-evidence-only, so freshness is part of the truth). */
export interface SharingSummary {
  kind: SharingStateKind;
  /** Humanized remote for the shared/hosted kinds (`org/repo`, a host, or a path tail — consumer-degraded). */
  remote?: string;
  /** Short human reason for `unavailable` (a determinate refusal state or a probe failure — never silently "private"). */
  reason?: string;
  as_of: string;
  /** Dir-mode classifier cache lifetime. When present, the SPA schedules re-evaluation from `as_of`; hosted summaries omit it. */
  refresh_after_ms?: number;
}

/** One registered-workspace row for the home's collapsed workspaces block (labels + paths only — no availability probes; CLI policy decides the projection). */
export interface WorkspaceSummaryEntry {
  label: string;
  path: string;
  /** True when this entry IS the bundle this server is mounted over. */
  open: boolean;
}

interface CommonUiServerOptions {
  port?: number;
  /** The semantic bundle used by View launch, catalog, bridge, and engine-level reads. */
  bundle: Bundle;
  /** Consumer-owned canonical document renderer; this host never imports presentation code. */
  renderDocument: BridgeDocumentRenderer;
  viewReaders?: (bundle: Bundle, runEdges: ViewReaders["runEdges"], options: { signal: AbortSignal }) => ViewReaders;
  /**
   * Consumer-owned rendering of a runnable command that reopens one document. The runtime never
   * assembles shell text: quoting and source selection belong to the CLI that launched it.
   */
  renderDocumentOpenCommand?: (documentId: string) => string | null;
  /** Asset bytes stay consumer-owned (the CLI injects its build-generated embedded table). */
  serveAsset: UiAssetHandler;
  /** Injectable for tests; defaults to a fresh random secret per boot (never reused across runs). */
  sessionSecret?: string;
  /** Optional authority-specific cookie name; managed local instances use one so ports do not overwrite each other. */
  sessionCookieName?: string;
  /** Advisory identity recorded by a confirmed local View action. Read-only UI needs no actor. */
  actor?: string;
  /**
   * Consumer-owned approval persistence for active Views. The runtime defaults to process-local
   * approvals; the CLI injects a local exact-byte store so a user approves unchanged View code
   * once without placing trust state in the synced bundle.
   */
  viewAuthorization?: ViewAuthorizationStore;
}

export interface UiManagementIdentity {
  protocol: number;
  mode: "dir";
  authority_key: string;
  bundle_root: string;
  launch_root: string;
  actor: string | null;
  launch_nonce: string;
  pid: number;
  started_at: string;
}

export interface UiManagementOptions {
  secret: string;
  identity: UiManagementIdentity;
}

export interface UiManagementHandle {
  /** Resolves exactly once after an authenticated controller adopts this ready child. */
  adopted: Promise<void>;
  /** Resolves exactly once after an authenticated controller requests this exact launch stop. */
  stopRequested: Promise<void>;
  /** Atomically expire an unadopted child. False means adoption or stop already won. */
  expireIfReady(): boolean;
}

export interface UiServerOptions extends CommonUiServerOptions {
  mode: "dir";
  /** Consumer-owned display-name policy; the runtime never imports CLI naming rules. */
  resolveBundleDisplayName?: (bundle: Bundle) => Promise<string>;
  /** Consumer-owned sharing classifier; absent means the shell makes no sharing claim. */
  loadSharingSummary?: () => Promise<SharingSummary>;
  /** Consumer-owned registered-workspace rows for the home surface. */
  loadWorkspaces?: () => Promise<WorkspaceSummaryEntry[]>;
  /**
   * Consumer-owned: runs one read operation of `@superbee/operations` over `bundle` and answers its
   * envelope (`{ ok: true, operationId, data }` or the refusal), as the CLI's other doors run it.
   * Called only for {@link UI_READ_OPERATIONS}. Listing pages may supply the watcher snapshot.
   */
  runOperation: (operationId: string, input: unknown, signal: AbortSignal, inventory?: HeadSnapshot) => Promise<unknown>;
  /** Admit a snapshot or requested IDs, including an empty scope on a cache hit.
   * Only opt in when visibility is stable for the session and revision. Otherwise the
   * browser walks ordinary query pages. */
  selectInventory?: (inventory: Pick<HeadSnapshot, "heads" | "skipped"> | { ids: readonly string[] }, signal: AbortSignal) => Promise<
    { ok: true; data: HeadsListing } | { ok: false; error: { code: string; message: string } }
  >;
  /** Process management exists only for CLI-owned local instances. */
  management?: UiManagementOptions;
}

export interface UiServerHandle {
  host: string;
  port: number;
  /** The per-run session secret — the `ui` command embeds this as the receipt URL's `?token=`. */
  token: string;
  management?: UiManagementHandle;
  close(): Promise<void>;
}

/** Per-run mutable state the request handler closes over: the page-nonce registry, the SSE fan-out, the change watcher, and the shutdown signal. */
interface UiRuntime {
  browserLaunches: BrowserLaunchTickets;
  documentOffers: DocumentOffers;
  launches: PageLaunchRegistry;
  /** Launches whose single nonce response to the shell reached Node's completed-response boundary. */
  deliveredLaunches: WeakSet<PageLaunch>;
  authorizations: ViewAuthorizationStore;
  bridge?: BridgeService;
  actions?: TrustedActionService;
  sse: SseHub;
  watcher: ReturnType<typeof observeBundle>;
  /** null before demand, a set during the first scan, undefined once settled. */
  discoveryWaiters: Set<() => void> | null | undefined;
  home?: { revision: string; select: ReturnType<typeof prepareHome> };
  shutdown: AbortController;
  management?: {
    state: "ready" | "adopted" | "stopping";
    reserveAdopt: () => boolean;
    finishAdopt: () => void;
    reserveStop: () => boolean;
    finishStop: () => void;
    expireIfReady: () => boolean;
    adopted: Promise<void>;
    stopRequested: Promise<void>;
  };
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function validateManagementOptions(options: UiManagementOptions): void {
  const identity = options.identity;
  if (
    typeof options.secret !== "string" || options.secret.length < 32 || options.secret.length > 256 ||
    !Number.isSafeInteger(identity.protocol) || identity.protocol < 1 ||
    identity.mode !== "dir" || !/^[0-9a-f]{64}$/u.test(identity.authority_key) ||
    typeof identity.bundle_root !== "string" || identity.bundle_root.length === 0 ||
    identity.bundle_root.length > 4096 || !path.isAbsolute(identity.bundle_root) ||
    typeof identity.launch_root !== "string" || identity.launch_root.length === 0 ||
    identity.launch_root.length > 4096 || !path.isAbsolute(identity.launch_root) ||
    !(identity.actor === null || (typeof identity.actor === "string" && identity.actor.length > 0 && identity.actor.length <= 1024)) ||
    typeof identity.launch_nonce !== "string" || identity.launch_nonce.length < 16 || identity.launch_nonce.length > 128 ||
    !Number.isSafeInteger(identity.pid) || identity.pid <= 0 ||
    typeof identity.started_at !== "string" || !Number.isFinite(Date.parse(identity.started_at))
  ) throw new Error("invalid managed UI authority configuration");
}

function managementRuntime(): NonNullable<UiRuntime["management"]> {
  let resolveAdopted!: () => void;
  let resolveStop!: () => void;
  const adopted = new Promise<void>((resolve) => { resolveAdopted = resolve; });
  const stopRequested = new Promise<void>((resolve) => { resolveStop = resolve; });
  const runtime: NonNullable<UiRuntime["management"]> = {
    state: "ready",
    adopted,
    stopRequested,
    reserveAdopt: () => {
      if (runtime.state === "adopted") return true;
      if (runtime.state !== "ready") return false;
      runtime.state = "adopted";
      return true;
    },
    finishAdopt: () => {
      resolveAdopted();
    },
    reserveStop: () => {
      if (runtime.state === "stopping") return true;
      runtime.state = "stopping";
      return true;
    },
    finishStop: () => {
      resolveStop();
    },
    expireIfReady: () => {
      if (runtime.state !== "ready") return false;
      runtime.state = "stopping";
      resolveStop();
      return true;
    },
  };
  return runtime;
}

async function handleManagementRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: UiServerOptions,
  runtime: UiRuntime,
  url: URL,
): Promise<boolean> {
  if (!url.pathname.startsWith("/__manage/")) return false;
  if (!options.management || !runtime.management) {
    await writeResponseToServerResponse(res, jsonError(404, "NOT_FOUND", "managed UI authority is unavailable"));
    return true;
  }
  const supplied = req.headers["x-superbee-management-secret"];
  if (typeof supplied !== "string" || !constantTimeEqual(supplied, options.management.secret)) {
    await writeResponseToServerResponse(res, jsonError(403, "FORBIDDEN", "invalid managed UI authority"));
    return true;
  }
  const launchNonce = req.headers["x-superbee-launch-nonce"];
  if (typeof launchNonce !== "string" || !constantTimeEqual(launchNonce, options.management.identity.launch_nonce)) {
    await writeResponseToServerResponse(res, jsonError(403, "FORBIDDEN", "invalid managed UI launch"));
    return true;
  }
  if (url.pathname === "/__manage/status" && req.method === "GET") {
    await writeResponseToServerResponse(res, new Response(JSON.stringify({
      ...options.management.identity,
      state: runtime.management.state,
      active_clients: runtime.sse.size(),
    }), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }));
    return true;
  }
  if (url.pathname === "/__manage/document-offer" && req.method === "POST") {
    if (runtime.management.state !== "adopted") {
      await writeResponseToServerResponse(res, jsonError(409, "CONFLICT", "managed UI is not adopted"));
      return true;
    }
    let target;
    try {
      const request = await requestFromIncomingMessage(req, url.origin, { maxBodyBytes: BROWSER_LAUNCH_MAX_BODY_BYTES });
      target = parseBrowserLaunchTarget(await request.json());
    } catch {
      await writeResponseToServerResponse(res, jsonError(400, "USAGE", "a document offer requires one bounded exact document target"));
      return true;
    }
    if (!target || target.kind !== "document" || runtime.management.state !== "adopted") {
      await writeResponseToServerResponse(res, jsonError(400, "USAGE", "a document offer requires an adopted exact document target"));
      return true;
    }
    const offer = runtime.documentOffers.offer(target.id, runtime.sse.size());
    if (!offer) {
      await writeResponseToServerResponse(res, jsonError(429, "BUSY", "the viewer has too many pending document offers"));
      return true;
    }
    runtime.sse.broadcast(offer.snapshot, "document-offers");
    await writeResponseToServerResponse(res, new Response(JSON.stringify({
      launch_nonce: options.management.identity.launch_nonce,
      documentId: target.id,
      openBrowser: offer.openBrowser,
      expiresAt: offer.snapshot.offers.find((item) => item.documentId === target.id)!.expiresAt,
    }), { headers: { "content-type": "application/json", "cache-control": "no-store" } }));
    return true;
  }
  if (url.pathname === "/__manage/browser-launch" && req.method === "POST") {
    if (options.management.identity.protocol < 2 || runtime.management.state !== "adopted") {
      await writeResponseToServerResponse(res, jsonError(409, "CONFLICT", "managed UI does not support a browser handoff in its current state"));
      return true;
    }
    let request: Request;
    try {
      request = await requestFromIncomingMessage(req, url.origin, { maxBodyBytes: BROWSER_LAUNCH_MAX_BODY_BYTES });
    } catch (error) {
      if (!(error instanceof RequestBodyTooLargeError)) throw error;
      await writeResponseToServerResponse(res, jsonError(413, "USAGE", "browser launch request exceeds its byte limit"));
      return true;
    }
    let target;
    try { target = parseBrowserLaunchTarget(await request.json()); } catch { target = null; }
    if (!target) {
      await writeResponseToServerResponse(res, jsonError(400, "USAGE", "browser launch requires one supported exact target"));
      return true;
    }
    // Parsing may await the body: stop can win while it is arriving.
    if (runtime.management.state !== "adopted") {
      await writeResponseToServerResponse(res, jsonError(409, "CONFLICT", "managed UI is stopping"));
      return true;
    }
    const launch = runtime.browserLaunches.mint(target);
    if (!launch) {
      await writeResponseToServerResponse(res, jsonError(429, "BUSY", "too many outstanding browser handoffs; retry after their expiry"));
      return true;
    }
    await writeResponseToServerResponse(res, new Response(JSON.stringify({
      launch_nonce: options.management.identity.launch_nonce,
      destination: launch.destination,
      browser_launch: { path: `${BROWSER_LAUNCH_PATH}#${launch.ticket}`, expires_at: launch.expiresAt },
    }), { headers: { ...browserLaunchHeaders(), "content-type": "application/json; charset=utf-8" } }));
    return true;
  }
  if (url.pathname === "/__manage/adopt" && req.method === "POST") {
    if (!runtime.management.reserveAdopt()) {
      await writeResponseToServerResponse(res, jsonError(409, "CONFLICT", "managed UI launch is already stopping"));
      return true;
    }
    const finished = observeResponseCompletion(res);
    await writeResponseToServerResponse(res, new Response(JSON.stringify({
      adopted: true,
      launch_nonce: options.management.identity.launch_nonce,
    }), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })).catch(() => undefined);
    await finished;
    runtime.management.finishAdopt();
    return true;
  }
  if (url.pathname === "/__manage/stop" && req.method === "POST") {
    runtime.management.reserveStop();
    runtime.browserLaunches.clear();
    const finished = observeResponseCompletion(res);
    await writeResponseToServerResponse(res, new Response(JSON.stringify({
      stopping: true,
      launch_nonce: options.management.identity.launch_nonce,
    }), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })).catch(() => undefined);
    await finished;
    runtime.management.finishStop();
    return true;
  }
  await writeResponseToServerResponse(res, jsonError(404, "NOT_FOUND", "unknown managed UI operation"));
  return true;
}

/**
 * Serve a launch's exact bytes for its nonce — the ONLY thing a nonce authorizes, and only once.
 * The caller is the session-authed shell, which verifies the bytes against the approved content
 * version before handing them to the View host.
 */
async function servePageBytes(
  options: UiServerOptions,
  runtime: UiRuntime,
  nonce: string,
): Promise<{ response: Response; deliveredLaunch?: PageLaunch }> {
  const launch = runtime.launches.consumeNonce(nonce);
  if (!launch) {
    return { response: jsonError(403, "FORBIDDEN", "this View launch is unknown, already delivered, or expired; reopen the View from the launcher") };
  }
  if (!(await launchIsCurrent(options.bundle, launch))) {
    runtime.launches.revoke(launch.launchId);
    return { response: jsonError(403, "FORBIDDEN", "this View changed after it was opened; reopen it from the launcher") };
  }
  return {
    response: new Response(launch.bytes, {
      status: 200,
      headers: {
        "content-type": launch.contentType,
        // Defense in depth: these bytes are only ever read by the shell's fetch. Should anything
        // render them directly, they still run sandboxed under the View policy.
        "content-security-policy": `sandbox allow-scripts; ${pageCsp()}`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    }),
    deliveredLaunch: launch,
  };
}

/** The static View host document. It carries no secret; its policy is what the View inherits. */
function viewHostResponse(): Response {
  return new Response(viewHostDocument(viewChildCsp()), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": viewHostCsp(viewChildCsp()),
      // The host's own framing guard. Unlike `frame-ancestors`, the local-scheme child does not inherit it.
      "x-frame-options": "SAMEORIGIN",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * Mint an immutable launch through view-runtime's registered-source authority. The host owns only
 * request parsing and translation into its HTTP response contract.
 */
function mintFailureResponse(options: UiServerOptions, registryId: string, error: unknown): Response {
  if (error instanceof ViewNotFoundError) {
    return jsonError(404, "RUNTIME", error.message);
  }
  if (error instanceof RegisteredViewLaunchError) {
    switch (error.code) {
      case "VIEW_REGISTRY_READ_FAILED":
        return jsonError(502, "RUNTIME", error.message);
      case "VIEW_INVALID_REGISTRATION":
        return jsonError(403, "FORBIDDEN", `'${registryId}' is not a valid type:View registration (the legacy type:Page name no longer registers; ${LEGACY_PAGE_MIGRATION_HELP})`);
      case "VIEW_ENTRY_READ_FAILED": {
        return jsonError(500, "RUNTIME", error.message);
      }
      case "VIEW_ENTRY_NOT_FOUND":
        return jsonError(404, "NOT_FOUND", error.message);
      case "VIEW_ENTRY_VERSION_CONFLICT":
        return jsonError(409, "VERSION_CONFLICT", error.message);
      case "VIEW_ADMISSION_REJECTED":
      case "VIEW_CHANGED_DURING_PREPARATION":
        return jsonError(403, "FORBIDDEN", error.message);
    }
  }
  return jsonError(500, "RUNTIME", "the View could not be launched");
}

async function handleMint(req: Request, runtime: UiRuntime, options: UiServerOptions): Promise<Response> {
  let payload: { registryId?: unknown };
  try {
    payload = (await req.json()) as { registryId?: unknown };
  } catch {
    return jsonError(400, "USAGE", "request body must be JSON { registryId }");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return jsonError(400, "USAGE", "request body must contain exactly registryId");
  }
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== "registryId") {
    return jsonError(400, "USAGE", "request body must contain exactly registryId");
  }
  const registryId = typeof payload.registryId === "string" ? payload.registryId.trim() : "";
  if (!registryId) return jsonError(400, "USAGE", "request body must include a non-empty registryId");

  let launch: Awaited<ReturnType<typeof mintActiveViewLaunch>>;
  try {
    launch = await mintActiveViewLaunch(options.bundle, runtime.launches, registryId);
  } catch (error) {
    return mintFailureResponse(options, registryId, error);
  }
  // The exact registration and bytes establish launch identity. Start watching in
  // parallel with the View. The reader handoff rechecks it against the first scan.
  startDiscovery(runtime);
  const subject = pageLaunchAuthorizationSubject(launch);
  const required = launch.capability !== "none";
  const authorized = !required || await runtime.authorizations.isAuthorized(subject);
  return new Response(JSON.stringify({
    nonce: launch.nonce,
    url: `/__page/${launch.nonce}`,
    launchId: launch.launchId,
    title: launch.registryTitle,
    entry: launch.entryKey,
    capability: launch.capability,
    authorization: {
      required,
      authorized,
      contentVersion: launch.contentVersion,
    },
  }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * The SPA bootstrap endpoint: mode and a friendly bundle label for the launcher summary (shell header + bridge `hello.bundle.name`). NOT part of
 * the wire surface (no `/v0/` prefix, never proxied). Dir mode derives the label through THE
 * bundle display-name chain (`bundle-name.ts` — explicit doc, else parent-of-conventional-dir,
 * else root basename), read per request so a `doc write docs/bundle --title …` shows up on the
 * next load without a server restart.
 */
async function configData(options: UiServerOptions): Promise<{
  mode: "dir";
  root: string | null;
  name: string;
  sharing: SharingSummary | null;
  workspaces: WorkspaceSummaryEntry[];
}> {
  const name = options.resolveBundleDisplayName
    ? await options.resolveBundleDisplayName(options.bundle)
    : "bundle";
  return {
    mode: options.mode,
    root: options.bundle.root,
    name,
    sharing: await sharingSummary(options),
    workspaces: await workspacesSummary(options),
  };
}

async function configResponse(options: UiServerOptions): Promise<Response> {
  return new Response(
    JSON.stringify(await configData(options)),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
  );
}

/**
 * Session-gated recovery metadata for the document reader. The command is rendered by the CLI,
 * then cached by the browser while the authority is healthy so it remains useful after a crash.
 */
function documentOpenCommandResponse(options: UiServerOptions, url: URL): Response {
  const documentId = url.searchParams.get("id");
  if (!documentId) return jsonError(400, "BAD_REQUEST", "id is required");
  if (!options.renderDocumentOpenCommand) {
    return jsonError(404, "NOT_FOUND", "this UI host does not provide a document reopen command");
  }
  const command = options.renderDocumentOpenCommand(documentId);
  if (!command) {
    return jsonError(422, "UNREPRESENTABLE_COMMAND", "this document id cannot be represented safely for the host shell");
  }
  return new Response(JSON.stringify({ command }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * The trust chip's state: the consumer's injected classification (absent loader = no claim, `null`). A THROWING loader is
 * `unavailable`, never a fabricated "private" — a wrong "private" and a wrong "shared" are the
 * same trust bug (the truth-table rules).
 */
async function sharingSummary(options: UiServerOptions): Promise<SharingSummary | null> {
  if (!options.loadSharingSummary) return null;
  try {
    return await options.loadSharingSummary();
  } catch {
    return {
      kind: "unavailable",
      reason: "sharing status could not be loaded",
      as_of: new Date().toISOString(),
    };
  }
}

/** The collapsed workspaces block's rows (dir mode, consumer-injected). Best-effort: a throwing loader is an empty list, never a failed config. */
async function workspacesSummary(options: UiServerOptions): Promise<WorkspaceSummaryEntry[]> {
  if (!options.loadWorkspaces) return [];
  try {
    return await options.loadWorkspaces();
  } catch {
    return [];
  }
}

function actionJson(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function exactOwnKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/**
 * The `X-Requested-With` marker a same-origin mutation must carry. Renaming the value cannot be a
 * flag day: a browser holding a cached bundle of the previous UI keeps sending the old marker, and
 * this check is the CSRF guard, so rejecting it would 403 a user whose only mistake was not hard
 * reloading. The server therefore ACCEPTS both and the client SENDS the canonical one; the legacy
 * value can be dropped once no shipped UI emits it.
 */
export const REQUESTED_WITH_MARKER = "superbee-ui";
/** Pre-rename marker, still accepted from a cached UI bundle. Never sent by current code. */
export const LEGACY_REQUESTED_WITH_MARKER = "agentstate-lite-ui";

function hasRequestedWithMarker(req: Request): boolean {
  const seen = req.headers.get("x-requested-with");
  return seen === REQUESTED_WITH_MARKER || seen === LEGACY_REQUESTED_WITH_MARKER;
}

async function trustedPayload(
  req: Request,
  keys: readonly string[],
  label = "trusted action",
  ...alternatives: string[][]
): Promise<Record<string, unknown> | Response> {
  if (!hasRequestedWithMarker(req)) {
    const subject = label === "trusted action" ? "trusted actions" : `${label} requests`;
    return jsonError(403, "FORBIDDEN", `${subject} require X-Requested-With: ${REQUESTED_WITH_MARKER}`);
  }
  if (req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return jsonError(415, "USAGE", `${label} requests require application/json`);
  }
  const declaredLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_TRUSTED_ACTION_BODY_BYTES) {
    return jsonError(413, "USAGE", `${label} request body must be at most 512 KiB`);
  }
  let text: string;
  try {
    text = await req.text();
  } catch {
    return jsonError(400, "USAGE", `${label} request body could not be read`);
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TRUSTED_ACTION_BODY_BYTES) {
    return jsonError(413, "USAGE", `${label} request body must be at most 512 KiB`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return jsonError(400, "USAGE", `${label} request body must be valid JSON`);
  }
  for (const shape of alternatives) if (exactOwnKeys(value, shape)) return value;
  return exactOwnKeys(value, keys) ? value : jsonError(400, "USAGE", `${label} request must contain exactly ${keys.join(", ")}`);
}

async function prepareAction(req: Request, options: UiServerOptions, runtime: UiRuntime): Promise<Response> {
  const payload = await trustedPayload(req, ["launchId", "action"]);
  if (payload instanceof Response) return payload;
  if (!runtime.actions) {
    const result: ActionTerminalResult = { status: "rejected", action: "document.set-field", message: "trusted View actions are available only in local --dir mode" };
    return actionJson(result);
  }
  const launchId = typeof payload.launchId === "string" ? payload.launchId : "";
  if (!launchId || launchId.length > 256) return jsonError(400, "USAGE", "launchId must be a non-empty string of at most 256 characters");
  return actionJson(await runtime.actions.prepare(launchId, payload.action));
}

async function finishAction(req: Request, runtime: UiRuntime, operation: "commit" | "cancel"): Promise<Response> {
  const payload = await trustedPayload(req, ["approvalToken"]);
  if (payload instanceof Response) return payload;
  const token = typeof payload.approvalToken === "string" ? payload.approvalToken : "";
  if (!token || token.length > 256) return jsonError(400, "USAGE", "approvalToken must be a non-empty string of at most 256 characters");
  if (!runtime.actions) {
    return actionJson({ status: "rejected", action: "document.set-field", message: "trusted View actions are unavailable" } satisfies ActionTerminalResult);
  }
  return actionJson(operation === "commit" ? await runtime.actions.commit(token) : runtime.actions.cancel(token));
}

function launchIdFrom(payload: Record<string, unknown>): string | null {
  const launchId = typeof payload.launchId === "string" ? payload.launchId : "";
  return launchId && launchId.length <= 256 ? launchId : null;
}

async function authorizeView(req: Request, options: UiServerOptions, runtime: UiRuntime): Promise<Response> {
  const payload = await trustedPayload(req, ["launchId"], "View authorization");
  if (payload instanceof Response) return payload;
  const launchId = launchIdFrom(payload);
  if (!launchId) return jsonError(400, "USAGE", "launchId must be a non-empty string of at most 256 characters");
  const status = await resolvePageLaunchAuthorization(options.bundle, runtime.launches, launchId, runtime.authorizations, true);
  return status
    ? actionJson(status)
    : jsonError(403, "FORBIDDEN", "the View launch is unknown, changed, or expired");
}

async function verifyView(req: Request, options: UiServerOptions, runtime: UiRuntime): Promise<Response> {
  const payload = await trustedPayload(req, ["launchId"], "View verification");
  if (payload instanceof Response) return payload;
  const launchId = launchIdFrom(payload);
  if (!launchId) return jsonError(400, "USAGE", "launchId must be a non-empty string of at most 256 characters");
  const status = await resolvePageLaunchAuthorization(options.bundle, runtime.launches, launchId, runtime.authorizations, false);
  return status
    ? actionJson(status)
    : jsonError(403, "FORBIDDEN", "the View launch is unknown, changed, or expired");
}

async function verifyViewDelivery(req: Request, options: UiServerOptions, runtime: UiRuntime): Promise<Response> {
  const payload = await trustedPayload(req, ["launchId"], "View delivery verification");
  if (payload instanceof Response) return payload;
  const launchId = launchIdFrom(payload);
  if (!launchId) return jsonError(400, "USAGE", "launchId must be a non-empty string of at most 256 characters");
  const launch = runtime.launches.resolveLaunch(launchId);
  if (!launch) {
    return jsonError(403, "FORBIDDEN", "the View launch is unknown, changed, or expired");
  }
  if (!(await launchIsCurrent(options.bundle, launch))) {
    runtime.launches.revoke(launch.launchId);
    return jsonError(403, "FORBIDDEN", "the View launch is unknown, changed, or expired");
  }
  return actionJson({ delivered: runtime.deliveredLaunches.has(launch) });
}

/**
 * The reads the shell makes, by name: the only ids `POST /__ui/operations` runs. Named, not derived
 * from each contract's `writes` flag, so a write cannot join this door by omission; a test fails
 * when the shell calls an id that is not here.
 */
export const UI_READ_OPERATIONS: readonly string[] = Object.freeze([
  "bundles.model.v1",
  "documents.edges.v1",
  "documents.query.v1",
  "documents.read.v1",
  "views.list.v1",
]);

function validHome(value: unknown): value is HomeRequest & { revision?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { filter, group, revision } = value as Record<string, unknown>;
  return Object.keys(value).every(key => ["filter", "group", "revision"].includes(key))
    && (revision === undefined || typeof revision === "string")
    && (filter === undefined || typeof filter === "string")
    && (group === undefined || (
      (exactOwnKeys(group, ["kind", "offset"]) || exactOwnKeys(group, ["kind", "own", "offset"]))
      && typeof group.kind === "string" && (group.own === undefined || typeof group.own === "boolean")
      && typeof group.offset === "number" && Number.isSafeInteger(group.offset) && group.offset >= 0
    ));
}

function validListing(value: Record<string, unknown>): value is ListingRequest {
  if ("home" in value) return validHome(value.home);
  if ("titles" in value) return Array.isArray(value.titles) && value.titles.every(id => typeof id === "string");
  return typeof value.after === "string";
}

function listingData(data: ListingData) {
  return actionJson({ ok: true, data });
}

const handoff = { readerReset: true, docs: { changed: [], removed: [] }, blobs: { changed: [], removed: [] } };

function startDiscovery(runtime: UiRuntime) {
  if (runtime.discoveryWaiters === null) {
    runtime.discoveryWaiters = new Set();
    void runtime.watcher.discover().then(() => {
      runtime.discoveryWaiters?.forEach(release => release());
      runtime.discoveryWaiters = undefined;
      runtime.sse.broadcast(handoff);
    });
  }
}

// Forget closed sockets even if the initial walk never settles.
async function waitForDiscovery(runtime: UiRuntime, res: ServerResponse) {
  startDiscovery(runtime);
  const waiting = runtime.discoveryWaiters;
  if (waiting && !res.destroyed) await new Promise<void>(resolve => {
    const release = () => {
      waiting.delete(release);
      res.off("close", release);
      resolve();
    };
    waiting.add(release);
    res.once("close", release);
  });
  runtime.shutdown.signal.throwIfAborted();
  if (res.destroyed) throw new Error("Reader disconnected");
}

async function readListing(req: Request, res: ServerResponse, options: UiServerOptions, runtime: UiRuntime): Promise<Response> {
  const request = await trustedPayload(req, ["home"], "listing", ["titles"], ["after"]);
  if (request instanceof Response) return request;
  if (!validListing(request)) return jsonError(400, "USAGE", "Invalid listing request");
  const { signal } = runtime.shutdown;
  if ("titles" in request && options.selectInventory) {
    const inventory = runtime.watcher.current();
    const wanted = new Set(request.titles);
    const scope = inventory ? { heads: inventory.heads.filter(head => wanted.has(head.id)), skipped: [] } : { ids: request.titles };
    const answer = await options.selectInventory(scope, signal);
    return answer.ok ? listingData({ titles: linkTitles(answer.data.heads, request.titles) }) : actionJson(answer);
  }
  await waitForDiscovery(runtime, res);
  const inventory = runtime.watcher.current();
  if (!inventory || !options.selectInventory || !("home" in request)) {
    // One page per request keeps the browser deadline independent of the walk length.
    const input = { limit: QUERY_PAGE, after: "after" in request ? request.after : "" };
    const page = await options.runOperation("documents.query.v1", input, signal, inventory) as
      { ok: true; data: HeadPage } | { ok: false };
    return page.ok ? listingData({ ...page.data, revision: inventory?.revision }) : actionJson(page);
  }

  const { revision, heads, skipped, okfVersion } = inventory;
  // Even a confirmed revision must pass admission before we reuse it.
  let home = runtime.home?.revision === revision ? runtime.home : undefined;
  const answer = await options.selectInventory({ heads: home ? [] : heads, skipped: home ? [] : skipped }, signal);
  if (!answer.ok) return actionJson(answer);
  if (!home) {
    home = { revision, select: prepareHome(answer.data.heads, answer.data.skipped, okfVersion) };
    if (runtime.watcher.current()?.revision === revision) runtime.home = home;
  }
  return listingData(request.home.revision === revision ? { unchanged: revision } : { home: { ...home.select(request.home), revision } });
}

async function runOperation(req: Request, res: ServerResponse, options: UiServerOptions, runtime: UiRuntime): Promise<Response> {
  const payload = await trustedPayload(req, ["operationId", "input"], "operation");
  if (payload instanceof Response) return payload;
  const operationId = payload.operationId;
  if (typeof operationId !== "string" || !UI_READ_OPERATIONS.includes(operationId)) {
    return actionJson({
      ok: false,
      operationId: typeof operationId === "string" ? operationId.slice(0, 128) : "",
      error: { code: "unknown_operation", message: "the shell runs only its named reads", retryable: false },
    });
  }
  // A reader needs the model and links, not a listing. Join an existing
  // catalog build before starting a second bundle-wide walk for links.
  if (operationId === "views.list.v1" || operationId === "documents.query.v1" ||
      (operationId === "documents.edges.v1" && runtime.discoveryWaiters)) {
    await waitForDiscovery(runtime, res);
  }
  // The socket owns this read only. Accepted mutations and shared discovery
  // keep their independent lifetimes when a reader navigates away.
  const reader = new AbortController();
  const disconnect = () => reader.abort();
  if (res.destroyed) throw new Error("Reader disconnected");
  res.once("close", disconnect);
  try {
    const signal = AbortSignal.any([runtime.shutdown.signal, reader.signal]);
    return actionJson(await options.runOperation(operationId, payload.input, signal));
  } finally {
    res.off("close", disconnect);
  }
}

async function handleViewBridge(req: Request, res: ServerResponse, runtime: UiRuntime): Promise<Response> {
  const payload = await trustedPayload(req, ["launchId", "request"], "View bridge");
  if (payload instanceof Response) return payload;
  const launchId = launchIdFrom(payload);
  if (!launchId) return jsonError(400, "USAGE", "launchId must be a non-empty string of at most 256 characters");
  if (!runtime.bridge) return jsonError(403, "FORBIDDEN", "the View bridge is unavailable for this host");
  // Only a subscription promises future deltas. Establish the baseline before
  // the bridge checks the live grant, since it can change during discovery.
  const { request } = payload;
  if (request && typeof request === "object" && "type" in request && request.type === "subscribe") {
    await waitForDiscovery(runtime, res);
  }
  const outcome: BridgeOutcome = await runtime.bridge.handle(launchId, request);
  return actionJson(outcome);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: UiServerOptions,
  runtime: UiRuntime,
  sessionSecret: string,
): Promise<void> {
  if (!isAllowedHost(req.headers.host)) {
    await writeResponseToServerResponse(res, jsonError(403, "FORBIDDEN", "Host header is not in the loopback allowlist"));
    return;
  }

  const origin = `http://${req.headers.host}`;
  const url = new URL(req.url ?? "/", origin);

  // Process management is a separate loopback capability. It is checked before browser-session
  // auth because a controller never receives the browser token, and a browser never receives the
  // management secret.
  if (await handleManagementRequest(req, res, options, runtime, url)) return;

  // Only this secret-free document and its one-use exchange precede the ordinary session gate.
  if (url.pathname === BROWSER_LAUNCH_PATH && options.management && runtime.management &&
      options.management.identity.protocol >= 2) {
    const reply = async (response: Response): Promise<void> => {
      for (const [key, value] of Object.entries(browserLaunchHeaders())) response.headers.set(key, value);
      await writeResponseToServerResponse(res, response);
    };
    if (req.method === "GET" && url.search === "") {
      await reply(browserLaunchDocument());
      return;
    }
    if (req.method !== "POST" || url.search !== "" || req.headers.origin !== url.origin ||
        req.headers["x-requested-with"] !== "superbee-browser-launch" ||
        req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      await reply(jsonError(403, "FORBIDDEN", "invalid browser handoff exchange"));
      return;
    }
    let request: Request;
    try {
      request = await requestFromIncomingMessage(req, origin, { maxBodyBytes: BROWSER_LAUNCH_MAX_BODY_BYTES });
    } catch (error) {
      if (!(error instanceof RequestBodyTooLargeError)) throw error;
      await reply(jsonError(413, "USAGE", "browser handoff exceeds its byte limit"));
      return;
    }
    let payload: unknown;
    try { payload = await request.json(); } catch { payload = null; }
    const data = payload as { ticket?: unknown } | null;
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1 ||
        typeof data.ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(data.ticket) ||
        runtime.management.state !== "adopted") {
      await reply(jsonError(403, "FORBIDDEN", "browser handoff is unavailable or expired"));
      return;
    }
    const destination = runtime.browserLaunches.consume(data.ticket);
    if (destination === null) {
      await reply(jsonError(403, "FORBIDDEN", "browser handoff is unavailable or expired"));
      return;
    }
    await reply(new Response(JSON.stringify({ destination }), { headers: {
      "content-type": "application/json; charset=utf-8",
      "set-cookie": sessionCookieHeader(sessionSecret, options.sessionCookieName),
    } }));
    return;
  }

  // Authenticate from the raw request metadata before adapting/buffering any body. A caller with
  // no session must not be able to make the loopback process allocate an arbitrary request body
  // merely to discover that it is unauthorized.
  const auth = checkAuth(
    sessionSecret,
    url.searchParams.get("token"),
    req.headers.cookie ?? null,
    options.sessionCookieName,
  );
  if (!auth.ok) {
    await writeResponseToServerResponse(
      res,
      jsonError(403, "FORBIDDEN", "missing or invalid session — open the printed URL (with its ?token) again"),
    );
    return;
  }
  // PAGE BYTES — the second privilege tier. The session-authed shell fetches one launch's bytes
  // through its single-use nonce; the nonce alone opens nothing, and it is not the session secret,
  // so it opens no data route either. Requiring X-Requested-With keeps a plain navigation from
  // ever rendering the bytes at this origin. `/__page/mint` is a separate data operation below.
  if (url.pathname.startsWith("/__page/") && url.pathname !== "/__page/mint") {
    if (req.method !== "GET" || !req.headers["x-requested-with"]) {
      await writeResponseToServerResponse(res, jsonError(403, "FORBIDDEN", "View bytes are delivered only to the Superbee shell"));
      return;
    }
    const nonce = decodeURIComponent(url.pathname.slice("/__page/".length));
    const served = await servePageBytes(options, runtime, nonce);
    const completed = observeResponseCompletion(res);
    await writeResponseToServerResponse(res, served.response);
    if (served.deliveredLaunch && await completed) {
      runtime.deliveredLaunches.add(served.deliveredLaunch);
    }
    return;
  }

  // The View host is static and secret-free, but only the shell has a reason to frame it.
  if (url.pathname === VIEW_HOST_PATH && req.method === "GET") {
    await writeResponseToServerResponse(res, viewHostResponse());
    return;
  }

  // No route here takes a larger body: every one is a small JSON request.
  let request: Request;
  try {
    request = await requestFromIncomingMessage(req, origin, { maxBodyBytes: MAX_TRUSTED_ACTION_BODY_BYTES });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      const label = url.pathname.startsWith("/__ui/actions/")
        ? "trusted action"
        : url.pathname.startsWith("/__ui/views/")
          ? "View"
          : url.pathname === "/__page/mint"
            ? "View launch"
            : "operation";
      await writeResponseToServerResponse(
        res,
        jsonError(413, "USAGE", `${label} request body must be at most 512 KiB`),
      );
      return;
    }
    throw error;
  }
  if (request.method !== "GET" && request.method !== "HEAD" && !request.headers.get("x-requested-with")) {
    await writeResponseToServerResponse(res, jsonError(403, "FORBIDDEN", "a mutation requires an X-Requested-With header"));
    return;
  }

  // SSE — a long-lived stream written directly on the raw response (never marshaled through
  // `writeResponseToServerResponse`, which finishes the response). Shell-only; pages can't reach it.
  if (url.pathname === "/events" && request.method === "GET") {
    const cookieHeaders: Record<string, string> = auth.grantsCookie
      ? { "set-cookie": sessionCookieHeader(sessionSecret, options.sessionCookieName) }
      : {};
    runtime.sse.add(res, cookieHeaders);
    if (res.writableEnded || res.destroyed) return;
    if (!runtime.discoveryWaiters) res.write(`data: ${JSON.stringify(handoff)}\n\n`);
    return;
  }

  let response: Response;
  if (url.pathname === "/__ui/document-offers" && request.method === "GET") {
    response = actionJson(runtime.documentOffers.snapshot());
  } else if (url.pathname === "/__page/mint" && request.method === "POST") {
    response = await handleMint(request, runtime, options);
  } else if (url.pathname === "/__ui/views/authorize" && request.method === "POST") {
    response = await authorizeView(request, options, runtime);
  } else if (url.pathname === "/__ui/views/verify" && request.method === "POST") {
    response = await verifyView(request, options, runtime);
  } else if (url.pathname === "/__ui/views/delivered" && request.method === "POST") {
    response = await verifyViewDelivery(request, options, runtime);
  } else if (url.pathname === "/__ui/views/bridge" && request.method === "POST") {
    response = await handleViewBridge(request, res, runtime);
  } else if (url.pathname === "/__ui/actions/prepare" && request.method === "POST") {
    response = await prepareAction(request, options, runtime);
  } else if (url.pathname === "/__ui/actions/commit" && request.method === "POST") {
    response = await finishAction(request, runtime, "commit");
  } else if (url.pathname === "/__ui/actions/cancel" && request.method === "POST") {
    response = await finishAction(request, runtime, "cancel");
  } else if (url.pathname === "/__ui/config") {
    response = await configResponse(options);
  } else if (url.pathname === "/__ui/document-open-command" && request.method === "GET") {
    response = documentOpenCommandResponse(options, url);
  } else if (url.pathname === "/__ui/listing" && request.method === "POST") {
    response = await readListing(request, res, options, runtime);
  } else if (url.pathname === "/__ui/operations" && request.method === "POST") {
    response = await runOperation(request, res, options, runtime);
  } else if (request.method !== "GET" && request.method !== "HEAD") {
    // Every change this host accepts is a named route above, under its own rules. Nothing else
    // writes: a write here would skip the operations' write rules.
    response = jsonError(405, "METHOD_NOT_ALLOWED", "this host changes nothing through this route");
  } else {
    const asset = options.serveAsset(url.pathname, request.headers.get("accept-encoding"));
    response = new Response(asset.body, { status: asset.status, headers: asset.headers });
  }

  if (auth.grantsCookie) response.headers.append("set-cookie", sessionCookieHeader(sessionSecret, options.sessionCookieName));
  await writeResponseToServerResponse(res, response);
}

/** How long close() waits for accepted request handlers to settle before shutting down without them (a backstop for a pathological handler; severed sockets settle ordinary blocked reads well within this). */
const CLOSE_DRAIN_WATCHDOG_MS = 5_000;

/** Boot the `ui` command's http listener and resolve once it is listening. */
export async function bootUiServer(options: UiServerOptions): Promise<UiServerHandle> {
  if (options.management) validateManagementOptions(options.management);
  if (options.sessionCookieName !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(options.sessionCookieName)) {
    throw new Error("invalid UI session cookie name");
  }
  const sessionSecret = options.sessionSecret ?? mintSessionSecret();
  const launches = new PageLaunchRegistry();
  const authorizations = options.viewAuthorization ?? new SessionViewAuthorizationStore();
  const bridgeAuthority = new PageBridgeLaunchAuthority(options.bundle, launches, authorizations);
  const shutdown = new AbortController();
  const runEdges: ViewReaders["runEdges"] = (operation, input) => options.runOperation(operation, input, shutdown.signal);
  const readers = options.viewReaders?.(options.bundle, runEdges, { signal: shutdown.signal }) ?? { bundle: options.bundle, runEdges };
  const runtime: UiRuntime = {
    browserLaunches: new BrowserLaunchTickets(),
    documentOffers: new DocumentOffers(),
    launches,
    deliveredLaunches: new WeakSet(),
    authorizations,
    bridge: new BridgeService({
      ...readers,
      launches: bridgeAuthority,
      renderDocument: options.renderDocument,
      config: async () => {
        const config = await configData(options);
        return { root: config.root, name: config.name, mode: config.mode };
      },
      // The web shell navigates on open-page and fans the watcher's real deltas into subscribed
      // Views, so both are declared in addition to the service's own read capabilities.
      host: {
        kind: "oss",
        capabilities: [
          ...BRIDGE_SERVICE_CAPABILITIES,
          BRIDGE_HOST_CAPABILITIES.relationships,
          BRIDGE_HOST_CAPABILITIES.openPage,
          BRIDGE_HOST_CAPABILITIES.subscribeDeltas,
        ],
        limits: BRIDGE_SERVICE_LIMITS,
      },
    }),
    actions: createPageActionService(options.bundle, launches, authorizations, options.actor),
    sse: new SseHub(),
    discoveryWaiters: null,
    watcher: observeBundle({
      mode: "dir", bundle: readers.bundle,
      onChange: change => runtime.sse.broadcast(change),
      onError: err => process.stderr.write(`[ui watcher] ${err instanceof Error ? err.message : String(err)}\n`),
    }),
    shutdown,
    ...(options.management ? { management: managementRuntime() } : {}),
  };

  runtime.shutdown.signal.addEventListener("abort", () => {
    runtime.discoveryWaiters?.forEach(release => release());
    void runtime.watcher.stop();
  }, { once: true });
  return new Promise((resolve, reject) => {
    // Every ACCEPTED request's handler promise, tracked until it settles: close() drains this
    // set before resolving, so no handler can commit a write AFTER shutdown ostensibly finished
    // (the post-close destructive-write race — e.g. a mutation recreating a bundle dir the
    // operator deleted right after close()).
    const inFlight = new Set<Promise<void>>();
    const server = createServer((req, res) => {
      const handled = handleRequest(req, res, options, runtime, sessionSecret).catch(() => {
        if (res.destroyed || res.writableEnded) return;
        // Best-effort: the response may already be severed (shutdown's closeAllConnections) — a
        // throwing fallback here would surface as an unhandled rejection, not a served error.
        try {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: { code: "RUNTIME", message: "internal server error" } }));
        } catch {
          res.destroy();
        }
      });
      inFlight.add(handled);
      void handled.finally(() => inFlight.delete(handled));
    });
    server.once("error", (err) => {
      runtime.shutdown.abort();
      runtime.sse.close();
      reject(err);
    });
    server.listen(options.port ?? 0, HOST, () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("failed to bind a TCP address"));
        return;
      }
      resolve({
        host: HOST,
        port: addr.port,
        token: sessionSecret,
        ...(runtime.management
          ? {
              management: {
                adopted: runtime.management.adopted,
                stopRequested: runtime.management.stopRequested,
                expireIfReady: runtime.management.expireIfReady,
              },
            }
          : {}),
        close: async () => {
          runtime.management?.reserveStop();
          runtime.browserLaunches.clear();
          runtime.sse.close();
          const listenerClosed = new Promise<void>((resolveClose, rejectClose) =>
            server.close((err) => (err ? rejectClose(err) : resolveClose())),
          );
          // Handled-guard: listenerClosed is awaited only AFTER the drain below, so a rejection
          // landing during the drain (a concurrent second close() gets ERR_SERVER_NOT_RUNNING)
          // would otherwise sit handler-less across macrotask turns — a process-fatal
          // unhandledRejection. The no-op catch marks it handled now; the await still throws.
          listenerClosed.catch(() => {});
          // Shutdown never waits on a client: sever every remaining socket now. Without this,
          // an EventSource reconnect racing onto a kept-alive connection mid-drain registers a
          // fresh never-ending stream (or a pipelined request keeps its socket active) and
          // `server.close()` blocks forever — the session-rotation restart hang.
          server.closeAllConnections();
          // An accepted local mutation is untouched by this signal and finishes (see the drain
          // below).
          runtime.shutdown.abort();
          // Drain accepted server-side work BEFORE resolving: severing sockets stops CLIENTS,
          // but a handler already executing (e.g. a confirmed View action mid-write) is our work —
          // resolving under it would let a write commit AFTER close(). Dir-mode semantics:
          // finish-what-you-accepted (aborting a local fs write mid-flight risks partial
          // state). Bounded by a watchdog for a pathological handler that outlives its
          // severed socket.
          const drained = Promise.allSettled([...inFlight]).then(() => true as const);
          const bounded = await Promise.race([
            drained,
            new Promise<false>((resolveTimeout) => setTimeout(() => resolveTimeout(false), CLOSE_DRAIN_WATCHDOG_MS).unref()),
          ]);
          if (!bounded) {
            process.stderr.write("[ui] close(): a request handler did not settle within the drain window; shutting down without it\n");
          }
          await listenerClosed;
        },
      });
    });
  });
}
