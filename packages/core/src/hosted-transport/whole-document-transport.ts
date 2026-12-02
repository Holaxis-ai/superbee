/**
 * The sync delivery side: an {@link OperationTransport} that pushes one whole document per
 * request. The intent's kind names the operation and its base must agree with it
 * ({@link WHOLE_DOCUMENT_INTENT_KINDS}): a create (`documents.create.v1`, create-only) has no
 * base, a replace (`documents.replace.v1`) is against exactly the intent's base, and a delete
 * (`documents.delete.v1`) removes the document at exactly the intent's base, so the host's
 * compare-and-swap decides every concurrent change to one document and never merges it. Any other
 * kind (a body update) or a kind its base contradicts is refused before anything is sent, and
 * never mapped to another operation. The managed fields the host owns are stripped before
 * sending; the host carries them from the stored document. The one exception is a bundle's
 * creation ({@link WholeDocumentRequestOptions.mode} `import`), where nothing is stored yet.
 *
 * A deleted document leaves a tombstone on the host. A create of that id is refused as a
 * `version_conflict` naming the tombstone unless it acknowledges exactly the id's latest one
 * (`X-Superbee-Recreate`), and the refusal comes back as the "deleted remotely" conflict carrying
 * the tombstone (`{ kind: "conflict", actual: null, tombstone }`). The acknowledgement is sent
 * only when the intent says so ({@link OperationIntent.recreates}); a stale one is refused again
 * and comes back as a fresh conflict naming the newer tombstone, never as last-writer-wins.
 *
 * Every answer is mapped by the shared rows in `answer-rows.ts`, with one difference a
 * create-only write needs: `document_exists` is a conflict against the served head, because a
 * create that finds the document is exactly a compare-and-swap mismatch on absence.
 *
 * The committed version comes from the host's recorded result, and the host stores its own
 * serialization (with managed fields), so a committed version is not the intent's `local`
 * version. Deliver with `settlement: "recorded-only"` ({@link WHOLE_DOCUMENT_SETTLEMENT}) so a
 * conflict is never read as a commit by comparing versions.
 *
 * `OperationTransport.lookup` names only a request identity, and the host's outcome route takes
 * the same body as the write it identifies, so the transport reads the intent back from the
 * journal (`intentFor`) to rebuild it.
 */

import { parseMarkdown } from "../frontmatter.js";
import type { Frontmatter, Version } from "../types.js";
import { LOOKUP_PENDING, type LookupPending, type OperationIntent, type OperationTransport, type Outcome, type UncertainWriteOptions } from "../uncertain-write.js";
import {
  classifyWriteAnswer,
  decodeOutcomeAnswer,
  HostedOutcomeError,
  CAPACITY_REFUSAL_CODES,
  DELETIONS_HELD_REFUSAL_CODE,
  definitionFindingsText,
  hostedWriteFindings,
  refusalFindingsText,
  updateRow,
  UPDATE_ANSWER_ROWS,
  type AuthorizationCode,
  type HostedWriteFindings,
  type WriteFailure,
  type WriteResult,
} from "./answer-rows.js";
import { DELETE_OPERATION_ID } from "./answer-rows.js";
import { HostedCarrierError, isAcceptedDeletionCount, isAgentLabelVia, type HostedAnswer, type HostedCarrier, type HostedRequestOptions } from "./carrier.js";
import { isContentVersion } from "../version-transport.js";
import { OPERATIONS_RETENTION_SKEW_MS, type HostedReadAdapter } from "./read-adapter.js";

/** Frontmatter the host owns; no caller may set it, and the host carries it from the stored document. */
export const HOSTED_MANAGED_FIELDS: ReadonlySet<string> = new Set(["actor", "superbee_updated_by", "generated", "verified", "timestamp", "okf_version"]);

/**
 * The managed fields a bundle's creation carries as the folder states them: provenance a local
 * engine stored, which nothing on the host could restore later, so a bundle moved to the host
 * reads as it did. Each is the folder's claim, not authority: `generated` and
 * `superbee_updated_by` say who produced and last wrote the content (the host shows either as
 * attribution, never as an authorization input), and `verified` events are the checks the folder
 * records, which the host has no path to write again. The host's own record of the creation is its
 * history row, which names the person who published; every later write through the host stamps
 * `superbee_updated_by` itself and carries `verified` from the stored document. Attribution spelled
 * like an identity only the host assigns does not travel as stated ({@link isHostAssignedAttribution}).
 * A field outside this list ({@link IMPORT_DROPPED_FIELDS}) never leaves.
 */
export const IMPORT_CARRIED_FIELDS: readonly string[] = Object.freeze(["generated", "timestamp", "actor", "okf_version", "superbee_updated_by", "verified"]);
/** The managed fields a creation drops: none today; a managed field added later stays behind until it is named above. */
export const IMPORT_DROPPED_FIELDS: readonly string[] = Object.freeze([...HOSTED_MANAGED_FIELDS].filter((field) => !IMPORT_CARRIED_FIELDS.includes(field)));

/** The producer a hosted write records (superbee-hosted `HOSTED_KIND_WRITE.producer`). */
export const HOSTED_PRODUCER = "process:superbee-hosted";

/**
 * Attribution spellings only the host assigns: its principals (`person:`, `app:`, `connection:`,
 * `workload:`) and the producers it records for its doors (`agent/`, `app/`, `connection/`, `mcp/`,
 * `superbee/`). The same rule as the host's one-shot creation (superbee-hosted
 * `HOST_ASSIGNED_ATTRIBUTION`). A local agent's own name (`anthropic/claude`) and `process:` values
 * are not among them.
 */
export const HOST_ASSIGNED_ATTRIBUTION = /^(?:(?:person|app|connection|workload):|(?:agent|app|connection|mcp|superbee)\/)/i;

/** Whether a carried attribution value is spelled like one only the host assigns. */
export const isHostAssignedAttribution = (value: unknown): boolean => typeof value === "string" && HOST_ASSIGNED_ATTRIBUTION.test(value.trim());

/** The most frontmatter fields the kernel accepts on a create or replace. */
export const FRONTMATTER_KEY_LIMIT = 32;
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** The settlement mode a whole-document delivery must use. */
export const WHOLE_DOCUMENT_SETTLEMENT: NonNullable<UncertainWriteOptions["settlement"]> = "recorded-only";

export const WHOLE_DOCUMENT_BOUNDS = Object.freeze({
  /**
   * The write routes' request ceiling on a host that states none (`limits.documentInputBytes`); a
   * larger payload is refused here before it leaves. A host that states its bound is held to that.
   */
  payloadBytes: 65536,
  /** A write answer is a bounded result envelope. */
  answerBytes: 65536,
  /** An outcome answer carries the committed document as base64 under this envelope ceiling. */
  outcomeAnswerBytes: 2 * 1024 * 1024,
});

/**
 * The whole-document write bound current hosts state (`limits.documentInputBytes`, 983,040 bytes:
 * 1 MiB less a 64 KiB margin). A client plans against it only before it has asked the host, and
 * holds a request to what the host actually states.
 */
export const CURRENT_HOST_DOCUMENT_INPUT_BYTES = 983_040;

export interface WholeDocumentRoutes {
  create: string;
  replace: string;
  delete: string;
  outcome: string;
}

export const SYNC_WRITE_ROUTES: WholeDocumentRoutes = Object.freeze({
  create: "/sync/v1/create",
  replace: "/sync/v1/replace",
  delete: "/sync/v1/delete",
  outcome: "/sync/v1/outcome",
});

const OPERATION_IDS = { create: "documents.create.v1", replace: "documents.replace.v1", delete: DELETE_OPERATION_ID } as const;

/**
 * The exact kernel input one intent becomes, and the route and operation it goes to. A create
 * that re-creates a deleted document carries the tombstone it acknowledges in `recreates`, which
 * rides the `X-Superbee-Recreate` header, never the body.
 */
export type WholeDocumentRequest =
  | {
      kind: "create";
      operationId: "documents.create.v1";
      payload: { bundleId: string; documentId: string; expectAbsent: true; frontmatter: Frontmatter; body: string };
      recreates?: Version;
      /** An `import` request only: the managed fields the document held, carried and dropped. */
      provenance?: { carried: string[]; dropped: string[] };
    }
  | { kind: "replace"; operationId: "documents.replace.v1"; payload: { bundleId: string; documentId: string; expectedVersion: Version; frontmatter: Frontmatter; body: string } }
  | { kind: "delete"; operationId: typeof DELETE_OPERATION_ID; payload: { bundleId: string; documentId: string; expectedVersion: Version } };

/**
 * The intent kinds this transport sends, each with the base it requires. `document.write` is the
 * working-copy engine's whole-document write, a create exactly when it has no base.
 * `document.delete` removes the document at exactly its base, so it requires one. Every other
 * kind is unsupported: it is refused without sending, never routed by its base.
 */
export const WHOLE_DOCUMENT_INTENT_KINDS: Readonly<Record<string, "create" | "replace" | "delete" | "by-base">> = Object.freeze({
  "document.create": "create",
  "document.replace": "replace",
  "document.delete": "delete",
  "document.write": "by-base",
});

/**
 * An intent the transport will not send, and why: the answer a `refused` outcome carries.
 * `unsupported_operation` is an intent kind this transport does not send, or one its base
 * contradicts; `invalid_input` is a document the host would refuse.
 */
export class WholeDocumentInputError extends Error {
  override readonly name = "WholeDocumentInputError";
  readonly code: "invalid_input" | "unsupported_operation";
  constructor(message: string, code: "invalid_input" | "unsupported_operation" = "invalid_input") {
    super(message);
    this.code = code;
  }
}

/**
 * The operation an intent's kind names, refused when the kind is unsupported, its base
 * disagrees, or it carries a re-create acknowledgement that is not a create's.
 */
function operationOf(intent: Pick<OperationIntent, "kind" | "target" | "base" | "recreates">): "create" | "replace" | "delete" {
  const declared = Object.hasOwn(WHOLE_DOCUMENT_INTENT_KINDS, intent.kind) ? WHOLE_DOCUMENT_INTENT_KINDS[intent.kind] : undefined;
  if (declared === undefined) throw new WholeDocumentInputError(`'${intent.target}' is a '${intent.kind}' intent, which this transport does not send`, "unsupported_operation");
  const byBase = intent.base === null ? "create" : "replace";
  const operation = declared === "by-base" ? byBase : declared;
  if ((operation === "delete" && intent.base === null) || (operation !== "delete" && operation !== byBase))
    throw new WholeDocumentInputError(`'${intent.target}' is a '${intent.kind}' intent that ${intent.base === null ? "has no base" : "has a base"}`, "unsupported_operation");
  if (intent.recreates !== undefined) {
    if (operation !== "create") throw new WholeDocumentInputError(`'${intent.target}' acknowledges a deletion, which only a create re-creating it may`, "unsupported_operation");
    if (!isContentVersion(intent.recreates)) throw new WholeDocumentInputError(`'${intent.target}' acknowledges a deletion that is not a version`);
  }
  return operation;
}

function jsonPure(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(jsonPure);
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return Object.values(value as object).every(jsonPure);
  return false;
}

/** A carried `generated` with a `by` spelled like a host identity replaced by {@link HOSTED_PRODUCER}, its `at` kept. */
function withHostProducer(generated: unknown): unknown {
  if (generated === null || typeof generated !== "object" || Array.isArray(generated)) return generated;
  const by = (generated as Record<string, unknown>).by;
  return isHostAssignedAttribution(by) ? { ...(generated as Record<string, unknown>), by: HOSTED_PRODUCER } : generated;
}

export interface WholeDocumentRequestOptions {
  /**
   * `write` (the default): every managed field is removed, as every write to an existing bundle
   * needs. `import`: the document is part of a bundle's creation, where the host stores what it
   * is sent and holds nothing to carry managed fields from, so {@link IMPORT_CARRIED_FIELDS}
   * travel as the folder states them and {@link IMPORT_DROPPED_FIELDS} are removed. Attribution
   * spelled like an identity only the host assigns ({@link isHostAssignedAttribution}) does not
   * travel as stated: such a `superbee_updated_by` is dropped, and such a `generated.by` becomes
   * the host's own producer, as the host's one-shot creation stores them. Only a create may be an
   * import; any other operation is refused.
   */
  mode?: "write" | "import";
}

/**
 * The request an intent becomes: the serialized document parsed under the bundle's edition,
 * managed fields removed (for an `import`, the dropped ones), a create or a replace against
 * `base` as its kind names. The kind is checked first, so an unsupported kind is refused before
 * its content is read. A document whose frontmatter is not plain JSON (a date object, say) is
 * refused here, because sending it would change what it says.
 */
export function wholeDocumentRequest(
  bundleId: string,
  intent: Pick<OperationIntent, "kind" | "target" | "base" | "content" | "recreates">,
  okfVersion?: string,
  options: WholeDocumentRequestOptions = {},
): WholeDocumentRequest {
  const operation = operationOf(intent);
  const importing = options.mode === "import";
  if (importing && operation !== "create") throw new WholeDocumentInputError(`'${intent.target}' is a ${operation}, and only a create may carry imported provenance`, "unsupported_operation");
  // A delete names the version that leaves and nothing else: its content is never read or sent.
  if (operation === "delete") return { kind: "delete", operationId: OPERATION_IDS.delete, payload: { bundleId, documentId: intent.target, expectedVersion: intent.base! } };
  let parsed: { frontmatter: Frontmatter; body: string };
  try {
    parsed = parseMarkdown(intent.content, intent.target, { okfVersion });
  } catch (error) {
    throw new WholeDocumentInputError(`'${intent.target}' does not parse: ${(error as Error).message}`);
  }
  const frontmatter: Frontmatter = {} as Frontmatter;
  const carried: string[] = [];
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(parsed.frontmatter)) {
    if (!HOSTED_MANAGED_FIELDS.has(key)) (frontmatter as Record<string, unknown>)[key] = value;
    else if (importing && key === "superbee_updated_by" && isHostAssignedAttribution(value)) dropped.push(key);
    else if (importing && IMPORT_CARRIED_FIELDS.includes(key)) {
      (frontmatter as Record<string, unknown>)[key] = key === "generated" ? withHostProducer(value) : value;
      carried.push(key);
    } else if (importing) dropped.push(key);
  }
  if (!jsonPure(frontmatter)) throw new WholeDocumentInputError(`'${intent.target}' has frontmatter that is not plain JSON`);
  // The kernel's input schema bounds, checked here so a document it would refuse is refused
  // before it leaves rather than answered and looked up. The field count is of authored fields: a
  // carried managed field is the host's to hold, as on every later write.
  const keys = Object.keys(frontmatter).filter((key) => !HOSTED_MANAGED_FIELDS.has(key));
  if (keys.length > FRONTMATTER_KEY_LIMIT) throw new WholeDocumentInputError(`'${intent.target}' has ${keys.length} frontmatter fields; at most ${FRONTMATTER_KEY_LIMIT} are accepted`);
  if (typeof frontmatter.type !== "string" || frontmatter.type.trim() === "") throw new WholeDocumentInputError(`'${intent.target}' has no type`);
  if (keys.some((key) => UNSAFE_KEYS.has(key))) throw new WholeDocumentInputError(`'${intent.target}' names a reserved object key in its frontmatter`);
  const common = { bundleId, documentId: intent.target, frontmatter, body: parsed.body };
  // `operationOf` has already bound the operation to the base: a create has none, a replace has one.
  return operation === "create" || intent.base === null
    ? {
        kind: "create",
        operationId: OPERATION_IDS.create,
        payload: { bundleId, documentId: intent.target, expectAbsent: true, frontmatter, body: parsed.body },
        ...(intent.recreates !== undefined ? { recreates: intent.recreates } : {}),
        ...(importing ? { provenance: { carried, dropped } } : {}),
      }
    : { kind: "replace", operationId: OPERATION_IDS.replace, payload: { ...common, expectedVersion: intent.base } };
}

export interface WholeDocumentTransportOptions {
  carrier: HostedCarrier;
  bundleId: string;
  /** The checkout's binding, pinned on every write and lookup; the outcome answer must name it. */
  binding: string;
  /** The intent a request identity names, from the journal; the lookup rebuilds its request from it. */
  intentFor(requestId: string): Promise<OperationIntent | undefined>;
  /** The served head after a conflict without a current version, and the retention window. */
  remote: Pick<HostedReadAdapter, "read" | "operationsRetentionMs">;
  routes?: WholeDocumentRoutes;
  /** The bundle's edition, for parsing an intent's serialized frontmatter. */
  okfVersion?: string;
  /** Ends every request in flight. */
  signal?: AbortSignal;
  now?: () => number;
  /**
   * The agent the client runs under (`X-Superbee-Via`), sent on every write and its lookup. It
   * must be a token {@link isAgentLabelVia} admits: the transport refuses to be built otherwise.
   */
  via?: string;
  /**
   * The person's typed acknowledgment of the host's mass-delete hold (`X-Superbee-Accept-Deletes`),
   * sent on every delete write of this transport and on nothing else. Set it only after the person
   * confirmed that many deletions in their own terminal; never from an agent's decision.
   */
  acceptDeletes?: number;
  /**
   * The host's whole-document write bound as its capabilities answer states it
   * (`documentInputBytes`), in bytes of the request's JSON. Absent or null: the host states none,
   * and {@link WHOLE_DOCUMENT_BOUNDS}`.payloadBytes` applies.
   */
  documentInputBytes?: number | null;
  /**
   * Told of each delete the host's mass-delete hold refused (`428 deletions_held`), with the
   * bundle's counts. The intent is settled `refused` with {@link DELETIONS_HELD_REFUSAL_CODE},
   * which never pauses the store: it stays until a person accepts or restores it.
   */
  onDeletionsHeld?: (held: { requestId: string; target: string; deletions: number; baseline: number }) => void;
  /**
   * Told of what the host reported with a write's answer ({@link HostedWriteFindings}): a saved
   * write's links, warnings and guidance, or a refusal's diagnostics and input issues. Called
   * only when the answer carried some (an older host sends none), and never changes the outcome.
   * A refusal's findings also ride in its message, so the recorded refusal still names them.
   */
  onWriteFindings?: (report: { requestId: string; target: string; findings: HostedWriteFindings }) => void;
}

const UNKNOWN: Outcome = Object.freeze({ kind: "unknown" });
const encoder = new TextEncoder();

export function createWholeDocumentTransport(options: WholeDocumentTransportOptions): OperationTransport & { readonly settlement: typeof WHOLE_DOCUMENT_SETTLEMENT } {
  const { carrier, bundleId, binding, remote } = options;
  const routes = options.routes ?? SYNC_WRITE_ROUTES;
  const now = options.now ?? Date.now;
  const lifetime = options.signal ?? new AbortController().signal;
  const requestSignal = (signal?: AbortSignal) => (signal ? AbortSignal.any([lifetime, signal]) : lifetime);
  // A denial is never the identity's recorded answer: `false` when the row says the attempt was
  // refused before dispatch, `"unknown"` when the row cannot say.
  const denial = (code: AuthorizationCode, message: string, executed: false | "unknown" = false): Outcome => ({ kind: "refused", code, message, executed });
  // Checked here, so the carrier's own refusal of a bad token (a `denied`, read as a sign-in
  // pause) is never reached from a write.
  if (options.via !== undefined && !isAgentLabelVia(options.via)) throw new TypeError("the via token is not one the host admits");
  if (options.acceptDeletes !== undefined && !isAcceptedDeletionCount(options.acceptDeletes)) throw new TypeError("acceptDeletes is not a count the host admits");
  const via = options.via;
  const payloadBytes = options.documentInputBytes ?? WHOLE_DOCUMENT_BOUNDS.payloadBytes;

  /** Hand the answer's findings to the caller, if it carried any; reporting never changes the outcome. */
  function report(intent: OperationIntent, result: WriteResult): HostedWriteFindings | undefined {
    const findings = hostedWriteFindings(result);
    if (findings === undefined) return undefined;
    try {
      options.onWriteFindings?.({ requestId: intent.requestId, target: intent.target, findings });
    } catch {
      // Reporting never changes the outcome.
    }
    return findings;
  }
  /** A refusal's message with its findings, so the recorded refusal names what to fix. */
  const withFindings = (message: string, findings: HostedWriteFindings | undefined) => {
    const text = refusalFindingsText(findings);
    return text ? `${message} Findings: ${text}.` : message;
  };

  /**
   * The served head as the conflict a refusal stands for. Absent, it is a conflict against no
   * document ("deleted remotely"), carrying `tombstone` when the refusal named one; except for a
   * create that found the document (`absentIs: "unknown"`): its follow-up read finding none raced
   * a deletion, there is no concurrent content to conflict with, so the outcome is unknown and the
   * next push looks the identity up and, finding it absent, creates again.
   */
  async function servedHead(intent: OperationIntent, absentIs: "conflict" | "unknown" = intent.base === null ? "unknown" : "conflict", tombstone?: Version): Promise<Outcome> {
    try {
      return { kind: "conflict", actual: (await remote.read(intent.target)).version };
    } catch (error) {
      if ((error as { code?: unknown } | undefined)?.code === "ENOENT")
        return absentIs === "unknown" ? UNKNOWN : { kind: "conflict", actual: null, ...(tombstone !== undefined ? { tombstone } : {}) };
      return UNKNOWN;
    }
  }

  /** The sync quota, as the pausing refusal its scope names. */
  function capacity(error: WriteFailure["error"], executed?: false): Outcome {
    const scope = error.scope ?? "bundle";
    const reset = error.resetAt ? ` It resets at ${error.resetAt}.` : "";
    const whose = scope === "principal" ? "Your sync quota for this bundle is used up." : "This bundle's sync capacity is used up.";
    return { kind: "refused", code: CAPACITY_REFUSAL_CODES[scope], message: `${whose}${reset} Nothing was written; sync resumes when it resets.`, ...(executed === false ? { executed } : {}) };
  }

  /** A definitive recorded refusal, from the write answer or from the stored result a lookup returns. */
  function settleRecorded(intent: OperationIntent, failure: WriteFailure): Promise<Outcome> | Outcome {
    const { error } = failure;
    const findings = report(intent, failure);
    if (error.code === "request_capacity") return capacity(error);
    if (error.code === "document_exists" && intent.base === null) return servedHead(intent);
    if (error.code === "document_not_found") return { kind: "conflict", actual: null };
    // A create's version conflict may name a tombstone, which no read serves, so it is never
    // trusted as a remote version: the served head decides. An absent head is a conflict against
    // no document ("deleted remotely") that carries the tombstone for a deliberate re-create,
    // never unknown, or the identity would loop between lookup and resubmission. A re-create
    // whose acknowledgement went stale (another deletion since) lands here too, naming the newer
    // tombstone: a conflict again, never a silent overwrite.
    if (error.code === "version_conflict" && intent.base === null) return servedHead(intent, "conflict", error.currentVersion);
    if (error.code === "version_conflict") return error.currentVersion === undefined ? servedHead(intent) : { kind: "conflict", actual: error.currentVersion };
    const row = UPDATE_ANSWER_ROWS.find((candidate) => candidate.answer === `200 ${error.code}`) ?? updateRow("200 other");
    if (row.code) return denial(row.code, error.message);
    // A model change's findings ride in the message the refusal row prints: what to fix, by rule,
    // as a refusal's diagnostics and input issues do.
    const definition = error.code === "definition_incompatible" ? definitionFindingsText(error.definitionDetails) : "";
    return { kind: "refused", code: error.code, message: withFindings(definition ? `${error.message} Findings: ${definition}.` : error.message, findings) };
  }

  function prepare(intent: OperationIntent): { request: WholeDocumentRequest; body: string } {
    const request = wholeDocumentRequest(bundleId, intent, options.okfVersion);
    const body = JSON.stringify(request.payload);
    if (encoder.encode(body).byteLength > payloadBytes)
      throw new WholeDocumentInputError(`the document exceeds ${payloadBytes} bytes as a request`);
    return { request, body };
  }

  /**
   * The identity headers of a write and of its lookup: the same, including a create's
   * acknowledgement. `via` rides along but is not identity: the host ignores it on a lookup.
   */
  function identity(intent: OperationIntent, request: WholeDocumentRequest, maximum: number, write = false): HostedRequestOptions {
    return {
      maximum,
      writeRequest: intent.requestId,
      binding,
      ...(request.kind === "create" && request.recreates !== undefined ? { recreate: request.recreates } : {}),
      ...(via !== undefined ? { via } : {}),
      // Admission only. A lookup must still find a receipt from a client that omitted it.
      ...(write && request.kind !== "create" && options.okfVersion === "0.3" ? { expectedOkfVersion: "0.3" as const } : {}),
      // Admission only, never identity: a delete write carries it, its lookup never needs it.
      ...(write && request.kind === "delete" && options.acceptDeletes !== undefined ? { acceptDeletes: options.acceptDeletes } : {}),
    };
  }

  /**
   * A delete whose identity the host no longer holds (absent past retention) is settled by
   * reading the document back (review S5): absent, it is settled as removed with no tombstone
   * known (committed at the intent's own `local`, the deletion version); present at any version,
   * even the one it was deleted at (a same-bytes re-create), it is a conflict, never resent.
   */
  async function deleteReadBack(intent: OperationIntent): Promise<Outcome> {
    try {
      return { kind: "conflict", actual: (await remote.read(intent.target)).version };
    } catch (error) {
      return (error as { code?: unknown } | undefined)?.code === "ENOENT" ? { kind: "committed", version: intent.local } : UNKNOWN;
    }
  }

  async function lookupIntent(intent: OperationIntent): Promise<Outcome | LookupPending | null> {
    let request: WholeDocumentRequest;
    try {
      request = prepare(intent).request;
    } catch {
      throw new HostedOutcomeError("unavailable");
    }
    let answer: HostedAnswer;
    try {
      answer = await carrier.json(routes.outcome, request.payload, lifetime, identity(intent, request, WHOLE_DOCUMENT_BOUNDS.outcomeAnswerBytes));
    } catch {
      throw new HostedOutcomeError("unavailable");
    }
    if (answer.status !== 200) {
      const code = (answer.body as { error?: { code?: unknown } } | undefined)?.error?.code;
      throw new HostedOutcomeError("refused", answer.status, typeof code === "string" ? code : undefined);
    }
    const outcome = decodeOutcomeAnswer(answer.body, { requestId: intent.requestId, binding, bundleId, documentId: intent.target, operationIds: [request.operationId] });
    switch (outcome.status) {
      case "absent": {
        // An identity the host already expired looks absent too; past the window, less the skew
        // margin, absence is no longer evidence that the request never arrived.
        const trusted = (await remote.operationsRetentionMs()) - OPERATIONS_RETENTION_SKEW_MS;
        if (now() - Date.parse(intent.createdAt) <= trusted) return null;
        return request.kind === "delete" ? deleteReadBack(intent) : UNKNOWN;
      }
      case "pending":
        return LOOKUP_PENDING;
      case "refused":
        return settleRecorded(intent, outcome.result);
      case "committed": {
        const { result, content } = outcome;
        if (request.kind === "delete") {
          if (content !== null) throw new HostedOutcomeError("contradiction");
          // Already gone, no removal named: the delete converged, as a read-back finding it absent does.
          if (result.data.version === undefined) return { kind: "committed", version: intent.local };
          // The recorded delete must be of exactly this base; `changed` is the host's
          // classification (false: it had already left at this base) and either is a commit.
          if (result.data.deletedVersion !== intent.base) throw new HostedOutcomeError("contradiction");
          return { kind: "committed", version: result.data.version };
        }
        if (content === null) throw new HostedOutcomeError("contradiction");
        const changed = intent.base === null || intent.base !== content.version;
        if (result.data.version !== content.version || result.data.changed !== changed) throw new HostedOutcomeError("contradiction");
        report(intent, result);
        return { kind: "committed", version: content.version };
      }
    }
  }

  async function submit(intent: OperationIntent, submitOptions: { signal?: AbortSignal } = {}): Promise<Outcome> {
    let prepared: { request: WholeDocumentRequest; body: string };
    try {
      prepared = prepare(intent);
    } catch (error) {
      const code = error instanceof WholeDocumentInputError ? error.code : "invalid_input";
      return { kind: "refused", code, message: `${(error as Error).message}; it was not sent.`, executed: false };
    }
    const { request } = prepared;
    let answer: HostedAnswer;
    try {
      answer = await carrier.json(routes[request.kind], request.payload, requestSignal(submitOptions.signal), identity(intent, request, WHOLE_DOCUMENT_BOUNDS.answerBytes, true));
    } catch (error) {
      // A credential that was already gone sent nothing; anything else may have left.
      if (error instanceof HostedCarrierError && error.code === "denied") return denial("AUTH_REQUIRED", "No credential was available; the change was not sent.");
      return UNKNOWN;
    }
    const { row, result } = classifyWriteAnswer(answer, { operationIds: [request.operationId], documentId: intent.target, bundleId });
    // A delete's success, `changed` or not, is the document gone at exactly this base, and its
    // version is the tombstone. One naming another base is not evidence about this request. One
    // naming no removal (already gone) converged, as a read-back finding it absent does.
    if (result?.ok && request.kind === "delete") {
      if (result.data.version === undefined) return { kind: "committed", version: intent.local };
      if (result.data.deletedVersion !== intent.base) return UNKNOWN;
    }
    if (result?.ok) {
      report(intent, result);
      // Every success but a delete of a document already gone (handled above) names its version.
      return { kind: "committed", version: result.data.version! };
    }
    if (result && !result.ok && result.error.code === "request_capacity") return capacity(result.error, false);
    if (result && !result.ok && result.error.code === "deletions_held") {
      const { deletions = 0, baseline = 0 } = result.error;
      try {
        options.onDeletionsHeld?.({ requestId: intent.requestId, target: intent.target, deletions, baseline });
      } catch {
        // Reporting never changes the outcome.
      }
      return { kind: "refused", code: DELETIONS_HELD_REFUSAL_CODE, message: result.error.message, executed: false };
    }
    // The carrier refuses a malformed identity, binding or via token before sending, so a 400
    // here, and any invalid_input, is the host's schema refusing this exact document (were the
    // via grammar ever to drift from the host's, every write would land here: the golden
    // exchanges pin it). That is deterministic:
    // resending or looking it up again can only repeat it, so it is a terminal refusal. It was
    // refused before dispatch, so it settles nothing once a lookup says an earlier delivery is
    // held (pending), which only a host that changed its verdict could have admitted.
    if (row.answer === "400") {
      const code = (answer.body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
      return { kind: "refused", code: typeof code?.code === "string" ? code.code : "invalid_input", message: typeof code?.message === "string" ? code.message : "The host refused the request as malformed; nothing was written.", executed: false };
    }
    // Unrecorded here (the settled header is not read): the host also answers it before reserving,
    // for an identity another request or principal holds, so it may be about this attempt only.
    if (result && !result.ok && result.error.code === "invalid_input") return { kind: "refused", code: "invalid_input", message: withFindings(result.error.message, report(intent, result)), executed: "unknown" };
    const settled = answer.headers.get("X-Superbee-Write-Settled") === intent.requestId;
    const lookupRecorded = async (): Promise<Outcome> => {
      try {
        const recorded = await lookupIntent(intent);
        return recorded === null || recorded.kind === "pending" ? UNKNOWN : recorded;
      } catch {
        return UNKNOWN;
      }
    };
    switch (row.recorded) {
      case "yes":
        return settleRecorded(intent, result as WriteFailure);
      case "settled-only":
        // A create-only write that found the document is a conflict whether or not it was recorded.
        if ((result as WriteFailure).error.code === "document_exists" && intent.base === null) return servedHead(intent);
        // The header says the answer is recorded, not that the write never applied: a refusal
        // settles here only when it also says `not_applied`, as a recorded one must on lookup.
        return settled && (result as WriteFailure).error.writeState === "not_applied" ? settleRecorded(intent, result as WriteFailure) : lookupRecorded();
      case "no":
        return row.code ? denial(row.code, result?.ok === false ? result.error.message : "The host refused the request before dispatch.") : UNKNOWN;
      default:
        return row.code ? denial(row.code, "The host denied the request.", "unknown") : UNKNOWN;
    }
  }

  return {
    settlement: WHOLE_DOCUMENT_SETTLEMENT,
    submit,
    async lookup(requestId: string): Promise<Outcome | LookupPending | null> {
      const intent = await options.intentFor(requestId);
      if (!intent) throw new HostedOutcomeError("unavailable");
      return lookupIntent(intent);
    },
  };
}
