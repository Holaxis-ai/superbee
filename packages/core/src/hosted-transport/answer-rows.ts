/**
 * The hosted answer grammar, once: how every identified-write answer, every outcome-lookup
 * answer and every read-route answer is classified, whichever client sent the request. The
 * browser editor's body delivery and the CLI's whole-document sync read these same tables, so
 * "recorded", "unknown" and "absent past retention" mean one thing in both.
 *
 * The update rows are hosted's browser table plus the sync quota rows (`request_capacity`),
 * which only the `/sync/v1` routes answer. Until the hosted browser imports this module, hosted's golden exchanges
 * (`test/fixtures/hosted-transport/`, produced from the hosted encoders) pin that these rows
 * classify exactly what the host emits.
 *
 * The rows keep three facts apart: a refusal the host recorded under the request identity is
 * definitive; a refusal answered before dispatch is definitive but unrecorded; and anything the
 * host may have applied without saying so is unknown. Only two refusal codes reach the shared
 * primitive's authorization set and pause the store: `AUTH_REQUIRED` (the carrier denied the
 * request) and `PERMISSION_DENIED` (the host refused the caller's access to the bundle).
 */

import { decodeBlobWriteResult, isBlobWriteExpected, type BlobWriteExpected, type BlobWriteSuccess, type BlobWriteFailure, type BlobWriteResult } from "../blob-contract.js";
import { isWriteRequestId } from "../write-identity.js";
import { isContentVersion } from "../version-transport.js";
import { stripHostText } from "../host-text.js";
import type { Version } from "../types.js";
import type { HostedAnswer } from "./carrier.js";

/** A refusal code the shared primitive treats as lost authorization, pausing the store. */
export type AuthorizationCode = "AUTH_REQUIRED" | "PERMISSION_DENIED";

/**
 * The refusal codes of a sync quota the host enforces on identified writes (`request_capacity`),
 * one per scope it names: the person's rolling daily bound in this bundle, or the bundle's own
 * bound. The shared primitive counts both as pausing refusals, so the store pauses with nothing
 * lost and `resume` requeues the refused intents once the quota resets.
 */
export const CAPACITY_REFUSAL_CODES = Object.freeze({ principal: "REQUEST_CAPACITY_PRINCIPAL", bundle: "REQUEST_CAPACITY_BUNDLE" } as const);
export type CapacityScope = keyof typeof CAPACITY_REFUSAL_CODES;

/**
 * The refusal code of the host's mass-delete hold (`428 deletions_held`): a delete that would take
 * over half of the bundle's documents within 24 hours, counted over every person and checkout. It
 * never pauses: only a person's typed acknowledgment releases it, never time or a plain resend.
 */
export const DELETIONS_HELD_REFUSAL_CODE = "DELETIONS_HELD";

/** The quota scope a refused outcome names, or `null` when it is not a capacity refusal. */
export function capacityScopeOf(outcome: { kind: string; code?: string }): CapacityScope | null {
  if (outcome.kind !== "refused") return null;
  if (outcome.code === CAPACITY_REFUSAL_CODES.principal) return "principal";
  if (outcome.code === CAPACITY_REFUSAL_CODES.bundle) return "bundle";
  return null;
}

/**
 * One identified-write answer and how the shared primitive sees it. `answer` names the hosted
 * answer: the status, and for a `200` the definitive refusal code, `ok`, or `other` for a code,
 * shape or size the client does not admit. `recorded` says whether the host holds the answer
 * under the request identity: always, never (refused before dispatch), only when the settled
 * header names the request, maybe (the write may have left), or unknown. `outcome` is the shared
 * outcome kind once the answer is recorded. `code` is the authorization code a refusal carries
 * when the host's own code must not reach the primitive.
 */
export type UpdateAnswerRow = Readonly<{
  answer: string;
  recorded: "yes" | "no" | "settled-only" | "maybe" | "unknown";
  outcome: "committed" | "conflict" | "refused" | "unknown";
  code?: AuthorizationCode;
}>;

export const UPDATE_ANSWER_ROWS: readonly UpdateAnswerRow[] = Object.freeze([
  { answer: "200 ok", recorded: "yes", outcome: "committed" },
  { answer: "200 version_conflict", recorded: "yes", outcome: "conflict" },
  { answer: "200 document_not_found", recorded: "yes", outcome: "conflict" },
  { answer: "200 validation_failed", recorded: "yes", outcome: "refused" },
  { answer: "200 body_edit_mismatch", recorded: "yes", outcome: "refused" },
  { answer: "200 invalid_input", recorded: "settled-only", outcome: "refused" },
  { answer: "200 insufficient_scope", recorded: "no", outcome: "refused", code: "PERMISSION_DENIED" },
  { answer: "200 bundle_not_found", recorded: "no", outcome: "refused", code: "PERMISSION_DENIED" },
  { answer: "200 access_denied", recorded: "no", outcome: "refused", code: "PERMISSION_DENIED" },
  { answer: "200 backend_unavailable", recorded: "settled-only", outcome: "refused" },
  { answer: "200 concurrent_change", recorded: "settled-only", outcome: "refused" },
  { answer: "200 internal_error", recorded: "settled-only", outcome: "refused" },
  { answer: "200 deadline_exceeded", recorded: "settled-only", outcome: "refused" },
  { answer: "200 cancelled", recorded: "settled-only", outcome: "refused" },
  // The remaining not_applied codes of the write schema: definitive once recorded, like the transient ones.
  { answer: "200 result_too_large", recorded: "settled-only", outcome: "refused" },
  { answer: "200 field_action_refused", recorded: "settled-only", outcome: "refused" },
  // A model change the host's compatibility check refused (designs/hosted-model-evolution.md 4.6).
  { answer: "200 definition_incompatible", recorded: "settled-only", outcome: "refused" },
  { answer: "200 document_exists", recorded: "settled-only", outcome: "refused" },
  { answer: "200 candidate_unavailable", recorded: "settled-only", outcome: "refused" },
  { answer: "200 candidate_recovery_unavailable", recorded: "settled-only", outcome: "refused" },
  // A create whose id is not canonical, or folds onto a stored document's id (hosted kernel,
  // tasks/canonical-document-ids-across-surfaces): definitive, like the rows above.
  { answer: "200 document_id_not_canonical", recorded: "settled-only", outcome: "refused" },
  { answer: "200 document_id_collision", recorded: "settled-only", outcome: "refused" },
  // The sync quota, refused before dispatch; the row's outcome code is chosen by the scope the answer names.
  { answer: "200 request_capacity", recorded: "no", outcome: "refused" },
  { answer: "429 request_capacity", recorded: "no", outcome: "refused" },
  // The mass-delete hold, refused before dispatch on a delete; not pausing (see DELETIONS_HELD_REFUSAL_CODE).
  { answer: "428 deletions_held", recorded: "no", outcome: "refused" },
  // A blob create whose path folds onto an existing document or blob path (blob writes only):
  // refused before anything is written and not recorded under the identity, like the quota.
  { answer: "200 path_collision", recorded: "no", outcome: "refused" },
  { answer: "200 write_outcome_unknown", recorded: "maybe", outcome: "unknown" },
  { answer: "200 other", recorded: "unknown", outcome: "unknown" },
  { answer: "400", recorded: "no", outcome: "unknown" },
  { answer: "401 not_applied", recorded: "no", outcome: "refused", code: "AUTH_REQUIRED" },
  { answer: "401 write_outcome_unknown", recorded: "maybe", outcome: "unknown" },
  { answer: "401 other", recorded: "unknown", outcome: "refused", code: "AUTH_REQUIRED" },
  { answer: "403", recorded: "no", outcome: "refused", code: "AUTH_REQUIRED" },
  { answer: "503", recorded: "maybe", outcome: "unknown" },
  { answer: "other status", recorded: "unknown", outcome: "unknown" },
  { answer: "not sent", recorded: "no", outcome: "refused", code: "AUTH_REQUIRED" },
  { answer: "carrier", recorded: "maybe", outcome: "unknown" },
]);

/**
 * One outcome-lookup answer and what the shared primitive receives: `null` says the host never
 * recorded the identity, `pending` that it holds a claim without a result (a delivery was
 * admitted and may still commit), an outcome is the recorded evidence,
 * and `throws` leaves the intent recoverable because the evidence was unavailable. `absent` past
 * the host's retention window, less the skew margin, is `unknown` rather than `null`: an expired
 * identity looks absent, and absence must never let an old intent be resubmitted as if never
 * delivered.
 */
export type OutcomeAnswerRow = Readonly<{
  answer: string;
  result: "null" | "pending" | "committed" | "recorded" | "unknown" | "throws";
}>;

export const OUTCOME_ANSWER_ROWS: readonly OutcomeAnswerRow[] = Object.freeze([
  { answer: "200 absent", result: "null" },
  { answer: "200 absent past retention", result: "unknown" },
  { answer: "200 pending", result: "pending" },
  { answer: "200 committed", result: "committed" },
  { answer: "200 refused", result: "recorded" },
  { answer: "200 committed contradiction", result: "throws" },
  { answer: "400", result: "throws" },
  { answer: "401", result: "throws" },
  { answer: "403", result: "throws" },
  { answer: "503", result: "throws" },
  { answer: "malformed", result: "throws" },
  { answer: "carrier", result: "throws" },
]);

/**
 * One read-route answer (capabilities, heads, snapshot, document read) and what the working
 * copy's pull sees. `admitted` is decoded; `not-modified` is a heads `304`; `truncated` is a
 * snapshot that ended before its terminator, which the pull re-requests; `authority` is a
 * refusal about the bundle or the caller, surfaced with the host's status and code; `offline`
 * says nothing about the bundle (a `503`) and pauses the pull as a carrier failure; `restart`
 * is a page the host refused because the bundle moved since the first page pinned it, so the
 * reader starts the listing again from the first page (a snapshot reports it as truncation).
 * A `page` answer is one page of a paged listing that names the next; the reader follows it.
 */
export type ReadAnswerRow = Readonly<{
  answer: string;
  result: "admitted" | "not-modified" | "truncated" | "authority" | "offline" | "restart";
}>;

export const READ_ANSWER_ROWS: readonly ReadAnswerRow[] = Object.freeze([
  { answer: "capabilities 200", result: "admitted" },
  { answer: "heads 200", result: "admitted" },
  { answer: "heads 304", result: "not-modified" },
  { answer: "heads 200 page", result: "admitted" },
  { answer: "snapshot 200 complete", result: "admitted" },
  { answer: "snapshot 200 page", result: "admitted" },
  { answer: "snapshot 200 truncated", result: "truncated" },
  { answer: "refusal 409 concurrent_change", result: "restart" },
  { answer: "refusal 400 invalid_input", result: "authority" },
  { answer: "refusal 401 unauthenticated", result: "authority" },
  { answer: "refusal 404 bundle_not_found", result: "authority" },
  { answer: "refusal 422 result_too_large", result: "authority" },
  { answer: "refusal 422 validation_failed", result: "authority" },
  { answer: "refusal 503 backend_unavailable", result: "offline" },
]);

// ── the operation result envelope ──────────────────────────────────────────────────────────

/** The codes a write refusal may carry: the hosted write schema's closed set. */
export const WRITE_ERROR_CODES = Object.freeze([
  "field_action_refused",
  "invalid_input",
  "insufficient_scope",
  "bundle_not_found",
  "backend_unavailable",
  "document_not_found",
  "document_exists",
  "version_conflict",
  "body_edit_mismatch",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "concurrent_change",
  "write_outcome_unknown",
  "internal_error",
  "candidate_unavailable",
  "candidate_recovery_unavailable",
  "document_id_not_canonical",
  "document_id_collision",
  "request_capacity",
  "deletions_held",
  "definition_incompatible",
] as const);
export type WriteErrorCode = (typeof WRITE_ERROR_CODES)[number];

/** The whole-document delete: its success names the tombstone as `version`, and the version that left. */
export const DELETE_OPERATION_ID = "documents.delete.v1";

/**
 * What a saved write registered as links, from the host's own parse of the stored document:
 * `count` links in all, pointing at `targets` (distinct document ids, a bounded list), and
 * `truncated` when the host left targets out.
 */
export type WriteLinks = { readonly count: number; readonly targets: readonly string[]; readonly truncated?: boolean };
/** A finding the host reports on a saved write that did not block it: its code, never its text. */
export type WriteWarning = { readonly code: string; readonly severity: "error" | "warning"; readonly field?: string };
/** The Kind's description of an enum value the write set. */
export type WriteGuidance = { readonly field: string; readonly value: string; readonly description: string };
/** What a refused input got wrong: the input path (keys and positions) and a fixed message. */
export type WriteInputIssue = { readonly path: string; readonly message: string };
/** One finding of a refusal's `diagnostics`: a stable code; the rest as the host sent it. */
export type WriteDiagnosticItem = {
  readonly code: string;
  readonly severity?: string;
  readonly message?: string;
  readonly location?: unknown;
  readonly kindId?: string;
  readonly [detail: string]: unknown;
};
/** A refusal's findings (`validation_failed`), carried as the host sent them. */
export type WriteDiagnostics = { readonly version: number; readonly items: readonly WriteDiagnosticItem[]; readonly truncated?: boolean; readonly [detail: string]: unknown };

export type WriteSuccess = {
  ok: true;
  operationId: string;
  /**
   * `version` is what committed: the document's new version, or for a delete the tombstone
   * version. A delete's data alone also carries `deletedVersion` (the version that left, which
   * is the request's `expectedVersion`) and `deleted: true`; `changed: false` there says the
   * document had already left at exactly that base, and `version` names that deletion. A delete
   * success with `changed: false` may instead carry neither `version` nor `deletedVersion`: the
   * document was already gone and the host names no removal.
   *
   * `links`, `warnings` and `guidance` are the host's report on a saved write, when it sends one
   * (hosted's write report). They are informational: present only when well formed, and never
   * part of whether the write is admitted.
   */
  data: {
    bundleId: string;
    documentId: string;
    /** Absent only on a delete of a document already gone that names no removal. */
    version?: Version;
    changed: boolean;
    scope?: unknown;
    deletedVersion?: Version;
    deleted?: true;
    links?: WriteLinks;
    warnings?: readonly WriteWarning[];
    guidance?: readonly WriteGuidance[];
  };
};
export type WriteFailure = {
  ok: false;
  operationId: string;
  error: {
    code: WriteErrorCode;
    message: string;
    retryable: false;
    writeState: "not_applied" | "unknown";
    currentVersion?: Version;
    /** On `request_capacity` only: which bound refused. */
    scope?: CapacityScope;
    /** On `request_capacity` only, when the host states it: when the bound admits writes again (ISO instant). */
    resetAt?: string;
    /** On `deletions_held` only: the bundle's deletions in 24 hours with this one, and the documents it held when that window opened. */
    deletions?: number;
    baseline?: number;
    /**
     * On `definition_incompatible` only: the host's compatibility findings, carried as sent and
     * read leniently by {@link definitionFindingsText} (as `fieldActionDetails` is carried), so a
     * field the host adds later never makes the recorded refusal unreadable.
     */
    definitionDetails?: unknown;
    /** On `validation_failed`: the findings, carried as sent when they read as a finding set. */
    diagnostics?: WriteDiagnostics;
    /** On `invalid_input`: what the input got wrong, when the host names it. */
    inputIssues?: readonly WriteInputIssue[];
    /** Other detail blocks the host may send (`fieldActionDetails`, `candidate`, ...), carried but not read here. */
    fieldActionDetails?: unknown;
    candidate?: unknown;
    retentionUnavailable?: unknown;
  };
};
export type WriteResult = WriteSuccess | WriteFailure;

/** At most this many documents are named per finding in {@link definitionFindingsText}; the count says the rest. */
const FINDING_IDS_SHOWN = 5;
/** The bound on the findings text: the refusal message is journaled, so it stays small. */
export const DEFINITION_FINDINGS_TEXT_BYTES = 2048;

/** One part of a finding as text to show: host text, stripped of control and format characters; absent when not short text. */
const findingText = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > 256) return undefined;
  const text = stripHostText(value, 256);
  return text.length > 0 ? text : undefined;
};

/**
 * A model-change refusal's findings (`definitionDetails`) as text a person reads: one clause per
 * finding, naming the rule, the Kind's type and field, the core code, and up to five documents
 * with the full count, within {@link DEFINITION_FINDINGS_TEXT_BYTES}. Read leniently: a finding
 * without a rule, or a part that is not short text, is left out; anything else the host sends is
 * ignored. Empty when nothing is readable. The findings carry no values, bodies or authors, so
 * neither does this.
 */
export function definitionFindingsText(details: unknown): string {
  const findings = isRecord(details) && Array.isArray(details.findings) ? details.findings : [];
  const clauses: string[] = [];
  for (const finding of findings) {
    if (!isRecord(finding)) continue;
    const rule = findingText(finding.rule);
    if (!rule) continue;
    const type = findingText(finding.type);
    const conventionId = findingText(finding.conventionId);
    const field = findingText(finding.field);
    const detail = findingText(finding.detail);
    const where = [type ? `Kind '${type}'` : conventionId ? `'${conventionId}'` : "", field ? `field '${field}'` : ""].filter(Boolean).join(" ");
    const instances = isRecord(finding.instances) ? finding.instances : undefined;
    const total = instances && Number.isSafeInteger(instances.count) && (instances.count as number) > 0 ? (instances.count as number) : 0;
    const ids = instances && Array.isArray(instances.ids) ? instances.ids.map(findingText).filter((id): id is string => id !== undefined) : [];
    const shown = ids.slice(0, FINDING_IDS_SHOWN);
    const documents = total > 0 ? `: ${total} document${total === 1 ? "" : "s"}${shown.length > 0 ? `, ${shown.join(", ")}${total > shown.length ? ", ..." : ""}` : ""}` : "";
    clauses.push(`${rule}${where ? ` on ${where}` : ""}${detail ? ` (${detail})` : ""}${documents}`);
  }
  const more = isRecord(details) && details.truncated === true;
  let text = "";
  for (const [index, clause] of clauses.entries()) {
    const next = text === "" ? clause : `${text}; ${clause}`;
    const rest = clauses.length - index;
    if (new TextEncoder().encode(next).byteLength > DEFINITION_FINDINGS_TEXT_BYTES - 32) {
      // One clause alone can pass the bound (every part at the host's 256): it is cut, not dropped.
      return text === "" ? `${clause.slice(0, 512)}...${rest > 1 ? `; and ${rest - 1} more` : ""}` : `${text}; and ${rest} more`;
    }
    text = next;
  }
  return more && text !== "" ? `${text}; and more` : text;
}

/**
 * What the host reported with one write's answer, made safe to show: the saved write's report
 * (`links`, `warnings`, `guidance`) or a refusal's findings (`diagnostics` items, `inputIssues`).
 * Every string is host text through {@link stripHostText}, and every list is bounded, so a
 * client can print it or keep it as data without trusting the host's bytes.
 */
export type HostedWriteFindings = {
  readonly links?: WriteLinks;
  readonly warnings?: readonly WriteWarning[];
  readonly guidance?: readonly WriteGuidance[];
  readonly diagnostics?: readonly { readonly code: string; readonly severity?: string; readonly message?: string; readonly kindId?: string; readonly field?: string }[];
  readonly inputIssues?: readonly WriteInputIssue[];
};

/** At most this many entries of each list are kept in {@link HostedWriteFindings}. */
export const HOSTED_FINDINGS_SHOWN = 16;

const shown = <T>(items: readonly T[] | undefined, read: (item: T) => T | undefined, bound = HOSTED_FINDINGS_SHOWN): T[] =>
  (items ?? []).slice(0, bound).flatMap((item) => {
    const kept = read(item);
    return kept === undefined ? [] : [kept];
  });
const hostText = (value: unknown, max = 256): string | undefined => (typeof value === "string" ? stripHostText(value, max) || undefined : undefined);

/**
 * The findings a write's answer carried ({@link HostedWriteFindings}), from a success's `data`
 * or a refusal's `error`; undefined when it carried none (an older host sends none).
 */
export function hostedWriteFindings(result: WriteResult): HostedWriteFindings | undefined {
  const out: { -readonly [K in keyof HostedWriteFindings]: HostedWriteFindings[K] } = {};
  if (result.ok) {
    const { links, warnings, guidance } = result.data;
    if (links) {
      const targets = shown(links.targets, (target) => hostText(target), 64);
      out.links = { count: links.count, targets, ...(links.truncated || targets.length < links.targets.length ? { truncated: true } : {}) };
    }
    const kept = shown(warnings, (w) => {
      const code = hostText(w.code, 64);
      const field = hostText(w.field);
      return code ? { code, severity: w.severity, ...(field ? { field } : {}) } : undefined;
    });
    if (kept.length) out.warnings = kept;
    const described = shown(guidance, (g) => {
      const [field, value, description] = [hostText(g.field), hostText(g.value), hostText(g.description, 1024)];
      return field && value && description ? { field, value, description } : undefined;
    });
    if (described.length) out.guidance = described;
  } else {
    const items = shown(result.error.diagnostics?.items, (item) => item).flatMap((item) => {
      const code = hostText(item.code, 64);
      if (!code) return [];
      const location = item.location as { name?: unknown } | undefined;
      const [severity, message, kindId, field] = [hostText(item.severity, 16), hostText(item.message, 512), hostText(item.kindId), hostText(typeof location === "object" && location !== null ? location.name : undefined)];
      return [{ code, ...(severity ? { severity } : {}), ...(message ? { message } : {}), ...(kindId ? { kindId } : {}), ...(field ? { field } : {}) }];
    });
    if (items.length) out.diagnostics = items;
    const issues = shown(result.error.inputIssues, (issue) => {
      const [path, message] = [hostText(issue.path), hostText(issue.message, 512)];
      return path !== undefined && message ? { path, message } : undefined;
    });
    if (issues.length) out.inputIssues = issues;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A refusal's findings as one clause a person reads, appended to the refusal message: each
 * diagnostic's code, field and message, then each input issue's path and message, within
 * {@link DEFINITION_FINDINGS_TEXT_BYTES}. Empty when there are none.
 */
export function refusalFindingsText(findings: HostedWriteFindings | undefined): string {
  const clauses = [
    ...(findings?.diagnostics ?? []).map((d) => `${d.code}${d.field ? ` on field '${d.field}'` : ""}${d.message ? ` (${d.message})` : ""}`),
    ...(findings?.inputIssues ?? []).map((issue) => `${issue.path || "input"}: ${issue.message}`),
  ];
  let text = "";
  for (const [index, clause] of clauses.entries()) {
    const next = text === "" ? clause : `${text}; ${clause}`;
    if (new TextEncoder().encode(next).byteLength > DEFINITION_FINDINGS_TEXT_BYTES - 32) {
      const kept = text === "" ? `${clause.slice(0, 512)}...` : text;
      const rest = clauses.length - index - (text === "" ? 1 : 0);
      return rest > 0 ? `${kept}; and ${rest} more` : kept;
    }
    text = next;
  }
  return text;
}

export class HostedAnswerError extends Error {
  override readonly name = "HostedAnswerError";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every((key) => allowed.includes(key));
/** The receipt fields this client reads, and carries; any other key a host adds is ignored. */
const DATA_KEYS = ["bundleId", "documentId", "version", "changed", "scope"] as const;
const DELETE_DATA_KEYS = [...DATA_KEYS, "deletedVersion", "deleted"] as const;
/** The refusal fields this client reads or carries; any other key a host adds is ignored. */
const ERROR_KEYS = ["code", "message", "retryable", "writeState", "currentVersion", "fieldActionDetails", "definitionDetails", "candidate", "retentionUnavailable", "scope", "resetAt", "deletions", "baseline"] as const;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1;
/** `value`'s own `keys`, those present, copied: what the client carries, never a key it does not know. */
const pick = (value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(value, key) && value[key] !== undefined) picked[key] = value[key];
  return picked;
};
const isText = (value: unknown): value is string => typeof value === "string";
/** The well-formed items of a report list, each as its typed copy; an item that is not one is left out. */
function listOf<T>(value: unknown, item: (entry: Record<string, unknown>) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.flatMap((entry) => {
    const read = isRecord(entry) ? item(entry) : undefined;
    return read === undefined ? [] : [read];
  });
  return items;
}
function writeLinks(value: unknown): WriteLinks | undefined {
  if (!isRecord(value) || !Number.isSafeInteger(value.count) || (value.count as number) < 0 || !Array.isArray(value.targets) || !value.targets.every(isText)) return undefined;
  if (value.truncated !== undefined && typeof value.truncated !== "boolean") return undefined;
  return { count: value.count as number, targets: [...(value.targets as string[])], ...(value.truncated !== undefined ? { truncated: value.truncated as boolean } : {}) };
}
const writeWarning = (entry: Record<string, unknown>): WriteWarning | undefined =>
  isText(entry.code) && (entry.severity === "error" || entry.severity === "warning") && (entry.field === undefined || isText(entry.field))
    ? { code: entry.code, severity: entry.severity, ...(entry.field !== undefined ? { field: entry.field as string } : {}) }
    : undefined;
const writeGuidance = (entry: Record<string, unknown>): WriteGuidance | undefined =>
  isText(entry.field) && isText(entry.value) && isText(entry.description) ? { field: entry.field, value: entry.value, description: entry.description } : undefined;
const inputIssue = (entry: Record<string, unknown>): WriteInputIssue | undefined =>
  isText(entry.path) && isText(entry.message) ? { path: entry.path, message: entry.message } : undefined;
/** A refusal's findings as sent, when they read as a finding set (a version and items that each name a code). */
const writeDiagnostics = (value: unknown): WriteDiagnostics | undefined =>
  isRecord(value) && Number.isSafeInteger(value.version) && Array.isArray(value.items) && value.items.every((item) => isRecord(item) && isText(item.code))
    ? (value as WriteDiagnostics)
    : undefined;
/** The report a saved write may carry beside its receipt, each part only when well formed. */
function writeReport(data: Record<string, unknown>): Pick<WriteSuccess["data"], "links" | "warnings" | "guidance"> {
  const links = writeLinks(data.links);
  const warnings = listOf(data.warnings, writeWarning);
  const guidance = listOf(data.guidance, writeGuidance);
  return { ...(links ? { links } : {}), ...(warnings?.length ? { warnings } : {}), ...(guidance?.length ? { guidance } : {}) };
}
/**
 * A write operation's result envelope, admitted or refused as one: the operation it answers,
 * the document it names, and a success with a content version or a refusal with a known code
 * and write state. A refusal's detail blocks (diagnostics, corrective details) are carried but
 * not interpreted here. `write_outcome_unknown` must say its write state is unknown.
 *
 * A tolerant reader: a key this client does not know, at the top level, in the receipt or in
 * the refusal, is ignored and not carried, so a host can add fields without breaking a client
 * that predates them. Every field the client reads is still checked, and a known field in the
 * wrong place (a delete's `deletedVersion` on another write, `data` beside `error`, a capacity
 * `scope` on another refusal) still refuses the envelope. The saved-write report (`links`,
 * `warnings`, `guidance`) and a refusal's `diagnostics` and `inputIssues` are informational:
 * kept when well formed, left out when not, and never part of whether a write is admitted.
 */
export function parseWriteResult(raw: unknown, expected: { operationIds: readonly string[]; documentId: string; bundleId?: string }): WriteResult {
  const refuse = () => new HostedAnswerError("the write result envelope is not one the client admits");
  if (!isRecord(raw) || typeof raw.operationId !== "string" || !expected.operationIds.includes(raw.operationId)) throw refuse();
  const { operationId } = raw as { operationId: string };
  if (raw.ok === true) {
    const data = raw.data;
    // A delete's success, and only a delete's, names the version that left and says it left.
    const deletion = operationId === DELETE_OPERATION_ID;
    // Or a delete of a document already gone, which names no removal: no versions at all.
    const gone = deletion && isRecord(data) && data.changed === false && data.version === undefined && data.deletedVersion === undefined;
    if (raw.error !== undefined || !isRecord(data) || typeof data.bundleId !== "string" || data.bundleId.length === 0 ||
        data.documentId !== expected.documentId || (expected.bundleId !== undefined && data.bundleId !== expected.bundleId) ||
        (!gone && !isContentVersion(data.version)) || typeof data.changed !== "boolean" ||
        (deletion ? (!gone && !isContentVersion(data.deletedVersion)) || data.deleted !== true : data.deletedVersion !== undefined || data.deleted !== undefined)) throw refuse();
    const accepted = pick(data, deletion ? DELETE_DATA_KEYS : DATA_KEYS) as WriteSuccess["data"];
    return { ok: true, operationId, data: { ...accepted, ...writeReport(data) } };
  }
  if (raw.ok !== false) throw refuse();
  const error = raw.error;
  if (raw.data !== undefined || !isRecord(error) || !(WRITE_ERROR_CODES as readonly unknown[]).includes(error.code) ||
      typeof error.message !== "string" || error.retryable !== false || (error.writeState !== "not_applied" && error.writeState !== "unknown") ||
      (error.currentVersion !== undefined && !isContentVersion(error.currentVersion)) ||
      (error.code === "write_outcome_unknown" && error.writeState !== "unknown") ||
      (error.code === "request_capacity"
        ? (error.scope !== "principal" && error.scope !== "bundle") || error.writeState !== "not_applied" || (error.resetAt !== undefined && (typeof error.resetAt !== "string" || !Number.isFinite(Date.parse(error.resetAt))))
        : error.scope !== undefined || error.resetAt !== undefined) ||
      (error.code === "deletions_held"
        ? operationId !== DELETE_OPERATION_ID || error.writeState !== "not_applied" || !count(error.deletions) || !count(error.baseline)
        : error.deletions !== undefined || error.baseline !== undefined) ||
      // A model-change refusal says nothing was applied; its findings ride on it alone.
      (error.code === "definition_incompatible" && error.writeState !== "not_applied") ||
      (error.definitionDetails !== undefined && error.code !== "definition_incompatible")) throw refuse();
  const diagnostics = writeDiagnostics(error.diagnostics);
  const inputIssues = listOf(error.inputIssues, inputIssue);
  return {
    ok: false,
    operationId,
    error: {
      ...(pick(error, ERROR_KEYS) as WriteFailure["error"]),
      ...(diagnostics ? { diagnostics } : {}),
      ...(inputIssues?.length ? { inputIssues } : {}),
    },
  };
}

// ── classifying an identified-write answer ─────────────────────────────────────────────────

/** The refusals answered before dispatch, by status: the sync quota, and the mass-delete hold. */
const BEFORE_DISPATCH = new Map<number, { code: WriteErrorCode; lenient: boolean }>([
  [429, { code: "request_capacity", lenient: true }],
  [428, { code: "deletions_held", lenient: false }],
]);

const rowsByAnswer = new Map(UPDATE_ANSWER_ROWS.map((row) => [row.answer, row]));

/** The row named `answer`; every name this module uses is in the table. */
export function updateRow(answer: string): UpdateAnswerRow {
  const row = rowsByAnswer.get(answer);
  if (!row) throw new RangeError(`no update answer row '${answer}'`);
  return row;
}

/** The row an identified-write answer falls under, and the validated envelope when it carries one. */
export function classifyWriteAnswer(
  answer: HostedAnswer,
  expected: { operationIds: readonly string[]; documentId: string; bundleId?: string },
): { row: UpdateAnswerRow; result?: WriteResult } {
  const { status, body } = answer;
  if (status === 200) {
    // The legacy denial is outside the canonical result schema, so it is read before it.
    const legacy = body as { ok?: unknown; error?: { code?: unknown } } | undefined;
    if (legacy?.ok === false && legacy.error?.code === "access_denied") return { row: updateRow("200 access_denied") };
    let result: WriteResult;
    try {
      result = parseWriteResult(body, expected);
    } catch {
      return { row: updateRow("200 other") };
    }
    if (result.ok) return { row: updateRow("200 ok"), result };
    return { row: rowsByAnswer.get(`200 ${result.error.code}`) ?? updateRow("200 other"), result };
  }
  return classifyCarrierWriteAnswer(answer, (error) => parseWriteResult({ ok: false, operationId: expected.operationIds[0], error }, expected));
}

/** Status rows are shared across identified operation families; each family validates its own
 * operation result when a before-dispatch refusal carries one. */
function classifyCarrierWriteAnswer<T>(
  answer: HostedAnswer,
  parseRefusal: (error: Record<string, unknown>) => T,
): { row: UpdateAnswerRow; result?: T } {
  const { status, body } = answer;
  if (status === 400) return { row: updateRow("400") };
  if (status === 401) {
    const error = (body as { error?: { code?: unknown; writeState?: unknown } } | undefined)?.error;
    if (error?.writeState === "not_applied") return { row: updateRow("401 not_applied") };
    if (error?.code === "write_outcome_unknown") return { row: updateRow("401 write_outcome_unknown") };
    return { row: updateRow("401 other") };
  }
  if (status === 403) return { row: updateRow("403") };
  // The refusals the host answers before dispatch, each with its own status and code. The
  // capacity refusal is read leniently (its early hosts left fields out); the mass-delete hold is
  // parsed exactly as the host sends it, so a 428 that does not say it applied nothing is not one.
  const beforeDispatch = BEFORE_DISPATCH.get(status);
  if (beforeDispatch) {
    const error = (body as { error?: unknown } | undefined)?.error;
    if (!isRecord(error) || error.code !== beforeDispatch.code) return { row: updateRow("other status") };
    try {
      const sent = beforeDispatch.lenient ? { retryable: false, writeState: "not_applied", message: "", ...error } : error;
      return { row: updateRow(`${status} ${beforeDispatch.code}`), result: parseRefusal(sent) };
    } catch {
      return { row: updateRow("other status") };
    }
  }
  if (status === 503) return { row: updateRow("503") };
  return { row: updateRow("other status") };
}

// ── the outcome lookup answer ──────────────────────────────────────────────────────────────

/** Why an outcome lookup could not produce evidence; the primitive counts it as a failed lookup. */
export class HostedOutcomeError extends Error {
  override readonly name = "HostedOutcomeError";
  readonly reason: "refused" | "malformed" | "contradiction" | "unavailable";
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(reason: "refused" | "malformed" | "contradiction" | "unavailable", status?: number, code?: string) {
    super(status === undefined ? reason : `${reason}: ${status}${code ? ` ${code}` : ""}`);
    this.reason = reason;
    this.status = status;
    this.code = code;
  }
}

/** A decoded outcome answer: one of the four observations the route makes. */
export type OutcomeAnswer =
  | { status: "absent" }
  | { status: "pending" }
  /** `content` is the committed bytes; `null` for a delete alone, whose tombstone has no bytes. */
  | { status: "committed"; result: WriteSuccess; content: { version: Version; bytes: Uint8Array } | null }
  | { status: "refused"; result: WriteFailure };

/** An outcome answer carries the committed document's exact bytes under this bound. */
export const OUTCOME_CONTENT_BYTES = 1024 * 1024;

/** The bytes a canonical base64 string encodes, refused when it is not one or exceeds `maximum`. */
function decodeBase64(text: string, maximum: number): Uint8Array {
  if (text.length > 4 * Math.ceil(maximum / 3) || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text))
    throw new HostedOutcomeError("malformed");
  const binary = atob(text);
  if (binary.length > maximum) throw new HostedOutcomeError("malformed");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * The lookup route's `200` answer, admitted or refused as one: `schemaVersion` 1, the request
 * identity and binding it answers for, and one status. A committed answer carries the original
 * validated success and the committed document's exact bytes as base64 at the receipt's
 * version (a delete's carries none: a tombstone has no bytes); a refused answer carries the
 * original definitive failure. Anything else, including a
 * stored result whose write state is not definitive, is malformed evidence.
 */
export function decodeOutcomeAnswer(
  value: unknown,
  expected: { requestId: string; binding: string; bundleId: string; documentId: string; operationIds: readonly string[] },
): OutcomeAnswer {
  const malformed = () => new HostedOutcomeError("malformed");
  if (!isRecord(value)) throw malformed();
  const body = value;
  if (body.schemaVersion !== 1 || body.requestId !== expected.requestId || body.binding !== expected.binding) throw malformed();
  const result = (): WriteResult => {
    try {
      return parseWriteResult(body.result, { operationIds: expected.operationIds, documentId: expected.documentId, bundleId: expected.bundleId });
    } catch {
      throw malformed();
    }
  };
  const observation = body.status;
  if (observation === "absent" || observation === "pending") {
    if (body.result !== undefined || body.content !== undefined) throw malformed();
    return { status: observation };
  }
  switch (observation) {
    case "committed": {
      const parsed = result();
      // A committed delete carries the recorded result and no content: nothing it committed has bytes.
      if (parsed.ok && parsed.operationId === DELETE_OPERATION_ID) {
        if (body.content !== undefined) throw malformed();
        return { status: "committed", result: parsed, content: null };
      }
      const content = body.content as { encoding?: unknown; version?: unknown; bytes?: unknown } | undefined;
      if (!parsed.ok || !isRecord(content) || content.encoding !== "base64" || !isContentVersion(content.version) || typeof content.bytes !== "string") throw malformed();
      return { status: "committed", result: parsed, content: { version: content.version, bytes: decodeBase64(content.bytes, OUTCOME_CONTENT_BYTES) } };
    }
    case "refused": {
      const parsed = result();
      if (parsed.ok || parsed.error.writeState !== "not_applied" || body.content !== undefined) throw malformed();
      return { status: "refused", result: parsed };
    }
    default:
      throw malformed();
  }
}

// ── explicit ordinary-file results ────────────────────────────────────────────────────────

export { BLOB_OPERATION_IDS } from "../blob-contract.js";
export type { BlobOperationId, BlobWriteExpected, BlobWriteSuccess, BlobWriteErrorCode, BlobWriteFailure, BlobWriteResult } from "../blob-contract.js";
export type BlobOutcomeAnswer =
  | { status: "absent" }
  | { status: "committed"; result: BlobWriteSuccess }
  | { status: "refused"; result: BlobWriteFailure };

/** Preserve the hosted answer error facade around the neutral result grammar. */
export function parseBlobWriteResult(raw: unknown, expected: BlobWriteExpected): BlobWriteResult {
  try { return decodeBlobWriteResult(raw, expected); }
  catch { throw new HostedAnswerError("the blob write result does not answer the retained intent"); }
}

/** Blob operations share the document carrier rows, while retaining their separate result
 * grammar. Malformed 200 answers stay unknown, never settling a possible delivery. */
export function classifyBlobWriteAnswer(answer: HostedAnswer, expected: BlobWriteExpected): { row: UpdateAnswerRow; result?: BlobWriteResult } {
  if (answer.status !== 200) return classifyCarrierWriteAnswer(answer, error => parseBlobWriteResult({ ok: false, operationId: expected.operationId, error }, expected));
  try {
    const result = parseBlobWriteResult(answer.body, expected);
    return { row: result.ok ? updateRow("200 ok") : rowsByAnswer.get(`200 ${result.error.code}`) ?? updateRow("200 other"), result };
  } catch { return { row: updateRow("200 other") }; }
}

/** Immutable blob evidence uses the common status/identity envelope without content bytes.
 * A terminal result is checked against the original intent, never a later head observation. */
export function decodeBlobOutcomeAnswer(value: unknown, expected: BlobWriteExpected & { requestId: string; binding: string }): BlobOutcomeAnswer {
  const malformed = () => new HostedOutcomeError("malformed");
  if (!isBlobWriteExpected(expected) || !isRecord(value) || !onlyKeys(value, ["schemaVersion", "requestId", "binding", "status", "result"]) ||
      value.schemaVersion !== 1 || value.requestId !== expected.requestId || value.binding !== expected.binding ||
      !isWriteRequestId(expected.requestId) || !isContentVersion(expected.binding)) throw malformed();
  if (value.status === "absent") {
    if (value.result !== undefined) throw malformed();
    return { status: "absent" };
  }
  let result: BlobWriteResult;
  try { result = parseBlobWriteResult(value.result, expected); } catch { throw malformed(); }
  if (value.status === "committed" && result.ok) return { status: "committed", result };
  if (value.status === "refused" && !result.ok && result.error.writeState === "not_applied") return { status: "refused", result };
  throw malformed();
}
