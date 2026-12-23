/** Admission, immutable evidence and capacity for the existing journal's body delivery mode. */
import { parseMarkdown, stringifyDoc, normalizeDocumentBodyForStorage, captureRemoteFrontmatter } from "@superbee/core/document-codec";
import { readBundleEdition } from "@superbee/core/engine";
import { supportsEdition, type OkfFeatureEdition } from "@superbee/core/okf-authoring";
import { BODY_DELIVERY_LIMITS, BODY_RECONCILIATION_BYTES, prepareBodyDelivery, validatePreparedBodyDelivery, validateBodyReceipt,
  assertSameBodyDelivery, type PreparedBodyDelivery, type CommittedBodyReceipt } from "@superbee/core/governed-body-write";
import { captureJournalValue, JournalGuardConflict, type JournalGuard, type JournaledBackend, type JournaledReadResult, type IntentRecord, type MetaRecord, type JournaledWriteOptions, type JournaledDeleteOptions, type IntentPatch, type IntentUpdateOptions } from "@superbee/core/journaled-backend";
import { isContentVersion, versionOfBytes } from "@superbee/core/versioning";
import type { OkfDocument, Version, StorageBackend } from "@superbee/core";
import { assertJournalGuard } from "@superbee/core/journaled-backend";

export const BODY_MODE_KEY = "body-delivery:mode";
export const BODY_RUNTIME_LIMITS = Object.freeze({ journalBytes: 16 * 1024 * 1024, guardedBytes: 64 * 1024 * 1024, unsettled: 2, transitionBytes: 4 * 1024 * 1024, controlBytes: 64 * 1024 });
const E = BODY_DELIVERY_LIMITS.envelopeBytes;
export interface BodyMode { schema: 1; kind: "document.body.update"; scope: string; okfVersion: OkfFeatureEdition<"body-delivery"> }
export interface BodyDeliveryOptions { scope: string; okfVersion: OkfFeatureEdition<"body-delivery">; dedicated?: true }
export interface BodyRecord {
  schema: 1; requestId: string; target: string; scope: string; okfVersion: OkfFeatureEdition<"body-delivery">; body: string;
  initialVersion: Version | null; prepared?: PreparedBodyDelivery; receipt?: CommittedBodyReceipt;
}
export class BodyRuntimeError extends Error {
  override readonly name: string = "BodyRuntimeError";
  constructor(message: string) { super(message); }
}
export class BodyCapacityError extends BodyRuntimeError {
  override readonly name = "BodyCapacityError";
  constructor() { super("Working copy capacity cannot reserve delivery evidence. Retain or export existing work before adding more history."); }
}
export function jsonBytes(value: unknown): number { return new TextEncoder().encode(JSON.stringify(value)).length; }
function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const copy = captureJournalValue(value);
  if (!copy || typeof copy !== "object" || Array.isArray(copy)) throw new BodyRuntimeError("Invalid body delivery record.");
  const row = copy as Record<string, unknown>;
  if (required.some(key => !Object.hasOwn(row, key)) || Object.keys(row).some(key => !required.includes(key) && !optional.includes(key))) throw new BodyRuntimeError("Invalid body delivery fields.");
  return row;
}
export function bodyMode(value: BodyDeliveryOptions): BodyMode {
  const row = shape(value, ["scope", "okfVersion"], ["dedicated"]);
  if (typeof row.scope !== "string" || !row.scope.trim() || jsonBytes(row.scope) > BODY_DELIVERY_LIMITS.labelBytes || !supportsEdition("body-delivery", row.okfVersion) || (Object.hasOwn(row, "dedicated") && row.dedicated !== true)) throw new BodyRuntimeError("Invalid body delivery scope or edition.");
  return Object.freeze({ schema: 1, kind: "document.body.update", scope: row.scope, okfVersion: row.okfVersion as BodyMode["okfVersion"] });
}
function storedMode(value: unknown): BodyMode {
  const row = shape(value, ["schema", "kind", "scope", "okfVersion", "controls"]);
  if (row.schema !== 1 || row.kind !== "document.body.update") throw new BodyRuntimeError("Unsupported working copy mode.");
  const controls = shape(row.controls, [], ["sync", "bootstrap", "pull"]);
  const controlFields: Record<string, string[]> = { sync: ["paused", "reason", "since"], bootstrap: ["generation", "startedAt", "complete", "completedAt", "documentCount", "headsDigest", "held", "deleted", "refused", "findings"], pull: ["startedAt", "completedAt", "refreshed", "unchanged", "headsDigest", "refused"] };
  for (const [key, value] of Object.entries(controls)) {
    const fields = shape(value, key === "sync" ? ["paused"] : key === "bootstrap" ? ["generation", "startedAt", "complete"] : ["startedAt", "completedAt"], controlFields[key]!);
    for (const [name, item] of Object.entries(fields)) {
      if (["paused", "complete", "unchanged"].includes(name) && typeof item !== "boolean") throw new BodyRuntimeError("Invalid control boolean.");
      if (["generation", "documentCount", "refreshed"].includes(name) && (!Number.isSafeInteger(item) || (item as number) < 0)) throw new BodyRuntimeError("Invalid control counter.");
      if (["startedAt", "completedAt", "reason", "since", "headsDigest"].includes(name) && typeof item !== "string" && !(name === "completedAt" && item === null)) throw new BodyRuntimeError("Invalid control text.");
      if (["held", "deleted", "findings"].includes(name) && (!Array.isArray(item) || item.some(value => typeof value !== "string"))) throw new BodyRuntimeError("Invalid control list.");
      if (name === "refused") {
        const refused = shape(item, ["deletions", "reason", "digest"]);
        if (!Number.isSafeInteger(refused.deletions) || typeof refused.digest !== "string" || !["empty-listing", "over-half"].includes(refused.reason as string)) throw new BodyRuntimeError("Invalid deletion refusal.");
      }
    }
  }
  if (jsonBytes(row) > BODY_RUNTIME_LIMITS.controlBytes) throw new BodyCapacityError();
  return bodyMode({ scope: row.scope as string, okfVersion: row.okfVersion as BodyMode["okfVersion"] });
}
export const bodyRecordKey = (requestId: string): string => `body-delivery:request:${requestId}`;
export const bodyDatabaseName = (name: string, mode: BodyMode): string => `body-v1:${JSON.stringify([name, mode.scope])}`;
/** A body-only input is a string within the delivery bound; callers check it before any journal read. */
export function isBoundedBody(value: unknown): value is string {
  return typeof value === "string" && new TextEncoder().encode(value).length <= BODY_DELIVERY_LIMITS.bodyBytes;
}
/**
 * Descriptor disposition. A request's descriptor (`body-delivery:request:<requestId>`, with its
 * prepared envelope) leaves the store only together with its intent, under the full guard, in
 * two cases: a never-attempted pending request superseded by a later local edit, and a chain
 * retired by conflict resolution, whose head holds a recorded terminal answer (a conflict or a
 * content refusal) and whose successors were never attempted. The second case amends the
 * earlier rule that only a superseded never-attempted request retires its descriptor: a
 * definitively refused or conflicted head is never resubmitted, so its evidence retires with
 * it. A third case retires acknowledged history ({@link retireAcknowledgedBody}): every
 * acknowledged row older than the target's newest acknowledged row leaves with its descriptor
 * and receipt, because no later delivery, reconciliation or successor proof reads them.
 */
export function retiredDescriptorKeys(intents: readonly IntentRecord[]): string[] {
  return intents.map(row => bodyRecordKey(row.requestId));
}
const selected = new WeakMap<JournaledBackend, BodyMode>();
export function selectBodyMode(backend: JournaledBackend, mode: BodyMode): void {
  if (backend.journalSnapshotCas !== true) throw new BodyRuntimeError("Body delivery requires atomic journal snapshots.");
  const previous = selected.get(backend);
  if (previous && JSON.stringify(previous) !== JSON.stringify(mode)) throw new BodyRuntimeError("Working copy mode binding changed.");
  selected.set(backend, mode);
}
/** The marker is checked on every entry; a bare backend cannot select legacy behavior over it. */
export async function admitBodyMode(backend: JournaledBackend): Promise<BodyMode | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await backend.readWithJournal("runtime-state", { meta: [BODY_MODE_KEY] });
    const expected = selected.get(backend);
    if (read.meta.has(BODY_MODE_KEY)) {
      const mode = storedMode(read.meta.get(BODY_MODE_KEY));
      if (backend.journalSnapshotCas !== true || (expected && JSON.stringify(expected) !== JSON.stringify(mode))) throw new BodyRuntimeError("Working copy identity is incompatible.");
      return mode;
    }
    const intents = await backend.listIntents();
    if (!expected) {
      if (intents.some(row => row.kind === "document.body.update")) throw new BodyRuntimeError("Body journal has no admitted mode.");
      return null;
    }
    if (intents.length) throw new BodyRuntimeError("Cannot adopt a nonempty journal into body delivery.");
    const root = await backend.readReserved("", "index.md");
    if (root && await declaredBodyEdition(backend) !== expected.okfVersion) throw new BodyRuntimeError("Existing working copy edition is incompatible.");
    for (const id of await backend.list()) {
      const value = await backend.readWithJournal(id, { meta: [`base:${id}`] });
      if (value.meta.has(`base:${id}`)) assertSharedBase(value.meta.get(`base:${id}`));
      assertBodyCapacity({ target: id, document: value.document ? { version: value.document.version, raw: value.raw! } : null, intents: value.intents,
        meta: [{ key: BODY_MODE_KEY, expected: { present: true, value: { ...expected, controls: {} } } }, { key: `base:${id}`, expected: value.meta.has(`base:${id}`) ? { present: true, value: value.meta.get(`base:${id}`) } : { present: false } }] });
    }
    try { await backend.writeMeta(BODY_MODE_KEY, { ...expected, controls: {} }, { expected: { present: false }, requireEmptyJournal: true }); }
    catch (error) { if (error instanceof JournalGuardConflict) continue; throw error; }
  }
  throw new BodyRuntimeError("Working copy admission changed concurrently.");
}
export async function assertBodyEdition(backend: JournaledBackend, mode: BodyMode): Promise<void> {
  if (await declaredBodyEdition(backend) !== mode.okfVersion) throw new BodyRuntimeError("Working copy edition differs from delivery mode.");
}
/** Keep the edition reader's missing-marker fallback, but never turn an invalid declaration into it. */
async function declaredBodyEdition(backend: StorageBackend): Promise<BodyMode["okfVersion"]> {
  const root = await backend.readReserved("", "index.md");
  const captured = new Proxy(backend, { get(inner, key) {
    if (key === "readReserved") return async () => root;
    const value = Reflect.get(inner, key, inner); return typeof value === "function" ? value.bind(inner) : value;
  } });
  const edition = await readBundleEdition(captured);
  const fields: Record<string, unknown> = root ? parseMarkdown(root.content, "index.md", { okfVersion: "0.2" }).frontmatter : {};
  if (Object.hasOwn(fields, "okf_version") && !supportsEdition("body-delivery", fields.okf_version) || !supportsEdition("body-delivery", edition)) throw new BodyRuntimeError("Invalid or unsupported declared edition.");
  return edition;
}
export async function assertBodyRemoteEdition(remote: StorageBackend, mode: BodyMode): Promise<void> {
  if (await declaredBodyEdition(remote) !== mode.okfVersion) throw new BodyRuntimeError("Authority edition differs from delivery mode.");
}
/** Body mode owns a minimal local edition seed, never a mutable mirror of reserved metadata. */
export async function seedBodyRoot(backend: JournaledBackend, mode: BodyMode): Promise<void> {
  if (await backend.readReserved("", "index.md")) { await assertBodyEdition(backend, mode); return; }
  await controlRow(backend, mode);
  try { await backend.writeReserved("", "index.md", `---\nokf_version: '${mode.okfVersion}'\n---\n`, { expectedVersion: null }); }
  catch (error) { if ((error as { name?: unknown })?.name !== "VersionConflict") throw error; }
  await assertBodyEdition(backend, mode);
}
/** Codec conversion preserves its declared edition and produces guard-compatible plain data. */
export function bodyDocument(raw: string, id: string, mode: BodyMode): OkfDocument {
  const parsed = parseMarkdown(raw, id, { okfVersion: mode.okfVersion });
  // v0.1's standard timestamp can decode as a Date; re-encode through the existing codec.
  return { id, frontmatter: captureRemoteFrontmatter(parsed.frontmatter) as OkfDocument["frontmatter"], body: parsed.body };
}
const JOURNAL_STATES = ["pending", "in_flight", "acknowledged", "conflict", "refused", "unknown"];
/** One label measure for journal rows and the receipts that record them, so every journaled row stays resolvable. */
const boundedLabel = (value: unknown): value is string => typeof value === "string" && new TextEncoder().encode(value).length <= BODY_DELIVERY_LIMITS.labelBytes;
export function validateBodyRecord(mode: BodyMode, intent: IntentRecord, value: unknown): BodyRecord {
  shape(intent, ["requestId", "kind", "target", "base", "local", "content", "createdAt", "attempts", "state", "sequence", "updatedAt", "baseContent"], ["after", "acknowledgedVersion", "remote", "refusal", "finding"]);
  if (!Number.isSafeInteger(intent.attempts) || intent.attempts < 0 || !Number.isSafeInteger(intent.sequence) || intent.sequence < 0 || !Number.isFinite(Date.parse(intent.updatedAt)) || !JOURNAL_STATES.includes(intent.state)) throw new BodyRuntimeError("Invalid body journal state.");
  if (intent.state !== "pending" && intent.attempts === 0) throw new BodyRuntimeError("Unattempted body journal has a delivery outcome.");
  if (Object.hasOwn(intent, "finding") && !boundedLabel(intent.finding)) throw new BodyRuntimeError("Invalid body finding.");
  if (Object.hasOwn(intent, "refusal")) {
    const refusal = shape(intent.refusal, ["code", "message"]);
    if (!boundedLabel(refusal.code) || !boundedLabel(refusal.message)) throw new BodyRuntimeError("Invalid retained refusal.");
  }
  if (Object.hasOwn(intent, "remote")) {
    const remote = shape(intent.remote, ["version", "content"]);
    if (remote.version !== null && !isContentVersion(remote.version) || remote.content !== null && typeof remote.content !== "string" || jsonBytes(remote) > E) throw new BodyRuntimeError("Invalid retained remote observation.");
  }
  const row = shape(value, ["schema", "requestId", "target", "scope", "okfVersion", "body", "initialVersion"], ["prepared", "receipt"]);
  if (intent.kind !== "document.body.update" || row.schema !== 1 || row.requestId !== intent.requestId || row.target !== intent.target || row.scope !== mode.scope || row.okfVersion !== mode.okfVersion || typeof row.body !== "string" || new TextEncoder().encode(row.body).length > BODY_DELIVERY_LIMITS.bodyBytes) throw new BodyRuntimeError("Body descriptor does not bind its intent.");
  const record = row as unknown as BodyRecord;
  function validateOriginal() {
    const candidate = parseMarkdown(intent.content, intent.target, { okfVersion: mode.okfVersion });
    if (versionOfBytes(intent.content) !== intent.local || normalizeDocumentBodyForStorage(candidate.body) !== normalizeDocumentBodyForStorage(record.body)) throw new BodyRuntimeError("Body descriptor differs from local history.");
    if (intent.after === undefined ? row.initialVersion !== intent.base || !row.initialVersion : row.initialVersion !== null) throw new BodyRuntimeError("Initial authority premise changed.");
    if (!intent.base) throw new BodyRuntimeError("Body journal lacks its original premise.");
    prepareBodyDelivery({ scope: mode.scope, requestId: intent.requestId, target: intent.target, okfVersion: mode.okfVersion, operation: { kind: "document.body.update", body: record.body }, local: intent.local, content: intent.content, createdAt: intent.createdAt }, { expectedVersion: intent.base });
  }
  const stored = Object.hasOwn(row, "prepared");
  if (!stored || intent.attempts === 0) {
    validateOriginal();
    if (stored) throw new BodyRuntimeError("Preparation has no attempted claim.");
  } else {
    // Validate the stored bytes on every read. A matching root already proves the original
    // content, hash and premise. Successors have a different premise from their original edit.
    try {
      record.prepared = validatePreparedBodyDelivery(row.prepared);
    } catch (error) {
      validateOriginal(); // Preserve the original edit's refusal when both are corrupt.
      throw error;
    }
    const p = record.prepared;
    const matches = p.requestId === intent.requestId && p.target === intent.target && p.local === intent.local &&
      p.content === intent.content && p.createdAt === intent.createdAt && p.scope === mode.scope &&
      p.okfVersion === mode.okfVersion && p.operation.body === record.body &&
      (intent.after === undefined
        ? p.expectedVersion === record.initialVersion && p.expectedVersion === intent.base && p.predecessor === undefined
        : p.predecessor?.requestId === intent.after);
    if (!matches || intent.after !== undefined) validateOriginal();
    if (!matches) throw new BodyRuntimeError("Prepared delivery changed original history.");
  }
  if (intent.attempts > 0 && !record.prepared) throw new BodyRuntimeError("Attempted body delivery has no durable preparation.");
  if (Object.hasOwn(row, "receipt")) {
    if (!record.prepared) throw new BodyRuntimeError("Receipt has no prepared delivery.");
    record.receipt = validateBodyReceipt(record.prepared, row.receipt);
    if (intent.state !== "acknowledged" || intent.acknowledgedVersion !== record.receipt.version) throw new BodyRuntimeError("Receipt and journal acknowledgment differ.");
  }
  if (intent.state === "acknowledged" && !record.receipt) throw new BodyRuntimeError("Acknowledgment has no committed content evidence.");
  return record;
}
export interface BodySnapshot { read: JournaledReadResult; guard: JournalGuard; records: Map<string, BodyRecord> }
function assertSharedBase(value: unknown): void {
  const base = shape(value, ["version", "content"]);
  if (base.version !== null && !isContentVersion(base.version) || base.content !== null && typeof base.content !== "string" || base.version !== null && base.content === null) throw new BodyRuntimeError("Invalid shared content premise.");
}
/** One retired row of a body-mode resolution receipt: identity, versions, state and outcome codes, never content. */
export interface BodyResolutionChainRow {
  requestId: string; sequence: number; state: IntentRecord["state"]; attempts: number; base: Version | null; local: Version;
  acknowledgedVersion?: Version; refusalCode?: string; remoteVersion?: Version | null;
}
/**
 * The body-mode recovery receipt kept at `conflict-resolution:<id>`: what a resolution retired
 * and what replaced it, with no document content. Each receipt is bounded at
 * {@link BODY_RESOLUTION_RECEIPT_BYTES} and counted in the projected guard before the resolution
 * writes; receipts are retained afterwards, so their number grows with resolutions.
 */
export interface BodyResolutionReceipt {
  schema: 1; mode: "document.body.update"; id: string; target: string; choice: "keep-local" | "take-remote" | "revise";
  resolvedAt: string; replacementRequestId: string | null; served: { version: Version | null }; expectedLocalVersion: Version | null;
  chain: BodyResolutionChainRow[];
}
export const BODY_RESOLUTION_RECEIPT_BYTES = 64 * 1024;
export function validateBodyResolutionReceipt(value: unknown): BodyResolutionReceipt {
  const row = shape(value, ["schema", "mode", "id", "target", "choice", "resolvedAt", "replacementRequestId", "served", "expectedLocalVersion", "chain"]);
  const text = (value: unknown) => boundedLabel(value) && value.length > 0;
  const optionalVersion = (item: Record<string, unknown>, key: string, nullable: boolean) => !Object.hasOwn(item, key) || isContentVersion(item[key]) || (nullable && item[key] === null);
  const served = shape(row.served, ["version"]);
  if (row.schema !== 1 || row.mode !== "document.body.update" || !text(row.id) || !text(row.target) || !["keep-local", "take-remote", "revise"].includes(row.choice as string) ||
      typeof row.resolvedAt !== "string" || !Number.isFinite(Date.parse(row.resolvedAt)) || (row.replacementRequestId !== null && !text(row.replacementRequestId)) ||
      (row.expectedLocalVersion !== null && !isContentVersion(row.expectedLocalVersion)) || (served.version !== null && !isContentVersion(served.version)) ||
      !Array.isArray(row.chain) || row.chain.length === 0) throw new BodyRuntimeError("Invalid body resolution receipt.");
  for (const entry of row.chain) {
    const item = shape(entry, ["requestId", "sequence", "state", "attempts", "base", "local"], ["acknowledgedVersion", "refusalCode", "remoteVersion"]);
    if (!text(item.requestId) || !Number.isSafeInteger(item.sequence) || !JOURNAL_STATES.includes(item.state as string) || !Number.isSafeInteger(item.attempts) || (item.attempts as number) < 0 ||
        (item.base !== null && !isContentVersion(item.base)) || !isContentVersion(item.local) || !optionalVersion(item, "acknowledgedVersion", false) ||
        (Object.hasOwn(item, "refusalCode") && !boundedLabel(item.refusalCode)) || !optionalVersion(item, "remoteVersion", true)) throw new BodyRuntimeError("Invalid body resolution receipt row.");
  }
  if (jsonBytes(row) > BODY_RESOLUTION_RECEIPT_BYTES) throw new BodyCapacityError();
  return row as unknown as BodyResolutionReceipt;
}
export interface BodyRefreshPremises {
  guard(id: string): JournalGuard;
  check(id: string): Promise<void>;
  checkAll(): Promise<void>;
}
/** Bind incoming evidence to local state observed before its request, never after its response. */
export async function captureBodyRefresh(backend: JournaledBackend, mode: BodyMode, ids?: readonly string[]): Promise<BodyRefreshPremises> {
  const targets = ids ?? [...new Set([...await backend.list(), ...(await backend.listIntents()).map(row => row.target)])];
  const guards = new Map<string, JournalGuard>();
  for (const id of targets) guards.set(id, (await bodySnapshot(backend, id, mode)).guard);
  const marker = await controlRow(backend, mode);
  // A streamed snapshot can name an unseen target. Its import is conditional on complete absence.
  const guard = (id: string): JournalGuard => guards.get(id) ?? { target: id, document: null, intents: [], meta: [
    { key: BODY_MODE_KEY, expected: { present: true, value: marker } }, { key: `base:${id}`, expected: { present: false } },
  ] };
  const check = async (id: string) => assertJournalGuard(guard(id), (await bodySnapshot(backend, id, mode)).guard);
  return { guard, check, checkAll: async () => {
    const control = (value: unknown): JournalGuard => ({ target: "runtime-state", document: null, intents: [], meta: [{ key: BODY_MODE_KEY, expected: { present: true, value } }] });
    assertJournalGuard(control(marker), control(await controlRow(backend, mode)));
    for (const id of guards.keys()) await check(id);
  } };
}
/** The meta keys body mode reads beside one target: the mode row, the target's shared base, one descriptor per intent, and the keys a verb adds. */
export function bodyEvidenceKeys(target: string, intents: readonly IntentRecord[], extra: readonly string[] = []): string[] {
  return [...new Set([BODY_MODE_KEY, `base:${target}`, ...intents.map(row => bodyRecordKey(row.requestId)), ...extra])];
}

/** One target's body evidence as one transaction read it: what {@link validateBodyEvidence} checks. */
export interface BodyEvidence {
  target: string;
  document: { version: Version; raw: string } | null;
  intents: IntentRecord[];
  meta: Map<string, unknown>;
  /** The keys read for the target ({@link bodyEvidenceKeys}); the guard names each of them. */
  keys: readonly string[];
}

/**
 * Check one target's evidence against the admitted mode and build its guard and validated
 * descriptors: the mode row is still the admitted mode, the shared base is shaped, every
 * intent's descriptor binds it and its chain, and the whole fits capacity. `bodySnapshot` runs
 * it over one target's reads and the heads listing over every row of its one transaction, so a
 * read and a listing refuse the same evidence.
 */
export function validateBodyEvidence(evidence: BodyEvidence, mode: BodyMode): { guard: JournalGuard; records: Map<string, BodyRecord> } {
  const { target, intents, meta, keys } = evidence;
  if (!meta.has(BODY_MODE_KEY) || JSON.stringify(storedMode(meta.get(BODY_MODE_KEY))) !== JSON.stringify(mode)) throw new BodyRuntimeError("Working copy mode changed.");
  if (meta.has(`base:${target}`)) assertSharedBase(meta.get(`base:${target}`));
  const records = new Map(intents.map(row => [row.requestId, validateBodyRecord(mode, row, meta.get(bodyRecordKey(row.requestId)))]));
  for (const row of intents) {
    const record = records.get(row.requestId)!;
    const predecessor = row.after === undefined ? undefined : intents.find(prior => prior.requestId === row.after);
    if (row.after !== undefined && !predecessor) {
      // A retired predecessor ({@link retireAcknowledgedBody}): only the target's oldest row may
      // name one, and only once it is itself acknowledged with its receipt, so no delivery or
      // successor proof can still need the retired row.
      if (row.state !== "acknowledged" || !record.receipt || intents.some(other => other.sequence < row.sequence) || row.baseContent === null || versionOfBytes(row.baseContent) !== row.base) throw new BodyRuntimeError("Body successor has invalid original history.");
    } else if (predecessor && (predecessor.sequence >= row.sequence || predecessor.local !== row.base || predecessor.content !== row.baseContent)) throw new BodyRuntimeError("Body successor has invalid original history.");
    if (predecessor && record.prepared) {
      const prior = records.get(predecessor.requestId);
      if (!prior?.prepared || !prior.receipt) throw new BodyRuntimeError("Successor lacks predecessor evidence.");
      const candidate = prepareBodyDelivery({ scope: mode.scope, requestId: row.requestId, target, okfVersion: mode.okfVersion, operation: record.prepared.operation, local: row.local, content: row.content, createdAt: row.createdAt }, { prepared: prior.prepared, receipt: prior.receipt });
      assertSameBodyDelivery(record.prepared, candidate);
    }
  }
  const guard: JournalGuard = { target, document: evidence.document, intents,
    meta: keys.map(key => ({ key, expected: meta.has(key) ? { present: true, value: meta.get(key) } : { present: false } })) };
  assertBodyCapacity(guard);
  return { guard, records };
}

export async function bodySnapshot(backend: JournaledBackend, target: string, mode: BodyMode, extra: readonly string[] = []): Promise<BodySnapshot> {
  await assertBodyEdition(backend, mode);
  for (let attempt = 0; attempt < 3; attempt++) {
    const discovery = await backend.readWithJournal(target);
    const keys = bodyEvidenceKeys(target, discovery.intents, extra);
    const read = await backend.readWithJournal(target, { meta: keys });
    if (read.intents.some(row => !keys.includes(bodyRecordKey(row.requestId)))) continue;
    const { guard, records } = validateBodyEvidence({ target, document: read.document ? { version: read.document.version, raw: read.raw! } : null, intents: read.intents, meta: read.meta, keys }, mode);
    return { read, guard, records };
  }
  throw new JournalGuardConflict(target);
}

/** Count repeated document strings once per check while JSON still owns all escaping. */
function journalByteCounter(): (value: unknown) => number {
  const stringCosts = new Map<string, number>();
  const encoder = new TextEncoder();
  return value => {
    let omitted = 0;
    let json: string | undefined;
    try {
      json = JSON.stringify(value, (_key, item: unknown) => {
        // Leave small strings such as labels out of the lookup table.
        if (typeof item !== "string" || item.length < 4 * 1024) return item;
        let cost = stringCosts.get(item);
        if (cost === undefined) {
          cost = jsonBytes(item) - 2; // The empty replacement keeps both JSON quotes.
          stringCosts.set(item, cost);
        }
        omitted += cost;
        return "";
      });
    } catch (error) {
      // Some engines can serialize deeper metadata without a replacer.
      if (!(error instanceof RangeError)) throw error;
      return jsonBytes(value);
    }
    return encoder.encode(json).length + omitted;
  };
}

/** Full JSON cost plus independent future evidence reservations, including escaped wrappers. */
export function assertBodyCapacity(guard: JournalGuard): void {
  const unsettled = guard.intents.filter(row => row.state !== "acknowledged");
  if (unsettled.length > BODY_RUNTIME_LIMITS.unsettled) throw new BodyCapacityError();
  const bytes = journalByteCounter();
  const metas = new Map(guard.meta.filter(row => row.expected.present).map(row => [row.key, (row.expected as { present: true; value: unknown }).value]));
  const base = metas.get(`base:${guard.target}`) as { version: Version | null; content: string | null } | undefined;
  const documentCost = bytes(guard.document), sharedCost = bytes(base ?? null);
  if (documentCost > E || sharedCost > E) throw new BodyCapacityError();
  const originalJournal = guard.intents.map(({ remote: _remote, refusal: _refusal, finding: _finding, ...row }) => row);
  if (bytes(originalJournal) > BODY_RUNTIME_LIMITS.journalBytes) throw new BodyCapacityError();
  const controlCost = bytes(metas.get(BODY_MODE_KEY) ?? null);
  if (controlCost > BODY_RUNTIME_LIMITS.controlBytes) throw new BodyCapacityError();
  const sharedReserve = E - sharedCost;
  let reserve = (E - documentCost) + sharedReserve + BODY_RUNTIME_LIMITS.transitionBytes + (BODY_RUNTIME_LIMITS.controlBytes - controlCost);
  let remoteReserve = 0;
  for (const row of unsettled) {
    const record = metas.get(bodyRecordKey(row.requestId)) as BodyRecord | undefined;
    for (const field of ["prepared", "receipt"] as const) {
      const cost = record?.[field] === undefined ? 0 : bytes(record[field]);
      if (cost > E) throw new BodyCapacityError();
      // Field-name/comma wrappers are covered independently of the envelope's own bytes.
      reserve += record?.[field] === undefined ? E + 32 : 0;
    }
    const cost = row.remote === undefined ? 0 : bytes(row.remote);
    if (cost > E) throw new BodyCapacityError();
    remoteReserve += E - cost + 32;
  }
  const pure = { version: guard.document?.version ?? null, intents: guard.intents, shared: base?.version ? base : null };
  if (bytes(pure) + remoteReserve + sharedReserve + BODY_RUNTIME_LIMITS.transitionBytes > BODY_RECONCILIATION_BYTES || bytes(guard) + reserve + remoteReserve > BODY_RUNTIME_LIMITS.guardedBytes) throw new BodyCapacityError();
}

/**
 * Retire one target's acknowledged history: every acknowledged row older than its newest
 * acknowledged row, with each row's descriptor (prepared envelope and receipt), in one guarded
 * transaction. The shared base already carries the acknowledged content, a successor's proof
 * reads only its immediate predecessor (the newest acknowledged row, which stays), and receipt
 * reconciliation reads only the settling row and newer ones. Unsettled rows are never touched,
 * and nothing retires while an unsettled row is older than the newest acknowledged one or names
 * an older row as its predecessor.
 *
 * Best effort and idempotent: an adapter without `retireAcknowledged`, or a target another
 * realm keeps moving, keeps its history and the next commit or settle retries. Returns how many
 * rows retired.
 */
export async function retireAcknowledgedBody(backend: JournaledBackend, mode: BodyMode, target: string): Promise<number> {
  if (typeof backend.retireAcknowledged !== "function") return 0;
  // Most commits and settles find at most one acknowledged row; skip the validated snapshot then.
  if ((await backend.readWithJournal(target)).intents.filter(row => row.state === "acknowledged").length < 2) return 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = await bodySnapshot(backend, target, mode);
    const intents = snap.read.intents;
    const newest = intents.filter(row => row.state === "acknowledged").at(-1);
    if (!newest) return 0;
    const retired = intents.filter(row => row.state === "acknowledged" && row.sequence < newest.sequence);
    const kept = intents.filter(row => !retired.includes(row));
    if (!retired.length || kept.some(row => row.sequence < newest.sequence || (row !== newest && row.after !== undefined && retired.some(old => old.requestId === row.after)))) return 0;
    const removeMeta = retiredDescriptorKeys(retired);
    const projected = projectBodyGuard(snap.guard, { intents: kept, removeMeta });
    // The retained evidence must still validate on its own before anything is removed.
    validateBodyEvidence({ target, document: projected.document, intents: kept, keys: projected.meta.map(row => row.key),
      meta: new Map(projected.meta.filter(row => row.expected.present).map(row => [row.key, (row.expected as { value: unknown }).value])) }, mode);
    try {
      await backend.retireAcknowledged(target, { guard: snap.guard, requestIds: retired.map(row => row.requestId), removeMeta });
      return retired.length;
    } catch (error) { if (!(error instanceof JournalGuardConflict)) throw error; }
  }
  return 0;
}

const CONTROL_KEYS = new Set(["sync", "bootstrap", "pull"]);
async function controlRow(backend: JournaledBackend, mode: BodyMode): Promise<BodyMode & { controls: Record<string, unknown> }> {
  const read = await backend.readWithJournal("runtime-state", { meta: [BODY_MODE_KEY] });
  const row = read.meta.get(BODY_MODE_KEY);
  if (JSON.stringify(storedMode(row)) !== JSON.stringify(mode)) throw new BodyRuntimeError("Working copy identity changed.");
  return captureJournalValue(row) as BodyMode & { controls: Record<string, unknown> };
}
export async function writeBodyControl(backend: JournaledBackend, mode: BodyMode, key: string, value: unknown): Promise<void> {
  if (!CONTROL_KEYS.has(key)) throw new BodyRuntimeError("Unknown body control field.");
  const captured = captureJournalValue(value);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await controlRow(backend, mode);
    const next = { ...row, controls: { ...row.controls, [key]: captured } };
    storedMode(next);
    try { await backend.writeMeta(BODY_MODE_KEY, next, { expected: { present: true, value: row } }); return; }
    catch (error) { if (!(error instanceof JournalGuardConflict)) throw error; }
  }
  throw new JournalGuardConflict("runtime-state");
}

/** Adapt existing refresh/recovery verbs to guarded persistence, without duplicating their loops. */
export function bodyBackend(backend: JournaledBackend, mode: BodyMode): JournaledBackend {
  const write = async (id: string, document: OkfDocument, options: JournaledWriteOptions = {}) => {
    const raw = stringifyDoc(document.frontmatter, document.body ?? "");
    const doc = bodyDocument(raw, id, mode);
    const storedRaw = stringifyDoc(doc.frontmatter, doc.body ?? ""), version = versionOfBytes(storedRaw);
    const meta = typeof options.meta === "function" ? options.meta({ raw: storedRaw, version }) : options.meta ?? [];
    const captured = captureJournalValue({ ...options, meta });
    const snap = await bodySnapshot(backend, id, mode, [...captured.meta.map(row => row.key), ...(captured.removeMeta ?? [])]);
    if (captured.guard) {
      // Explicit delivery/commit callers already composed against their own immutable snapshot.
      projectBodyGuard(captured.guard, { document: { version, raw: storedRaw }, meta: captured.meta });
      return backend.writeJournaled(id, doc, captured);
    }
    if (captured.intent) throw new BodyRuntimeError("Refresh cannot create an untyped body intent.");
    const intents = captured.resolveIntents ? snap.read.intents.filter(row => !captured.resolveIntents!.expected.some(retired => retired.requestId === row.requestId)) : snap.read.intents;
    projectBodyGuard(snap.guard, { document: { version, raw: storedRaw }, intents, meta: captured.meta, removeMeta: captured.removeMeta });
    return backend.writeJournaled(id, doc, { ...captured, guard: snap.guard });
  };
  const remove = async (id: string, options: JournaledDeleteOptions = {}) => {
    const captured = captureJournalValue(options);
    const keys = [...(captured.meta ?? []).map(row => row.key), ...(captured.removeMeta ?? []), ...(captured.onHeld?.meta ?? []).map(row => row.key)];
    const snap = await bodySnapshot(backend, id, mode, keys);
    const guard = captured.guard ?? snap.guard;
    const held = captured.requireSettled && guard.intents.some(row => row.state !== "acknowledged");
    if (held && captured.onHeld) projectBodyGuard(guard, { meta: captured.onHeld.meta });
    else projectBodyGuard(guard, { document: null, intents: captured.resolveIntents ? guard.intents.filter(row => !captured.resolveIntents!.expected.some(retired => retired.requestId === row.requestId)) : guard.intents, meta: captured.meta, removeMeta: captured.removeMeta });
    return backend.deleteJournaled(id, { ...captured, guard });
  };
  const update = async (requestId: string, state: IntentRecord["state"], patch: IntentPatch, options: IntentUpdateOptions = {}) => {
    const captured = captureJournalValue({ patch, options });
    const intent = await backend.readIntent(requestId);
    if (!intent) throw new BodyRuntimeError("Missing body intent.");
    const snap = await bodySnapshot(backend, intent.target, mode, (captured.options.meta ?? []).map(row => row.key));
    const guard = captured.options.guard ?? snap.guard;
    const intents = guard.intents.map(row => row.requestId === requestId ? { ...row, ...captured.patch } : row);
    const raw = captured.options.document ? stringifyDoc(captured.options.document.frontmatter, captured.options.document.body ?? "") : undefined;
    projectBodyGuard(guard, { intents, meta: captured.options.meta, ...(raw === undefined ? {} : { document: { version: versionOfBytes(raw), raw } }) });
    return backend.updateIntent(requestId, state, captured.patch, { ...captured.options, guard });
  };
  return new Proxy(backend, { get(inner, key) {
    if (key === "writeJournaled") return write;
    if (key === "deleteJournaled") return remove;
    if (key === "updateIntent") return update;
    if (key === "readMeta") return async (name: string) => CONTROL_KEYS.has(name) ? (await controlRow(backend, mode)).controls[name] : backend.readMeta(name);
    if (key === "writeMeta") return async (name: string, value: unknown) => {
      if (!CONTROL_KEYS.has(name)) throw new BodyRuntimeError("Body metadata writes require a target guard.");
      await writeBodyControl(backend, mode, name, value);
    };
    if (key === "writeReserved") return async () => { throw new BodyRuntimeError("Body mode does not mirror reserved metadata."); };
    const value = Reflect.get(inner, key, inner);
    return typeof value === "function" ? value.bind(inner) : value;
  } });
}
export function projectBodyGuard(guard: JournalGuard, changes: { document?: JournalGuard["document"]; intents?: IntentRecord[]; meta?: MetaRecord[]; removeMeta?: readonly string[] }): JournalGuard {
  const projected = captureJournalValue(guard);
  if (changes.document !== undefined) projected.document = changes.document;
  if (changes.intents) projected.intents = changes.intents;
  for (const row of changes.meta ?? []) {
    const entry = projected.meta.find(entry => entry.key === row.key);
    if (!entry) throw new BodyRuntimeError("Unobserved body metadata change.");
    entry.expected = { present: true, value: row.value };
  }
  for (const key of changes.removeMeta ?? []) {
    const entry = projected.meta.find(entry => entry.key === key);
    if (!entry) throw new BodyRuntimeError("Unobserved body metadata removal.");
    entry.expected = { present: false };
  }
  assertBodyCapacity(projected);
  return projected;
}
