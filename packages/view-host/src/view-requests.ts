/**
 * A View's requests, answered once for every host: the request grammar of `docs/VIEW-PROTOCOL.md`
 * and the answer to each data request, which reaches bundle data only through `run`, one named
 * operation at a time. The browser host (`./view-bridge-host.ts`) and the local View bridge
 * (`@superbee/view-runtime`'s `BridgeService`) are shells around it: each owns its transport, its
 * admission, `hello`, `subscribe`, `open-page` and `host`, and declares its capabilities.
 *
 * | request | operation |
 * | --- | --- |
 * | `query` | `documents.query.v1`, a page at a time (`./query-pages.ts`) |
 * | `read`, `read-versioned`, `render-document` | `documents.read.v1` |
 * | `edges` | `documents.edges.v1`, one page (`./edges-page.ts`) |
 * | `relationships` | `documents.relationships.v1` |
 * | `graph` | `bundles.graph.v1` |
 * | the Kind projection, where `query.kind-projection` is declared | `bundles.model.v1` |
 *
 * Every request is checked here before any operation runs; a request type, query feature or reply
 * the host does not declare is refused, never answered by ignoring it.
 */
import { ACTION_BRIDGE_PROTOCOL, MAX_ACTION_REQUEST_ID_BYTES } from "./action-bridge.js";
import { assertSafeConceptId } from "@superbee/core/storage";
import { isAnyRegistryId } from "@superbee/core/page";
import { compareCodeUnits } from "@superbee/core/code-unit-order";
import { projectLogicalKindFields } from "@superbee/core/kinds";
import { resolveOkfEdition } from "@superbee/core/okf-authoring";
import type { Frontmatter } from "@superbee/core";
import { ReadAdapterError } from "./read-adapter-error.js";
import { readQueryPages, VIEW_QUERY_MAX_ROWS, type QueryPage } from "./query-pages.js";
import { edgesReply, VIEW_EDGES_MAX_ROWS, type EdgesPage } from "./edges-page.js";

export const BRIDGE_PROTOCOL = "v0";
export { ACTION_BRIDGE_PROTOCOL };
/** Every bridge error code. docs/VIEW-PROTOCOL.md owns what each one means to a View author. */
export const BRIDGE_ERROR_CODES = ["USAGE", "FORBIDDEN", "REVOKED", "TOO_LARGE", "RUNTIME", "NOT_FOUND"] as const;
export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];
/** The row orders a `query` accepts: canonical id (the default) or newest first. */
export const QUERY_ORDERS = ["id", "newest"] as const;
export type QueryOrder = (typeof QUERY_ORDERS)[number];
/** A `graph` reply carries at most this many documents and relationships; more answers `TOO_LARGE`. */
export const GRAPH_MAX_DOCUMENTS = 1000;
export const GRAPH_MAX_RELATIONSHIPS = 10000;
/** Every reply is refused with `TOO_LARGE` above this serialized size. */
export const MAX_REPLY_BYTES = 2 * 1024 * 1024;
export const MAX_DOCUMENT_BODY_BYTES = 1024 * 1024;
/** The ceilings a host declares in `hello.host.limits` for the requests it offers. */
export const BRIDGE_LIMITS = Object.freeze({
  query: VIEW_QUERY_MAX_ROWS,
  edges: VIEW_EDGES_MAX_ROWS,
  graphDocuments: GRAPH_MAX_DOCUMENTS,
  graphRelationships: GRAPH_MAX_RELATIONSHIPS,
  replyBytes: MAX_REPLY_BYTES,
});
/** Capability names a host may list in `hello.host.capabilities`; the registry of their meanings is
 * docs/VIEW-PROTOCOL.md, and a host never invents a name outside it. */
export const BRIDGE_HOST_CAPABILITIES = Object.freeze({
  queryKindProjection: "query.kind-projection",
  queryFieldOr: "query.field-or",
  queryOpen: "query.open",
  queryCount: "query.count",
  queryNewest: "query.newest",
  edges: "edges",
  edgesPage: "edges-page",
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

const MAX_REQUEST_ID_BYTES = 128;
/** A `docId`, a query `prefix` and a canonical id: the operations' bound, in UTF-8 bytes. */
const MAX_DOC_ID_BYTES = 512;
const MAX_QUERY_TEXT_BYTES = 256;
const MAX_FIELD_BYTES = 1024;
const MAX_FIELD_VALUES = 32;
const MAX_SELECTOR_BYTES = 1024;
const MAX_SELECTOR_VALUES = 32;
const MAX_HOST_CAPABILITY_BYTES = 128;
const MAX_HOST_REQUEST_BYTES = 64 * 1024;
const HOST_CAPABILITY_NAME = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const INVALID_REQUEST = "invalid or unsupported bridge request";

const encoder = new TextEncoder();
export const byteLength = (value: string) => encoder.encode(value).length;

/** A request refused with a bridge error code. */
export class BridgeFailure extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type Bridge = typeof BRIDGE_PROTOCOL | typeof ACTION_BRIDGE_PROTOCOL;
export interface QueryParams {
  type?: string;
  prefix?: string;
  field?: string;
  open?: true;
  limit?: number;
  order?: QueryOrder;
}
export interface EdgeParams {
  from?: string | string[];
  to?: string | string[];
  text?: string;
}
interface EdgePageParams extends EdgeParams {
  after?: string;
  titles?: "from" | "to";
}
export type ParsedRequest =
  | { kind: "hello"; bridge: Bridge; id: string }
  | { kind: "subscribe"; bridge: Bridge; id: string }
  | { kind: "query"; bridge: Bridge; id: string; params: QueryParams }
  | { kind: "read" | "render-document" | "read-versioned"; bridge: Bridge; id: string; docId: string }
  /** `cursor` is whatever the host answered for the previous page, sent back unchanged. */
  | { kind: "relationships"; bridge: Bridge; id: string; docId: string; cursor?: Record<string, unknown> }
  | { kind: "edges"; bridge: Bridge; id: string; params: EdgeParams }
  | { kind: "edges-page"; bridge: Bridge; id: string; params: EdgePageParams }
  | { kind: "graph"; bridge: Bridge; id: string; includeBodies: boolean }
  | { kind: "host"; bridge: Bridge; id: string; capability: string; input?: Record<string, unknown> }
  /** Fire-and-forget: `id` is optional, and `pageId` is `null` when the envelope is malformed. */
  | { kind: "open-page"; bridge: Bridge; id: string | undefined; pageId: string | null }
  | { kind: "refused"; bridge: Bridge; id: string | undefined; code: "USAGE" | "FORBIDDEN"; message: string };
export type DataRequest = Extract<
  ParsedRequest,
  { kind: "query" | "read" | "read-versioned" | "render-document" | "edges" | "edges-page" | "graph" | "relationships" }
>;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
export function exactKeys(value: Record<string, unknown>, expected: readonly string[]) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
export function boundedString(value: unknown, maxBytes: number): string | null {
  return typeof value === "string" && value.length > 0 && byteLength(value) <= maxBytes ? value : null;
}
/** One canonical document id, as the operations accept one, or null. */
export function canonicalId(value: unknown): string | null {
  if (typeof value !== "string" || !value || byteLength(value) > MAX_DOC_ID_BYTES) return null;
  try {
    assertSafeConceptId(value);
    return value;
  } catch {
    return null;
  }
}
/** A message a host can parse as a request at all: an object naming `v0` or `v1` and a type. */
export function isBridgeEnvelope(value: unknown): value is Record<string, unknown> & { bridge: Bridge; type: string } {
  return (
    isPlainRecord(value) &&
    (value.bridge === BRIDGE_PROTOCOL || value.bridge === ACTION_BRIDGE_PROTOCOL) &&
    typeof value.type === "string"
  );
}

function normalizeQueryParams(raw: unknown): QueryParams | null {
  if (!isPlainRecord(raw)) return null;
  // `cursor` (the protocol's `query.cursor`, not offered) is an unknown key like any other: USAGE.
  const allowed = new Set(["type", "prefix", "field", "open", "limit", "order"]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  const out: QueryParams = {};
  for (const [key, bytes] of [
    ["type", MAX_QUERY_TEXT_BYTES],
    ["prefix", MAX_DOC_ID_BYTES],
    ["field", MAX_FIELD_BYTES],
  ] as const) {
    if (raw[key] === undefined) continue;
    const value = boundedString(raw[key], bytes)?.trim();
    if (!value) return null;
    out[key] = value;
  }
  if (raw.open !== undefined) {
    if (raw.open !== true && raw.open !== false) return null;
    if (raw.open) out.open = true;
  }
  if (raw.limit !== undefined) {
    if (!Number.isSafeInteger(raw.limit) || (raw.limit as number) < 0) return null;
    out.limit = raw.limit as number;
  }
  if (raw.order !== undefined) {
    if (!(QUERY_ORDERS as readonly unknown[]).includes(raw.order)) return null;
    out.order = raw.order as QueryOrder;
  }
  return out;
}
/** One `edges` selector: a canonical id, matched exactly, or a canonical id and `/`, a prefix. */
function edgeSelector(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim() || byteLength(value) > MAX_SELECTOR_BYTES) return false;
  try {
    assertSafeConceptId(value.endsWith("/") ? value.slice(0, -1) : value);
    return true;
  } catch {
    return false;
  }
}
/** `from`, `to` (one selector, or 1 to 32) and `text`, preserved byte for byte; anything else is
 * malformed. `documents.edges.v1` applies the same rules again. */
function edgeParams(raw: unknown): EdgeParams | null {
  if (!isPlainRecord(raw) || !Object.keys(raw).every((key) => key === "from" || key === "to" || key === "text"))
    return null;
  for (const facet of [raw.from, raw.to]) {
    if (facet === undefined || (typeof facet === "string" && edgeSelector(facet))) continue;
    if (!Array.isArray(facet) || facet.length === 0 || facet.length > MAX_SELECTOR_VALUES) return null;
    if (!facet.every(edgeSelector)) return null;
  }
  if (raw.text !== undefined && !boundedString(raw.text, MAX_SELECTOR_BYTES)?.trim()) return null;
  return raw as EdgeParams;
}

/** The protocol's request grammar, extended by the reserved `host` request. A type the grammar does
 * not name is refused with FORBIDDEN and never dropped, so a View can tell refusal from silence. */
export function parseBridgeRequest(value: Record<string, unknown> & { bridge: Bridge; type: string }): ParsedRequest {
  const { bridge, type } = value;
  const idBytes = bridge === ACTION_BRIDGE_PROTOCOL ? MAX_ACTION_REQUEST_ID_BYTES : MAX_REQUEST_ID_BYTES;
  const id = boundedString(value.id, idBytes) ?? undefined;
  // A refusal echoes whichever correlation key the message carried, so an action proposal
  // (keyed by `requestId`) is refused in a reply its client can match.
  const echo = id ?? boundedString(value.requestId, idBytes) ?? undefined;
  const usage: ParsedRequest = { kind: "refused", bridge, id: echo, code: "USAGE", message: INVALID_REQUEST };
  const keys = (...extra: string[]) => exactKeys(value, ["bridge", "type", "id", ...extra]);
  if (bridge === ACTION_BRIDGE_PROTOCOL ? type !== "read-versioned" : !V0_TYPES.has(type))
    return { kind: "refused", bridge, id: echo, code: "FORBIDDEN", message: "this host does not offer the requested bridge operation" };
  if (type === "open-page") {
    const wellFormed =
      exactKeys(value, value.id === undefined ? ["bridge", "type", "pageId"] : ["bridge", "type", "id", "pageId"]) &&
      (value.id === undefined || !!id) &&
      isAnyRegistryId(value.pageId);
    return { kind: "open-page", bridge, id: echo, pageId: wellFormed ? (value.pageId as string) : null };
  }
  if (!id) return usage;
  switch (type) {
    case "hello":
    case "subscribe":
      return keys() ? ({ kind: type, bridge, id } as ParsedRequest) : usage;
    case "read":
    case "read-versioned":
    case "render-document": {
      const docId = keys("docId") ? boundedString(value.docId, MAX_DOC_ID_BYTES) : null;
      return docId ? { kind: type, bridge, id, docId } : usage;
    }
    case "query": {
      const params = keys("params") ? normalizeQueryParams(value.params) : null;
      return params ? { kind: "query", bridge, id, params } : usage;
    }
    case "edges-page": {
      if (!keys("params") || !isPlainRecord(value.params)) return usage;
      const { after, titles, ...selectors } = value.params;
      const params = edgeParams(selectors);
      if (!params || (after !== undefined && !boundedString(after, 1024)) ||
          (titles !== undefined && titles !== "from" && titles !== "to")) return usage;
      return { kind: type, bridge, id, params: value.params as EdgePageParams };
    }
    case "edges": {
      const params = keys("params") ? edgeParams(value.params) : null;
      return params ? { kind: "edges", bridge, id, params } : usage;
    }
    case "relationships": {
      const docId = keys(...(value.cursor === undefined ? [] : ["cursor"]), "docId")
        ? boundedString(value.docId, MAX_DOC_ID_BYTES)
        : null;
      if (!docId || (value.cursor !== undefined && !isPlainRecord(value.cursor))) return usage;
      const cursor = value.cursor as Record<string, unknown> | undefined;
      return { kind: "relationships", bridge, id, docId, ...(cursor ? { cursor } : {}) };
    }
    case "graph":
      if (!keys(...(value.includeBodies === undefined ? [] : ["includeBodies"]))) return usage;
      if (value.includeBodies !== undefined && typeof value.includeBodies !== "boolean") return usage;
      return { kind: "graph", bridge, id, includeBodies: value.includeBodies === true };
    default: {
      // `host`: the envelope grammar (a registry-shaped name, an object input, at most 64 KiB) is
      // checked here, so a malformed request is USAGE and only an undeclared name is FORBIDDEN.
      const capability = keys("capability", ...(value.input === undefined ? [] : ["input"]))
        ? boundedString(value.capability, MAX_HOST_CAPABILITY_BYTES)
        : null;
      if (!capability || !HOST_CAPABILITY_NAME.test(capability)) return usage;
      if (value.input !== undefined && !isPlainRecord(value.input)) return usage;
      if (byteLength(JSON.stringify(value)) > MAX_HOST_REQUEST_BYTES) return usage;
      const input = value.input as Record<string, unknown> | undefined;
      return { kind: "host", bridge, id, capability, ...(input ? { input } : {}) };
    }
  }
}
const V0_TYPES = new Set([
  "hello", "query", "read", "render-document", "edges", "edges-page", "graph", "relationships", "subscribe", "host", "open-page",
]);

/** A reply and an error reply, in the protocol's envelope. */
export const resultMessage = (bridge: string, id: string | undefined, type: string, result: unknown) => ({
  bridge,
  id,
  type: `${type}:result`,
  result,
});
export const errorMessage = (bridge: string, id: string | undefined, code: string, message: string) => ({
  bridge,
  id,
  type: "error",
  error: { code, message },
});
export const withinReplyLimit = (reply: object) => byteLength(JSON.stringify(reply)) <= MAX_REPLY_BYTES;

/** The operations a View's data requests run, by name. */
export type ViewOperation =
  | "documents.read.v1"
  | "documents.query.v1"
  | "documents.relationships.v1"
  | "documents.edges.v1"
  | "bundles.graph.v1"
  | "bundles.model.v1";
/** What one host gives the requests: the only way they reach bundle data, and what it declares. */
export interface ViewRequestContext {
  /** Runs one operation with `input` and answers its result envelope (`{ ok, data | error }`). */
  run(operation: ViewOperation, input: Record<string, unknown>): Promise<unknown>;
  /** The capabilities the host declares in `hello`: a request or feature not declared is refused. */
  readonly capabilities: ReadonlySet<string>;
  /** `render-document`'s renderer, the shared inert Markdown renderer on every host. */
  renderDocument?(document: { id: string; body: string }): { html: string; bounded: boolean };
  /** Extra `documents.read.v1` input for `read-versioned` (a host that proposes actions adds the
   * context its door needs). */
  readonly readVersionedInput?: Record<string, unknown>;
}

type OperationError = { code: string; message: string; inputIssues?: readonly { path: string; message: string }[] };
/** An operation's refusal as the View's bridge error. `validation_failed` is stored content the
 * operation cannot read, a host failure, not a malformed request. */
export function operationFailure(error: OperationError): BridgeFailure {
  const issues = error.inputIssues ?? [];
  const message = issues.length
    ? `${error.message} (${issues.map(({ path, message }) => (path ? `${path}: ${message}` : message)).join("; ")})`
    : error.message;
  switch (error.code) {
    case "document_not_found":
      return new BridgeFailure("NOT_FOUND", message);
    case "insufficient_scope":
    case "bundle_not_found":
    case "access_denied":
      return new BridgeFailure("REVOKED", "the View lost access while the request was running");
    case "invalid_input":
      return new BridgeFailure("USAGE", message);
    case "result_too_large":
      return new BridgeFailure("TOO_LARGE", message);
    default:
      return new BridgeFailure("RUNTIME", "the View request failed");
  }
}
/** Refused reads a retry alone never changes: grant denials and the older wire signals a caller
 * may still forward. */
const DENIED_CODES: ReadonlySet<string> = new Set(["bundle_not_found", "insufficient_scope", "access_denied", "denied"]);
/** Anything a request threw, as the View's bridge error. */
export function bridgeFailure(error: unknown): BridgeFailure {
  if (error instanceof BridgeFailure) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && DENIED_CODES.has(code))
    return new BridgeFailure("REVOKED", "the View lost access while the request was running");
  if (code === "invalid_input") return new BridgeFailure("USAGE", "invalid request");
  // A door's result ceiling throws a plain `invalid_response`; the adapter's shape check throws
  // its own error class with the same message, and only the ceiling is a size failure.
  if (!(error instanceof ReadAdapterError) && error instanceof Error && error.message === "invalid_response")
    return new BridgeFailure("TOO_LARGE", "the reply exceeded the host's result limit");
  return new BridgeFailure("RUNTIME", "the View request failed");
}
type Envelope = { ok: true; data: unknown } | { ok: false; error: OperationError };
function envelope(raw: unknown): Envelope {
  if (!isPlainRecord(raw) || typeof raw.ok !== "boolean") throw new BridgeFailure("RUNTIME", "the View request failed");
  return raw as Envelope;
}
/** The operation's data, or its refusal as the View's bridge error. */
async function data(context: Pick<ViewRequestContext, "run">, operation: ViewOperation, input: Record<string, unknown>) {
  const answer = envelope(await context.run(operation, input));
  if (!answer.ok) throw operationFailure(answer.error);
  return answer.data;
}

interface ModelData {
  okfVersion: string;
  model: { kinds: { governs: string; fields: { required: string[]; optional: string[] } }[] };
}
/** The logical Kind projection from the Kinds `bundles.model.v1` declares. On a bundle the model
 * does not read (`validation_failed`: an edition it does not know, a root that does not parse, or a
 * model that fails its own schema) rows stay raw; the query and read operations still answer. */
export async function kindProjection(
  context: Pick<ViewRequestContext, "run">,
): Promise<(frontmatter: Frontmatter) => Frontmatter> {
  const answer = envelope(await context.run("bundles.model.v1", {}));
  if (!answer.ok) {
    if (answer.error.code === "validation_failed") return (frontmatter) => frontmatter;
    throw operationFailure(answer.error);
  }
  const model = answer.data as ModelData;
  const kinds = new Map(model.model.kinds.map((kind) => [kind.governs, kind]));
  return (frontmatter) => {
    const kind = kinds.get(String(frontmatter.type ?? ""));
    return kind ? projectLogicalKindFields(model.okfVersion, kind, frontmatter) : frontmatter;
  };
}
const projection = (context: ViewRequestContext) =>
  context.capabilities.has(BRIDGE_HOST_CAPABILITIES.queryKindProjection)
    ? kindProjection(context)
    : (frontmatter: Frontmatter) => frontmatter;

/** A `query` as `documents.query.v1`'s selection and the rows asked for, or `null` for a `field`
 * whose value list is empty (it matches nothing; no operation runs). The protocol's `field` grammar:
 * split at the first `=`; no `=` or an empty key is no filter; values split on `,`, trimmed, empties
 * dropped. A feature the host does not declare is refused. */
function queryInput(params: QueryParams, capabilities: ReadonlySet<string>) {
  const usage = (message: string) => new BridgeFailure("USAGE", message);
  if (params.limit !== undefined && params.limit > VIEW_QUERY_MAX_ROWS)
    throw usage(`this host answers at most ${VIEW_QUERY_MAX_ROWS} rows`);
  if (params.order !== undefined && !capabilities.has(BRIDGE_HOST_CAPABILITIES.queryNewest)) throw usage(INVALID_REQUEST);
  const selection: Record<string, unknown> = {};
  if (params.type) selection.type = params.type;
  if (params.prefix) {
    if (canonicalId(params.prefix.endsWith("/") ? params.prefix.slice(0, -1) : params.prefix) === null)
      throw usage("a query prefix is a canonical id, optionally followed by /");
    selection.prefix = params.prefix;
  }
  let values: string[] | undefined;
  if (params.field !== undefined) {
    const separator = params.field.indexOf("=");
    const key = separator < 0 ? "" : params.field.slice(0, separator).trim();
    if (key) {
      values = params.field
        .slice(separator + 1)
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      if (values.length > 1 && !capabilities.has(BRIDGE_HOST_CAPABILITIES.queryFieldOr))
        throw usage("this host does not offer multi-value field filters");
      if (
        values.length > MAX_FIELD_VALUES ||
        byteLength(key) > MAX_QUERY_TEXT_BYTES ||
        values.some((value) => byteLength(value) > MAX_QUERY_TEXT_BYTES)
      )
        throw usage("a field filter is one key and at most 32 values of at most 256 bytes each");
      selection.fieldsAnyOf = { [key]: values };
    }
  }
  if (params.open && !capabilities.has(BRIDGE_HOST_CAPABILITIES.queryOpen))
    throw usage("this host does not offer open filtering");
  if (values?.length === 0) return null;
  if (params.open) selection.open = true;
  // `id` is the operation's default order, so only `newest` is sent.
  if (params.order === "newest") selection.order = "newest";
  return { selection, limit: params.limit ? params.limit : VIEW_QUERY_MAX_ROWS };
}
function boundedBody(body: string) {
  if (byteLength(body) > MAX_DOCUMENT_BODY_BYTES)
    throw new BridgeFailure("TOO_LARGE", "the document body exceeded the 1 MiB View limit");
  return body;
}
/** The data requests that need a declared capability; `query` and `read` are offered by every host
 * that runs them. */
const DECLARED: Partial<Record<DataRequest["kind"], string>> = {
  edges: BRIDGE_HOST_CAPABILITIES.edges,
  "edges-page": BRIDGE_HOST_CAPABILITIES.edgesPage,
  graph: BRIDGE_HOST_CAPABILITIES.graph,
  relationships: BRIDGE_HOST_CAPABILITIES.relationships,
  "render-document": BRIDGE_HOST_CAPABILITIES.renderDocument,
};
type QueryRow = { id: string; frontmatter: Frontmatter; version: string };
type ReadData = { document: { id: string; frontmatter: Frontmatter; body: string }; version: string };
type GraphData = {
  okfVersion?: string;
  documents: { id: string; version: string; frontmatter: Frontmatter; body?: string }[];
  relationships: { from: string; to: string; text: string }[];
};
type RelationshipsData = {
  links: { documentId: string; title: string; label: string; direction: "incoming" | "outgoing" }[];
  next?: Record<string, unknown>;
};

/** One data request's `result`, or a thrown {@link BridgeFailure}. */
export async function answerDataRequest(request: DataRequest, context: ViewRequestContext): Promise<unknown> {
  const declared = DECLARED[request.kind];
  if ((declared && !context.capabilities.has(declared)) || (request.kind === "render-document" && !context.renderDocument))
    throw new BridgeFailure("FORBIDDEN", `this host does not offer ${request.kind}`);
  switch (request.kind) {
    case "query": {
      const query = queryInput(request.params, context.capabilities);
      if (query === null) return { rows: [], count: 0 };
      // Each page is its own call; a page that fails fails the whole query, with no partial rows.
      const answer = await readQueryPages<QueryRow>(
        async (input) => (await data(context, "documents.query.v1", input)) as QueryPage<QueryRow>,
        query.selection,
        query.limit,
      );
      const project = await projection(context);
      const rows = answer.rows.map(({ id, frontmatter, version }) => ({ id, frontmatter: project(frontmatter), version }));
      // `more` is present only when the cap cut matching rows; `count` says how many matched.
      return {
        rows,
        count: answer.count,
        ...(answer.count > rows.length ? { more: true } : {}),
        ...(answer.skipped.length > 0 ? { skipped: answer.skipped } : {}),
      };
    }
    case "read":
    case "read-versioned":
    case "render-document": {
      const documentId = canonicalId(request.docId);
      if (documentId === null) throw new BridgeFailure("USAGE", "docId must be one canonical document id");
      const extra = request.kind === "read-versioned" ? context.readVersionedInput : undefined;
      const { document, version } = (await data(context, "documents.read.v1", { documentId, ...extra })) as ReadData;
      const doc = { id: document.id, frontmatter: document.frontmatter, body: boundedBody(document.body) };
      if (request.kind === "render-document") {
        const rendered = context.renderDocument!({ id: doc.id, body: doc.body });
        return { document: { id: doc.id, version }, html: rendered.html, bounded: rendered.bounded };
      }
      const frontmatter = (await projection(context))(doc.frontmatter);
      const projected = frontmatter === doc.frontmatter ? doc : { ...doc, frontmatter };
      return request.kind === "read" ? projected : { doc: projected, version };
    }
    case "edges-page":
      // Keep the operation's written order. Sorting pages individually would break continuation.
      return data(context, "documents.edges.v1", { ...request.params });
    case "edges": {
      // Every row or none, in the protocol's order: the rule every View host shares (`./edges-page.ts`).
      const answer = edgesReply((await data(context, "documents.edges.v1", { ...request.params })) as EdgesPage);
      if (answer === undefined) throw new BridgeFailure("TOO_LARGE", `the edge query exceeded ${VIEW_EDGES_MAX_ROWS} rows`);
      return answer;
    }
    case "relationships": {
      // The operation's page as the protocol's: the neighbor, its label and title, and the
      // operation's own continuation as the opaque `cursor` the View sends back unchanged.
      const documentId = canonicalId(request.docId);
      if (documentId === null) throw new BridgeFailure("USAGE", "docId must be one canonical document id");
      const page = (await data(context, "documents.relationships.v1", {
        documentId,
        ...(request.cursor ? { cursor: request.cursor } : {}),
      })) as RelationshipsData;
      return {
        documentId: request.docId,
        rows: page.links.map(({ direction, documentId, label, title }) => ({ direction, documentId, label, title })),
        ...(page.next === undefined ? {} : { cursor: page.next }),
      };
    }
    case "graph": {
      const graph = (await data(context, "bundles.graph.v1", request.includeBodies ? { includeBodies: true } : {})) as GraphData;
      if (graph.documents.length > GRAPH_MAX_DOCUMENTS)
        throw new BridgeFailure("TOO_LARGE", `the graph exceeded ${GRAPH_MAX_DOCUMENTS} documents`);
      if (graph.relationships.length > GRAPH_MAX_RELATIONSHIPS)
        throw new BridgeFailure("TOO_LARGE", `the graph exceeded ${GRAPH_MAX_RELATIONSHIPS} relationships`);
      const project = await projection(context);
      // A graph row must not carry a body that a plain read would refuse: one oversize body refuses
      // the whole request, with no partial rows.
      const documents = graph.documents.map(({ id, version, frontmatter, body }) => ({
        id,
        version,
        frontmatter: project(frontmatter),
        ...(body === undefined ? {} : { body: boundedBody(body) }),
      }));
      // `bundles.graph.v1` lists links by source and target, not by text, so they are sorted here
      // by `(from, to, text)` in code units, so every browser answers the same order.
      const relationships = graph.relationships
        .map(({ from, to, text }) => ({ from, to, text }))
        .sort((a, b) => compareCodeUnits(a.from, b.from) || compareCodeUnits(a.to, b.to) || compareCodeUnits(a.text, b.text));
      return {
        okfVersion: resolveOkfEdition(graph.okfVersion),
        documents,
        relationships,
        counts: { documents: documents.length, relationships: relationships.length },
      };
    }
  }
}
