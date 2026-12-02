import { randomUUID } from "node:crypto";

import {
  compareCodeUnits,
  assertSafeConceptId,
  isContentVersion,
  MAX_RELATIONSHIP_PAGE_ROWS,
  readRelationshipPage,
  type RelationshipPosition,
  loadKinds,
  projectLogicalKindFields,
  queryEdges,
  queryHeads,
  readBundleOkfVersion,
  readDocVersioned,
  type Bundle,
  type Frontmatter,
  type OkfDocument,
} from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import { isAnyRegistryId, parseRegistration, type BridgeCapability } from "@superbee/core/page";
import { documentsQuery, documentsRead, runOperation, QUERY_MAX_DOCUMENTS } from "@superbee/operations";

import type { BridgeHostKind } from "./bridge-host-kind.js";

export const BRIDGE_PROTOCOL = "v0";
export const ACTION_BRIDGE_PROTOCOL = "v1";

const MAX_REQUEST_ID_BYTES = 128;
/** A document id and a query prefix: the operations' bound on a canonical id, in UTF-8 bytes. */
const MAX_DOC_ID_BYTES = 512;
const MAX_SELECTOR_BYTES = 1024;
const MAX_SELECTOR_VALUES = 32;
/** A query's row cap. The bridge reads it from `documents.query.v1` a page at a time. */
const MAX_QUERY_ROWS = 500;
/** The most skipped documents a whole-bundle reply names, and the most rows a change event lists. */
const MAX_LISTED_ROWS = 500;
const MAX_EDGE_ROWS = 1_000;
const MAX_DOCUMENT_BODY_BYTES = 1024 * 1024;
/** Every bridge reply, `graph` included, is refused with `TOO_LARGE` above this serialized size. */
export const MAX_REPLY_BYTES = 2 * 1024 * 1024;
/** A `graph` reply carries at most this many documents; a larger bundle answers `TOO_LARGE`. */
export const GRAPH_MAX_DOCUMENTS = 1_000;
/** A `graph` reply carries at most this many relationships; a larger bundle answers `TOO_LARGE`. */
export const GRAPH_MAX_RELATIONSHIPS = 10_000;
const MAX_CHANGE_ROWS = 100;
const MAX_CHANGE_BYTES = 256 * 1024;
const MAX_SUBSCRIPTION_HEADS = 10_000;
const MAX_HOST_CAPABILITY_BYTES = 128;
const MAX_HOST_REQUEST_BYTES = 64 * 1024;
const HOST_CAPABILITY_NAME = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;

/** Every bridge error code. docs/VIEW-PROTOCOL.md owns what each one means to a View author. */
export const BRIDGE_ERROR_CODES = ["USAGE", "FORBIDDEN", "REVOKED", "TOO_LARGE", "RUNTIME", "NOT_FOUND"] as const;
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];

export type { BridgeHostKind } from "./bridge-host-kind.js";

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
export const BRIDGE_SERVICE_LIMITS: BridgeHostLimits = Object.freeze({
  query: MAX_QUERY_ROWS,
  edges: MAX_EDGE_ROWS,
  graphDocuments: GRAPH_MAX_DOCUMENTS,
  graphRelationships: GRAPH_MAX_RELATIONSHIPS,
  replyBytes: MAX_REPLY_BYTES,
});

/**
 * Capability names a host may list in `hello.host.capabilities`. The registry of their meanings,
 * inputs and outputs is docs/VIEW-PROTOCOL.md; a host never invents a name outside it.
 */
export const BRIDGE_HOST_CAPABILITIES = Object.freeze({
  queryKindProjection: "query.kind-projection",
  queryFieldOr: "query.field-or",
  queryOpen: "query.open",
  queryCount: "query.count",
  queryNewest: "query.newest",
  edges: "edges",
  renderDocument: "render-document",
  openPage: "open-page",
  subscribeDeltas: "subscribe-deltas",
  graph: "graph",
  relationships: "relationships",
  graphModel: "graph.model",
  recordOpen: "record.open",
  frameResize: "frame.resize",
} as const);
export type BridgeHostCapability = (typeof BRIDGE_HOST_CAPABILITIES)[keyof typeof BRIDGE_HOST_CAPABILITIES];

/** The query and read capabilities this service implements on every host that runs it. */
export const BRIDGE_SERVICE_CAPABILITIES: readonly BridgeHostCapability[] = Object.freeze([
  BRIDGE_HOST_CAPABILITIES.queryKindProjection,
  BRIDGE_HOST_CAPABILITIES.queryFieldOr,
  BRIDGE_HOST_CAPABILITIES.queryOpen,
  BRIDGE_HOST_CAPABILITIES.queryCount,
  BRIDGE_HOST_CAPABILITIES.queryNewest,
  BRIDGE_HOST_CAPABILITIES.edges,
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
  baseline: Map<string, string>;
  pending?: {
    generation: string;
    next: Map<string, string>;
    message: Record<string, unknown>;
  };
}

interface BaseRequest {
  bridge: typeof BRIDGE_PROTOCOL;
  id: string;
  type: "hello" | "query" | "read" | "render-document" | "edges" | "graph" | "relationships" | "subscribe" | "host";
}

interface HelloRequest extends BaseRequest {
  type: "hello";
}

/** Row order of a query reply: canonical ID (UTF-16 code-unit order, the default) or newest meaningful change first. */
export type BridgeQueryOrder = "id" | "newest";
export const BRIDGE_QUERY_ORDERS: readonly BridgeQueryOrder[] = Object.freeze(["id", "newest"]);

export interface BridgeQueryParams {
  type?: string;
  prefix?: string;
  field?: string;
  open?: boolean;
  limit?: number;
  order?: BridgeQueryOrder;
}

interface QueryRequest extends BaseRequest {
  type: "query";
  params: BridgeQueryParams;
}

interface ReadRequest extends BaseRequest {
  type: "read";
  docId: string;
}

interface RenderDocumentRequest extends BaseRequest {
  type: "render-document";
  docId: string;
}

export interface EdgeParams {
  from?: string | string[];
  to?: string | string[];
  text?: string;
}

interface EdgesRequest extends BaseRequest {
  type: "edges";
  params: EdgeParams;
}

interface GraphRequest extends BaseRequest {
  type: "graph";
  includeBodies: boolean;
}

interface RelationshipsRequest extends BaseRequest {
  type: "relationships";
  docId: string;
  after?: RelationshipPosition;
}

interface SubscribeRequest extends BaseRequest {
  type: "subscribe";
}

interface HostRequest extends BaseRequest {
  type: "host";
  capability: string;
  input?: Record<string, unknown>;
}

interface OpenPageRequest {
  bridge: typeof BRIDGE_PROTOCOL;
  type: "open-page";
  id?: string;
  pageId: string;
}

interface ReadVersionedRequest {
  bridge: typeof ACTION_BRIDGE_PROTOCOL;
  type: "read-versioned";
  id: string;
  docId: string;
}

type ParsedBridgeRequest =
  | HelloRequest
  | QueryRequest
  | ReadRequest
  | RenderDocumentRequest
  | EdgesRequest
  | GraphRequest
  | RelationshipsRequest
  | SubscribeRequest
  | HostRequest
  | OpenPageRequest
  | ReadVersionedRequest;

const V0_REQUEST_TYPES = new Set(["hello", "query", "read", "render-document", "edges", "graph", "relationships", "subscribe", "host", "open-page"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function boundedString(value: unknown, maxBytes: number): string | null {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maxBytes) {
    return null;
  }
  return value;
}

function requestId(value: unknown): string | null {
  return boundedString(value, MAX_REQUEST_ID_BYTES);
}

function invalidV0RequestId(value: unknown): string | undefined {
  if (!isPlainRecord(value) || value.bridge !== BRIDGE_PROTOCOL || typeof value.type !== "string") {
    return undefined;
  }
  return requestId(value.id) ?? undefined;
}

function normalizeQueryParams(raw: unknown): BridgeQueryParams | null {
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(["type", "prefix", "field", "open", "limit", "order"]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  const out: BridgeQueryParams = {};
  if (raw.type !== undefined) {
    const value = boundedString(raw.type, 256)?.trim();
    if (!value) return null;
    out.type = value;
  }
  if (raw.prefix !== undefined) {
    const value = boundedString(raw.prefix, MAX_DOC_ID_BYTES)?.trim();
    if (!value) return null;
    out.prefix = value;
  }
  if (raw.field !== undefined) {
    const value = boundedString(raw.field, 1024)?.trim();
    if (!value) return null;
    out.field = value;
  }
  if (raw.open !== undefined) {
    if (raw.open !== true && raw.open !== false) return null;
    if (raw.open) out.open = true;
  }
  if (raw.limit !== undefined) {
    if (!Number.isSafeInteger(raw.limit) || (raw.limit as number) < 0 || (raw.limit as number) > MAX_QUERY_ROWS) {
      return null;
    }
    out.limit = raw.limit as number;
  }
  if (raw.order !== undefined) {
    if (!BRIDGE_QUERY_ORDERS.includes(raw.order as BridgeQueryOrder)) return null;
    out.order = raw.order as BridgeQueryOrder;
  }
  return out;
}

/**
 * One `edges` selector: a canonical concept id, matched exactly, or a canonical id followed by `/`,
 * matched as a prefix. Anything else is malformed and refused with `USAGE` before Core sees it;
 * Core's `queryEdges` applies the same rule and would throw.
 */
function edgeSelector(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > MAX_SELECTOR_BYTES) return null;
  try {
    assertSafeConceptId(value.endsWith("/") ? value.slice(0, -1) : value);
    return value;
  } catch {
    return null;
  }
}

function selector(value: unknown): string | string[] | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value === "string") return edgeSelector(value);
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SELECTOR_VALUES) return null;
  const selectors: string[] = [];
  for (const entry of value) {
    const valid = edgeSelector(entry);
    if (valid === null) return null;
    selectors.push(valid);
  }
  return selectors;
}

function normalizeEdgeParams(raw: unknown): EdgeParams | null {
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(["from", "to", "text"]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  const from = selector(raw.from);
  const to = selector(raw.to);
  if (from === null || to === null) return null;
  const out: EdgeParams = {};
  if (from !== undefined) out.from = from;
  if (to !== undefined) out.to = to;
  if (raw.text !== undefined) {
    const text = boundedString(raw.text, MAX_SELECTOR_BYTES);
    if (!text?.trim()) return null;
    out.text = text;
  }
  return out;
}

function relationshipDocumentId(value: unknown): string | null {
  const id = boundedString(value, MAX_DOC_ID_BYTES);
  if (id === null) return null;
  try {
    assertSafeConceptId(id);
    return id;
  } catch {
    return null;
  }
}

function parseRelationshipsRequest(value: Record<string, unknown>, id: string): RelationshipsRequest | null {
  const keys = ["bridge", "type", "id", "docId", ...(value.cursor === undefined ? [] : ["cursor"])];
  const docId = relationshipDocumentId(value.docId);
  if (docId === null || !exactKeys(value, keys)) return null;
  const request = { bridge: BRIDGE_PROTOCOL, type: "relationships", id, docId } as const;
  if (value.cursor === undefined) return request;
  const cursor = value.cursor;
  if (!isPlainRecord(cursor) || !exactKeys(cursor, ["docId", "direction", "documentId", "labelKey"]) ||
      cursor.docId !== docId || !isContentVersion(cursor.labelKey) ||
      (cursor.direction !== "incoming" && cursor.direction !== "outgoing")) return null;
  const neighbor = relationshipDocumentId(cursor.documentId);
  if (neighbor === null) return null;
  return { ...request, after: { direction: cursor.direction, documentId: neighbor, labelKey: cursor.labelKey } };
}

export function parseBridgeRequest(value: unknown): ParsedBridgeRequest | null {
  if (!isPlainRecord(value) || typeof value.bridge !== "string" || typeof value.type !== "string") {
    return null;
  }
  if (value.bridge === ACTION_BRIDGE_PROTOCOL && value.type === "read-versioned") {
    if (!exactKeys(value, ["bridge", "type", "id", "docId"])) return null;
    const id = requestId(value.id);
    const docId = boundedString(value.docId, MAX_DOC_ID_BYTES);
    return id && docId
      ? { bridge: ACTION_BRIDGE_PROTOCOL, type: "read-versioned", id, docId }
      : null;
  }
  if (value.bridge !== BRIDGE_PROTOCOL) return null;
  if (value.type === "open-page") {
    const expected = value.id === undefined
      ? ["bridge", "type", "pageId"]
      : ["bridge", "type", "id", "pageId"];
    if (!exactKeys(value, expected)) return null;
    if (value.id !== undefined && requestId(value.id) === null) return null;
    if (!isAnyRegistryId(value.pageId)) return null;
    return {
      bridge: BRIDGE_PROTOCOL,
      type: "open-page",
      ...(typeof value.id === "string" ? { id: value.id } : {}),
      pageId: value.pageId,
    };
  }
  const id = requestId(value.id);
  if (!id) return null;
  if (value.type === "hello" || value.type === "subscribe") {
    if (!exactKeys(value, ["bridge", "type", "id"])) return null;
    return { bridge: BRIDGE_PROTOCOL, type: value.type, id };
  }
  if (value.type === "read" || value.type === "render-document") {
    if (!exactKeys(value, ["bridge", "type", "id", "docId"])) return null;
    const docId = boundedString(value.docId, MAX_DOC_ID_BYTES);
    return docId ? { bridge: BRIDGE_PROTOCOL, type: value.type, id, docId } : null;
  }
  if (value.type === "query") {
    if (!exactKeys(value, ["bridge", "type", "id", "params"])) return null;
    const params = normalizeQueryParams(value.params);
    return params ? { bridge: BRIDGE_PROTOCOL, type: "query", id, params } : null;
  }
  if (value.type === "edges") {
    if (!exactKeys(value, ["bridge", "type", "id", "params"])) return null;
    const params = normalizeEdgeParams(value.params);
    return params ? { bridge: BRIDGE_PROTOCOL, type: "edges", id, params } : null;
  }
  if (value.type === "relationships") return parseRelationshipsRequest(value, id);
  if (value.type === "graph") {
    const expected = value.includeBodies === undefined
      ? ["bridge", "type", "id"]
      : ["bridge", "type", "id", "includeBodies"];
    if (!exactKeys(value, expected)) return null;
    if (value.includeBodies !== undefined && typeof value.includeBodies !== "boolean") return null;
    return { bridge: BRIDGE_PROTOCOL, type: "graph", id, includeBodies: value.includeBodies === true };
  }
  if (value.type === "host") {
    const expected = value.input === undefined
      ? ["bridge", "type", "id", "capability"]
      : ["bridge", "type", "id", "capability", "input"];
    if (!exactKeys(value, expected)) return null;
    const capability = boundedString(value.capability, MAX_HOST_CAPABILITY_BYTES);
    if (!capability || !HOST_CAPABILITY_NAME.test(capability)) return null;
    if (value.input !== undefined && !isPlainRecord(value.input)) return null;
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    } catch {
      return null;
    }
    if (bytes > MAX_HOST_REQUEST_BYTES) return null;
    return {
      bridge: BRIDGE_PROTOCOL,
      type: "host",
      id,
      capability,
      ...(value.input === undefined ? {} : { input: value.input as Record<string, unknown> }),
    };
  }
  return null;
}

/**
 * A well-formed envelope whose type this service does not offer: a write, or a type outside the
 * contract. Refused with FORBIDDEN so a View can tell "not offered here" from a malformed request.
 */
function unsupportedRequest(value: unknown): { bridge: string; id: string | undefined } | null {
  if (!isPlainRecord(value) || typeof value.type !== "string") return null;
  if (value.bridge === BRIDGE_PROTOCOL) {
    return V0_REQUEST_TYPES.has(value.type) ? null : { bridge: BRIDGE_PROTOCOL, id: requestId(value.id) ?? undefined };
  }
  if (value.bridge === ACTION_BRIDGE_PROTOCOL) {
    if (value.type === "read-versioned") return null;
    const id = value.type === "action.propose" ? value.requestId : value.id;
    return { bridge: ACTION_BRIDGE_PROTOCOL, id: requestId(id) ?? undefined };
  }
  return null;
}

function ok(id: string | undefined, bridge: string, type: string, result: unknown): Record<string, unknown> {
  return { bridge, id, type: `${type}:result`, result };
}

function fail(id: string | undefined, bridge: string, code: string, message: string): Record<string, unknown> {
  return { bridge, id, type: "error", error: { code, message } };
}

function replyWithinLimit(reply: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(reply), "utf8") <= MAX_REPLY_BYTES;
}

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

/**
 * A `field` filter in the protocol's grammar: split at the first `=`; no `=` or an empty key is no
 * filter (`undefined`); the values are the text after it split on `,`, trimmed, empties dropped,
 * and an empty list matches nothing (`null`).
 */
function fieldSelection(field: string): { key: string; values: string[] } | null | undefined {
  const at = field.indexOf("=");
  const key = at < 0 ? "" : field.slice(0, at).trim();
  if (key === "") return undefined;
  const values = field.slice(at + 1).split(",").map((value) => value.trim()).filter((value) => value !== "");
  return values.length === 0 ? null : { key, values };
}

/** An operation's refusal, as the bridge error a View receives. */
class BridgeRefusal extends Error {
  constructor(readonly code: BridgeErrorCode, message: string) {
    super(message);
  }
}

/** The bridge code for an operation's refusal. `validation_failed` on a read is stored content that
 * does not parse, a storage failure (`RUNTIME`), not a malformed request. */
function refusalCode(code: string): BridgeErrorCode {
  switch (code) {
    case "document_not_found":
      return "NOT_FOUND";
    case "invalid_input":
      return "USAGE";
    case "result_too_large":
      return "TOO_LARGE";
    default:
      return "RUNTIME";
  }
}

/** The refusal's message, with each input issue the operation named. */
function refusalMessage(error: { message: string; inputIssues?: readonly { path: string; message: string }[] }): string {
  const issues = error.inputIssues ?? [];
  if (issues.length === 0) return error.message;
  return `${error.message} (${issues.map(({ path, message }) => (path ? `${path}: ${message}` : message)).join("; ")})`;
}

/** Runs one read operation over the bundle's store; a refusal throws as the View's bridge error. */
async function runRead<Data>(
  operation: typeof documentsQuery | typeof documentsRead,
  bundle: Bundle,
  input: Record<string, unknown>,
): Promise<Data> {
  const answer = await runOperation(operation as typeof documentsQuery, input, { store: backendFor(bundle) }, {
    requestId: randomUUID(),
    now: new Date(),
    deadline: new Date(8.64e15),
    signal: new AbortController().signal,
  });
  if (answer.ok) return answer.data as Data;
  const code = refusalCode(answer.error.code);
  throw new BridgeRefusal(code, code === "RUNTIME" ? "the View request failed" : refusalMessage(answer.error));
}

interface QueryData {
  documents: { id: string; frontmatter: Frontmatter; version: string }[];
  skipped?: SkippedDocument[];
  count?: number;
}

export interface BridgeServiceOptions {
  bundle: Bundle;
  launches: BridgeLaunchAuthority;
  config: () => Promise<BridgeConfig>;
  renderDocument: BridgeDocumentRenderer;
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

  constructor(private readonly options: BridgeServiceOptions) {}

  async handle(launchId: string, rawRequest: unknown): Promise<BridgeOutcome> {
    const request = parseBridgeRequest(rawRequest);
    if (!request) {
      const unsupported = unsupportedRequest(rawRequest);
      if (unsupported) {
        return {
          reply: fail(
            unsupported.id,
            unsupported.bridge,
            "FORBIDDEN",
            "this host does not offer the requested bridge operation",
          ),
        };
      }
      return {
        reply: fail(
          invalidV0RequestId(rawRequest),
          BRIDGE_PROTOCOL,
          "USAGE",
          "invalid or unsupported bridge request",
        ),
      };
    }
    const dataBearing = request.type !== "open-page";
    const before = await this.options.launches.resolve(launchId, dataBearing);
    if (!before) {
      return { reply: fail(request.id, request.bridge, "FORBIDDEN", "the View launch is unknown, changed, expired, or not locally authorized") };
    }
    if (
      dataBearing &&
      before.capability !== "bundle-read" &&
      before.capability !== "bundle-propose"
    ) {
      return { reply: fail(request.id, request.bridge, "FORBIDDEN", "this View has no bundle-data access") };
    }

    let outcome: BridgeOutcome;
    try {
      outcome = await this.execute(before, request);
    } catch (error) {
      outcome = error instanceof BridgeRefusal
        ? { reply: fail(request.id, request.bridge, error.code, error.message) }
        : { reply: fail(request.id, request.bridge, "RUNTIME", "the View request failed") };
    }

    if (
      request.type === "open-page" &&
      this.options.consumeOpenPage === true &&
      outcome.openPageId !== undefined
    ) {
      return outcome;
    }

    const after = await this.options.launches.resolve(launchId, dataBearing);
    if (!after) {
      this.revoke(launchId);
      return { reply: fail(request.id, request.bridge, "REVOKED", "the View changed while the request was running") };
    }
    if (outcome.reply && !replyWithinLimit(outcome.reply)) {
      return { reply: fail(request.id, request.bridge, "TOO_LARGE", "the bridge reply exceeded the 2 MiB safety limit") };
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
      subscription.baseline = subscription.pending.next;
      subscription.pending = undefined;
    }
    if (subscription.pending) {
      return {
        status: "change",
        generation: subscription.pending.generation,
        message: subscription.pending.message,
      };
    }

    let next: Map<string, string>;
    try {
      next = await this.subscriptionSnapshot();
    } catch {
      return this.reload(launchId, "the View subscription could not be refreshed");
    }
    const after = await this.options.launches.resolve(launchId, true);
    if (!after) return this.reload(launchId, "the View changed while its subscription was polled");

    const changes: { id: string; version: string }[] = [];
    const removed: string[] = [];
    for (const [id, version] of next) {
      if (subscription.baseline.get(id) !== version) changes.push({ id, version });
    }
    for (const id of subscription.baseline.keys()) {
      if (!next.has(id)) removed.push(id);
    }
    changes.sort((a, b) => compareCodeUnits(a.id, b.id));
    removed.sort();
    if (changes.length === 0 && removed.length === 0) return { status: "unchanged" };
    if (changes.length > MAX_CHANGE_ROWS || removed.length > MAX_CHANGE_ROWS) {
      return this.reload(launchId, "the View change set exceeded the polling safety limit");
    }
    const message = changeMessage(changes, removed);
    if (Buffer.byteLength(JSON.stringify(message), "utf8") > MAX_CHANGE_BYTES) {
      return this.reload(launchId, "the View change set exceeded the polling byte limit");
    }
    const generation = String(++this.nextPollGeneration);
    subscription.pending = { generation, next, message };
    return { status: "change", generation, message };
  }

  revoke(launchId: string): void {
    this.subscriptions.delete(launchId);
    this.options.launches.revoke(launchId);
  }

  private reload(launchId: string, message: string): BridgePollOutcome {
    this.revoke(launchId);
    return { status: "reload-required", message };
  }

  private async subscriptionSnapshot(): Promise<Map<string, string>> {
    // A malformed document has no version to watch; it reads as absent until it parses again.
    const rows = await queryHeads(this.options.bundle, {}, { onSkip: () => {} });
    if (rows.length > MAX_SUBSCRIPTION_HEADS) {
      throw new Error("the bundle is too large for the experimental View polling snapshot");
    }
    return new Map(
      [...rows]
        .sort((a, b) => compareCodeUnits(a.id, b.id))
        .map((row) => [row.id, row.version]),
    );
  }

  /**
   * Whole-bundle projection for graph-shaped Views. The documents come from one head scan and
   * the relationships from `queryEdges`, which uses the local index when available; the reads are
   * accepted because the reply is bounded by the exported graph limits and the host never
   * caches bundle state on a View's behalf. No `model` or `definitions` are answered here: the
   * owner of that shape is undecided, and a host that has one declares the `graph.model`
   * capability before adding them.
   */
  private async graph(launch: BridgeLaunch, request: GraphRequest): Promise<BridgeOutcome> {
    const skipped: SkippedDocument[] = [];
    const onSkip = (skip: SkippedDocument): void => {
      if (!skipped.some((row) => row.id === skip.id)) skipped.push({ id: skip.id, reason: skip.reason });
    };
    const heads = await queryHeads(this.options.bundle, {}, { onSkip });
    if (heads.length > GRAPH_MAX_DOCUMENTS) {
      return {
        reply: fail(request.id, request.bridge, "TOO_LARGE", `the graph exceeded ${GRAPH_MAX_DOCUMENTS} documents`),
      };
    }
    const [registry, declaredOkfVersion, edges] = await Promise.all([
      loadKinds(this.options.bundle),
      readBundleOkfVersion(this.options.bundle),
      queryEdges(this.options.bundle, {}, { onSkip }),
    ]);
    if (edges.length > GRAPH_MAX_RELATIONSHIPS) {
      return {
        reply: fail(request.id, request.bridge, "TOO_LARGE", `the graph exceeded ${GRAPH_MAX_RELATIONSHIPS} relationships`),
      };
    }
    const okfVersion = declaredOkfVersion ?? "0.1";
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
      if (source.body !== undefined && Buffer.byteLength(source.body, "utf8") > MAX_DOCUMENT_BODY_BYTES) {
        return { reply: fail(request.id, request.bridge, "TOO_LARGE", "a document body exceeded the 1 MiB View limit") };
      }
      const kind = registry.kinds.get(String(source.frontmatter.type ?? ""));
      const frontmatter = kind
        ? projectLogicalKindFields(okfVersion, kind, source.frontmatter)
        : source.frontmatter;
      documents.push({
        id: head.id,
        version: source.version,
        frontmatter,
        ...(source.body === undefined ? {} : { body: source.body }),
      });
    }
    const relationships = edges.map(({ from, to, text }) => ({ from, to, text }));
    return {
      reply: ok(request.id, request.bridge, request.type, {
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
      return { reply: fail(request.id, request.bridge, "FORBIDDEN", "this host does not offer relationships") };
    }
    const skipped: SkippedDocument[] = [];
    const page = await readRelationshipPage(this.options.bundle, request.docId, MAX_RELATIONSHIP_PAGE_ROWS, request.after, {
      onSkip: (row) => skipped.push(row),
    });
    if (page.status === "not_found") {
      return { reply: fail(request.id, request.bridge, "NOT_FOUND", "the document is not available") };
    }
    if (page.status !== "ready") {
      return { reply: fail(request.id, request.bridge, "RUNTIME", "document relationships are temporarily unavailable") };
    }
    const last = page.rows.at(-1);
    return { reply: ok(request.id, request.bridge, request.type, {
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

  /**
   * Up to `limit` rows of `documents.query.v1`. In id order the walk pages the operation with
   * `after`, at most its maximum a page, from the start until a page comes back short or `limit`
   * rows are in. The pages are separate reads: a document written during the walk is answered at
   * whichever version its page read, or missed if it sorts before the page already read, never
   * twice. Newest-first is one page, because the operation pages only in id order. `filled` says
   * the walk stopped at what it asked for, so more may match.
   */
  private async queryPages(input: Record<string, unknown>, limit: number): Promise<{
    rows: QueryData["documents"];
    skipped: Map<string, string>;
    filled: boolean;
  }> {
    const rows = new Map<string, QueryData["documents"][number]>();
    const skipped = new Map<string, string>();
    const newest = input.order === "newest";
    let after = "";
    for (;;) {
      const want = Math.min(QUERY_MAX_DOCUMENTS, limit - rows.size);
      const page = await runRead<QueryData>(documentsQuery, this.options.bundle, {
        ...input,
        limit: want,
        ...(newest ? {} : { after }),
      });
      for (const { id, reason } of page.skipped ?? []) if (!skipped.has(id)) skipped.set(id, reason);
      for (const row of page.documents) if (!rows.has(row.id)) rows.set(row.id, row);
      const last = page.documents.at(-1);
      const full = page.documents.length === want;
      if (!full || newest || last === undefined || rows.size >= limit) return { rows: [...rows.values()], skipped, filled: full };
      after = last.id;
    }
  }

  private hostDescriptor(): BridgeHostDescriptor {
    const declared = new Set<string>(this.options.host.capabilities);
    for (const name of Object.keys(this.options.hostHandlers ?? {})) declared.add(name);
    return {
      kind: this.options.host.kind,
      capabilities: [...declared].sort(),
      limits: { ...this.options.host.limits },
      ...(this.options.host.frame ? { frame: { ...this.options.host.frame } } : {}),
      ...(this.options.host.theme ? { theme: { ...this.options.host.theme } } : {}),
    };
  }

  private async execute(launch: BridgeLaunch, request: ParsedBridgeRequest): Promise<BridgeOutcome> {
    if (request.type === "open-page") {
      if (this.options.consumeOpenPage === true) {
        this.revoke(launch.launchId);
        return { reply: null, openPageId: request.pageId };
      }
      try {
        const target = await readDocVersioned(this.options.bundle, request.pageId);
        if (!isAnyRegistryId(target.doc.id) || !parseRegistration(target.doc.id, target.doc.frontmatter)) {
          throw new Error("invalid View target");
        }
        return { reply: null, openPageId: request.pageId };
      } catch {
        return { reply: fail(request.id, request.bridge, "NOT_FOUND", `View '${request.pageId}' is not available`) };
      }
    }
    if (request.type === "hello") {
      const config = await this.options.config();
      return {
        reply: ok(request.id, request.bridge, request.type, {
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
    if (request.type === "host") {
      const handlers = this.options.hostHandlers ?? {};
      if (!Object.hasOwn(handlers, request.capability)) {
        return { reply: fail(request.id, request.bridge, "FORBIDDEN", "this host does not offer the requested capability") };
      }
      const outcome = await handlers[request.capability]!({
        capability: request.capability,
        input: request.input,
        launch,
      });
      if (!outcome.ok) return { reply: fail(request.id, request.bridge, outcome.code, outcome.message) };
      return { reply: ok(request.id, request.bridge, request.type, { capability: request.capability, output: outcome.output }) };
    }
    if (request.type === "query") {
      if (request.params.order !== undefined
        && !this.options.host.capabilities.includes(BRIDGE_HOST_CAPABILITIES.queryNewest)) {
        // A host that does not declare query.newest answers `order` exactly like any unknown key.
        return { reply: fail(request.id, request.bridge, "USAGE", "invalid or unsupported bridge request") };
      }
      // Refuse, never degrade: a query feature the host does not declare is refused like `order`.
      const field = request.params.field === undefined ? undefined : fieldSelection(request.params.field);
      if (field && field.values.length > 1
        && !this.options.host.capabilities.includes(BRIDGE_HOST_CAPABILITIES.queryFieldOr)) {
        return { reply: fail(request.id, request.bridge, "USAGE", "this host does not offer multi-value field filters") };
      }
      if (request.params.open === true
        && !this.options.host.capabilities.includes(BRIDGE_HOST_CAPABILITIES.queryOpen)) {
        return { reply: fail(request.id, request.bridge, "USAGE", "this host does not offer open filtering") };
      }
      // A field with no values matches nothing; no operation runs.
      if (field === null) return { reply: ok(request.id, request.bridge, request.type, { rows: [], count: 0 }) };
      const limit = request.params.limit ? request.params.limit : MAX_QUERY_ROWS;
      // `documents.query.v1` decides every row: the filters, the field OR (the logical
      // `progress_status` included), `open`, the order and each page.
      const input: Record<string, unknown> = {
        ...(request.params.type ? { type: request.params.type } : {}),
        ...(request.params.prefix ? { prefix: request.params.prefix } : {}),
        ...(field ? { fieldsAnyOf: { [field.key]: field.values } } : {}),
        ...(request.params.open ? { open: true } : {}),
        ...(request.params.order === "newest" ? { order: "newest" } : {}),
      };
      const { rows: documents, skipped, filled } = await this.queryPages(input, limit);
      // A walk short of what it asked for holds every match; a full one asks how many match.
      let count = documents.length;
      if (filled) {
        // In id order only the matches past the last row answered are left to count.
        const last = documents.at(-1);
        const rest = input.order === "newest" || last === undefined ? {} : { after: last.id };
        const total = await runRead<QueryData>(documentsQuery, this.options.bundle, { ...input, ...rest, count: true });
        for (const { id, reason } of total.skipped ?? []) if (!skipped.has(id)) skipped.set(id, reason);
        // The reads are not one snapshot; a count never reads below the rows it came with.
        count = "after" in rest ? documents.length + (total.count ?? 0) : Math.max(total.count ?? 0, documents.length);
      }
      // Every View query is a product-facing projection, including untyped feeds such as Pulse.
      // Resolve logical Kind fields here once so durable web and MCP Views never need to know the
      // physical coordinate selected by a bundle edition.
      const [registry, okfVersion] = await Promise.all([
        loadKinds(this.options.bundle),
        readBundleOkfVersion(this.options.bundle),
      ]);
      const rows = documents.map(({ id, frontmatter, version }) => {
        const kind = registry.kinds.get(String(frontmatter.type ?? ""));
        return { id, frontmatter: kind ? projectLogicalKindFields(okfVersion, kind, frontmatter) : frontmatter, version };
      });
      // `more` is present only when the cap cut matching rows; `count` says how many matched.
      const more = count > rows.length ? { more: true as const } : {};
      return {
        reply: ok(request.id, request.bridge, request.type, {
          rows,
          count,
          ...more,
          ...skippedReply([...skipped].map(([id, reason]) => ({ id, reason }))),
        }),
      };
    }
    if (request.type === "read" || request.type === "read-versioned" || request.type === "render-document") {
      const result = await runRead<{ document: OkfDocument; version: string }>(
        documentsRead,
        this.options.bundle,
        { documentId: request.docId },
      );
      const doc = { id: result.document.id, frontmatter: result.document.frontmatter, body: result.document.body };
      if (Buffer.byteLength(doc.body, "utf8") > MAX_DOCUMENT_BODY_BYTES) {
        return { reply: fail(request.id, request.bridge, "TOO_LARGE", "the document body exceeded the 1 MiB View limit") };
      }
      if (request.type === "render-document") {
        const rendered = this.options.renderDocument({ id: doc.id, body: doc.body });
        return {
          reply: ok(request.id, request.bridge, request.type, {
            document: { id: doc.id, version: result.version },
            html: rendered.html,
            bounded: rendered.bounded,
          }),
        };
      }
      const [registry, okfVersion] = await Promise.all([
        loadKinds(this.options.bundle),
        readBundleOkfVersion(this.options.bundle),
      ]);
      const kind = registry.kinds.get(String(doc.frontmatter.type ?? ""));
      const projectedDoc = kind
        ? { ...doc, frontmatter: projectLogicalKindFields(okfVersion, kind, doc.frontmatter) }
        : doc;
      return {
        reply: ok(
          request.id,
          request.bridge,
          request.type,
          request.type === "read" ? projectedDoc : { doc: projectedDoc, version: result.version },
        ),
      };
    }
    if (request.type === "edges") {
      const skipped: SkippedDocument[] = [];
      const edges = await queryEdges(this.options.bundle, request.params, {
        onSkip: (skip) => skipped.push({ id: skip.id, reason: skip.reason }),
      });
      if (edges.length > MAX_EDGE_ROWS) {
        return { reply: fail(request.id, request.bridge, "TOO_LARGE", `the edge query exceeded ${MAX_EDGE_ROWS} rows`) };
      }
      const projected = edges.map(({ from, to, text }) => ({ from, to, text }));
      return {
        reply: ok(request.id, request.bridge, request.type, {
          edges: projected,
          count: projected.length,
          ...skippedReply(skipped),
        }),
      };
    }
    if (request.type === "graph") {
      return this.graph(launch, request);
    }
    if (request.type === "relationships") return this.relationships(request);
    if (this.options.enablePolling) {
      this.subscriptions.set(launch.launchId, {
        baseline: await this.subscriptionSnapshot(),
      });
    }
    return { reply: ok(request.id, request.bridge, request.type, { ok: true }), subscribed: true };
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
