import { withReadDeadline } from "./read.js";
/**
 * Pages-spike API surface (tasks/ui-pages-spike), layered on the operations client (`client.ts`)
 * plus the shell-only local endpoints the pages server adds:
 *   - `GET /__ui/config` — bundle summary for the launcher + the bridge `hello` reply.
 *   - `POST /__page/mint` — resolve a View to one immutable launch with a single-use nonce URL.
 *   - `GET /__page/<nonce>` — the shell's one fetch of that launch's exact HTML bytes, verified
 *     against the approved content version before the View host mounts them as a `blob:` frame.
 *   Both are session-gated (cookie + X-Requested-With), so a View — which holds neither — can
 *   never mint or fetch its own.
 *
 * A page's HTML never rides the model/query path: only its registry doc (frontmatter) is read
 * here; the bytes travel opaquely from the nonce route to the View host.
 */
import { getDoc, parseErrorEnvelope, runOperation } from "./client.js";
import type { Edge, Frontmatter } from "./types.js";
import type { ActionConfirmation, ActionPrepareResult, ActionTerminalResult, DocumentAction, SharingSummary, WorkspaceSummaryEntry } from "@superbee/ui-server";
import { parseRegisteredPage, type BridgeCapability } from "../pages/registry.js";

/** One bounded owner for replayable shell metadata reads. */
export function readShellJson<T>(url: string): Promise<T> {
  return withReadDeadline(async (signal) => {
    const res = await fetch(url, { credentials: "same-origin", signal });
    if (!res.ok) throw await parseErrorEnvelope(res);
    return await res.json() as T;
  });
}

/** `/__ui/config` shape (server `configResponse`). `sharing`/`workspaces` are ui-server's plain data shapes (type-only import — no runtime dependency), CLI-injected in dir mode. */
export interface UiConfig {
  mode: string;
  root: string | null;
  name: string;
  sharing: SharingSummary | null;
  workspaces: WorkspaceSummaryEntry[];
}

/** A `type: View` registry doc, projected to the launcher's card fields (provenance included). */
export interface PageEntry {
  id: string;
  version: string;
  title: string;
  description?: string;
  actor?: string;
  timestamp?: string;
  presentation?: "workspace" | "inline" | "adaptive";
  /** The server-enforced bridge capability — groups the launcher. */
  bridge: BridgeCapability;
}

export async function fetchConfig(): Promise<UiConfig> {
  return readShellJson<UiConfig>("/__ui/config");
}

/** CLI-rendered, host-shell-safe recovery command for one document. */
export async function fetchDocumentOpenCommand(documentId: string): Promise<string> {
  const query = new URLSearchParams({ id: documentId });
  const payload = await readShellJson<{ command: string }>(`/__ui/document-open-command?${query.toString()}`);
  return payload.command;
}

/** One row `views.list.v1` answers. */
interface ViewRow {
  registryId: string;
  version: string;
  title?: string;
  access: BridgeCapability;
  description?: string;
  actor?: string;
  timestamp?: string;
  presentation?: "workspace" | "inline" | "adaptive";
}

/**
 * The bundle's registered Views, every page of `views.list.v1` (the CLI's `view list` and the MCP
 * `list_views` tool list the same). A View without a title is shown by its id.
 */
export async function listPages(): Promise<PageEntry[]> {
  const views: ViewRow[] = [];
  let after: string | undefined;
  do {
    const page = await runOperation<{ views: ViewRow[]; next?: string }>("views.list.v1", after === undefined ? {} : { after });
    views.push(...page.views);
    after = page.next;
  } while (after !== undefined);
  return views.map((entry) => ({
    id: entry.registryId,
    version: entry.version,
    title: entry.title ?? entry.registryId,
    bridge: entry.access,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.actor ? { actor: entry.actor } : {}),
    ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
    ...(entry.presentation ? { presentation: entry.presentation } : {}),
  }));
}

/** Exported for the `bridge` fail-closed-default unit test (pages.test.ts) — not otherwise a public API. */
export function pageFromFrontmatter(id: string, version: string, fm: Frontmatter): PageEntry | null {
  const page = parseRegisteredPage(id, fm);
  if (!page) return null;
  return {
    id: page.id,
    version,
    title: page.title,
    description: page.description,
    actor: page.actor,
    timestamp: page.timestamp,
    bridge: page.bridge,
  };
}

/** Narrow navigation resolver: return only whether an id is a usable registered Page. */
export async function resolvePageTarget(pageId: string): Promise<boolean> {
  try {
    const { doc } = await getDoc(pageId);
    return parseRegisteredPage(doc.id, doc.frontmatter) !== null;
  } catch {
    return false;
  }
}

/** One Kind as `bundles.model.v1` answers it: the parts the shell reads. */
export interface ModelKind {
  governs: string;
  fields: { required: string[]; optional: string[] };
  browseCollapsed?: boolean;
}

/**
 * The bundle's Kinds and edition, from `bundles.model.v1` (Core's ONE registry; the browser never
 * re-implements discovery). Feeds the browse grouping, the reader's chips and the feed's status.
 * Cached until {@link invalidateKinds}; errors yield an empty registry, the posture of a bundle
 * with no Kinds (a display aid, not primary data).
 */
export interface KindContext {
  kinds: ModelKind[];
  /** Internal storage edition, when the bundle metadata could be read. */
  okfVersion?: string;
}

let kindsCache: Promise<KindContext> | null = null;

export function fetchKindContext(): Promise<KindContext> {
  kindsCache ??= (async () => {
    try {
      const data = await runOperation<{ okfVersion: string; model: { kinds: ModelKind[] } }>("bundles.model.v1", {});
      return { kinds: data.model.kinds, okfVersion: data.okfVersion };
    } catch {
      return { kinds: [] };
    }
  })();
  return kindsCache;
}

/** Drop the cached kind registry when a `conventions/` doc moved (`ids` = changed+removed doc ids from a change event), or unconditionally when `ids` is omitted (the SSE-resync case: anything may have changed during the gap). */
export function invalidateKinds(ids?: string[]): void {
  if (ids === undefined || ids.some((id) => id.startsWith("conventions/"))) kindsCache = null;
}

/**
 * The links matching `from`/`to` (each an id, an `id/` prefix, or several) and exact `text`, every
 * page of `documents.edges.v1`, for the reader's backlinks. Primary data like `read`: a refusal
 * throws the SAME typed {@link ApiError}, so a dead session (403) reaches the interceptor instead
 * of masquerading as "zero edges".
 */
export async function fetchEdges(params: { from?: string | string[]; to?: string | string[]; text?: string }): Promise<Edge[]> {
  const edges: Edge[] = [];
  let after: string | undefined;
  do {
    const page = await runOperation<{ edges: Edge[]; next?: string }>("documents.edges.v1", {
      ...(params.from === undefined ? {} : { from: params.from }),
      ...(params.to === undefined ? {} : { to: params.to }),
      ...(params.text ? { text: params.text } : {}),
      ...(after === undefined ? {} : { after }),
    });
    edges.push(...page.edges);
    after = page.next;
  } while (after !== undefined);
  return edges;
}

export interface MintedView {
  url: string;
  launchId: string;
  title: string;
  entry: string;
  capability: BridgeCapability;
  authorization: {
    required: boolean;
    authorized: boolean;
    contentVersion: string;
  };
}

export interface ViewAuthorizationStatus {
  required: boolean;
  authorized: boolean;
}

export interface ViewDeliveryStatus {
  delivered: boolean;
}

export interface ViewBridgeOutcome {
  reply: Record<string, unknown> | null;
  subscribed?: boolean;
  openPageId?: string;
}

/** Resolve one registry doc and its exact HTML bytes to an immutable server-owned launch. */
export async function mintPageNonce(registryId: string): Promise<MintedView> {
  const res = await fetch("/__page/mint", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "X-Requested-With": "superbee-ui" },
    body: JSON.stringify({ registryId }),
  });
  if (!res.ok) throw await parseErrorEnvelope(res);
  return (await res.json()) as MintedView;
}

export interface ViewBytes {
  bytes: ArrayBuffer;
  contentType: string;
}

/** The fetched bytes are not the version the launch (and any approval) named. */
export class ViewBytesMismatchError extends Error {
  constructor() {
    super("the View's HTML did not match the version that was approved; reopen the View from the launcher");
    this.name = "ViewBytesMismatchError";
  }
}

async function sha256Version(bytes: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("this browser cannot verify View bytes (Web Crypto is unavailable)");
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Fetch a launch's exact HTML once through its single-use nonce URL and prove the bytes are the
 * content version the launch carries — the version the shell displayed for approval. Only
 * verified bytes reach the View host.
 */
export async function fetchViewBytes(url: string, contentVersion: string): Promise<ViewBytes> {
  const res = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { "X-Requested-With": "superbee-ui" },
  });
  if (!res.ok) throw await parseErrorEnvelope(res);
  const bytes = await res.arrayBuffer();
  if ((await sha256Version(bytes)) !== contentVersion) throw new ViewBytesMismatchError();
  return { bytes, contentType: res.headers.get("content-type") ?? "text/html; charset=utf-8" };
}

async function postTrustedShell<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "X-Requested-With": "superbee-ui" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await parseErrorEnvelope(res);
  return (await res.json()) as T;
}

export function prepareTrustedAction(launchId: string, action: DocumentAction): Promise<ActionPrepareResult> {
  return postTrustedShell("/__ui/actions/prepare", { launchId, action });
}

export function commitTrustedAction(approvalToken: string): Promise<ActionTerminalResult> {
  return postTrustedShell("/__ui/actions/commit", { approvalToken });
}

export function cancelTrustedAction(approvalToken: string): Promise<ActionTerminalResult> {
  return postTrustedShell("/__ui/actions/cancel", { approvalToken });
}

export function authorizeViewLaunch(launchId: string): Promise<ViewAuthorizationStatus> {
  return postTrustedShell("/__ui/views/authorize", { launchId });
}

export function verifyViewLaunch(launchId: string): Promise<ViewAuthorizationStatus> {
  return postTrustedShell("/__ui/views/verify", { launchId });
}

export function verifyViewDelivery(launchId: string): Promise<ViewDeliveryStatus> {
  return postTrustedShell("/__ui/views/delivered", { launchId });
}

export function sendViewBridge(launchId: string, request: unknown): Promise<ViewBridgeOutcome> {
  return postTrustedShell("/__ui/views/bridge", { launchId, request });
}

export type { ActionConfirmation, ActionPrepareResult, ActionTerminalResult, DocumentAction, SharingSummary, WorkspaceSummaryEntry };
