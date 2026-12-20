/**
 * The local View bridge: the laptop's shell around the requests every View host answers alike
 * (`@superbee/view-host/view-requests`), for the OSS web shell, the local MCP app, the temporary
 * reader and the publication bridge. The shell owns admission (a launch resolved before and after
 * every request), `hello`, the `host` handlers, and runs the operations over the bundle's own store.
 *
 * Four requests stay on the engine here, each a named exception because its operation would change
 * the answer Views get today: `graph` (`bundles.graph.v1` refuses a bundle with one unparsable
 * document, where this answers the rest with `skipped`), `relationships` (`documents.relationships.v1`
 * has no `labelKey`, lists outgoing first and pages differently), `subscribe` (a whole-bundle head
 * snapshot, which has no operation) and `open-page` (a View registration read, admission rather than
 * bundle content).
 */
import { randomUUID } from "node:crypto";

import {
  compareCodeUnits,
  isContentVersion,
  MAX_RELATIONSHIP_PAGE_ROWS,
  readRelationshipPage,
  type RelationshipPosition,
  queryEdges,
  queryHeads,
  readBundleEdition,
  readDocVersioned,
  type Bundle,
  type Frontmatter,
  type DocumentHead,
} from "@superbee/core";
import type { IndexedRelationshipPage } from "@superbee/core/relationships";
import { queryDocumentVersions } from "@superbee/core/engine";
import { diffDocumentHeads } from "./head-changes.js";
import { backendFor } from "@superbee/core/bundle-ops";
import { isAnyRegistryId, parseRegistration, type BridgeCapability } from "@superbee/core/page";
import { bundlesModel, documentsEdges, documentsQuery, documentsRead, runOperation } from "@superbee/operations";
import { localEdgeSource } from "@superbee/operations/local";
import {
  BRIDGE_HOST_CAPABILITIES,
  BRIDGE_LIMITS,
  BRIDGE_PROTOCOL,
  BridgeFailure,
  GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_RELATIONSHIPS,
  MAX_DOCUMENT_BODY_BYTES,
  QUERY_ORDERS,
  answerDataRequest,
  bridgeFailure,
  byteLength,
  canonicalId,
  errorMessage,
  exactKeys,
  isBridgeEnvelope,
  kindProjection,
  parseBridgeRequest,
  resultMessage,
  withinReplyLimit,
  type BridgeErrorCode,
  type BridgeHostCapability,
  type ParsedRequest,
  type QueryOrder,
  type ViewOperation,
  type ViewRequestContext,
} from "@superbee/view-host/view-requests";

import type { BridgeHostKind } from "./bridge-host-kind.js";

export {
  ACTION_BRIDGE_PROTOCOL,
  BRIDGE_ERROR_CODES,
  BRIDGE_HOST_CAPABILITIES,
  BRIDGE_PROTOCOL,
  GRAPH_MAX_DOCUMENTS,
  GRAPH_MAX_RELATIONSHIPS,
  MAX_REPLY_BYTES,
  type BridgeErrorCode,
  type BridgeHostCapability,
  type EdgeParams,
} from "@superbee/view-host/view-requests";
export type { BridgeHostKind } from "./bridge-host-kind.js";

/** The most skipped documents a whole-bundle reply names, and the most rows a change event lists. */
const MAX_LISTED_ROWS = 500;
const MAX_CHANGE_ROWS = 100;
const MAX_CHANGE_BYTES = 256 * 1024;
// Bound the actual retained bytes. A pending delivery needs only its target and the delta.
const MAX_SUBSCRIPTION_BYTES = 8 * 1024 * 1024;

/** Host-declared ceilings. Zero means the host does not offer the request at all. */
export interface BridgeHostLimits {
  query: number;
  edges: number;
  graphDocuments: number;
  graphRelationships: number;
  replyBytes: number;
}
/** How a host that embeds the View as its page presents it. `title: "host"` means the host has
 * printed the View's name, so the View may hide its own masthead; `height: "content"` means the
 * host sizes the frame to the height the View reports through `frame.resize`, up to `maxHeight`
 * CSS pixels. A View that never reports keeps the host's floor and owns its own scroll; a View
 * reports a height or keeps the window, never both. */
export interface BridgeHostFrame {
  title: "host";
  height: "content";
  maxHeight: number;
}
/** The host's own resolved design tokens, each a CSS value string the View may adopt as `--sb-*`
 * custom properties. Never user input: a host reads them from its own stylesheet. */
export interface BridgeHostTheme {
  scheme: "light" | "dark";
  ground: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  border: string;
  focus: string;
  fontSans: string;
  fontDisplay: string;
  fontMono: string;
  radius: string;
  spacing: string;
}
/** What a host tells a View in the `hello` reply so the View can feature-detect instead of guess.
 * `frame` and `theme` are present only on a host that embeds the View as its page. */
export interface BridgeHostDescriptor {
  kind: BridgeHostKind;
  capabilities: readonly string[];
  limits: BridgeHostLimits;
  frame?: BridgeHostFrame;
  theme?: BridgeHostTheme;
}

/** The limits this service enforces. A host that runs the service declares exactly these. */
export const BRIDGE_SERVICE_LIMITS: BridgeHostLimits = BRIDGE_LIMITS;

/** The query and read capabilities this service implements on every host that runs it. */
export const BRIDGE_SERVICE_CAPABILITIES: readonly BridgeHostCapability[] = Object.freeze([
  BRIDGE_HOST_CAPABILITIES.queryKindProjection,
  BRIDGE_HOST_CAPABILITIES.queryFieldOr,
  BRIDGE_HOST_CAPABILITIES.queryOpen,
  BRIDGE_HOST_CAPABILITIES.queryCount,
  BRIDGE_HOST_CAPABILITIES.queryNewest,
  BRIDGE_HOST_CAPABILITIES.edges,
  BRIDGE_HOST_CAPABILITIES.edgesPage,
  BRIDGE_HOST_CAPABILITIES.graph,
  BRIDGE_HOST_CAPABILITIES.renderDocument,
]);

export interface BridgeHostExtensionRequest {
  capability: string;
  input: Record<string, unknown> | undefined;
  launch: BridgeLaunch;
}

export type BridgeHostExtensionOutcome =
  | { ok: true; output: unknown }
  | { ok: false; code: BridgeErrorCode; message: string };

/** One handler per declared host extension capability; a registered name is always advertised. */
export type BridgeHostHandlers = Readonly<Record<string, (request: BridgeHostExtensionRequest) => Promise<BridgeHostExtensionOutcome>>>;

export interface BridgeLaunch {
  launchId: string;
  capability: BridgeCapability;
}

export interface BridgeLaunchAuthority {
  resolve(launchId: string, requireAuthorization: boolean): Promise<BridgeLaunch | null>;
  revoke(launchId: string): void;
}

export interface BridgeConfig {
  root: string | null;
  name: string;
  mode: string;
}

export interface BridgeOutcome {
  reply: Record<string, unknown> | null;
  subscribed?: boolean;
  openPageId?: string;
}

export type BridgePollOutcome =
  | { status: "unchanged" }
  | { status: "change"; generation: string; message: Record<string, unknown> }
  | { status: "reload-required"; message: string };

interface SubscriptionState {
  baseline: Buffer;
  pending?: {
    generation: string;
    message: Record<string, unknown>;
  };
}

/** Row order of a query reply: canonical ID (UTF-16 code-unit order, the default) or newest meaningful change first. */
export type BridgeQueryOrder = QueryOrder;
export const BRIDGE_QUERY_ORDERS: readonly BridgeQueryOrder[] = QUERY_ORDERS;

export interface BridgeQueryParams {
  type?: string;
  prefix?: string;
  field?: string;
  open?: boolean;
  limit?: number;
  order?: BridgeQueryOrder;
}

type Request = Exclude<ParsedRequest, { kind: "refused" }>;
type RelationshipsRequest = Extract<ParsedRequest, { kind: "relationships" }>;

/** A document a whole-bundle read left out because its frontmatter does not parse. */
interface SkippedDocument {
  id: string;
  reason: string;
}

/**
 * The `skipped` member of a whole-bundle reply: absent when every document parsed, so a clean
 * bundle answers exactly as before. A malformed document never fails the whole View request; it is
 * named here so the View, or the person reading it, can see which file to fix.
 */
function skippedReply(skipped: SkippedDocument[]): { skipped?: SkippedDocument[] } {
  if (skipped.length === 0) return {};
  return { skipped: [...skipped].sort((a, b) => compareCodeUnits(a.id, b.id)).slice(0, MAX_LISTED_ROWS) };
}

function readContext() {
  return { requestId: randomUUID(), now: new Date(), deadline: new Date(8.64e15), signal: new AbortController().signal };
}

/** The engine's position after a `relationships` page: the cursor this bridge answered, sent back
 * unchanged. `null` when the request is malformed (a non-canonical subject or a cursor of any other
 * shape), which answers `USAGE` before any launch is resolved. */
function relationshipPosition(request: RelationshipsRequest): RelationshipPosition | undefined | null {
  if (canonicalId(request.docId) === null) return null;
  const cursor = request.cursor;
  if (cursor === undefined) return undefined;
  if (!exactKeys(cursor, ["docId", "direction", "documentId", "labelKey"]) || cursor.docId !== request.docId ||
      !isContentVersion(cursor.labelKey) || (cursor.direction !== "incoming" && cursor.direction !== "outgoing")) return null;
  const documentId = canonicalId(cursor.documentId);
  return documentId === null ? null : { direction: cursor.direction, documentId, labelKey: cursor.labelKey };
}

const LOCAL_OPERATIONS = {
  [documentsQuery.id]: documentsQuery,
  [documentsRead.id]: documentsRead,
  [bundlesModel.id]: bundlesModel,
} as const;

export interface BridgeServiceOptions {
  bundle: Bundle;
  launches: BridgeLaunchAuthority;
  config: () => Promise<BridgeConfig>;
  renderDocument: BridgeDocumentRenderer;
  /** The host's indexed edge read on this bundle. Standalone hosts read from the store. */
  runEdges?: (operation: typeof documentsEdges.id, input: Record<string, unknown>) => Promise<unknown>;
  readRelationshipPage?: (
    documentId: string, after: RelationshipPosition | undefined, skipped: SkippedDocument[],
  ) => Promise<IndexedRelationshipPage>;
  /** Declared to every View in `hello`; the runtime that embeds the service owns kind and capabilities. */
  host: BridgeHostDescriptor;
  /** Host extension capabilities answered through the reserved `host` request. */
  hostHandlers?: BridgeHostHandlers;
  enablePolling?: boolean;
  /** Retire the source launch before returning an open-page selection to a host-owned resolver. */
  consumeOpenPage?: boolean;
}

export interface BridgeDocumentRendererInput {
  id: string;
  body: string;
}

export interface BridgeDocumentRendererResult {
  html: string;
  bounded: boolean;
}

export type BridgeDocumentRenderer = (
  document: BridgeDocumentRendererInput,
) => BridgeDocumentRendererResult;

/**
 * Server-owned semantic authority for the View bridge. Host shells only validate their current
 * child and forward an opaque launch id plus one bounded request.
 */
export class BridgeService {
  private readonly subscriptions = new Map<string, SubscriptionState>();
  private nextPollGeneration = 0;
  /** The requests' one way to bundle data: an operation run over this bundle's own store. */
  private readonly context: ViewRequestContext;

  constructor(private readonly options: BridgeServiceOptions) {
    const store = () => backendFor(options.bundle);
    this.context = {
      run: async (operation: ViewOperation, input: Record<string, unknown>) => {
        if (operation === documentsEdges.id) {
          if (options.runEdges) return options.runEdges(operation, input);
          return runOperation(documentsEdges, input, { edges: localEdgeSource(store()) }, readContext());
        }
        // `graph` and `relationships` never reach here: the shell answers them on the engine.
        if (!Object.hasOwn(LOCAL_OPERATIONS, operation))
          throw new BridgeFailure("FORBIDDEN", `this host does not run ${operation}`);
        const local = LOCAL_OPERATIONS[operation as keyof typeof LOCAL_OPERATIONS] as typeof documentsRead;
        return runOperation(local, input, { store: store() }, readContext());
      },
      capabilities: new Set(this.hostDescriptor().capabilities),
      renderDocument: options.renderDocument,
    };
  }

  async handle(launchId: string, rawRequest: unknown): Promise<BridgeOutcome> {
    if (!isBridgeEnvelope(rawRequest)) {
      return { reply: errorMessage(BRIDGE_PROTOCOL, undefined, "USAGE", "invalid or unsupported bridge request") };
    }
    const request = parseBridgeRequest(rawRequest);
    if (request.kind === "refused") return { reply: errorMessage(request.bridge, request.id, request.code, request.message) };
    if ((request.kind === "open-page" && request.pageId === null) ||
        (request.kind === "relationships" && relationshipPosition(request) === null)) {
      return { reply: errorMessage(request.bridge, request.id, "USAGE", "invalid or unsupported bridge request") };
    }
    const dataBearing = request.kind !== "open-page";
    const before = await this.options.launches.resolve(launchId, dataBearing);
    if (!before) {
      return { reply: errorMessage(request.bridge, request.id, "FORBIDDEN", "the View launch is unknown, changed, expired, or not locally authorized") };
    }
    if (
      dataBearing &&
      before.capability !== "bundle-read" &&
      before.capability !== "bundle-propose"
    ) {
      return { reply: errorMessage(request.bridge, request.id, "FORBIDDEN", "this View has no bundle-data access") };
    }

    let outcome: BridgeOutcome;
    try {
      outcome = await this.execute(before, request);
    } catch (error) {
      const failure = bridgeFailure(error);
      outcome = { reply: errorMessage(request.bridge, request.id, failure.code, failure.message) };
    }

    if (
      request.kind === "open-page" &&
      this.options.consumeOpenPage === true &&
      outcome.openPageId !== undefined
    ) {
      return outcome;
    }

    const after = await this.options.launches.resolve(launchId, dataBearing);
    if (!after) {
      this.revoke(launchId);
      return { reply: errorMessage(request.bridge, request.id, "REVOKED", "the View changed while the request was running") };
    }
    if (outcome.reply && !withinReplyLimit(outcome.reply)) {
      return { reply: errorMessage(request.bridge, request.id, "TOO_LARGE", "the bridge reply exceeded the 2 MiB safety limit") };
    }
    return outcome;
  }

  /**
   * Poll a server-owned subscription snapshot. A delivered change remains pending until the host
   * acknowledges its generation on the next poll, so a failed frame delivery is retried rather
   * than silently advancing freshness state.
   */
  async poll(launchId: string, acknowledgeGeneration?: string): Promise<BridgePollOutcome> {
    const before = await this.options.launches.resolve(launchId, true);
    if (!before) return this.reload(launchId, "the View launch changed, expired, or lost authorization");
    const subscription = this.subscriptions.get(launchId);
    if (!subscription) return this.reload(launchId, "the View has no current subscription baseline");

    if (acknowledgeGeneration !== undefined) {
      if (subscription.pending?.generation !== acknowledgeGeneration) {
        return this.reload(launchId, "the View poll acknowledgement did not match the pending generation");
      }
      subscription.pending = undefined;
    }
    if (subscription.pending) {
      return {
        status: "change",
        generation: subscription.pending.generation,
        message: subscription.pending.message,
      };
    }

    let next: { bytes: Buffer; heads: DocumentHead[] };
    try {
      next = await this.subscriptionSnapshot();
    } catch (error) {
      return this.reload(launchId, error instanceof BridgeFailure && error.code === "TOO_LARGE"
        ? error.message : "the View subscription could not be refreshed");
    }
    const after = await this.options.launches.resolve(launchId, true);
    if (!after) return this.reload(launchId, "the View changed while its subscription was polled");

    if (this.subscriptions.get(launchId) !== subscription) {
      return this.reload(launchId, "the View subscription changed while it was polled");
    }
    if (subscription.baseline.equals(next.bytes)) return { status: "unchanged" };
    const previous: DocumentHead[] = JSON.parse(subscription.baseline.toString());
    const { changed: changes, removed } = diffDocumentHeads(previous, next.heads);
    if (changes.length > MAX_CHANGE_ROWS || removed.length > MAX_CHANGE_ROWS) {
      return this.reload(launchId, "the View change set exceeded the polling safety limit");
    }
    const message = changeMessage(changes, removed);
    if (Buffer.byteLength(JSON.stringify(message), "utf8") > MAX_CHANGE_BYTES) {
      return this.reload(launchId, "the View change set exceeded the polling byte limit");
    }
    const generation = String(++this.nextPollGeneration);
    this.subscriptions.set(launchId, { baseline: next.bytes, pending: { generation, message } });
    return { status: "change", generation, message };
  }

  unsubscribe(launchId: string): void {
    this.subscriptions.delete(launchId);
  }

  revoke(launchId: string): void {
    this.unsubscribe(launchId);
    this.options.launches.revoke(launchId);
  }

  private reload(launchId: string, message: string): BridgePollOutcome {
    this.revoke(launchId);
    return { status: "reload-required", message };
  }

  private async subscriptionSnapshot() {
    // A malformed document has no version to watch. A repair makes it appear as added.
    const heads = await queryDocumentVersions(backendFor(this.options.bundle), { onSkip: () => {} });
    const json = JSON.stringify(heads);
    if (Buffer.byteLength(json) > MAX_SUBSCRIPTION_BYTES) {
      throw new BridgeFailure("TOO_LARGE", "Live updates exceed the View memory limit. Refresh manually to see changes.");
    }
    return { heads, bytes: Buffer.from(json) };
  }

  /**
   * Whole-bundle projection for graph-shaped Views. The documents come from one head scan, their
   * Kinds from `bundles.model.v1` and the relationships from `queryEdges`, which uses the local
   * index when available; the reads are accepted because the reply is bounded by the exported
   * graph limits and the host never caches bundle state on a View's behalf. No `model` or
   * `definitions` are answered here: the owner of that shape is undecided, and a host that has one
   * declares the `graph.model` capability before adding them.
   */
  private async graph(launch: BridgeLaunch, request: Extract<Request, { kind: "graph" }>): Promise<BridgeOutcome> {
    const skipped: SkippedDocument[] = [];
    const onSkip = (skip: SkippedDocument): void => {
      if (!skipped.some((row) => row.id === skip.id)) skipped.push({ id: skip.id, reason: skip.reason });
    };
    const heads = await queryHeads(this.options.bundle, {}, { onSkip });
    if (heads.length > GRAPH_MAX_DOCUMENTS) {
      return {
        reply: errorMessage(request.bridge, request.id, "TOO_LARGE", `the graph exceeded ${GRAPH_MAX_DOCUMENTS} documents`),
      };
    }
    const [project, okfVersion, edges] = await Promise.all([
      kindProjection(this.context),
      readBundleEdition(this.options.bundle),
      queryEdges(this.options.bundle, {}, { onSkip }),
    ]);
    if (edges.length > GRAPH_MAX_RELATIONSHIPS) {
      return {
        reply: errorMessage(request.bridge, request.id, "TOO_LARGE", `the graph exceeded ${GRAPH_MAX_RELATIONSHIPS} relationships`),
      };
    }
    const includeBodies = request.includeBodies &&
      (launch.capability === "bundle-read" || launch.capability === "bundle-propose");
    const documents: { id: string; version: string; frontmatter: Frontmatter; body?: string }[] = [];
    for (const head of heads) {
      // Bodies are read per document so that a document's body and version stay one read; the
      // head scan is only the bounded identity list.
      const source: { version: string; frontmatter: Frontmatter; body?: string } = includeBodies
        ? await readDocVersioned(this.options.bundle, head.id).then((result) => ({
          version: result.version,
          frontmatter: result.doc.frontmatter,
          body: result.doc.body,
        }))
        : { version: head.version, frontmatter: head.frontmatter };
      // A graph row must not carry a body that a plain read would refuse.
      if (source.body !== undefined && byteLength(source.body) > MAX_DOCUMENT_BODY_BYTES) {
        return { reply: errorMessage(request.bridge, request.id, "TOO_LARGE", "a document body exceeded the 1 MiB View limit") };
      }
      const frontmatter = project(source.frontmatter);
      documents.push({
        id: head.id,
        version: source.version,
        frontmatter,
        ...(source.body === undefined ? {} : { body: source.body }),
      });
    }
    const relationships = edges.map(({ from, to, text }) => ({ from, to, text }));
    return {
      reply: resultMessage(request.bridge, request.id, request.kind, {
        okfVersion,
        documents,
        relationships,
        counts: { documents: documents.length, relationships: relationships.length },
        ...skippedReply(skipped),
      }),
    };
  }

  private async relationships(request: RelationshipsRequest): Promise<BridgeOutcome> {
    if (!this.options.host.capabilities.includes(BRIDGE_HOST_CAPABILITIES.relationships)) {
      return { reply: errorMessage(request.bridge, request.id, "FORBIDDEN", "this host does not offer relationships") };
    }
    const skipped: SkippedDocument[] = [];
    const after = relationshipPosition(request) ?? undefined;
    const page = await (this.options.readRelationshipPage
      ? this.options.readRelationshipPage(request.docId, after, skipped)
      : readRelationshipPage(this.options.bundle, request.docId, MAX_RELATIONSHIP_PAGE_ROWS, after, {
          onSkip: row => skipped.push(row),
        }));
    if (page.status === "not_found") {
      return { reply: errorMessage(request.bridge, request.id, "NOT_FOUND", "the document is not available") };
    }
    if (page.status !== "ready") {
      return { reply: errorMessage(request.bridge, request.id, "RUNTIME", "document relationships are temporarily unavailable") };
    }
    const last = page.rows.at(-1);
    return { reply: resultMessage(request.bridge, request.id, request.kind, {
      documentId: request.docId,
      rows: page.rows.map(row => ({ ...row, label: row.label.slice(0, 256), title: row.title?.slice(0, 256) ?? null })),
      ...(page.more && last ? { cursor: {
        docId: request.docId,
        direction: last.direction,
        documentId: last.documentId,
        labelKey: last.labelKey,
      } } : {}),
      ...skippedReply(skipped),
    }) };
  }

  private hostDescriptor(): BridgeHostDescriptor {
    const declared = new Set<string>(this.options.host.capabilities);
    for (const name of Object.keys(this.options.hostHandlers ?? {})) declared.add(name);
    if (!declared.has(BRIDGE_HOST_CAPABILITIES.edges)) declared.delete(BRIDGE_HOST_CAPABILITIES.edgesPage);
    return {
      kind: this.options.host.kind,
      capabilities: [...declared].sort(),
      limits: { ...this.options.host.limits },
      ...(this.options.host.frame ? { frame: { ...this.options.host.frame } } : {}),
      ...(this.options.host.theme ? { theme: { ...this.options.host.theme } } : {}),
    };
  }

  private async execute(launch: BridgeLaunch, request: Request): Promise<BridgeOutcome> {
    switch (request.kind) {
      case "open-page": {
        if (this.options.consumeOpenPage === true) {
          this.revoke(launch.launchId);
          return { reply: null, openPageId: request.pageId! };
        }
        try {
          const target = await readDocVersioned(this.options.bundle, request.pageId!);
          if (!isAnyRegistryId(target.doc.id) || !parseRegistration(target.doc.id, target.doc.frontmatter)) {
            throw new Error("invalid View target");
          }
          return { reply: null, openPageId: request.pageId! };
        } catch {
          return { reply: errorMessage(request.bridge, request.id, "NOT_FOUND", `View '${request.pageId}' is not available`) };
        }
      }
      case "hello": {
        const config = await this.options.config();
        return {
          reply: resultMessage(request.bridge, request.id, request.kind, {
            bundle: { root: config.root, name: config.name },
            mode: config.mode,
            protocol: BRIDGE_PROTOCOL,
            grant: launch.capability === "bundle-propose" ? "propose" : "read",
            ...(config.mode === "dir" && this.options.host.kind === "oss" && launch.capability === "bundle-propose"
              ? { actionProtocol: "v1", actions: ["document.set-field", "document.set-body", "document.update"] } : {}),
            host: this.hostDescriptor(),
          }),
        };
      }
      case "host": {
        const handlers = this.options.hostHandlers ?? {};
        if (!Object.hasOwn(handlers, request.capability)) {
          return { reply: errorMessage(request.bridge, request.id, "FORBIDDEN", "this host does not offer the requested capability") };
        }
        const outcome = await handlers[request.capability]!({ capability: request.capability, input: request.input, launch });
        if (!outcome.ok) return { reply: errorMessage(request.bridge, request.id, outcome.code, outcome.message) };
        return { reply: resultMessage(request.bridge, request.id, request.kind, { capability: request.capability, output: outcome.output }) };
      }
      case "subscribe":
        if (this.options.enablePolling) {
          const { bytes } = await this.subscriptionSnapshot();
          this.subscriptions.set(launch.launchId, { baseline: bytes });
        }
        return { reply: resultMessage(request.bridge, request.id, request.kind, { ok: true }), subscribed: true };
      case "graph":
        return this.graph(launch, request);
      case "relationships":
        return this.relationships(request);
      default:
        return { reply: resultMessage(request.bridge, request.id, request.kind, await answerDataRequest(request, this.context)) };
    }
  }
}

export function changeMessage(
  changes: { id: string; version: string }[],
  removed: string[],
): Record<string, unknown> {
  const boundedChanges = changes.slice(0, MAX_LISTED_ROWS);
  const boundedRemoved = removed.slice(0, MAX_LISTED_ROWS);
  return {
    bridge: BRIDGE_PROTOCOL,
    type: "change",
    event: { changes: boundedChanges, removed: boundedRemoved },
  };
}
