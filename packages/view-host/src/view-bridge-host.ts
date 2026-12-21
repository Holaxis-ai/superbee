/**
 * An operation-mapped View bridge host: the parent-page half of the View protocol
 * (`docs/VIEW-PROTOCOL.md`, bridge `v0` and the v1 `read-versioned` and `action.propose`), for a
 * page that runs a View in a sandboxed frame. It is the browser's shell around the requests every
 * View host answers alike (`./view-requests.ts`): it admits what the View's frame posts, runs each
 * operation a request needs through the page's `execute` callback on the person's behalf, and owns
 * `hello`, `subscribe`, `open-page`, the `host` capabilities and v1 `action.propose` (the page's
 * `proposeAction`, `documents.update.v1` behind its confirmation).
 *
 * A request whose operation the caller does not offer is not declared in `hello` and is refused
 * with `FORBIDDEN`. Rows carry raw frontmatter: `query.kind-projection` is not declared.
 *
 * The bundle is fixed when the host is made: every operation input carries that `bundleId` and a
 * View cannot name another. Nothing here builds an address: `hello.bundle` is `{ root: null, name }`,
 * and `open-page` asks the page's own resolver.
 *
 * A host that stops answering must remove the frame. The protocol's reference client never times a
 * request out, so a frame whose requests go unanswered waits forever: when `admitted()` turns false
 * the host calls `invalidate()` and answers nothing more, and when `stop()` runs waiting requests are
 * dropped. In both cases the page removes the View's frame (`invalidate` is where it does so).
 */
import { parseActionBridgeMessage, actionReply, MAX_ACTION_REQUEST_ID_BYTES, type DocumentAction } from "./action-bridge.js";
import { compareCodeUnits } from "@superbee/core/code-unit-order";
import {
  ACTION_BRIDGE_PROTOCOL,
  BRIDGE_LIMITS,
  BRIDGE_PROTOCOL,
  answerDataRequest,
  boundedString,
  bridgeFailure,
  byteLength,
  canonicalId,
  errorMessage,
  exactKeys,
  isBridgeEnvelope,
  isPlainRecord,
  parseBridgeRequest,
  resultMessage,
  withinReplyLimit,
  type Bridge,
  type BridgeErrorCode,
  type DataRequest,
  type ParsedRequest,
  type ViewOperation,
} from "./view-requests.js";

export { ReadAdapterError } from "./read-adapter-error.js";
export {
  ACTION_BRIDGE_PROTOCOL,
  BRIDGE_LIMITS,
  BRIDGE_PROTOCOL,
  GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_RELATIONSHIPS,
  QUERY_ORDERS,
  type BridgeErrorCode,
} from "./view-requests.js";

/** The operations a View's requests map onto, by the names the caller's `execute` runs them under. */
export const VIEW_BRIDGE_OPERATIONS = [
  "documents.read.v1",
  "documents.query.v1",
  "documents.relationships.v1",
  "documents.edges.v1",
  "bundles.graph.v1",
  "documents.update.v1",
] as const;
export type ViewBridgeOperation = (typeof VIEW_BRIDGE_OPERATIONS)[number];
const MAX_MESSAGE_BYTES = 65536;
/** An oversize message is answered TOO_LARGE only when its `id` reads cheaply from the top level. */
const MAX_OVERSIZE_ECHO_ID_BYTES = 255;
const HOST_INVOKE_TIMEOUT_MS = 15000;
/** At most four operations execute at once; further requests wait FIFO rather than being dropped,
 * since the protocol's reference client never retries. */
const MAX_IN_FLIGHT = 4;
const MAX_PENDING = 64;
const SEEN_WINDOW = 10000;
/** What the page's reader answers for `record.open`. */
export type ViewBridgeUiResult =
  | { ok: true }
  | {
      ok: false;
      code: "unsupported" | "invalid_input" | "not_found" | "denied" | "unavailable" | "cancelled" | "busy";
    };

/** The View's frame window as the host uses it: where replies are posted. */
export interface ViewBridgeFrame {
  postMessage(message: unknown, targetOrigin: string): void;
}
/** A `message` event the page received, as the host reads it. */
export interface ViewBridgeMessage {
  readonly source: unknown;
  readonly origin: string;
  readonly data: unknown;
}
/** The one bundle the View reads: its id (sent with every operation) and the name the page shows
 * for it (`hello.bundle.name`, never an internal id). */
export interface ViewBridgeBundle {
  readonly id: string;
  readonly name: string;
}
/** Runs one operation on the person's behalf, as the caller runs it, with the host's input (the fixed
 * `bundleId` included) and answers the operation's result envelope. */
export type ViewBridgeExecute = (
  operation: ViewBridgeOperation,
  input: unknown,
  signal: AbortSignal,
) => Promise<unknown>;
/** Everything else the host is given, in one object so later options are added without changing
 * the call. */
export interface ViewBridgeHostOptions {
  /** The operations the caller runs on the person's behalf for this View; a request mapped to any
   * other is not declared in `hello` and is refused with FORBIDDEN. */
  readonly operations: readonly ViewBridgeOperation[];
  /** A snapshot page serves one immutable public projection, with no proposals or refreshes.
   * The page owns admission and limits the data visible to execute. Defaults to hosted. */
  readonly mode?: "hosted" | "snapshot";
  /** Opt in only when the bound documents.edges.v1 accepts after and titles. */
  readonly edgePages?: boolean;
  /** Whether the View may still be answered (the page's binding, grant or lifetime). Checked before
   * and after every operation; when false the host calls `invalidate` and answers nothing. */
  admitted?(): boolean;
  /** The page removes the View's frame (and stops this host). */
  invalidate?(): void;
  /** Called once, on the first bridge request of any type: a View need not send `hello`. */
  onReady?(): void;
  /** `render-document`: the shared inert Markdown renderer (`@superbee/markdown-renderer/static`'s
   * `renderDocumentToStaticHtml`), so a View receives the same markup on every host. Absent, the
   * request is not offered. */
  renderDocument?(document: { id: string; body: string }): { html: string; bounded: boolean };
  /** v1 `action.propose`, behind the page's own confirmation; offered only with `documents.read.v1`
   * and `documents.update.v1` in `operations`. */
  proposeAction?(action: DocumentAction, signal: AbortSignal): Promise<unknown>;
  /** `host` capability `record.open`: the page opens its own reader for one document. */
  recordAvailable?(): boolean;
  openRecord?(documentId: string, signal: AbortSignal): Promise<ViewBridgeUiResult>;
  /** The page owns the frame's presentation: `hello.host.frame` tells the View so, `theme` carries
   * the page's tokens, and `frame.resize` lets the View report its content height. `resize` returns
   * the height the frame now draws at, within the page's bounds; `maxHeight` is the largest. */
  frame?: {
    resize(height: number): number;
    readonly maxHeight: number;
    readonly theme?: Readonly<Record<string, string>>;
  };
  /** `open-page`: the page opens the View its bundle registers as `registryId` (a sibling of this
   * View in the same bundle), resolving it from what the page already knows, never from the
   * request, and answers whether it did. Absent, `open-page` is not offered. */
  openPage?(registryId: string): boolean;
}

/** The registry capabilities this host declares for `operations` and the page's services, sorted as
 * the protocol requires. `documents.query.v1` answers the OR of field values, the terminal filter,
 * a total count and newest-first order, so `query.field-or`, `query.open`, `query.count` and
 * `query.newest` are declared with it. Rows carry raw frontmatter, so `query.kind-projection` is
 * not. Whether `query` is offered at all is `limits.query`, not a capability. */
export function bridgeCapabilities(
  operations: ReadonlySet<ViewBridgeOperation>,
  services: { edgePages?: boolean; renderDocument?: boolean; recordOpen?: boolean; frameResize?: boolean; openPage?: boolean } = {},
) {
  const capabilities: string[] = [];
  if (operations.has("documents.edges.v1")) capabilities.push("edges");
  if (operations.has("documents.edges.v1") && operations.has("documents.read.v1") && services.edgePages)
    capabilities.push("edges-page");
  if (operations.has("bundles.graph.v1")) capabilities.push("graph");
  if (operations.has("documents.query.v1"))
    capabilities.push("query.count", "query.field-or", "query.newest", "query.open");
  if (operations.has("documents.relationships.v1")) capabilities.push("relationships");
  if (operations.has("documents.read.v1") && services.renderDocument) capabilities.push("render-document");
  if (operations.has("documents.read.v1") && services.recordOpen) capabilities.push("record.open");
  // `frame.resize` needs no bundle operation: it reports a height, it reads nothing.
  if (services.frameResize) capabilities.push("frame.resize");
  // `open-page` is the registry's "navigates the shell": declared where the page resolves sibling
  // Views and opens them; it reads nothing either.
  if (services.openPage) capabilities.push("open-page");
  return capabilities.sort(compareCodeUnits);
}
/** The `frame.resize` input: one finite, non-negative CSS pixel height and nothing else. */
function frameResizeInput(input: unknown): number | null {
  if (!isPlainRecord(input) || !exactKeys(input, ["height"])) return null;
  const height = input.height;
  // No upper bound here: the registry names only finite and non-negative, and the sizer clamps.
  return typeof height === "number" && Number.isFinite(height) && height >= 0 ? height : null;
}
/** The declared ceilings: `0` for a request the caller does not offer. */
export function bridgeLimits(operations: ReadonlySet<ViewBridgeOperation>) {
  const query = operations.has("documents.query.v1"),
    edges = operations.has("documents.edges.v1"),
    graph = operations.has("bundles.graph.v1");
  return {
    query: query ? BRIDGE_LIMITS.query : 0,
    edges: edges ? BRIDGE_LIMITS.edges : 0,
    graphDocuments: graph ? BRIDGE_LIMITS.graphDocuments : 0,
    graphRelationships: graph ? BRIDGE_LIMITS.graphRelationships : 0,
    replyBytes: BRIDGE_LIMITS.replyBytes,
  };
}

const operationFor = {
  query: "documents.query.v1",
  read: "documents.read.v1",
  "read-versioned": "documents.read.v1",
  "render-document": "documents.read.v1",
  relationships: "documents.relationships.v1",
  edges: "documents.edges.v1",
  "edges-page": "documents.edges.v1",
  graph: "bundles.graph.v1",
} as const satisfies Record<DataRequest["kind"], ViewBridgeOperation>;
/** Thrown out of a request the host no longer answers (stopped, withdrawn, or not admitted). */
const WITHDRAWN = Symbol("withdrawn");
const uiFailure: Record<Extract<ViewBridgeUiResult, { ok: false }>["code"], BridgeErrorCode> = {
  not_found: "NOT_FOUND",
  denied: "REVOKED",
  invalid_input: "USAGE",
  unsupported: "FORBIDDEN",
  busy: "RUNTIME",
  unavailable: "RUNTIME",
  cancelled: "RUNTIME",
};

/** The host for one View frame. `frame` is the frame's window (the only source whose messages are
 * admitted, and only from the opaque origin `"null"` a `sandbox="allow-scripts"` frame has);
 * `bundle` is fixed for the host's life; `execute` runs an operation on the person's behalf. The
 * page forwards every `message` event to `receive`, calls `refresh` when its data may have
 * changed, and `stop` when it removes the frame. */
export function createViewBridgeHost(
  frame: ViewBridgeFrame,
  bundle: ViewBridgeBundle,
  execute: ViewBridgeExecute,
  options: ViewBridgeHostOptions,
) {
  if (
    !Array.isArray(options.operations) ||
    options.operations.some((operation) => !VIEW_BRIDGE_OPERATIONS.includes(operation)) ||
    new Set(options.operations).size !== options.operations.length
  )
    throw new Error("Invalid View bridge operation subset");
  if (typeof bundle?.id !== "string" || !bundle.id || typeof bundle.name !== "string")
    throw new Error("Invalid View bridge bundle");
  const operations = new Set<ViewBridgeOperation>(options.operations);
  const mode = options.mode === undefined ? "hosted" : options.mode;
  if (mode !== "hosted" && mode !== "snapshot") throw new Error("Invalid View bridge mode");
  if (mode === "snapshot" && (operations.has("documents.update.v1") || options.proposeAction))
    throw new Error("A snapshot View cannot propose updates");
  const bundleId = bundle.id;
  const admitted = () => options.admitted?.() !== false;
  const invalidate = () => options.invalidate?.();
  let stopped = false,
    ready = false,
    subscribed = false;
  const seen = new Set<string>();
  const active = new Map<string, AbortController>();
  const queue: { run: () => Promise<void>; settle: () => void }[] = [];
  /** Requests the frame sent are remembered in a sliding window, so a repeated id is refused as
   * `USAGE` while the first is pending or recently answered. */
  const remember = (id: string) => {
    if (seen.size >= SEEN_WINDOW) seen.delete(seen.values().next().value!);
    seen.add(id);
  };
  const post = (data: object) => {
    if (!stopped) frame.postMessage(data, "*");
  };
  const fail = (bridge: Bridge, id: string | undefined, code: BridgeErrorCode, message: string) =>
    post(errorMessage(bridge, id, code, message));
  const reply = (bridge: Bridge, id: string, type: string, result: unknown) => {
    const message = resultMessage(bridge, id, type, result);
    if (!withinReplyLimit(message)) fail(bridge, id, "TOO_LARGE", "the bridge reply exceeded the 2 MiB safety limit");
    else post(message);
  };
  const actionAvailable = () =>
    operations.has("documents.read.v1") && operations.has("documents.update.v1") && !!options.proposeAction;
  let activeAction = false;
  const recordOpen = () =>
    operations.has("documents.read.v1") && !!options.openRecord && options.recordAvailable?.() !== false;
  const renderDocument = !!options.renderDocument;
  const openPage = !!options.openPage;
  async function invokeHost(request: Extract<ParsedRequest, { kind: "host" }>, documentId: string) {
    const controller = new AbortController();
    active.set(request.id, controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      fail(request.bridge, request.id, "RUNTIME", "the record reader did not answer in time");
    }, HOST_INVOKE_TIMEOUT_MS);
    try {
      const result = await options.openRecord!(documentId, controller.signal);
      if (stopped || controller.signal.aborted || active.get(request.id) !== controller) return;
      if (!admitted()) {
        invalidate();
        return;
      }
      if (result.ok)
        reply(request.bridge, request.id, "host", { capability: request.capability, output: { opened: true } });
      else fail(request.bridge, request.id, uiFailure[result.code] ?? "RUNTIME", `record.open answered ${result.code}`);
    } catch {
      if (!timedOut) fail(request.bridge, request.id, "RUNTIME", "the record reader failed");
    } finally {
      clearTimeout(timer);
      active.delete(request.id);
    }
  }
  const capabilities = () =>
    new Set(bridgeCapabilities(operations, { edgePages: options.edgePages, renderDocument, recordOpen: recordOpen(), frameResize: !!options.frame, openPage }));
  const allows = (request: DataRequest) =>
    operations.has(operationFor[request.kind]) &&
    !(request.kind === "graph" && request.includeBodies && !operations.has("documents.read.v1"));
  async function invokeOperation(request: DataRequest) {
    const controller = new AbortController();
    active.set(request.id, controller);
    /** Runs one operation. Each call is checked as the request is: a stopped host, a withdrawn
     * request or a View no longer admitted ends the request with no reply. */
    const run = async (operation: ViewOperation, input: Record<string, unknown>) => {
      const raw = await execute(operation as ViewBridgeOperation, Object.freeze({ ...input, bundleId }), controller.signal);
      if (stopped || controller.signal.aborted || active.get(request.id) !== controller) throw WITHDRAWN;
      if (!admitted()) {
        invalidate();
        throw WITHDRAWN;
      }
      return raw;
    };
    try {
      const result = await answerDataRequest(request, {
        run,
        capabilities: capabilities(),
        renderDocument: options.renderDocument,
        ...(actionAvailable() ? { readVersionedInput: { includeViewActionContext: true } } : {}),
      });
      reply(request.bridge, request.id, request.kind, result);
    } catch (error) {
      if (error === WITHDRAWN || stopped || controller.signal.aborted) return;
      const failure = bridgeFailure(error);
      fail(request.bridge, request.id, failure.code, failure.message);
    } finally {
      active.delete(request.id);
    }
  }
  function pump() {
    while (!stopped && active.size < MAX_IN_FLIGHT && queue.length > 0) {
      const entry = queue.shift()!;
      void entry.run().finally(() => {
        entry.settle();
        pump();
      });
    }
  }
  /** Executes `run` in one of the in-flight slots, FIFO behind the requests already waiting. The
   * returned promise settles when the request is answered or the host stops. */
  function enqueue(bridge: Bridge, id: string, run: () => Promise<void>) {
    if (queue.length >= MAX_PENDING) {
      fail(bridge, id, "RUNTIME", "too many pending requests");
      return Promise.resolve();
    }
    return new Promise<void>((settle) => {
      queue.push({
        settle,
        async run() {
          // The binding may have changed while the request waited; `admitted` is checked again at
          // the start of execution, as it is checked before and after every operation.
          if (stopped) return;
          if (!admitted()) {
            invalidate();
            return;
          }
          await run();
        },
      });
      pump();
    });
  }
  return {
    /** An empty `change` after `subscribe`: the refresh signal a host without deltas may send. */
    refresh() {
      if (stopped || !subscribed || mode === "snapshot") return;
      if (!admitted()) {
        invalidate();
        return;
      }
      post({ bridge: BRIDGE_PROTOCOL, type: "change", event: { changes: [], removed: [] } });
    },
    /** The frame is gone, or about to be: nothing waiting is answered and nothing more is read. */
    stop() {
      stopped = true;
      for (const controller of active.values()) controller.abort();
      active.clear();
      seen.clear();
      // Waiting requests get no reply, and their callers are released.
      for (const entry of queue.splice(0)) entry.settle();
    },
    async receive(event: ViewBridgeMessage) {
      if (stopped || event.source !== frame || event.origin !== "null") return;
      const data = event.data;
      if (!isBridgeEnvelope(data)) return;
      let serialized: string;
      try {
        serialized = JSON.stringify(data);
      } catch {
        return;
      }
      if (data.bridge === ACTION_BRIDGE_PROTOCOL && data.type === "action.propose" && actionAvailable()) {
        const parsed = parseActionBridgeMessage(data);
        const id = boundedString(data.requestId, MAX_ACTION_REQUEST_ID_BYTES);
        if (!id) return;
        if (!parsed?.ok || parsed.message.type !== "action.propose") {
          post(actionReply(id, { status: "rejected", message: "Invalid View action proposal." }));
          return;
        }
        if (!admitted()) {
          invalidate();
          return;
        }
        if (seen.has(id) || activeAction) {
          post(
            actionReply(id, {
              status: "rejected",
              message: "A proposal is already active or this request was already used.",
            }),
          );
          return;
        }
        remember(id);
        activeAction = true;
        const controller = new AbortController();
        active.set(id, controller);
        try {
          const result = await options.proposeAction!(parsed.message.action, controller.signal);
          if (!stopped && admitted()) post(actionReply(id, result));
          else if (!stopped) invalidate();
        } catch {
          if (!stopped)
            post(
              actionReply(id, {
                status: "failed",
                writeState: "unknown",
                message: "The outcome is unknown. Read the document before another proposal.",
              }),
            );
        } finally {
          activeAction = false;
          active.delete(id);
        }
        return;
      }
      if (byteLength(serialized) > MAX_MESSAGE_BYTES) {
        // The one message with no reply is an oversize one whose id cannot be read cheaply: a
        // top-level string id under 256 bytes is echoed in a TOO_LARGE reply, anything else is
        // uncorrelatable and ignored. Nothing else the frame sends goes unanswered.
        const echo =
          boundedString(data.id, MAX_OVERSIZE_ECHO_ID_BYTES) ??
          boundedString(data.requestId, MAX_OVERSIZE_ECHO_ID_BYTES);
        if (echo)
          fail(data.bridge, echo, "TOO_LARGE", "the bridge request exceeded the 64 KiB message limit");
        return;
      }
      if (!ready) {
        ready = true;
        options.onReady?.();
      }
      const request = parseBridgeRequest(data);
      if (request.kind === "refused") {
        fail(request.bridge, request.id, request.code, request.message);
        return;
      }
      if (request.kind === "open-page") {
        // The protocol's vocabulary for a host that navigates: a well-formed registry id the page
        // does not open (another bundle's View among them) is NOT_FOUND; a malformed envelope (a
        // document id, wrong keys, a non-string pageId) is USAGE as for every other request type; a
        // page without a resolver does not serve open-page at all, FORBIDDEN. Each echoes the id
        // when one was sent; a fire-and-forget request has no id to repeat, one with an id is
        // deduplicated.
        if (!openPage) {
          fail(request.bridge, request.id, "FORBIDDEN", "this host does not serve open-page");
          return;
        }
        if (request.pageId === null) {
          fail(request.bridge, request.id, "USAGE", "invalid open-page request");
          return;
        }
        if (request.id !== undefined) {
          if (seen.has(request.id)) {
            fail(request.bridge, request.id, "USAGE", "duplicate request id");
            return;
          }
          remember(request.id);
        }
        if (!admitted()) {
          invalidate();
          return;
        }
        if (options.openPage!(request.pageId) !== true)
          fail(request.bridge, request.id, "NOT_FOUND", "this host does not open that View");
        return;
      }
      if (seen.has(request.id)) {
        fail(request.bridge, request.id, "USAGE", "duplicate request id");
        return;
      }
      remember(request.id);
      if (!admitted()) {
        invalidate();
        return;
      }
      // hello, subscribe and every refusal answer at once; only work that reaches the transport or
      // the host reader takes one of the in-flight slots.
      if (request.kind === "hello") {
        reply(request.bridge, request.id, "hello", {
          // No address: the View is named by its bundle and registry id, never a path.
          bundle: { root: null, name: bundle.name },
          mode,
          protocol: BRIDGE_PROTOCOL,
          grant: actionAvailable() ? "propose" : "read",
          ...(actionAvailable()
            ? { actionProtocol: "v1", actions: ["document.set-field", "document.set-body", "document.update"] }
            : {}),
          host: {
            kind: mode === "snapshot" ? "oss" : "hosted",
            capabilities: [...capabilities()],
            limits: bridgeLimits(operations),
            // Additive descriptor fields: a View that ignores them draws as it does elsewhere.
            ...(options.frame
              ? {
                  frame: { title: "host", height: "content", maxHeight: options.frame.maxHeight },
                  ...(options.frame.theme ? { theme: options.frame.theme } : {}),
                }
              : {}),
          },
        });
        return;
      }
      if (request.kind === "subscribe") {
        subscribed = true;
        reply(request.bridge, request.id, "subscribe", { ok: true });
        return;
      }
      if (request.kind === "host") {
        if (request.capability === "frame.resize" && options.frame) {
          // Answered at once, like hello: a height report touches no bundle data.
          const height = frameResizeInput(request.input);
          if (height === null) fail(request.bridge, request.id, "USAGE", "frame.resize takes one height in CSS pixels");
          else
            reply(request.bridge, request.id, "host", {
              capability: request.capability,
              output: { height: options.frame.resize(height) },
            });
          return;
        }
        if (request.capability !== "record.open" || !recordOpen()) {
          fail(request.bridge, request.id, "FORBIDDEN", `this host does not offer ${request.capability}`);
          return;
        }
        const documentId =
          isPlainRecord(request.input) && exactKeys(request.input, ["documentId"])
            ? canonicalId(request.input.documentId)
            : null;
        if (documentId === null) {
          fail(request.bridge, request.id, "USAGE", "record.open takes one canonical documentId");
          return;
        }
        await enqueue(request.bridge, request.id, () => invokeHost(request, documentId));
        return;
      }
      if (!allows(request)) {
        fail(request.bridge, request.id, "FORBIDDEN", `this host does not offer ${request.kind}`);
        return;
      }
      await enqueue(request.bridge, request.id, () => invokeOperation(request));
    },
  };
}
export type ViewBridgeHost = ReturnType<typeof createViewBridgeHost>;
