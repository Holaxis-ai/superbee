// One row per document for a hosted sync (client contract, section 3.4): what happened to each
// local change, and the one next step for it. The row states are fixed:
//
//   committed  the host accepted the whole document
//   conflict   the document changed on the host too; nothing was merged (inspect, then resolve)
//   held       sync cannot send this file as it stands; it stays in the folder, nothing is sent
//   refused    the host refused this document's content, or refused writes to the bundle
//   unknown    the answer was lost; the next sync looks it up by the same request identity
//   paused     sync stopped before sending it (sign-in, or the sync quota); nothing was lost
//
// The exit code is non-zero while any row is not committed.
import type { IntentRecord } from "@superbee/core/journaled-backend";
import { CAPACITY_REFUSAL_CODES, DELETIONS_HELD_REFUSAL_CODE } from "@superbee/core/hosted-transport";
import { BUSY_REFUSAL_CODES, type UnstorableDocument } from "@superbee/browser-local";
import type { JournaledBackend } from "@superbee/core";
import { FileJournalCorruptError } from "@superbee/core/file-journaled-backend";
import { commandToken } from "../command-text.js";
import { cliInvocation } from "../invocation.js";
import { bindingReference, type CheckoutBinding } from "./binding.js";
import { hostedBundleReferenceText } from "./reference.js";

import { CliError, type CliErrorCode } from "../errors.js";
import type { FolderConflict, HeldFile } from "./sync-scan.js";
import type { HostedRowFindings } from "../write-findings.js";

/** Recorded refusals that say the bundle was busy, not that the content is wrong: requeued under a fresh identity, or folded into a later edit. The working copy owns the set. */
export { BUSY_REFUSAL_CODES };

export const ROW_STATES = ["committed", "conflict", "held", "refused", "unknown", "paused"] as const;
export type RowState = (typeof ROW_STATES)[number];

export interface SyncRow {
  readonly id: string;
  readonly state: RowState;
  /** A stable reason code an agent can branch on. */
  readonly reason: string;
  /** The committed version for a committed row; null otherwise. */
  readonly version: string | null;
  readonly message: string;
  /** On a committed row: what the host reported with the write, in a local receipt's terms (`write-findings.ts`). */
  readonly warnings?: HostedRowFindings["warnings"];
  readonly guidance?: HostedRowFindings["guidance"];
  /** On a refused row: the host's findings, as data (its message names them too). */
  readonly diagnostics?: HostedRowFindings["diagnostics"];
  readonly input_issues?: HostedRowFindings["input_issues"];
}

const SIGN_IN_CODES: ReadonlySet<string> = new Set(["AUTH_REQUIRED", "UNAUTHORIZED", "FORBIDDEN"]);

/** Why nothing was sent for a document that was never attempted, when the whole push did not run. */
export type NotSentReason = "read_only" | null;

export const QUOTA_MESSAGES = Object.freeze({
  principal:
    "paused: sync quota. Your sync quota for this bundle is used up (it counts your writes over a rolling 24 hours, shared with your browser editor). Nothing was lost; run sync again once earlier writes age out.",
  bundle:
    "paused: sync quota. This bundle's sync capacity is used up. Nothing was lost; run sync again later.",
});

export const READ_ONLY_MESSAGE =
  "The host refused writes to this bundle: you have read-only access, your access was withdrawn, or sync writes are not enabled for it. Your change stays in the folder; ask a bundle admin for write access, or make the change in the Superbee app.";
export const READ_ONLY_DELETE_MESSAGE =
  "The host refused writes to this bundle, so the document was not removed there. Put the file back with 'sync --restore-deletes' (or '--resolve take --doc <id>'), or ask a bundle admin for write access.";
export const HOST_HELD_DELETE_MESSAGE =
  "The host held this delete: with every deletion in the bundle over the last 24 hours it would remove over half of the bundle, so nothing was deleted. Put the file back with sync --restore-deletes; removing it from the bundle needs the person to confirm it in their own terminal (see deletions_held).";
export const ACCESS_WITHDRAWN_MESSAGE =
  "The host denied access to this bundle (403): your access was withdrawn. Signing in again does not restore it. Your change stays in the folder; ask a bundle admin for access.";

function refusalRow(id: string, row: IntentRecord, accessWithdrawn = false): SyncRow {
  const code = row.refusal?.code ?? "refused";
  const message = row.refusal?.message ?? "the host refused the change";
  if (code === CAPACITY_REFUSAL_CODES.principal) return { id, state: "paused", reason: "sync_quota_principal", version: null, message: QUOTA_MESSAGES.principal };
  if (code === CAPACITY_REFUSAL_CODES.bundle) return { id, state: "paused", reason: "sync_quota_bundle", version: null, message: QUOTA_MESSAGES.bundle };
  if (code === DELETIONS_HELD_REFUSAL_CODE) return { id, state: "held", reason: "bulk_deletion", version: null, message: HOST_HELD_DELETE_MESSAGE };
  if (code === "PERMISSION_DENIED") return { id, state: "refused", reason: "read_only", version: null, message: row.kind === "document.delete" ? READ_ONLY_DELETE_MESSAGE : READ_ONLY_MESSAGE };
  if (SIGN_IN_CODES.has(code) && accessWithdrawn) return { id, state: "refused", reason: "access_withdrawn", version: null, message: ACCESS_WITHDRAWN_MESSAGE };
  if (SIGN_IN_CODES.has(code)) return { id, state: "paused", reason: "sign_in", version: null, message: "The hosted session ended before this change was sent; sign in and run sync again." };
  if (BUSY_REFUSAL_CODES.has(code)) return { id, state: "paused", reason: "busy", version: null, message: "The host was busy and did not apply this change; run sync again." };
  // A model change the documents do not fit yet: the file stays, and a later sync that lands the
  // documents it names sends it again (section 5.3's retry pass), as does an edit to the Kind.
  if (code === "definition_incompatible") return { id, state: "refused", reason: code, version: null, message: `The host refused this model change (${code}): ${message} Fix the documents it names (the sync that sends them sends this change again), or edit the Kind and run sync again.` };
  return { id, state: "refused", reason: code, version: null, message: `The host refused this document (${code}): ${message} Edit the file and run sync again.` };
}

/** The row a pending intent that was not sent in this run stands for. */
function waitingRow(id: string, pausedBy: SyncRow | null, notSent: NotSentReason): SyncRow {
  if (notSent === "read_only") return { id, state: "refused", reason: "read_only", version: null, message: READ_ONLY_MESSAGE };
  if (pausedBy) return { ...pausedBy, id };
  return { id, state: "paused", reason: "not_sent", version: null, message: "Not sent in this run; run sync again." };
}

export const CHANGED_REMOTELY_MESSAGE = "The document also changed on the host. Nothing was merged or sent. Inspect it, then keep yours, take theirs, or revise.";
export const DELETED_REMOTELY_MESSAGE =
  "The document was deleted on the host while you changed it. Nothing was sent. Inspect it, then take the deletion, or keep your version to re-create it.";
export const CHANGED_WHILE_DELETED_MESSAGE =
  "The document changed on the host while you deleted it. Nothing was deleted. Inspect it, then keep your deletion (it deletes the host's current version) or take the host's version back.";
const FOLDER_CHANGED_MESSAGE =
  "The file was edited while the host changed this document (during a sync, or while sync held the file). Nothing was merged or sent. Inspect it, then keep your file, take the host's version, or revise.";

/**
 * The held rows for the host's documents this client cannot store, shared by sync and checkout.
 * The row's reason is the limit's code. The pull keeps asking for them, so nothing needs to be
 * re-run once the host's copy is repaired.
 */
export function unstorableHeld(documents: readonly UnstorableDocument[] | undefined): HeldFile[] {
  return (documents ?? []).map(({ id, code, message }) => ({
    id,
    path: id.endsWith(".md") ? id : `${id}.md`,
    reason: code,
    standalone: true,
    message: `The host's '${id}' cannot be stored by this client (${code}: ${message}). It was not placed or refreshed in this folder, and the rest of the bundle was. To come into this folder it has to be repaired where it is stored, and the next sync then places it with no extra step. Only a conflicting edit resolved with keep replaces the host's copy instead.`,
  }));
}

/** Whether a row is one {@link unstorableHeld} made: its next step is at the source, not in the folder. */
export function isUnstorableRow(row: SyncRow): boolean {
  return row.state === "held" && row.reason.startsWith("FRONTMATTER_");
}

/** The next step of an {@link unstorableHeld} row, with the sync command that places the document afterward. */
export function unstorableHelp(sync: string): string {
  return `repair the documents named in the FRONTMATTER_ rows where they are stored; this client cannot store them. Then: ${sync}`;
}

/**
 * True for a change that waits while something else is in its document's place. One the host may have
 * already does not: it is looked up, and sent again if it never arrived.
 */
export const isKeptBack = (row: IntentRecord, obstructed: ReadonlySet<string>): boolean =>
  obstructed.has(row.target) && (row.state === "refused" || (row.state === "pending" && row.attempts === 0));

export interface RowInputs {
  /** The scan's: documents with something other than their file at its path. */
  readonly obstructed: ReadonlySet<string>;
  /** Files edited against a version the host has since changed or deleted (`folderConflicts`). */
  readonly folderConflicts?: readonly FolderConflict[];
  /** Unsettled intents after the push, in journal order. */
  readonly unsettled: readonly IntentRecord[];
  /** Documents the host acknowledged in this run, with the committed version. */
  readonly acknowledged: ReadonlyMap<string, string>;
  /** Of those, the deletions, with the documents that still link to each (a warning, never a refusal). */
  readonly deleted?: ReadonlyMap<string, readonly string[]>;
  readonly held: readonly HeldFile[];
  /** Local changes the push did not offer (a create whose id differs only in case from a host document). */
  readonly blocked?: readonly HeldFile[];
  /** The host answered 403 during the push: a sign-in refusal is a withdrawn grant. */
  readonly accessWithdrawn?: boolean;
  readonly notSent: NotSentReason;
  /** Never-attempted documents deliberately left for a later bounded pass. */
  readonly deferred?: ReadonlySet<string>;
  /** The bundle's front page (the root `index.md`), synced by its own step: its row, if any. */
  readonly root?: SyncRow;
  /** What the host reported with this run's write of each document ({@link HostedRowFindings}). */
  readonly findings?: ReadonlyMap<string, HostedRowFindings>;
}

/** A row with the host's findings on its write: a commit's warnings and guidance, a refusal's diagnostics and input issues. */
function withFindings(row: SyncRow, findings: HostedRowFindings | undefined): SyncRow {
  if (!findings) return row;
  if (row.state === "committed" && row.reason === "committed") {
    const { warnings, guidance } = findings;
    return { ...row, ...(warnings ? { warnings } : {}), ...(guidance ? { guidance } : {}) };
  }
  if (row.state === "refused") {
    const { diagnostics, input_issues } = findings;
    return { ...row, ...(diagnostics ? { diagnostics } : {}), ...(input_issues ? { input_issues } : {}) };
  }
  return row;
}

/** One row per document, in a stable order: not-committed rows first, then by id. */
export function buildRows(inputs: RowInputs): SyncRow[] {
  const byTarget = new Map<string, IntentRecord[]>();
  // What is in a document's place is the reason its change waits, and that has a row of its own.
  for (const row of inputs.unsettled) if (!isKeptBack(row, inputs.obstructed)) byTarget.set(row.target, [...(byTarget.get(row.target) ?? []), row]);
  // A pause (quota, sign-in, read-only) stops the push, so the documents after it wait on it.
  let pausedBy: SyncRow | null = null;
  for (const [id, rows] of byTarget) {
    const head = rows[0]!;
    if (head.state !== "refused") continue;
    const row = refusalRow(id, head, inputs.accessWithdrawn);
    if (row.state === "paused" || row.reason === "read_only" || row.reason === "access_withdrawn") pausedBy = row;
  }
  const out = new Map<string, SyncRow>();
  for (const [id, rows] of byTarget) {
    const head = rows[0]!;
    switch (head.state) {
      case "conflict": {
        const deleted = head.remote !== undefined && head.remote.version === null;
        const deleting = rows[rows.length - 1]!.kind === "document.delete";
        out.set(id, {
          id,
          state: "conflict",
          reason: deleted ? "deleted_remotely" : "changed_remotely",
          version: null,
          message: deleting && !deleted ? CHANGED_WHILE_DELETED_MESSAGE : deleted ? DELETED_REMOTELY_MESSAGE : CHANGED_REMOTELY_MESSAGE,
        });
        break;
      }
      case "refused":
        out.set(id, refusalRow(id, head, inputs.accessWithdrawn));
        break;
      case "pending":
      case "in_flight":
        out.set(
          id,
          head.attempts > 0
            ? { id, state: "unknown", reason: "possibly_delivered", version: null, message: "The answer was lost; the change may have landed. The next sync looks it up by the same request, never sending it twice." }
            : inputs.deferred?.has(id) && !pausedBy && inputs.notSent === null
              ? { id, state: "paused", reason: "document_limit", version: null, message: "Not attempted: this pass reached its document limit. Run sync again in the same checkout." }
              : waitingRow(id, pausedBy, inputs.notSent),
        );
        break;
      default:
        break;
    }
  }
  for (const file of inputs.blocked ?? []) {
    out.set(file.id, { id: file.id, state: "held", reason: file.reason, version: null, message: `${file.message}. Nothing is sent for it.` });
  }
  for (const conflict of inputs.folderConflicts ?? []) {
    if (out.get(conflict.id)?.state === "conflict") continue;
    out.set(conflict.id, {
      id: conflict.id,
      state: "conflict",
      reason: conflict.reason,
      version: null,
      message: conflict.reason === "deleted_remotely" ? DELETED_REMOTELY_MESSAGE : FOLDER_CHANGED_MESSAGE,
    });
  }
  for (const [id, version] of inputs.acknowledged) {
    if (out.has(id)) continue;
    const inbound = inputs.deleted?.get(id);
    if (inbound === undefined) {
      out.set(id, { id, state: "committed", reason: "committed", version, message: "Sent and accepted." });
      continue;
    }
    const shown = inbound.slice(0, 10).join(", ");
    const links = inbound.length === 0 ? "" : ` ${inbound.length} document(s) still link here: ${shown}${inbound.length > 10 ? ", …" : ""}.`;
    out.set(id, { id, state: "committed", reason: "deleted", version: version === "" ? null : version, message: `Removed from the bundle; its history is kept on the host.${links}` });
  }
  if (inputs.root) out.set(inputs.root.id, inputs.root);
  for (const file of inputs.held) {
    const existing = out.get(file.id);
    if (existing && existing.state !== "committed") continue;
    out.set(file.id, { id: file.id, state: "held", reason: file.reason, version: null, message: file.standalone ? file.message : `${file.message}. The file stays as it is and ${existing ? "only the change recorded before is sent" : "nothing is sent"}.` });
  }
  const order = (row: SyncRow) => (row.state === "committed" ? 1 : 0);
  return [...out.values()].map((row) => withFindings(row, inputs.findings?.get(row.id))).sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function countRows(rows: readonly SyncRow[]): Record<RowState, number> {
  const counts = Object.fromEntries(ROW_STATES.map((state) => [state, 0])) as Record<RowState, number>;
  for (const row of rows) counts[row.state] += 1;
  return counts;
}

/**
 * The failure a finished sync reports when any row is not committed, or null. Precedence: a
 * row that needs the person (conflict, held, refused content) is CONFLICT (exit 5); a bundle
 * that refuses writes is FORBIDDEN (exit 2); a pause or a lost answer is TRANSIENT (exit 1).
 */
export function rowsFailure(rows: readonly SyncRow[], includesBlobs = false): { code: CliErrorCode; message: string } | null {
  const pending = rows.filter((row) => row.state !== "committed");
  if (pending.length === 0) return null;
  const needsPerson = pending.filter((row) => row.state === "conflict" || row.state === "held" || (row.state === "refused" && row.reason !== "read_only" && row.reason !== "access_withdrawn"));
  if (needsPerson.length > 0) return { code: "CONFLICT", message: `${pending.length} ${includesBlobs ? "file(s)" : "document(s)"} not synced; ${needsPerson.length} need your decision` };
  if (pending.some((row) => row.reason === "read_only" || row.reason === "access_withdrawn")) return { code: "FORBIDDEN", message: `${pending.length} ${includesBlobs ? "file(s)" : "document(s)"} not synced: the host refused writes to this bundle` };
  return { code: "TRANSIENT", message: `${pending.length} ${includesBlobs ? "file(s)" : "document(s)"} not synced yet; run sync again` };
}

/**
 * What a checkout's receipt says about the documents it could not store, and the exit that goes
 * with it: the same rows and the same exit as a sync that holds them. Null when it stored them all.
 */
export function unstorableReceipt(documents: readonly UnstorableDocument[] | undefined, sync: string): { fields: Record<string, unknown>; help: string[]; failure: CliError } | null {
  const rows = buildRows({ unsettled: [], obstructed: new Set(), acknowledged: new Map(), held: unstorableHeld(documents), notSent: null });
  const failure = rowsFailure(rows);
  if (!failure) return null;
  const counts = countRows(rows);
  return { fields: { status: "incomplete", counts, rows }, help: [unstorableHelp(sync)], failure: receiptFailure(failure, { counts }) };
}

/**
 * The refusal when this checkout's local store holds something it cannot read. It stops before
 * anything is sent or placed, because those bytes are not trusted, whatever refused them. The
 * host is not at fault and has nothing to repair; a fresh checkout starts the local state over.
 */
export function storeUnreadable(binding: CheckoutBinding, documents: readonly { id: string; code: string }[]): CliError {
  const named = documents.length > 0 ? `holds a copy of ${documents.slice(0, 5).map((row) => `'${row.id}'`).join(", ")} that cannot be read (${[...new Set(documents.map((row) => row.code))].join(", ")})` : "cannot be read";
  return new CliError("CONFLICT", `this checkout's local store ${named}. Nothing was sent or placed, and your files were not changed`, {
    details: { reason: "store_damaged", folder: binding.path, documents },
    help: `copy any unsent edits out of ${binding.path}, then make a fresh checkout: ${cliInvocation()} checkout --release ${commandToken(binding.path)}, then ${cliInvocation()} checkout ${commandToken(hostedBundleReferenceText(bindingReference(binding)))} --host ${commandToken(binding.origin)} --dir <new folder>`,
  });
}

/** Stop now if the local store holds a record it cannot read, before anything else reads it. */
export async function assertStoreReadable(store: JournaledBackend, binding: CheckoutBinding): Promise<void> {
  const unreadable = (await store.readHeads({ project: (head) => (head.malformed ? { id: head.id, code: head.malformed.code as string } : null) })).filter((row) => row !== null);
  if (unreadable.length > 0) throw storeUnreadable(binding, unreadable);
}

/** A store that cannot be opened at all, in the same terms; any other error is unchanged. */
export function storeOpenFailure(error: unknown, binding: CheckoutBinding): unknown {
  return error instanceof FileJournalCorruptError ? storeUnreadable(binding, []) : error;
}

/** The exit that goes with an already-printed receipt: the envelope is not printed again. */
export function receiptFailure(failure: { code: CliErrorCode; message: string }, details: Record<string, unknown>): CliError {
  return new CliError(failure.code, failure.message, { details, handled: true });
}
