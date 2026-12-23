// The checkout folder's side of hosted sync: what the folder holds relative to the private store.
//
// The projection record (`projection.json` beside the binding) says, per document, which bytes
// the folder file was last accounted to hold (`digest`) and which store version those bytes
// correspond to (`version`). Two directions follow from it:
//
// - **Scan (import).** A file whose bytes differ from its record is a local edit: it becomes one
//   whole-document `commitLocal` in the store, or it is **held** when sync cannot send it (the
//   held backstop of the client contract, section 3.4). Held files stay as they are and nothing is
//   journaled for them. A managed-only difference is not a change.
// - **Export.** A settled store document whose version moved past its record (a pull refresh, or
//   a conflict taken from the host) is placed in the folder without overwriting anything
//   (`placeNew`, `replaceGuarded`). A file edited in between is kept as it is.
//
// A kept file is never sent as it stands. Its edit was made against the version its record names,
// not the one the host has now, so it is a **folder conflict** (`folderConflictFor`): the host
// changed or deleted the document while the file was being edited (during a sync, or while sync
// held the file). Nothing is sent for it until the person resolves it; sending it against the
// refreshed version would silently overwrite the host's change, and sending a deleted document
// as a create would silently re-create it.
import { readRegularFileNoFollowSync } from "../nofollow-read.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { commitLocal, deleteLocal, UNSETTLED_STATES, type LocalBundle } from "@superbee/browser-local";
import { DOCUMENT_DELETE_KIND, equalJournalValue } from "@superbee/core/journaled-backend";
import type { MalformedDocumentCode } from "@superbee/core";
import { assertSafeConceptId, BodyReplaceError, conceptIdFromPath, foldPath, guardDroppedLinks, CONVENTION_TYPE, InvalidInputError, isConventionId, isReservedFile, MalformedDocumentError, nonCanonicalDocumentId, NonCanonicalDocumentIdError, okfValuesEqual, parseMarkdown, VersionConflict, type Frontmatter, type JournaledBackend, type OkfDocument, type OkfAuthoringVersion } from "@superbee/core";
import { parseLinks } from "@superbee/core/engine";
import { DELETIONS_HELD_REFUSAL_CODE, MAXIMUM_ACCEPTED_DELETIONS, type HostedDefinitionWrites, type HostedRootWrites, FRONTMATTER_KEY_LIMIT, HOSTED_MANAGED_FIELDS, isPushableProducer, WHOLE_DOCUMENT_BOUNDS, wholeDocumentRequest, WholeDocumentInputError } from "@superbee/core/hosted-transport";
import { mintRequestId } from "@superbee/core/uncertain-write";
import type { IntentRecord, NewIntentRecord } from "@superbee/core/journaled-backend";

import { commandToken } from "../command-text.js";
import { cliInvocation } from "../invocation.js";
import { readUserStateFile, writeUserStateFileAtomic0600 } from "../user-state.js";
import { checkoutDir } from "./binding.js";
import { digestOf, ensureParentInside, parentUnsafe, placeNew, PLACEMENT_TEMP, readPlaced, replaceGuarded, ROOT_INDEX, UNSAFE_PLACE, UnsafePlacementError } from "./projection.js";

import { captureTrackedBlobChanges, type BlobCaptureContext } from "./blob-sync.js";

export const PROJECTION_FILE = "projection.json";
const PROJECTION_SCHEMA = 2;
const PROJECTION_BYTES = 8 * 1024 * 1024;
/** The kernel's bound on a document's frontmatter, as JSON. */
export const FRONTMATTER_JSON_BYTES = 16 * 1024;
/**
 * Folders whose documents sync holds for everyone, compared folded as the host kernel compares
 * ids (`Views-Registry/x` lands in `views-registry/` on a case-insensitive disk): View pages, and
 * View registrations, which the host installs and refuses as a write under every authority.
 */
const HELD_FOLDERS = ["views", "views-registry"] as const;

/** What the host said about model changes, as the scan applies it (`null`: it did not say). */
export type DefinitionWritesState = HostedDefinitionWrites | null;

/** True when `rel`, folded, is `folder` or under it. */
function underFolded(rel: string, folder: string): boolean {
  const folded = foldPath(rel);
  return folded === folder || folded.startsWith(`${folder}/`);
}

/**
 * Why sync holds a folder-relative path whatever its content, or null for a document path sync
 * may send: a reserved OKF file, a file that is not a `.md` document (a blob), or a document under
 * a folder the app or the host manages (`convention_folder`). `conventions/` is held unless the host
 * said this person may change the bundle's model (`definitionWrites: "allowed"`), and then only
 * for an {@link isConventionId} spelling; only the sync scan passes the capability, so every other
 * caller keeps it held. The one path rule the scan, the local MCP app's write guard
 * (`served-bundle.ts`) and the command refusals (`refusals.ts`) share. It mirrors the host
 * kernel's fence (agent-operations `ordinary()`), at least as strictly (its folding catches a
 * little more); the type half is {@link heldTypeReason}.
 */
export function heldPathReason(rel: string, options: { readonly definitionWrites?: DefinitionWritesState } = {}): "reserved_file" | "not_a_document" | "convention_folder" | null {
  if (isReservedFile(rel)) return "reserved_file";
  if (!rel.endsWith(".md")) return "not_a_document";
  if (HELD_FOLDERS.some((folder) => underFolded(rel, folder))) return "convention_folder";
  if (underFolded(rel, "conventions") && !(options.definitionWrites === "allowed" && isConventionId(rel))) return "convention_folder";
  return null;
}

/**
 * True for a path that could be a registered View's page: an `.html` (or `.htm`) file under
 * `views/` (or legacy `pages/`), compared folded. Any other file there keeps the general wording.
 */
export function isViewPagePath(rel: string): boolean {
  return /\.html?$/i.test(rel) && (underFolded(rel, "views") || underFolded(rel, "pages"));
}

/** How a View page changes on the host, since sync never sends one. */
export const VIEW_PAGE_UPDATE = Object.freeze({
  why: "View pages do not sync as files",
  instead: `update a View page on the host with ${cliInvocation()} view update <viewId> --expected-version <version> (${cliInvocation()} view read <viewId> prints the version)`,
});

/** Why sync holds a View page, in the person's terms, with the command that updates it. */
export function viewPageHeldMessage(rel: string): string {
  return `${rel} is a View page, which sync does not send; ${VIEW_PAGE_UPDATE.instead}`;
}

/**
 * The type half of the kernel's fence, for a document at a path {@link heldPathReason} admits: a
 * `View` is held anywhere, and a `Convention` anywhere but a convention id sync may send.
 */
function heldTypeReason(rel: string, type: unknown, definitionWrites: DefinitionWritesState): string | null {
  if (type === "View") return `'${conceptIdFromPath(rel)}' is a View registration, which the host installs; it does not sync`;
  if (type === CONVENTION_TYPE && !(definitionWrites === "allowed" && isConventionId(rel))) return `'${conceptIdFromPath(rel)}' is a Kind convention outside conventions/; the host reads Kinds only from conventions/`;
  if (definitionWrites === "allowed" && isConventionId(rel) && type !== CONVENTION_TYPE) return `'${conceptIdFromPath(rel)}' is under conventions/ but is not a Convention; only Kind conventions sync there`;
  return null;
}

/**
 * The refusal of a model change to a person the host does not allow:
 * neutral, naming no role or organization, since the permission is managed per
 * person. The one source of this wording: the command refusals and the held rows both use it.
 */
export const DEFINITIONS_REFUSED = Object.freeze({
  why: "you don't have permission to change this bundle's model",
  instead: "ask whoever manages access to it",
});

/**
 * Why a document under a held folder (`convention_folder`) is not sent, in the person's terms.
 * `sender` says who is writing: the sync scan and a conflict's resolution (the default), or the
 * local MCP app, which never writes conventions.
 */
export function heldPathMessage(rel: string, definitionWrites: DefinitionWritesState = null, sender: "sync" | "app" = "sync"): string {
  if (underFolded(rel, "views-registry")) return `${rel} is under views-registry/, which holds the bundle's View registrations; they are installed on the host and do not sync`;
  if (underFolded(rel, "conventions") && definitionWrites === "refused") return `${rel} is under conventions/, which holds the bundle's model: ${DEFINITIONS_REFUSED.why}; ${DEFINITIONS_REFUSED.instead}`;
  if (underFolded(rel, "conventions") && definitionWrites === "allowed") {
    return sender === "app"
      ? `${rel} is under conventions/, which holds the bundle's model; change it with the kind and recipe commands`
      : `${rel} is not under conventions/ as spelled; the bundle's Kinds sync only from the folder named exactly conventions/`;
  }
  return `${rel} is under ${rel.split("/")[0]}/, which holds conventions edited in the Superbee app`;
}

/** One document's accounting: the bytes the file was last known to hold, and the store version they match. */
export interface ProjectionEntry {
  readonly digest: string;
  readonly version: string;
  /** Set when the host deleted the document while the file held an edit: the file was kept. */
  readonly deleted?: true;
}

export interface ProjectionRecord {
  /** Document id to its entry. */
  files: Record<string, ProjectionEntry>;
  /** Why the last run held the host's root, kept for a status preview, which makes no request. */
  rootHeld?: { code: MalformedDocumentCode; message: string };
  /** The digest of the root `index.md` as exported, or null without one. */
  root: string | null;
  /**
   * The host's version of the root `index.md` the folder's root was last brought to (the base an
   * edit to it is sent against), or null when the host had none. Kept apart from `root`, the digest
   * of the bytes placed: a conflict kept with `--resolve keep` moves the base and leaves the file.
   * Absent in a record written before root writes: the store's root, which the checkout copied
   * from the host, is the base.
   */
  rootBase?: string | null;
  /**
   * A root write sent whose answer was lost: the digest of the bytes sent and the base it was sent
   * against. The next read of the host's root version settles it (see `rootLanding`).
   */
  rootSent?: { readonly version: string; readonly base: string | null };
  /** What the host last said about replacing the root (`rootWrites`), for a preview that makes no request. */
  rootWrites?: HostedRootWrites;
  /** Set while the last sync reported the root as a conflict, for a preview that makes no request. */
  rootConflicted?: true;
  /**
   * Document id to the digest of local bytes a `--resolve take` is replacing, recorded before the
   * replacement starts. A crash mid-take can leave those bytes moved aside; recovery drops them
   * because the person already chose to discard them. Cleared by the next recovery.
   */
  discarded?: Record<string, string>;
  /**
   * Folder-relative path to digest of files a checkout does not hold as documents but that the
   * host already has: the blobs and reserved files `publish` sent with the bundle. Sync leaves such
   * a file be while it holds those bytes; once changed, it is held like any other.
   */
  extras?: Record<string, string>;
}

/** Why a file is held: it stays in the folder and nothing is sent for it. */
export type HeldReason =
  | "reserved_file"
  | "convention_folder"
  | "not_a_document"
  | "symlink"
  | "unsafe_path"
  | "deleted_locally"
  | "bulk_deletion"
  | "type_change"
  | "too_large"
  | "not_sendable"
  | "case_collision"
  | "unsafe_id"
  | "dropped_links"
  | MalformedDocumentCode;

export interface HeldFile {
  /** The document id, or the folder-relative path when the file is not a document. */
  readonly id: string;
  readonly path: string;
  readonly reason: HeldReason;
  readonly message: string;
  /** The message is the whole statement: the host's document may have no file in the folder to speak of. */
  readonly standalone?: true;
}

/** A document whose file was deleted and whose deletion this scan journaled, with the documents that still link to it. */
export interface ScannedDeletion {
  readonly id: string;
  /** Documents in the checkout whose body links to it; the deletion does not change them (the host never cascades). */
  readonly inbound: string[];
}

/**
 * The mass-delete hold. Deletions are counted over a window, not per sync, so batches cannot
 * walk around it, and from the journal, so a crash after the host accepted a delete never
 * forgets it:
 *
 *   D = this scan's new deletions
 *     + delete intents not yet settled
 *     + delete intents the host acknowledged in the last {@link DELETION_WINDOW_MS}
 *     (only those journaled after the last explicit `--accept-deletes`, by journal order)
 *   B = the documents the checkout held when the window opened (its first counted delete), frozen
 *       for the window, so files created meanwhile never dilute it; before that, the projection's
 *       documents at the start of the scan (never files new in this scan) + the counted deletes
 *
 * This scan's new deletions are held, as a whole, when `2·D > B` and `D ≥ min(3, B)`. The same
 * rule is applied again to the documents this checkout did not create itself since the last
 * acceptance, whatever their age, so adding documents, waiting a day and then deleting the
 * originals is held too. A held set is recorded, keyed by its documents: while any of them is
 * still deleted, every deletion stays held whatever the counts do, until the person accepts
 * exactly that set (`--accept-deletes <n>:<digest>`, confirmed by typing its count in their own
 * terminal) or restores the files (`--restore-deletes`). An acceptance closes the window.
 */
export const MIN_HELD_DELETIONS = 3;
export const DELETION_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The store meta row that carries the hold's window. */
export const DELETION_WINDOW_KEY = "cli-deletion-window";

export interface DeletionWindow {
  /** When the last explicit acceptance was made; shown only, never compared (a clock can be wrong). */
  acceptedAt: string | null;
  /**
   * The journal sequence at the last explicit acceptance: intents journaled up to it were admitted
   * by it and never count. Journal order, not the wall clock, decides. Null before any acceptance.
   */
  acceptedSequence?: number | null;
  /** The baseline frozen when the window opened, or null while it is closed. */
  baseline: number | null;
  /** The deletions held and not yet accepted or restored, with the token that accepts them. */
  hold: { ids: string[]; token: string } | null;
  /**
   * The host's mass-delete hold as it last answered (`428 deletions_held`): the bundle's deletions
   * in 24 hours with the first held delete, and its baseline. Kept while deletes the host held are
   * parked in the journal; cleared by an acceptance or once none is parked.
   */
  host?: { deletions: number; baseline: number } | null;
}

export async function readDeletionWindow(store: JournaledBackend): Promise<DeletionWindow> {
  const raw = await store.readMeta<Partial<DeletionWindow>>(DELETION_WINDOW_KEY);
  const hold = raw?.hold && Array.isArray(raw.hold.ids) && typeof raw.hold.token === "string" ? { ids: raw.hold.ids.filter((id): id is string => typeof id === "string"), token: raw.hold.token } : null;
  return {
    acceptedAt: typeof raw?.acceptedAt === "string" ? raw.acceptedAt : null,
    acceptedSequence: typeof raw?.acceptedSequence === "number" && Number.isSafeInteger(raw.acceptedSequence) ? raw.acceptedSequence : null,
    baseline: typeof raw?.baseline === "number" && Number.isSafeInteger(raw.baseline) ? raw.baseline : null,
    hold,
    host:
      raw?.host && Number.isSafeInteger(raw.host.deletions) && Number.isSafeInteger(raw.host.baseline) && raw.host.deletions >= 1 && raw.host.baseline >= 1
        ? { deletions: raw.host.deletions, baseline: raw.host.baseline }
        : null,
  };
}

/**
 * The deletes the host's mass-delete hold refused (`DELETIONS_HELD`), parked in the journal: each
 * the latest unsettled intent of its document. The journal is the one record of which deletes the
 * host holds; a plain sync never resends them (the refusal does not pause), only an acceptance or
 * `--restore-deletes` moves them.
 */
export async function parkedDeletions(store: JournaledBackend): Promise<IntentRecord[]> {
  const unsettled = await store.listIntents(UNSETTLED_STATES);
  return unsettled.filter(
    (row) =>
      row.kind === DOCUMENT_DELETE_KIND &&
      row.state === "refused" &&
      row.refusal?.code === DELETIONS_HELD_REFUSAL_CODE &&
      !unsettled.some((other) => other.target === row.target && other.sequence > row.sequence),
  );
}

/**
 * The same deletion recorded again under a fresh identity, superseding a refused one that heads
 * its document (a busy refusal's resend, or a held delete a person accepted). The refused identity
 * can only answer its refusal again. Returns false when the document is no longer deleted.
 */
export async function supersedeDeletion(store: JournaledBackend, row: IntentRecord): Promise<boolean> {
  const current = await store.readWithJournal(row.target);
  if (current.document) return false;
  const intent: NewIntentRecord = { requestId: mintRequestId(), kind: DOCUMENT_DELETE_KIND, target: row.target, base: row.base, baseContent: row.baseContent, createdAt: new Date().toISOString(), ...(row.after !== undefined ? { after: row.after } : {}) };
  await store.deleteJournaled(row.target, { intent, supersede: { requestId: row.requestId, expectedState: "refused" as const, expectedAttempts: row.attempts } });
  return true;
}

/**
 * Record the deletes the host held in this run as the one held set, beside any the scan held
 * locally (one hold at a time, one token), and keep the host's counts. Returns the hold to show,
 * or `local` unchanged when the host holds nothing.
 */
export async function recordHostHold(store: JournaledBackend, answered: { deletions: number; baseline: number } | undefined, local: DeletionHold | undefined): Promise<DeletionHold | undefined> {
  const parked = await parkedDeletions(store);
  if (parked.length === 0) return local;
  const window = await readDeletionWindow(store);
  const host = answered ?? window.host ?? null;
  const { ids, token, bundle } = heldSet(parked, local?.ids ?? [], host);
  await store.writeMeta(DELETION_WINDOW_KEY, { ...window, hold: { ids, token }, host } satisfies DeletionWindow);
  return {
    count: ids.length,
    ids,
    token,
    pending: local?.pending ?? false,
    deletions: bundle?.deletions ?? local?.deletions ?? ids.length,
    baseline: bundle?.baseline ?? local?.baseline ?? ids.length,
    basis: bundle ? "bundle" : (local?.basis ?? "all"),
    // What the person's --accept-deletes did in this run's scan, carried to the receipt.
    ...(local?.acceptMismatch !== undefined ? { acceptMismatch: local.acceptMismatch } : {}),
    ...(local?.acceptDeclined ? { acceptDeclined: true as const } : {}),
  };
}

/**
 * The one held set: the deletes the host parked with the ones held here, the token that accepts
 * exactly them, and the bundle's window if they all went through (only while the host holds some).
 */
function heldSet(parked: readonly IntentRecord[], others: readonly string[], host: { deletions: number; baseline: number } | null | undefined): { ids: string[]; token: string; bundle: { deletions: number; baseline: number } | null } {
  const ids = [...new Set([...parked.map((row) => row.target), ...others])].sort();
  return { ids, token: acceptToken(ids), bundle: parked.length > 0 ? hostWindow(host, ids.length) : null };
}

/** The bundle's window if all `count` held deletes went through, from the host's last answer (its
 * `deletions` counted the first held delete). */
function hostWindow(host: { deletions: number; baseline: number } | null | undefined, count: number): { deletions: number; baseline: number } | null {
  return host ? { deletions: host.deletions - 1 + count, baseline: host.baseline } : null;
}

/** What the window holds, read from the journal; see {@link deletionWindowStats}. */
export interface DeletionWindowStats {
  /** The counted deletions (see below), by target. */
  readonly counted: string[];
  /** Documents this checkout created within the window, to the journal sequence of that create. */
  readonly created: Map<string, number>;
  /** Documents this checkout created since the last acceptance, whatever their age. */
  readonly owned: Set<string>;
}

/**
 * What the window holds, read from the journal:
 * - `counted`: delete intents unsettled, or acknowledged within the window (a clock set back keeps
 *   counting them), journaled after the last acceptance, and not of a document this checkout
 *   itself created within the window before deleting it;
 * - `created`: documents this checkout created within the window (an acknowledged create). They
 *   never join the baseline, and deleting them again never counts: removing what the checkout
 *   added today takes nothing that was in the bundle before;
 * - `owned`: documents this checkout created since the last acceptance, at any age: the second
 *   rule of the hold counts only the other documents.
 * Every "before" and "after" is journal order (the intent's sequence), never a timestamp.
 */
export async function deletionWindowStats(store: JournaledBackend, window: DeletionWindow, now = Date.now()): Promise<DeletionWindowStats> {
  const rows = await store.listIntents([...UNSETTLED_STATES, "acknowledged"]);
  const recent = (row: (typeof rows)[number]) => row.state !== "acknowledged" || now - Date.parse(row.updatedAt) < DELETION_WINDOW_MS;
  // A window written before acceptances were sequenced still compares its timestamp.
  const afterAcceptance = (row: (typeof rows)[number]) =>
    typeof window.acceptedSequence === "number" ? row.sequence > window.acceptedSequence : window.acceptedAt === null || row.createdAt > window.acceptedAt;
  const created = new Map<string, number>();
  const owned = new Set<string>();
  for (const row of rows) {
    if (row.state !== "acknowledged" || row.kind === DOCUMENT_DELETE_KIND || row.base !== null) continue;
    if (afterAcceptance(row)) owned.add(row.target);
    if (recent(row) && (!created.has(row.target) || created.get(row.target)! > row.sequence)) created.set(row.target, row.sequence);
  }
  const counted = rows
    .filter((row) => {
      if (row.kind !== DOCUMENT_DELETE_KIND || !recent(row) || !afterAcceptance(row)) return false;
      const since = created.get(row.target);
      return !(since !== undefined && since < row.sequence);
    })
    .map((row) => row.target);
  return { counted, created, owned };
}

/** The journal's latest sequence: an acceptance admits everything journaled up to it. */
async function latestSequence(store: JournaledBackend): Promise<number> {
  return (await store.listIntents()).reduce((max, row) => Math.max(max, row.sequence), 0);
}

/** The token that accepts exactly this set of held deletions: its count and a digest of its sorted ids. */
export function acceptToken(ids: readonly string[]): string {
  const sorted = [...ids].sort();
  return `${sorted.length}:${createHash("sha256").update(sorted.join("\n")).digest("hex").slice(0, 12)}`;
}

/** The hold's decision for `fresh` new deletions against the window; see {@link MIN_HELD_DELETIONS}. */
export function deletionHold(fresh: number, baseline: number, counted: number, frozen: number | null = null): { held: boolean; deletions: number; baseline: number } {
  const deletions = fresh + counted;
  const total = counted > 0 && frozen !== null ? Math.min(frozen, baseline + counted) : baseline + counted;
  return { held: fresh > 0 && deletions * 2 > total && deletions >= Math.min(MIN_HELD_DELETIONS, total), deletions, baseline: total };
}

/** A mass delete this scan held, with what releases it. */
export interface DeletionHold {
  /** The new deletions held, and the token `--accept-deletes` must name to send exactly them. */
  readonly count: number;
  readonly ids: string[];
  readonly token: string;
  /** True when the set is held because an earlier hold on these documents is still pending. */
  readonly pending: boolean;
  /** Deletions in the window, this scan's included, and the baseline they are counted against. */
  readonly deletions: number;
  readonly baseline: number;
  /** `all` when the count over every document held it; `originals` when the count over the documents this checkout did not create did; `bundle` when the host's hold over the whole bundle did. */
  readonly basis: "all" | "originals" | "bundle";
  /** Set when `--accept-deletes` named another set. */
  readonly acceptMismatch?: string;
  /** Set when `--accept-deletes` named this set but the person did not confirm it in a terminal. */
  readonly acceptDeclined?: true;
}

export interface ScanReport {
  /** Ordinary-file rows held without entering document counters or transport. */
  blobHeld?: number;
  /** Documents whose edits were journaled by this scan. */
  readonly committed: string[];
  /** Set when this scan's deletions were held as a mass delete. */
  hold?: DeletionHold;
  /** Set when `--accept-deletes` admitted this many held deletions. */
  accepted?: number;
  /**
   * Set with `accepted`: the count the person confirmed for the host's hold, which this run's
   * delete writes carry (`X-Superbee-Accept-Deletes`), so a confirmed set is not held again.
   */
  acceptDeletes?: number;
  /** Documents whose file deletion this scan journaled as a delete. */
  readonly deleted: ScannedDeletion[];
  /** Documents whose only differences were managed fields. */
  readonly managedOnly: string[];
  readonly held: HeldFile[];
  /** Documents with something other than their file at its path: nothing recorded for them is sent either. */
  readonly obstructed: Set<string>;
  /** Documents whose file was edited against a version the host has since changed or deleted. */
  readonly conflicted: string[];
  /** In a preview: the edits and deletions the scan would journal (nothing is journaled). */
  readonly pending: string[];
  /** Set with {@link ScanContext.replaceLinks}: true only when this scan journaled that document's write with the posture. */
  replaceLinksApplied?: boolean;
}

/** True when the checkout's projection tracks the document `id` (folded): a record the host sent, not an unsent local file. */
export async function projectionTracks(home: string, checkoutId: string, id: string): Promise<boolean> {
  const value = (await readProjectionJson(home, checkoutId)) as { files?: unknown } | null;
  if (typeof value?.files !== "object" || value.files === null) return false;
  const folded = id.toLowerCase();
  return Object.keys(value.files).some((tracked) => tracked.toLowerCase() === folded);
}

async function readProjectionJson(home: string, checkoutId: string): Promise<unknown> {
  try {
    return JSON.parse(await readUserStateFile(home, path.join(checkoutDir(home, checkoutId), PROJECTION_FILE), PROJECTION_BYTES)) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function rootHeldOf(value: unknown): { rootHeld?: { code: MalformedDocumentCode; message: string } } {
  const held = value as { code?: unknown; message?: unknown } | null | undefined;
  return typeof held?.code === "string" && typeof held.message === "string" ? { rootHeld: { code: held.code as MalformedDocumentCode, message: held.message } } : {};
}

/**
 * The checkout's projection record. A checkout written before sync (schema 1) recorded only the
 * exported digests; each such document was exported from the store as it still is, so its
 * version is the store's current one.
 */
export async function readProjection(home: string, checkoutId: string, store: JournaledBackend): Promise<ProjectionRecord> {
  const value = (await readProjectionJson(home, checkoutId)) as
    | { schema?: unknown; files?: unknown; root?: unknown; exported?: unknown }
    | null;
  if (value && value.schema === PROJECTION_SCHEMA && typeof value.files === "object" && value.files !== null) {
    const files: Record<string, ProjectionEntry> = {};
    for (const [id, entry] of Object.entries(value.files as Record<string, { digest?: unknown; version?: unknown }>)) {
      if (typeof entry?.digest === "string" && typeof entry.version === "string") {
        files[id] = { digest: entry.digest, version: entry.version, ...((entry as { deleted?: unknown }).deleted === true ? { deleted: true as const } : {}) };
      }
    }
    const discarded: Record<string, string> = {};
    const rawDiscarded = (value as { discarded?: unknown }).discarded;
    if (typeof rawDiscarded === "object" && rawDiscarded !== null) {
      for (const [id, digest] of Object.entries(rawDiscarded as Record<string, unknown>)) if (typeof digest === "string") discarded[id] = digest;
    }
    const extras: Record<string, string> = {};
    const rawExtras = (value as { extras?: unknown }).extras;
    if (typeof rawExtras === "object" && rawExtras !== null) {
      for (const [rel, digest] of Object.entries(rawExtras as Record<string, unknown>)) if (typeof digest === "string") extras[rel] = digest;
    }
    const raw = value as { rootBase?: unknown; rootSent?: { version?: unknown; base?: unknown } | null; rootWrites?: unknown };
    const sent = raw.rootSent;
    return {
      files,
      root: typeof value.root === "string" ? value.root : null,
      ...(raw.rootBase === null || typeof raw.rootBase === "string" ? { rootBase: raw.rootBase } : {}),
      ...(sent && typeof sent.version === "string" && (sent.base === null || typeof sent.base === "string") ? { rootSent: { version: sent.version, base: sent.base } } : {}),
      ...(raw.rootWrites === "allowed" ? { rootWrites: "allowed" as const } : {}),
      ...((value as { rootConflicted?: unknown }).rootConflicted === true ? { rootConflicted: true as const } : {}),
      ...rootHeldOf((value as { rootHeld?: unknown }).rootHeld),
      ...(Object.keys(discarded).length > 0 ? { discarded } : {}),
      ...(Object.keys(extras).length > 0 ? { extras } : {}),
    };
  }
  const exported = value && value.schema === 1 && typeof value.exported === "object" && value.exported !== null ? (value.exported as Record<string, unknown>) : {};
  const versions = new Map((await store.readHeads({ project: (head) => [head.id, head.version] as const })).map(([id, version]) => [id, version]));
  const files: Record<string, ProjectionEntry> = {};
  for (const [id, digest] of Object.entries(exported)) {
    const version = versions.get(id);
    if (id !== ROOT_INDEX && typeof digest === "string" && version) files[id] = { digest, version };
  }
  return { files, root: typeof exported[ROOT_INDEX] === "string" ? (exported[ROOT_INDEX] as string) : null };
}

/**
 * True when every document file in the folder holds exactly the bytes the projection records and
 * no recorded file is missing: nothing a sync would send. Reads only; files sync never sends
 * (not `.md`, dot-files) are ignored.
 */
export async function folderMatchesProjection(folder: string, projection: ProjectionRecord): Promise<boolean> {
  const seen = new Set<string>();
  for (const entry of await walk(folder)) {
    if (!entry.rel.endsWith(".md")) continue;
    const read = await readPlaced(folder, path.join(folder, entry.rel));
    if (read.state !== "present") return false;
    const { bytes } = read;
    if (entry.rel === ROOT_INDEX) {
      if (digestOf(bytes) !== projection.root) return false;
      continue;
    }
    if (projection.extras?.[entry.rel] !== undefined && digestOf(bytes) === projection.extras[entry.rel]) continue;
    const id = conceptIdFromPath(entry.rel);
    seen.add(id);
    const recorded = projection.files[id];
    if (!recorded || recorded.deleted || digestOf(bytes) !== recorded.digest) return false;
  }
  return Object.entries(projection.files).every(([id, entry]) => entry.deleted === true || seen.has(id));
}

function projectionContent(record: ProjectionRecord): string {
  const sorted = Object.fromEntries(Object.entries(record.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ schema: PROJECTION_SCHEMA, files: sorted, root: record.root, ...(record.rootBase !== undefined ? { rootBase: record.rootBase } : {}), ...(record.rootSent ? { rootSent: record.rootSent } : {}), ...(record.rootWrites === "allowed" ? { rootWrites: "allowed" } : {}), ...(record.rootConflicted ? { rootConflicted: true } : {}), ...(record.rootHeld ? { rootHeld: record.rootHeld } : {}), ...(record.discarded && Object.keys(record.discarded).length > 0 ? { discarded: record.discarded } : {}), ...(record.extras && Object.keys(record.extras).length > 0 ? { extras: record.extras } : {}) })}\n`;
}

/** One checkout session. Publish the baseline before the store can advance. Only a repeat
 * of a successful checkpoint merits comparing disk bytes. Memory alone never proves a match. */
export function projectionCheckpoint(home: string, checkoutId: string, record: ProjectionRecord): () => Promise<void> {
  const dir = checkoutDir(home, checkoutId);
  let committed: string | undefined;
  return async () => {
    const content = projectionContent(record);
    const options = content === committed ? { skipIfEqualUpToBytes: PROJECTION_BYTES } : {};
    await writeUserStateFileAtomic0600(home, dir, PROJECTION_FILE, content, options);
    committed = content.length <= PROJECTION_BYTES ? content : undefined;
  };
}

export async function writeProjection(home: string, checkoutId: string, record: ProjectionRecord): Promise<void> {
  await projectionCheckpoint(home, checkoutId, record)();
}

/** Every file under the folder, relative and POSIX-spelled; dot-files and dot-folders are skipped. */
export async function walk(folder: string, prefix = ""): Promise<{ rel: string; symlink: boolean }[]> {
  const out: { rel: string; symlink: boolean }[] = [];
  let entries;
  try {
    entries = await fs.readdir(path.join(folder, prefix), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) out.push({ rel, symlink: true });
    else if (entry.isDirectory()) out.push(...(await walk(folder, rel)));
    else if (entry.isFile()) out.push({ rel, symlink: false });
  }
  return out;
}

/** Frontmatter without the fields the host owns, for comparing what a person authored. */
function authored(frontmatter: Frontmatter): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(frontmatter).sort()) if (!HOSTED_MANAGED_FIELDS.has(key)) out[key] = (frontmatter as Record<string, unknown>)[key];
  return out;
}

function sameAuthored(a: { frontmatter: Frontmatter; body: string }, b: { frontmatter: Frontmatter; body: string }): boolean {
  return a.body === b.body && JSON.stringify(authored(a.frontmatter)) === JSON.stringify(authored(b.frontmatter));
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The file's text, or null when its bytes are not UTF-8 (sending them would change what they say). */
export function utf8(bytes: Uint8Array): string | null {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

/** True when the file says exactly what the store's document says (managed fields aside). */
export function sameAsStored(bytes: Uint8Array, id: string, doc: { frontmatter: Frontmatter; body?: string } | undefined, okfVersion?: OkfAuthoringVersion): boolean {
  if (!doc) return false;
  const text = utf8(bytes);
  if (text === null) return false;
  try {
    return sameAuthored(parseMarkdown(text, id, { okfVersion }), { frontmatter: doc.frontmatter, body: doc.body ?? "" });
  } catch {
    return false;
  }
}

export interface ScanContext {
  /** Optional file-journal-only capture; never a generic backend requirement. */
  readonly blobs?: BlobCaptureContext;
  readonly folder: string;
  readonly bundleId: string;
  readonly okfVersion: OkfAuthoringVersion | undefined;
  readonly local: LocalBundle;
  readonly projection: ProjectionRecord;
  /** Scan only these document ids (the resolve path); every file otherwise. */
  readonly only?: ReadonlySet<string>;
  /** The person's `--accept-deletes <n>:<digest>`: admits held deletions when it names exactly their set and {@link confirmAccept} confirms. */
  readonly acceptDeletes?: string;
  /**
   * Asks the person, at their terminal, to confirm removing exactly this held set; true only on
   * their typed confirmation. Without it, `acceptDeletes` never admits anything.
   */
  readonly confirmAccept?: (hold: { count: number; ids: readonly string[]; token: string; bundle?: { deletions: number; baseline: number } }) => Promise<boolean>;
  /**
   * Classify without writing anything (`status`): no edit or deletion is journaled, no hold is
   * recorded, and each one that would be is listed in `pending`. The caller passes a projection
   * record it will not write back. An edit the local kernel would refuse as invalid is counted as
   * pending here; only the journaling that a preview skips can find it.
   */
  readonly preview?: boolean;
  /**
   * What the host's capabilities answer said about model changes this run: `allowed` sends
   * `conventions/` like any document; otherwise it is held (with the neutral wording under
   * `refused`).
   */
  readonly definitionWrites?: DefinitionWritesState;
  /**
   * What the host said about replacing the root `index.md` this run (a preview: what it said at
   * the last sync). `allowed` leaves an edited root to the run's root step, which sends it;
   * otherwise it is held as the app's to change.
   */
  readonly rootWrites?: HostedRootWrites;
  /**
   * The host's whole-document write bound as its capabilities answer (or the binding's record of
   * it) states it. Absent or null: the host states none, and 65,536 applies.
   */
  readonly documentInputBytes?: number | null;
  /**
   * The person's `--replace-links <id>`: this one document's write in this scan may drop
   * outbound links. Every other document, and any later scan, keeps the default refusal; the
   * truncated-body guard applies regardless.
   */
  readonly replaceLinks?: string;
}

/** The most a host that states its bound stores of one document (frontmatter and body serialized). */
const STORED_DOCUMENT_BYTES = 1024 * 1024;

/** The whole-document write bound a host holds sync to: what it states, else 65,536. */
export function documentInputBound(stated: number | null | undefined): number {
  return stated ?? WHOLE_DOCUMENT_BOUNDS.payloadBytes;
}

/** Why a document is too large to send, naming the host's bound and the document's size as sent. */
/**
 * The content producer a push names for a file (`X-Superbee-Producer`), recorded with its intent:
 * the file's `generated.by` when a tool stamped `generated` since the version the checkout holds
 * (a CLI write by an agent), and only when it is a producer a push may name. A hand edit leaves
 * `generated` as it was, so it names none and the host records its own.
 */
function pushedProducer(file: Frontmatter, stored: Frontmatter | undefined): string | undefined {
  const generated = (file as Record<string, unknown>).generated;
  if (generated === null || typeof generated !== "object" || Array.isArray(generated)) return undefined;
  const by = (generated as Record<string, unknown>).by;
  if (!isPushableProducer(by)) return undefined;
  if (stored !== undefined && okfValuesEqual(generated, (stored as Record<string, unknown>).generated)) return undefined;
  return by;
}

function tooLarge(id: string, size: number, stated: number | null | undefined): string {
  const kib = (bytes: number) => Math.ceil(bytes / 1024);
  const bound = documentInputBound(stated);
  return stated === null || stated === undefined
    ? `'${id}' is ${kib(size)} KiB as sent; this host accepts up to ${kib(bound)} KiB per document (newer hosts accept about 960 KiB as sent)`
    : `'${id}' is ${kib(size)} KiB as sent; this host accepts up to ${kib(bound)} KiB per document`;
}

/** Why an edited root `index.md` is held where the host does not take root writes from this person. */
export const ROOT_HELD_MESSAGE = "the bundle's root index is edited in the Superbee app";

function held(id: string, rel: string, reason: HeldReason, message: string): HeldFile {
  return { id, path: rel, reason, message };
}

function droppedLinksRow(id: string, rel: string, links: readonly { to: string; bundle?: string }[]): HeldFile {
  const targets = [...new Set(links.map((link) => link.bundle === undefined ? link.to : `okf://${link.bundle}/${link.to}`))];
  const named = `${targets.slice(0, 10).join(", ")}${targets.length > 10 ? ", ..." : ""}`;
  return held(id, rel, "dropped_links", `'${id}' removes ${targets.length === 1 ? "a link" : `${targets.length} links`} (to ${named}); restore the link, or send the removal deliberately with sync --replace-links ${commandToken(id)}`);
}

/** In a preview: the hold a sync without `--replace-links` would record for this edit, or null. */
function droppedLinksHeld(id: string, rel: string, stored: OkfDocument, bytes: Buffer, okfVersion: OkfAuthoringVersion | undefined): HeldFile | null {
  let body: string;
  try {
    body = parseMarkdown(utf8(bytes)!, id, { okfVersion }).body;
  } catch {
    return null;
  }
  try {
    // The guard reads only the two documents; the bundle argument is unused by it.
    guardDroppedLinks({ root: "", backend: undefined as never }, stored, body, false, okfVersion, undefined, okfVersion === "0.3" ? "exact-edge" : undefined);
  } catch (error) {
    if (error instanceof BodyReplaceError && error.finding.reason === "dropped_links") return droppedLinksRow(id, rel, error.finding.dropped_links);
    if (error instanceof InvalidInputError) return held(id, rel, "not_sendable", `'${id}' is not a valid document: ${error.message}`);
    throw error;
  }
  return null;
}

/**
 * Why sync cannot send this document as it stands, or null. The checks mirror the kernel's
 * bounds and the transport's own refusal (`wholeDocumentRequest`), so a document the host would
 * refuse outright is held here instead of journaled and refused.
 */
export function unsendable(
  id: string,
  rel: string,
  bytes: Uint8Array,
  stored: { frontmatter: Frontmatter } | null,
  context: Pick<ScanContext, "bundleId" | "documentInputBytes"> & { readonly okfVersion: string | undefined },
  /**
   * The host kernel's fence, both halves ({@link heldPathReason}, {@link heldTypeReason}), for a
   * document sent to an existing bundle: the scan and a conflict's resolution pass what the host said about
   * model changes. Absent (`publish`, whose bundle create carries conventions and Views): no type rule.
   */
  fence?: { readonly definitionWrites: DefinitionWritesState; readonly sender?: "sync" | "app" },
): HeldFile | null {
  // Sent to an existing bundle: the path half of the host's fence first, then the type half below.
  if (fence && heldPathReason(rel, { definitionWrites: fence.definitionWrites }) === "convention_folder") {
    return held(id, rel, "convention_folder", heldPathMessage(rel, fence.definitionWrites, fence.sender));
  }
  const bound = documentInputBound(context.documentInputBytes);
  // The file's own bytes only screen out what cannot fit before it is parsed: a host that states
  // its bound stores up to 1 MiB (YAML frontmatter can be larger than its JSON), and the request's
  // JSON, measured below, decides.
  const screen = context.documentInputBytes === null || context.documentInputBytes === undefined ? bound : Math.max(bound, STORED_DOCUMENT_BYTES);
  if (bytes.byteLength > screen) return held(id, rel, "too_large", tooLarge(id, bytes.byteLength, context.documentInputBytes));
  const content = utf8(bytes);
  if (content === null) return held(id, rel, "not_sendable", `'${id}' is not UTF-8 text; sending it would change its bytes`);
  let request;
  try {
    request = wholeDocumentRequest(context.bundleId, { kind: "document.write", target: id, base: null, content }, context.okfVersion);
  } catch (error) {
    if (error instanceof WholeDocumentInputError) return held(id, rel, "not_sendable", error.message);
    throw error;
  }
  // A `document.write` is never a delete; the narrowing says so to the type checker.
  if (request.kind === "delete") throw new Error(`'${id}' became a delete request`);
  const { frontmatter } = request.payload;
  const sent = Buffer.byteLength(JSON.stringify(request.payload));
  if (sent > bound) return held(id, rel, "too_large", tooLarge(id, sent, context.documentInputBytes));
  if (Buffer.byteLength(JSON.stringify(frontmatter)) > FRONTMATTER_JSON_BYTES || Object.keys(frontmatter).length > FRONTMATTER_KEY_LIMIT) {
    return held(id, rel, "too_large", `'${id}' has more frontmatter than the host accepts (${FRONTMATTER_JSON_BYTES / 1024} KiB, ${FRONTMATTER_KEY_LIMIT} fields)`);
  }
  const typed = fence ? heldTypeReason(rel, frontmatter.type, fence.definitionWrites) : null;
  if (typed !== null) return held(id, rel, "not_sendable", typed);
  const storedType = stored?.frontmatter.type;
  if (typeof storedType === "string" && storedType !== frontmatter.type) {
    return held(id, rel, "type_change", `'${id}' changes type from '${storedType}' to '${String(frontmatter.type)}', which sync cannot send`);
  }
  return null;
}

/**
 * Journal every local edit in the folder, and report every file sync holds. A committed edit
 * updates the projection record in place (the caller writes it); a held file leaves it alone, so
 * the file is held again on the next scan until it changes or the person resolves it.
 */
export async function scanCheckout(context: ScanContext): Promise<ScanReport> {
  const { folder, local, projection } = context;
  const report: ScanReport = { committed: [], deleted: [], managedOnly: [], held: [], obstructed: new Set(), conflicted: [], pending: [] };
  const seen = new Set<string>();
  const blobs = context.blobs ? await captureTrackedBlobChanges(folder, context.blobs, context.preview) : { keys: new Set<string>(), held: [] };
  report.held.push(...blobs.held.map(row => held(row.key, row.key, row.reason, row.message)));
  if (blobs.held.length > 0) report.blobHeld = blobs.held.length;
  // The baseline is what the checkout held before this scan: files new in it never dilute the hold.
  const baselineIds = Object.entries(projection.files).filter(([, entry]) => !entry.deleted).map(([id]) => id);
  for (const { rel, symlink } of await walk(folder)) {
    if (blobs.keys.has(rel)) continue;
    const isMarkdown = rel.endsWith(".md");
    const id = isMarkdown ? conceptIdFromPath(rel) : rel;
    if (context.only && !context.only.has(id)) continue;
    if (symlink) {
      // The root step reports a root that is not a plain file, under the one id `index.md`.
      if (rel === ROOT_INDEX) continue;
      report.held.push(held(id, rel, "symlink", `${rel} is a symbolic link; sync sends only plain files`));
      if (isMarkdown) {
        seen.add(id);
        report.obstructed.add(id);
      }
      continue;
    }
    if (rel === ROOT_INDEX) {
      const bytes = await fs.readFile(path.join(folder, rel));
      if (digestOf(bytes) === projection.root) continue;
      // Where the host takes root writes, the run's root step sends the edit (or reports its conflict).
      if (context.rootWrites === "allowed") {
        if (context.preview) (projection.rootConflicted ? report.conflicted : report.pending).push(ROOT_INDEX);
        continue;
      }
      report.held.push(held(rel, rel, "reserved_file", ROOT_HELD_MESSAGE));
      continue;
    }
    // A file publish already sent with the bundle, still as it was sent: nothing to do.
    if (projection.extras?.[rel] !== undefined && digestOf(await fs.readFile(path.join(folder, rel))) === projection.extras[rel]) continue;
    if (isReservedFile(rel)) {
      report.held.push(held(rel, rel, "reserved_file", `${rel} is a reserved OKF file, which sync does not send`));
      continue;
    }
    if (!isMarkdown) {
      report.held.push(held(rel, rel, "not_a_document", isViewPagePath(rel) ? viewPageHeldMessage(rel) : `${rel} is not a .md document; files other than documents do not sync`));
      continue;
    }
    try {
      assertSafeConceptId(id);
    } catch (error) {
      report.held.push(held(id, rel, "unsafe_path", `${rel} cannot be a document id (${(error as Error).message})`));
      continue;
    }
    const file = path.join(folder, rel);
    const at = await readPlaced(folder, file);
    // Gone since the walk: the pass over recorded documents below takes it as deleted.
    if (at.state === "missing") continue;
    seen.add(id);
    if (at.state === "unsafe") {
      report.obstructed.add(id);
      report.held.push(held(id, rel, "unsafe_path", `${rel} ${UNSAFE_PLACE}, so sync cannot read it`));
      continue;
    }
    const { bytes } = at;
    const digest = digestOf(bytes);
    const entry = projection.files[id];
    if (entry && !entry.deleted && entry.digest === digest) continue;
    const stored = await local.backend.readWithJournal(id);
    // The file already says what the store holds (a crash after placing it, or a managed-only
    // edit): nothing to send; the record catches up.
    if (stored.document && sameAsStored(bytes, id, stored.document.doc, context.okfVersion)) {
      projection.files[id] = { digest, version: stored.document.version };
      report.managedOnly.push(id);
      continue;
    }
    // Edited against a version the host has since changed or deleted: reported as a conflict by
    // the run's closing pass, never journaled against the host's newer state.
    if ((await folderConflictFor(id, bytes, entry, local.backend, context.okfVersion)) !== null) {
      report.conflicted.push(id);
      continue;
    }
    if (!entry && !stored.document) {
      const twin = (await caseTwins(local.backend, projection)).get(foldPath(id));
      if (twin !== undefined && twin !== id) {
        report.held.push(held(id, rel, "case_collision", `'${id}' differs only in letter case from '${twin}', which a case-insensitive disk treats as the same file`));
        continue;
      }
    }
    const refusal = unsendable(id, rel, bytes, stored.document?.doc ?? null, context, { definitionWrites: context.definitionWrites ?? null });
    if (refusal) {
      report.held.push(refusal);
      continue;
    }
    if (context.preview) {
      // Preview skips commitLocal, which enforces the new-ID rule on a real scan.
      const why = stored.document ? null : nonCanonicalDocumentId(id);
      if (why) {
        report.held.push(held(id, rel, "not_sendable", new NonCanonicalDocumentIdError(id, why, undefined).message));
        continue;
      }
      const dropped = stored.document ? droppedLinksHeld(id, rel, stored.document.doc, bytes, context.okfVersion) : null;
      if (dropped) report.held.push(dropped);
      else report.pending.push(id);
      continue;
    }
    const parsed = parseMarkdown(utf8(bytes)!, id, { okfVersion: context.okfVersion });
    // The host admits a checkout's link removals outright (it holds the whole base), so this local
    // guard is the only one. An acceptance is pinned to the stored version it was judged against.
    const observedVersion = stored.document?.version;
    const okf03 = context.okfVersion === "0.3";
    const accepting = context.replaceLinks === id && observedVersion !== undefined;
    const producer = pushedProducer(parsed.frontmatter, stored.document?.doc.frontmatter);
    let committed;
    try {
      committed = await commitLocal(local, id, {
        mode: okf03 && observedVersion === undefined ? "create-only" : "replace-document",
        onAbsent: "create",
        preserveLinkText: okf03,
        ...((accepting || okf03) && observedVersion !== undefined ? { expectedVersion: observedVersion } : {}),
        ...(accepting ? { bodyReplace: { replaceLinks: true } } : {}),
        buildCandidate: () => ({ frontmatter: parsed.frontmatter, body: parsed.body }),
        ...(producer !== undefined ? { intentProducer: producer } : {}),
      });
    } catch (error) {
      if (error instanceof BodyReplaceError && error.finding.reason === "dropped_links") {
        report.held.push(droppedLinksRow(id, rel, error.finding.dropped_links));
        continue;
      }
      // The stored version moved after the guard judged the removal: nothing is journaled, and
      // the next scan judges the file against the new version.
      if (accepting && error instanceof VersionConflict) {
        report.held.push(held(id, rel, "dropped_links", `'${id}' changed in the checkout while sync checked its link removal; nothing was sent, run sync --replace-links ${commandToken(id)} again`));
        continue;
      }
      // The document breaks a rule of its OKF edition: the file stays as it is, for the person to fix.
      if (error instanceof InvalidInputError || error instanceof MalformedDocumentError) {
        report.held.push(held(id, rel, "not_sendable", `'${id}' is not a valid document: ${error.message}`));
        continue;
      }
      throw error;
    }
    projection.files[id] = { digest, version: committed.version };
    if (committed.intent) report.committed.push(id);
    if (context.replaceLinks === id) report.replaceLinksApplied = committed.intent !== null;
  }
  // A recorded document whose file is gone is a local deletion: a delete of exactly the version
  // the file held, compare-and-swap on the host.
  const deletions: { id: string; rel: string; version: string }[] = [];
  // A document with a change waiting to be sent is looked at too: its deletion took it off the record.
  const waiting = (await local.backend.listIntents(["pending", "refused"])).map((row) => row.target);
  for (const id of new Set([...Object.keys(projection.files), ...waiting])) {
    if (seen.has(id) || (context.only && !context.only.has(id))) continue;
    const rel = `${id}.md`;
    const { state } = await readPlaced(folder, path.join(folder, rel));
    if (state === "present") continue;
    if (state === "unsafe") {
      report.obstructed.add(id);
      // The walk already reported a link or a file; a folder it only went into.
      if (!report.held.some((row) => rel === row.path || rel.startsWith(`${row.path}/`))) {
        report.held.push(held(id, rel, "unsafe_path", `${rel} ${UNSAFE_PLACE}, so sync does not take '${id}' as deleted`));
      }
      continue;
    }
    const entry = projection.files[id];
    if (!entry) continue;
    const stored = await local.backend.readWithJournal(id);
    if (entry.deleted || !stored.document) {
      // Deleted on both sides: nothing is left to decide.
      delete projection.files[id];
      continue;
    }
    // A delete the host's fence would refuse (a file under a folder sync holds, or a stored View or
    // Convention it would not take a write to) is never sent: the host's version is placed back.
    const definitionWrites = context.definitionWrites ?? null;
    const refusedPath = heldPathReason(rel, { definitionWrites }) === "convention_folder";
    const refusedType = refusedPath ? null : heldTypeReason(rel, stored.document.doc.frontmatter.type, definitionWrites);
    if (refusedPath || refusedType !== null) {
      delete projection.files[id];
      report.held.push(held(id, rel, refusedPath ? "convention_folder" : "not_sendable", `${refusedPath ? heldPathMessage(rel, definitionWrites) : refusedType}; the host's version is placed back in the folder`));
      continue;
    }
    if (stored.intents.some((row) => row.state === "conflict")) {
      report.held.push(held(id, rel, "deleted_locally", `${rel} was deleted while '${id}' has a conflict to resolve; resolve it first`));
      continue;
    }
    if (stored.document.version !== entry.version) {
      // The store moved past the version the file held (a pull refreshed it while the file was
      // gone): the person deleted a version the host no longer has. Deleting the newer one would
      // remove a change they never saw, so the host's version is placed back instead.
      delete projection.files[id];
      report.held.push(held(id, rel, "deleted_locally", `${rel} was deleted, but the host changed '${id}' since; its current version is placed back in the folder, and deleting the file again deletes it`));
      continue;
    }
    deletions.push({ id, rel, version: entry.version });
  }
  const window = await readDeletionWindow(local.backend);
  const stats = await deletionWindowStats(local.backend, window);
  const { created, owned } = stats;
  const counted = stats.counted.length;
  const baseline = baselineIds.filter((id) => !created.has(id)).length;
  // Deleting what this checkout created within the window never counts, and is never held.
  const counting = deletions.filter(({ id }) => !created.has(id));
  const overall = deletionHold(counting.length, baseline, counted, window.baseline);
  // The same rule over the documents this checkout did not create since the last acceptance: its
  // own older additions never dilute the count of the documents it found in the bundle.
  const originals = deletionHold(
    counting.filter(({ id }) => !owned.has(id)).length,
    baselineIds.filter((id) => !created.has(id) && !owned.has(id)).length,
    stats.counted.filter((id) => !owned.has(id)).length,
  );
  const decision = overall.held || !originals.held ? { ...overall, basis: "all" as const } : { ...originals, basis: "originals" as const };
  // The deletes the host held are one set with this scan's: one hold at a time, one token.
  const parked = await parkedDeletions(local.backend);
  const { ids: union, token, bundle } = heldSet(parked, counting.map(({ id }) => id), window.host);
  const pendingHold = parked.length > 0 || (window.hold !== null && counting.some(({ id }) => window.hold!.ids.includes(id)));
  const holding = union.length > 0 && (pendingHold || decision.held);
  let accepting = false;
  let declined = false;
  if (holding && context.acceptDeletes === token) {
    // The token names this set; only the person's typed confirmation in a terminal admits it.
    accepting = context.confirmAccept !== undefined && (await context.confirmAccept({ count: union.length, ids: union, token, ...(bundle ? { bundle } : {}) }));
    declined = !accepting;
  }
  if (holding && !accepting) {
    const ids = union;
    if (!context.preview) await local.backend.writeMeta(DELETION_WINDOW_KEY, { ...window, hold: { ids, token } } satisfies DeletionWindow);
    report.hold = {
      count: union.length,
      ids,
      token,
      pending: pendingHold && !decision.held,
      deletions: bundle?.deletions ?? decision.deletions,
      baseline: bundle?.baseline ?? decision.baseline,
      basis: bundle ? "bundle" : decision.basis,
      ...(context.acceptDeletes !== undefined && !declined ? { acceptMismatch: context.acceptDeletes } : {}),
      ...(declined ? { acceptDeclined: true as const } : {}),
    };
    const counts = bundle
      ? `${bundle.deletions} of the ${bundle.baseline} documents in the bundle`
      : decision.basis === "originals"
        ? `${decision.deletions} of the ${decision.baseline} documents this checkout did not create itself`
        : `${decision.deletions} of the ${decision.baseline} documents`;
    for (const { id, rel } of counting) {
      report.held.push(held(id, rel, "bulk_deletion", `${rel} is one of ${union.length} files deleted and held: with the deletes of the last day that is ${counts}${pendingHold && !decision.held ? " (held since an earlier sync)" : ""}, so none is sent. Put the files back with sync --restore-deletes; removing them from the bundle needs the person to confirm it in their own terminal (see deletions_held)`));
    }
    // Deleting what the checkout created today is not part of the hold; it goes out as usual.
    const heldIds = new Set(ids);
    deletions.splice(0, deletions.length, ...deletions.filter(({ id }) => !heldIds.has(id)));
  }
  if (!context.preview && !report.hold && (counting.length > 0 || window.hold !== null)) {
    // Opening the window freezes its baseline; an acceptance, or a hold whose files came back, closes it.
    const opening = counted === 0 && counting.length > 0 && !accepting;
    const next: DeletionWindow = { acceptedAt: window.acceptedAt, acceptedSequence: window.acceptedSequence ?? null, baseline: accepting ? null : opening ? baseline : window.baseline, hold: null, host: null };
    await local.backend.writeMeta(DELETION_WINDOW_KEY, next satisfies DeletionWindow);
  }
  if (context.preview) {
    report.pending.push(...deletions.map(({ id }) => id));
    return report;
  }
  const admitted: string[] = [];
  for (const { id, rel, version } of deletions) {
    try {
      const journaled = await deleteLocal(local, id, { expectedVersion: version });
      if (journaled.intent) admitted.push(journaled.intent.requestId);
    } catch (error) {
      if (error instanceof InvalidInputError) {
        report.held.push(held(id, rel, "deleted_locally", `${rel} was deleted, but sync cannot delete '${id}' now: ${error.message}`));
        continue;
      }
      throw error;
    }
    delete projection.files[id];
    report.deleted.push({ id, inbound: [] });
  }
  if (accepting) {
    // The deletes the host held go out again under fresh identities, with the person's count.
    let requeued = 0;
    for (const row of parked) if (await supersedeDeletion(local.backend, row)) requeued += 1;
    // An explicit acceptance admits the whole window and starts a new one. It is written after the
    // deletes are journaled and requeued: a crash in between leaves them counted, which only holds more.
    await local.backend.writeMeta(DELETION_WINDOW_KEY, { acceptedAt: new Date().toISOString(), acceptedSequence: await latestSequence(local.backend), baseline: null, hold: null, host: null } satisfies DeletionWindow);
    report.accepted = admitted.length + requeued;
    // The host counts the whole bundle: the person confirmed the host's count when it answered
    // one, else this checkout's own (a second prompt follows only if the bundle's is higher).
    report.acceptDeletes = Math.min(Math.max(bundle?.deletions ?? decision.deletions, union.length, 1), MAXIMUM_ACCEPTED_DELETIONS);
  }
  const inbound = await inboundLinks(local.backend, report.deleted.map((row) => row.id), context.okfVersion);
  for (const row of report.deleted) row.inbound.push(...(inbound.get(row.id) ?? []));
  return report;
}

/**
 * The documents the store holds that link to each of `ids`. The host never checks or cascades
 * links, so a person deleting a linked document is warned, never refused (design binding
 * decision 2).
 */
export async function inboundLinks(store: JournaledBackend, ids: Iterable<string>, okfVersion?: OkfAuthoringVersion): Promise<Map<string, string[]>> {
  const byId = new Map<string, string[]>([...ids].map((id) => [id, []]));
  if (byId.size === 0) return byId;
  const rows = await store.readHeads({ project: (head) => ({ id: head.id, raw: head.raw }) });
  for (const { id, raw } of rows) {
    let links;
    try {
      const parsed = parseMarkdown(raw, id, { okfVersion });
      links = parseLinks({ id, frontmatter: parsed.frontmatter, body: parsed.body }, okfVersion);
    } catch {
      continue;
    }
    for (const link of links) {
      const inbound = byId.get(link.to);
      if (inbound && link.to !== id && !inbound.includes(id)) inbound.push(id);
    }
  }
  for (const inbound of byId.values()) inbound.sort();
  return byId;
}

export interface ExportReport {
  /** Documents whose file now holds the store's bytes. */
  readonly placed: string[];
  /** Documents whose file was removed because the host no longer has them. */
  readonly removed: string[];
  /** Documents whose file was edited in the meantime and so was kept, as it is. */
  readonly kept: string[];
  /** Host documents the folder cannot hold as they are (a case twin, or a symbolic link on the way). */
  readonly held: HeldFile[];
}

/**
 * Bring the folder up to the store for every settled document whose version moved past its
 * record, and remove the files of recorded documents the store no longer holds. Never
 * overwrites: a file is replaced or removed only while it still holds its recorded bytes.
 * `only` restricts the pass to some ids; `placeMissing` lets a missing file be placed again (the
 * resolve path's "take", which is how a person discards a local deletion).
 */
export async function exportCheckout(
  folder: string,
  store: JournaledBackend,
  projection: ProjectionRecord,
  options: { only?: ReadonlySet<string>; placeMissing?: boolean; regularFilesOnly?: boolean; signal?: AbortSignal } = {},
): Promise<ExportReport> {
  const report: ExportReport = { placed: [], removed: [], kept: [], held: [] };
  const unsettled = new Set((await store.listIntents(UNSETTLED_STATES)).map((row) => row.target));
  const heads = await store.readHeads({ project: (head) => ({ id: head.id, version: head.version, raw: head.raw }) });
  const twins = await caseTwins(store, projection);
  const present = new Set<string>();
  for (const head of heads) {
    present.add(head.id);
    if (options.only && !options.only.has(head.id)) continue;
    if (unsettled.has(head.id)) continue;
    const entry = projection.files[head.id];
    if (entry && !entry.deleted && entry.version === head.version) continue;
    const rel = `${head.id}.md`;
    const file = path.join(folder, rel);
    if (!entry) {
      const twin = twins.get(foldPath(head.id));
      if (twin !== undefined && twin !== head.id) {
        report.held.push(held(head.id, rel, "case_collision", `the host's '${head.id}' differs only in letter case from '${twin}', which a case-insensitive disk treats as the same file; rename one in the Superbee app`));
        continue;
      }
    }
    const next = Buffer.from(head.raw, "utf8");
    const at = await readPlaced(folder, file);
    if (at.state === "unsafe") {
      report.held.push(held(head.id, rel, "unsafe_path", `${rel} ${UNSAFE_PLACE}, so sync does not place it`));
      continue;
    }
    const found = at.state === "present" ? at.bytes : null;
    if (found !== null && digestOf(found) === digestOf(next)) {
      // Already placed (a run that stopped before recording it): the record catches up.
      options.signal?.throwIfAborted();
      projection.files[head.id] = { digest: digestOf(next), version: head.version };
      continue;
    }
    if (found === null) {
      // A recorded document whose file is gone was deleted locally: it stays gone.
      if (entry && !entry.deleted && !options.placeMissing) continue;
      options.signal?.throwIfAborted();
      try {
        await ensureParentInside(folder, file);
      } catch (error) {
        if (!(error instanceof UnsafePlacementError)) throw error;
        report.held.push(held(head.id, rel, "unsafe_path", error.message));
        continue;
      }
      options.signal?.throwIfAborted();
      const outcome = await placeNew(file, next);
      if (outcome.placed) {
        if (options.regularFilesOnly) {
          if (await parentUnsafe(folder, file)) { report.held.push(held(head.id, rel, "unsafe_path", "record placement parent changed")); continue; }
          const confirmed = readRegularFileNoFollowSync(file, { maximumBytes: next.length });
          if (confirmed.state !== "present" || !confirmed.bytes.equals(next)) { report.held.push(held(head.id, rel, "unsafe_path", "record placement leaf changed")); continue; }
        }
        options.signal?.throwIfAborted();
        projection.files[head.id] = { digest: digestOf(next), version: head.version };
        report.placed.push(head.id);
      } else report.kept.push(head.id);
      continue;
    }
    if (!entry || entry.deleted || digestOf(found) !== entry.digest) {
      report.kept.push(head.id);
      continue;
    }
    const outcome = await replaceGuarded(file, found, next);
    if (outcome.placed) {
      projection.files[head.id] = { digest: digestOf(next), version: head.version };
      report.placed.push(head.id);
    } else report.kept.push(head.id);
  }
  for (const [id, entry] of Object.entries(projection.files)) {
    if (present.has(id) || (options.only && !options.only.has(id))) continue;
    const file = path.join(folder, `${id}.md`);
    const at = await readPlaced(folder, file);
    if (at.state === "missing") delete projection.files[id];
    if (at.state !== "present") continue;
    const found = at.bytes;
    if (entry.deleted) continue;
    if (digestOf(found) !== entry.digest) {
      // Edited while the host deleted it: the file stays and is a conflict until resolved, never a
      // new document to the next scan.
      projection.files[id] = { ...entry, deleted: true };
      report.kept.push(id);
      continue;
    }
    if (await removeGuarded(file, found)) {
      delete projection.files[id];
      report.removed.push(id);
    } else report.kept.push(id);
  }
  return report;
}

/** Remove a file only while it holds exactly `expected`: move it aside, verify, then unlink. */
export async function removeGuarded(file: string, expected: Uint8Array): Promise<boolean> {
  const aside = path.join(path.dirname(file), `.${path.basename(file)}.superbee-del-${process.pid}-${Date.now()}.tmp`);
  try {
    await fs.rename(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const found = await fs.readFile(aside);
  if (!Buffer.from(expected).equals(found)) {
    try {
      await fs.link(aside, file);
      await fs.unlink(aside);
    } catch {
      // Another file took the name: both are kept, the moved-aside bytes under their dot-name.
    }
    return false;
  }
  await fs.unlink(aside);
  return true;
}

export type FolderConflictReason = "changed_remotely" | "deleted_remotely";

/**
 * Why a file's current bytes cannot be sent as they stand, or null. A file is judged against its
 * projection record: its edit was made against the version the record names. When the store,
 * with no local change journaled for the document, has since moved to another version (a pull
 * refreshed it) or no longer has the document (the host deleted it), the host changed that
 * document concurrently with the edit: a conflict. A file with no record where the store holds
 * the document is a concurrent creation, the same conflict.
 */
export async function folderConflictFor(
  id: string,
  bytes: Uint8Array | null,
  entry: ProjectionEntry | undefined,
  store: JournaledBackend,
  okfVersion?: OkfAuthoringVersion,
): Promise<FolderConflictReason | null> {
  if (bytes === null) return null;
  if (entry && !entry.deleted && digestOf(bytes) === entry.digest) return null;
  const read = await store.readWithJournal(id);
  if (read.intents.some((row) => row.state !== "acknowledged")) return null;
  if (!read.document) return entry ? "deleted_remotely" : null;
  // A file that already says what the store holds is in sync, whatever its record says.
  if (sameAsStored(bytes, id, read.document.doc, okfVersion)) return null;
  if (!entry) return "changed_remotely";
  return entry.deleted || entry.version !== read.document.version ? "changed_remotely" : null;
}

export interface FolderConflict {
  readonly id: string;
  readonly reason: FolderConflictReason;
}

/** Every folder conflict in the checkout now: the closing pass of a run, after export and push. */
export async function folderConflicts(folder: string, store: JournaledBackend, projection: ProjectionRecord, okfVersion?: OkfAuthoringVersion): Promise<FolderConflict[]> {
  const out: FolderConflict[] = [];
  for (const { rel } of await walk(folder)) {
    if (!rel.endsWith(".md") || isReservedFile(rel)) continue;
    const id = conceptIdFromPath(rel);
    try {
      assertSafeConceptId(id);
    } catch {
      continue;
    }
    const at = await readPlaced(folder, path.join(folder, rel));
    if (at.state !== "present") continue;
    const reason = await folderConflictFor(id, at.bytes, projection.files[id], store, okfVersion);
    if (reason) out.push({ id, reason });
  }
  return out;
}

/** Every document spelling the store and the record know, by its case-folded path. */
async function caseTwins(store: JournaledBackend, projection: ProjectionRecord): Promise<Map<string, string>> {
  const twins = new Map<string, string>();
  for (const id of Object.keys(projection.files)) twins.set(foldPath(id), id);
  for (const id of await store.readHeads({ project: (head) => head.id })) if (!twins.has(foldPath(id))) twins.set(foldPath(id), id);
  return twins;
}

/** Every file under the folder whose name is a placement temp, relative; symlinked folders are not entered. */
async function placementTemps(folder: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(path.join(folder, prefix), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory() && !entry.name.startsWith(".")) out.push(...(await placementTemps(folder, rel)));
    else if (entry.isFile() && PLACEMENT_TEMP.test(entry.name)) out.push(rel);
  }
  return out;
}

/**
 * Finish or undo a placement a crash interrupted, under the checkout lock, before anything reads
 * the folder. Every temp holds bytes that are either reproducible (a staged `new` copy of store
 * bytes) or a file's own bytes moved aside (`pre` for a replacement, `del` for a removal):
 * - a staged copy is dropped;
 * - moved-aside bytes go back under their name when the name is free, except that a removal of
 *   exactly the recorded bytes is completed instead (the document was deleted on the host);
 * - when the name is taken, moved-aside bytes that match it or the record are dropped, and so are
 *   bytes a `--resolve take` recorded as discarded; any other bytes are kept where they are, never
 *   deleted.
 * The discard records are cleared afterwards: a take the crash interrupted is either complete now
 * or its file is back, and the conflict still stands.
 */
export async function recoverPlacements(folder: string, projection: ProjectionRecord): Promise<void> {
  for (const rel of await placementTemps(folder)) {
    const temp = path.join(folder, rel);
    const [, name, label] = PLACEMENT_TEMP.exec(path.basename(rel))!;
    const target = path.join(path.dirname(temp), name!);
    if (label === "new") {
      await fs.unlink(temp).catch(() => {});
      continue;
    }
    const aside = await fs.readFile(temp);
    const relTarget = path.relative(folder, target).split(path.sep).join("/");
    const entry = relTarget.endsWith(".md") ? projection.files[conceptIdFromPath(relTarget)] : undefined;
    const recorded = relTarget === ROOT_INDEX ? projection.root !== null && digestOf(aside) === projection.root : entry !== undefined && digestOf(aside) === entry.digest;
    const discarded = relTarget.endsWith(".md") && projection.discarded?.[conceptIdFromPath(relTarget)] === digestOf(aside);
    const current = await readPlaced(folder, target);
    if (current.state === "missing") {
      if (label === "del" && recorded) {
        await fs.unlink(temp);
        continue;
      }
      try {
        await fs.link(temp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      await fs.unlink(temp);
      continue;
    }
    if (current.state === "present" && (recorded || discarded || current.bytes.equals(aside))) await fs.unlink(temp);
  }
  delete projection.discarded;
}

/** Initial visibility for one exact create already admitted to the local journal. Never replaces. */
export async function placeQueuedLocalCreate(folder: string, store: JournaledBackend, projection: ProjectionRecord, admission: { id: string; requestId: string; localVersion: string; rawDigest: string }, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  if (Object.hasOwn(projection.files, admission.id)) return false;
  const snapshot = await store.readWithJournal(admission.id), row = snapshot.intents[0];
  if (!snapshot.document || snapshot.intents.length !== 1 || !row || row.requestId !== admission.requestId || row.kind !== "document.write" || row.target !== admission.id || row.base !== null || row.baseContent !== null || row.after || row.recreates || row.local !== admission.localVersion || snapshot.document.version !== admission.localVersion || !snapshot.raw || digestOf(Buffer.from(snapshot.raw)) !== admission.rawDigest || row.content !== snapshot.raw) return false;
  const file = path.join(folder, `${admission.id}.md`);
  const twins = await caseTwins(store, projection), twin = twins.get(foldPath(admission.id));
  if (twin !== undefined && twin !== admission.id || await parentUnsafe(folder, file)) return false;
  const next = Buffer.from(snapshot.raw), found = readRegularFileNoFollowSync(file, { maximumBytes: Buffer.byteLength(snapshot.raw) });
  if (found.state === "unsafe" || found.state === "present" && !found.bytes.equals(next)) return false;
  if (found.state === "missing") {
    signal?.throwIfAborted();
    try { await ensureParentInside(folder, file); } catch (error) { if (error instanceof UnsafePlacementError) return false; throw error; }
    signal?.throwIfAborted();
    const placed = await placeNew(file, next);
    if (!placed.placed) {
      const raced = readRegularFileNoFollowSync(file, { maximumBytes: next.length });
      if (raced.state !== "present" || !raced.bytes.equals(next)) return false;
    }
  }
  const after = await store.readWithJournal(admission.id);
  if (!after.document || after.document.version !== snapshot.document.version || after.raw !== snapshot.raw || !equalJournalValue(after.intents, snapshot.intents) || Object.hasOwn(projection.files, admission.id)) return false;
  if (await parentUnsafe(folder, file)) return false;
  const confirmed = readRegularFileNoFollowSync(file, { maximumBytes: next.length });
  if (confirmed.state !== "present" || !confirmed.bytes.equals(next)) return false;
  signal?.throwIfAborted();
  projection.files[admission.id] = { digest: digestOf(next), version: snapshot.document.version };
  return true;
}
