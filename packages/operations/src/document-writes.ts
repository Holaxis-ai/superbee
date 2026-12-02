/**
 * What the document writes share at run time: the frontmatter guard, the store wrapper that marks
 * where the save starts, the refusal each failure means, the Kind findings as the wire carries
 * them, and the receipt, each bounded by the calling contract. Create, update, replace and delete
 * use them.
 *
 * Every refusal says what was saved. Everything before the store's first `write*` or `delete*`
 * call is `not_applied`; once one has started, any failure but the store's own refusals before a
 * byte is written is `unknown`.
 */
import { readBundleOkfVersion } from "@superbee/core/bundle-ops";
import {
  BodyReplaceError,
  DocumentNotFoundError,
  KindConformanceError,
  assertWritableConceptDocument,
  bodyPreviewFinding,
  computeDroppedLinks,
  parseTimestamp,
  type DocumentMutationResult,
} from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
import { parseLinksFromDoc } from "@superbee/core/links";
import { foldPath } from "@superbee/core/path-fold";
import {
  FilesystemIdentityAliasError,
  InvalidInputError,
  MalformedDocumentError,
  VersionConflict,
  isReservedFile,
  pathFromConceptId,
  type OkfDocument,
  type StorageBackend,
} from "@superbee/core/storage";
import type { z } from "zod";
import { canonicalJsonByteLength } from "./canonical-json.js";
import { fieldTypeSchema } from "./bundles-model-contract.js";
import { versionSchema } from "./document-schemas.js";
import {
  BODY_DIAGNOSTIC_MESSAGES,
  KIND_DIAGNOSTIC_MESSAGES,
  MANAGED_FIELDS,
  OKF03_LINK_REMOVAL_MESSAGE,
  UNSAFE_KEYS,
  kindDiagnosticCodeSchema,
  kindDiagnosticMessageAllowed,
  writeLinksSchema,
  type DiagnosticSet,
  type InputIssue,
  type KindDiagnosticCode,
} from "./document-write-schemas.js";
import { OperationRefusal, refusal, type OperationContext, type OperationContract } from "./operation.js";

type WriteContract = OperationContract<string, z.ZodObject, z.ZodObject, string>;

const encoder = new TextEncoder();
/** Whether `value` is a string of at most `maximum` UTF-8 bytes: the bound every string a write
 * passes on keeps. */
export const fits = (value: unknown, maximum = 256): value is string =>
  typeof value === "string" && encoder.encode(value).byteLength <= maximum;

/** A refusal that says nothing was saved. */
export const notApplied = (code: string, details: Record<string, unknown> = {}, cause?: unknown) =>
  new OperationRefusal(code, undefined, { writeState: "not_applied", ...details }, { cause });

/** An `invalid_input` refusal naming one input path. */
export const invalidInput = (path: string, message: string) =>
  notApplied("invalid_input", { inputIssues: [{ path: issuePath(path), message }] satisfies InputIssue[] });

/** An input path of keys and positions. A path over 256 bytes keeps its first segment, so a long
 * caller key is never sent back whole. */
export function issuePath(path: string): string {
  if (encoder.encode(path).byteLength <= 256) return path || "(input)";
  const first = path.split(".")[0] ?? "";
  return fits(first) ? first : "(input)";
}

/** The message of a managed field a caller sent. */
export const MANAGED_MESSAGE =
  "Managed frontmatter is set by the server; remove it (timestamp, actor, generated, superbee_updated_by, verified, okf_version).";

/** `value` is plain JSON data, nested at most 8 levels, with safe key names. Given `{ listMessage }`
 * instead of `true`, it holds no list anywhere, and the message says what to send instead. (A
 * `__proto__` key never reaches here: schema parsing drops it.) */
export function checkJsonData(value: unknown, at: string, lists: true | { readonly listMessage: string } = true): void {
  const visit = (item: unknown, depth: number, path: string): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    // Containers are bounded, not their scalar leaves.
    if (depth > 8) throw invalidInput(path, "Collections may nest at most 8 levels deep.");
    if (Array.isArray(item)) {
      if (lists !== true) throw invalidInput(path, lists.listMessage);
      item.forEach((child, index) => visit(child, depth + 1, `${path}.${index}`));
      return;
    }
    if (!item || typeof item !== "object" || Object.getPrototypeOf(item) !== Object.prototype)
      throw invalidInput(path, "Only JSON values are accepted.");
    for (const [key, child] of Object.entries(item)) {
      if (UNSAFE_KEYS.has(key) || !key || encoder.encode(key).byteLength > 256)
        throw invalidInput(path, "A field name is empty, reserved or longer than 256 bytes.");
      visit(child, depth + 1, `${path}.${key}`);
    }
  };
  visit(value, 0, at);
}

/** Whether `key` is managed frontmatter a caller may not send: every managed field, except the
 * legacy `timestamp` when the door lets its caller author it (`authoredTimestamp`). */
export const managedField = (key: string, ports: Pick<DocumentWritePorts, "authoredTimestamp">) =>
  MANAGED_FIELDS.has(key) && !(key === "timestamp" && ports.authoredTimestamp === true);

/** The frontmatter is plain JSON data (`checkJsonData`) with no managed field (`managedField`). */
export function checkFrontmatter(
  frontmatter: Record<string, unknown>,
  ports: Pick<DocumentWritePorts, "authoredTimestamp"> = {},
  at = "frontmatter",
): void {
  checkJsonData(frontmatter, at);
  for (const key of Object.keys(frontmatter)) if (managedField(key, ports)) throw invalidInput(`${at}.${key}`, MANAGED_MESSAGE);
}

/** Refuses an id a bundle keeps for its own files (index, log), in any letter case: on a
 * case-insensitive disk `Index` or `LOG` is the bundle's own file. Behind the refusal (its
 * `cause`, never on the wire) is Core's error for the same id: its reserved-file refusal, or, for
 * another spelling of a reserved file the store holds (`held`), the error a case-insensitive disk
 * gives, naming the file's own spelling. */
export function refuseReservedId(id: string, held = false): void {
  const reserved = pathFromConceptId(foldPath(id));
  if (!isReservedFile(reserved)) return;
  const own = pathFromConceptId(id);
  const refused = invalidInput("documentId", "This id is kept for a bundle's own files (index, log). Choose another id.");
  if (own === reserved) throw withCause(refused, coreRefusal(() => assertWritableConceptDocument({ id, frontmatter: { type: "-" }, body: "" })));
  throw withCause(refused, held ? aliasOf(own, reserved) : undefined);
}

/** Whether `store` holds the bundle file (index, log) that `id` spells another way: what
 * {@link refuseReservedId} names behind its refusal. */
export async function reservedFileHeld(store: StorageBackend, id: string): Promise<boolean> {
  const reserved = pathFromConceptId(foldPath(id));
  if (!isReservedFile(reserved) || reserved === pathFromConceptId(id)) return false;
  const at = reserved.lastIndexOf("/");
  try {
    return (await store.readReserved(reserved.slice(0, Math.max(at, 0)), reserved.slice(at + 1) as "index.md" | "log.md")) !== null;
  } catch {
    return false;
  }
}

/** What `check` throws, or nothing. */
function coreRefusal(check: () => void): unknown {
  try {
    check();
  } catch (error) {
    return error;
  }
  return undefined;
}

/**
 * Core's error for a new `path` that a stored `other` holds under another spelling (`foldPath`
 * makes them one file or folder): the first segment the two spell differently, as a
 * case-insensitive or normalizing disk refuses it, naming the stored spelling. Nothing when they
 * spell every shared segment alike (a stored file where `path` needs a folder).
 */
export function aliasOf(path: string, other: string): FilesystemIdentityAliasError | undefined {
  const mine = path.split("/");
  const theirs = other.split("/");
  const index = mine.findIndex((segment, at) => at < theirs.length && segment !== theirs[at]);
  if (index < 0) return undefined;
  const file = index === mine.length - 1 && index === theirs.length - 1;
  return new FilesystemIdentityAliasError(path, mine[index]!, theirs[index], file ? "file" : "folder", index);
}

/** The bundle's OKF edition, as Core's mutation reads it (`0.1` when the root names none). */
export async function bundleEdition(store: StorageBackend): Promise<string> {
  return (await readBundleOkfVersion({ root: "/", backend: store })) ?? "0.1";
}

/** A `validation_failed` refusal with one body finding. */
const bodyFinding = (code: keyof typeof BODY_DIAGNOSTIC_MESSAGES, message: string = BODY_DIAGNOSTIC_MESSAGES[code]) =>
  notApplied("validation_failed", { diagnostics: { version: 2, items: [{ code, severity: "error", message }], truncated: false } });

/** What a changed body may do to the stored one's links: keep each one, text included (`keep`);
 * change a link's text but keep its target (`relabel`, links compared by target, as Core compares
 * them); or drop and relabel links (`replace`). */
export type LinkChange = "keep" | "relabel" | "replace";

/**
 * What a door lets its caller change on a stored document (update, replace). Each is the door's to
 * decide, never an input key. Absent, the type stays as stored, and a changed body keeps the stored
 * one whole and keeps every link.
 */
export interface ChangePorts {
  /** What a changed body may do to links (`LinkChange`): for example `replace` when the caller
   * holds the whole document it read, or a person approved a diff showing the removal. Absent:
   * `keep`. */
  readonly links?: LinkChange;
  /** The caller may save a body that looks like a truncated preview of the stored one, having
   * said so deliberately. */
  readonly allowTruncatedBody?: boolean;
  /** The caller may change the type; the result is checked strictly under the new Kind. The type
   * is never removed. */
  readonly allowTypeChange?: boolean;
  /** On OKF 0.1, the stored `timestamp` stays as stored instead of moving to the write's instant,
   * for a door whose caller asked to keep it. Core still stamps one that is missing. */
  readonly keepLegacyTimestamp?: boolean;
  /** Renamed to `links`. Kept as `never` so a caller still passing the old key fails to compile
   * instead of having link removal silently refused. */
  readonly allowLinkRemoval?: never;
  readonly allowLinkRelabel?: never;
}

/** The body posture Core's mutation takes for `ports`, on `edition`. */
export function bodyPosture(ports: ChangePorts, edition: string) {
  const links = ports.links ?? "keep";
  return {
    bodyReplace: { replaceLinks: links === "replace", acceptTruncatedBody: ports.allowTruncatedBody === true },
    // OKF 0.3 keeps each link's text in Core's own guard.
    preserveLinkText: edition === "0.3" && links === "keep",
  };
}

/**
 * A write that changes a stored body keeps it whole and keeps its links, as `ports` allow: a body
 * that is a truncated preview of the stored one is refused unless `allowTruncatedBody`, and one
 * that drops or relabels a link (each link's source and target compared exactly) unless `links`
 * allows it. Core's own body guard runs first, inside the mutation; this is the stricter check for
 * OKF 0.1 and 0.2, where Core compares links by target only.
 */
export function assertBodyPreserved(existing: OkfDocument, body: string, ports: ChangePorts = {}): void {
  if (body === existing.body) return;
  if (!ports.allowTruncatedBody && bodyPreviewFinding(existing, body)) throw bodyFinding("BODY_PREVIEW_TRUNCATED");
  // A dropped target is Core's finding; with relabels allowed there is nothing stricter to check.
  if ((ports.links ?? "keep") !== "keep") return;
  const dropped = computeDroppedLinks(parseLinksFromDoc(existing), parseLinksFromDoc({ ...existing, body }), "exact-edge");
  if (dropped.length) throw bodyFinding("BODY_LINK_REMOVAL");
}

/** An authored `timestamp` in `fields` (at `at`) that the bundle's edition cannot read, by Core's
 * reading of it, is `invalid_input`, nothing saved. On OKF 0.3 it is kept as sent, as Core keeps it. */
export function checkAuthoredTimestamp(fields: Record<string, unknown> | undefined, edition: string, at: string): void {
  // OKF 0.3 keeps no legacy clock: Core keeps an authored `timestamp` as sent and never reads it.
  if (edition === "0.3" || fields === undefined || !Object.hasOwn(fields, "timestamp")) return;
  if (parseTimestamp(fields.timestamp, edition) === null)
    throw invalidInput(`${at}.timestamp`, "Send timestamp as a date and time this bundle's OKF edition reads, such as 2026-09-08T12:30:00Z.");
}

/**
 * On OKF 0.1, where the legacy `timestamp` is the document's change clock, the frontmatter with it
 * set to the write's instant, unless the caller authored one or the door keeps it (`kept`). Core
 * stamps it only when it is missing. A write that changes nothing else ignores it, so a no-op
 * stays one.
 */
export function refreshLegacyClock(
  frontmatter: OkfDocument["frontmatter"],
  edition: string,
  now: () => string,
  kept: boolean,
): OkfDocument["frontmatter"] {
  return edition === "0.1" && !kept ? { ...frontmatter, timestamp: now() } : frontmatter;
}

/** The ports of a write that saves a document (create, update, replace). */
export interface DocumentWritePorts {
  /** The bundle, already scoped to the caller. */
  readonly store: StorageBackend;
  /** Who the write is attributed to, as the door admitted the caller. Absent: no attribution. */
  readonly actor?: string;
  /** The OKF 0.2 content producer (`generated.by`), when it is not the actor. */
  readonly producer?: string;
  /** The bundle's Kind registry, when the door has already loaded it from this store for this
   * write. Absent: the write loads it. */
  readonly kinds?: KindRegistry;
  /** The instant the write stamps (Core's clocks, such as `generated.at`), when the door fixes it,
   * for example one instant for every document a recipe installs. Absent: the request's `now`. */
  readonly clock?: () => Date;
  /** The caller may send the legacy `timestamp` field, kept as sent (and compared, so a write that
   * changes only it is a change), for a door whose caller authors it. Absent: it is managed. */
  readonly authoredTimestamp?: boolean;
  /** Receives what the write saved, in full, once it is saved (`SavedWrite`), for a door that shows
   * more than the receipt carries. It never changes the answer: it runs after the save, and what
   * it throws is ignored. */
  readonly onSaved?: (saved: SavedWrite) => void | Promise<void>;
}

/** What a saved write hands `onSaved`: Core's whole result (the document as saved, or as stored
 * when nothing changed; the version; Core's Kind warnings with their messages and details; value
 * guidance; a field action's whole scope), the stored document it replaced, and the bundle's
 * edition. Never bounded: it does not cross the wire. */
export interface SavedWrite extends DocumentMutationResult {
  /** The stored document the write was decided over. Absent for a create. */
  readonly prior?: OkfDocument;
  /** The bundle's OKF edition the write was decided on. */
  readonly edition: string;
}

/** Hands `saved` to the door's `onSaved`, if any. The write is saved whatever it throws, so the
 * answer says so. */
export async function reportSaved(ports: DocumentWritePorts, saved: SavedWrite): Promise<void> {
  try {
    await ports.onSaved?.(saved);
  } catch {
    // The door's report failed, not the write.
  }
}

/**
 * A door's own check of a change to a stored document: given the stored document and the
 * candidate (the stored document with the change applied, before the managed frontmatter is
 * stamped), it refuses by throwing an `OperationRefusal` with its own code. It runs on the
 * candidate the write would save (with `expectedVersion` there is one attempt; a concurrent write
 * answers `version_conflict`; without, it runs again on each attempt's candidate), after the
 * candidate is built and before the Kind check, so its refusal answers before any Kind finding. Its arguments are copies. A throw that is not an
 * `OperationRefusal` is read like one of Core's own errors (an `InvalidInputError` during a
 * `setFields` update answers `field_action_refused`), so a door refuses with an `OperationRefusal`.
 */
export type CandidateCheck = (stored: OkfDocument, candidate: OkfDocument) => void | Promise<void>;

/** The port of a write that changes a stored document (update, replace). */
export interface CandidateCheckPorts {
  /** The door's check of the candidate. Absent: no check beyond the operation's own. */
  readonly checkCandidate?: CandidateCheck;
}

/**
 * Runs the door's `checkCandidate`, if any, on copies. Nothing is saved yet, so its refusal says
 * `not_applied` whatever it carried. Anything else it throws is read as any failure before the save.
 */
export async function checkCandidate(
  ports: CandidateCheckPorts,
  stored: OkfDocument,
  candidate: OkfDocument,
  context: OperationContext,
): Promise<void> {
  if (!ports.checkCandidate) return;
  try {
    await ports.checkCandidate(structuredClone(stored), structuredClone(candidate));
  } catch (error) {
    if (!(error instanceof OperationRefusal) || error.details?.writeState === "not_applied") throw error;
    throw new OperationRefusal(error.code, error.answerMessage, { ...error.details, writeState: "not_applied" }, { cause: error.cause });
  }
  stillActive(context);
}

/** The Kind registry a write validates against: the door's, else loaded from `backend`. */
export async function writeKinds(ports: DocumentWritePorts, backend: StorageBackend): Promise<KindRegistry> {
  return ports.kinds ?? (await loadKinds({ root: "/", backend }));
}

/** The write's clock, as Core's mutation takes it: the door's, else the request's `now`. */
export const writeClock = (ports: DocumentWritePorts, context: OperationContext) => () =>
  (ports.clock?.() ?? context.now).toISOString();

/** Throws `cancelled` or `deadline_exceeded`, saying nothing was saved, once the request stopped. */
export function stillActive(context: OperationContext): void {
  if (context.signal.aborted) throw notApplied("cancelled");
  if (Date.now() >= context.deadline.getTime()) throw notApplied("deadline_exceeded");
}

/**
 * The store as the write sees it. The first `write*` or `delete*` call starts the save: the
 * request is checked once more just before it, and from then on a failure may have saved.
 */
export function watchedStore(store: StorageBackend, context: OperationContext) {
  let started = false;
  const backend = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (typeof property !== "string" || !(property.startsWith("write") || property.startsWith("delete")))
        return value.bind(target);
      return (...args: unknown[]) => {
        if (!started) stillActive(context);
        started = true;
        return value.apply(target, args);
      };
    },
  });
  return { backend, started: () => started };
}

/**
 * What a failure while writing means, for `contract`. A port or a check may already have said, as
 * an `OperationRefusal`. The store's own refusals before it writes a byte say `not_applied`: its
 * compare-and-swap (`conflict`: `document_exists` for a create, `version_conflict` for the rest), a
 * non-canonical id and an id the filesystem holds under another spelling. Anything else after the
 * save started is an unknown outcome. Before it, Core's refusals say nothing was saved: a missing
 * document, a body that drops links or is a preview (its finding worded for `edition`), a Kind's
 * findings, then `inputError`, the write's own reading of Core's other input refusals, and last
 * `validation_failed`.
 */
export function writeRefusal(
  contract: WriteContract,
  error: unknown,
  {
    started,
    registry,
    conflict,
    edition,
    inputError,
  }: {
    readonly started: boolean;
    readonly registry?: KindRegistry;
    readonly conflict: string;
    readonly edition?: string;
    readonly inputError?: (error: InvalidInputError) => OperationRefusal | undefined;
  },
): OperationRefusal {
  const listed = (code: string) => (contract.refusals as readonly string[]).includes(code);
  if (error instanceof OperationRefusal) {
    if (error.details?.writeState !== undefined || started) return error;
    return new OperationRefusal(error.code, error.answerMessage, { writeState: "not_applied", ...error.details }, { cause: error.cause });
  }
  if (error instanceof VersionConflict) {
    const current = versionSchema.safeParse(error.actual);
    return notApplied(conflict, current.success ? { currentVersion: current.data } : {}, error);
  }
  if (error instanceof InvalidInputError && error.name === "NonCanonicalDocumentIdError" && listed("document_id_not_canonical"))
    return notApplied("document_id_not_canonical", {}, error);
  if (error instanceof InvalidInputError && error.name === "FilesystemIdentityAliasError" && listed("document_id_collision"))
    return notApplied("document_id_collision", {}, error);
  if (started) return new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown" }, { cause: error });
  if (error instanceof DocumentNotFoundError && listed("document_not_found")) return notApplied("document_not_found", {}, error);
  if (error instanceof BodyReplaceError) {
    const { reason } = error.finding;
    if (reason === "preview_marker" || reason === "stored_body_preview") return withCause(bodyFinding("BODY_PREVIEW_TRUNCATED"), error);
    if (reason === "dropped_links")
      return withCause(bodyFinding("BODY_LINK_REMOVAL", edition === "0.3" ? OKF03_LINK_REMOVAL_MESSAGE : undefined), error);
    return notApplied("validation_failed", {}, error);
  }
  if (error instanceof KindConformanceError) {
    let diagnostics: DiagnosticSet | undefined;
    try {
      diagnostics = registry && fittedDiagnostics(contract, projectKindDiagnostics(error, registry));
    } catch {
      diagnostics = undefined;
    }
    return notApplied("validation_failed", diagnostics ? { diagnostics } : {}, error);
  }
  if (error instanceof InvalidInputError) {
    const own = inputError?.(error);
    if (own) return own;
  }
  if (error instanceof InvalidInputError || error instanceof MalformedDocumentError)
    return notApplied("validation_failed", {}, error);
  return notApplied("internal_error", {}, error);
}

/** `refused` with `cause` behind it, when there is one. */
function withCause(refused: OperationRefusal, cause: unknown): OperationRefusal {
  return cause === undefined ? refused : new OperationRefusal(refused.code, refused.answerMessage, refused.details, { cause });
}

/** One Kind finding while it is built. */
interface KindFinding {
  code: KindDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  location?: { kind: "field" | "section"; name: string };
  kindId?: string;
  allowedValues?: string[];
  expectedType?: z.infer<typeof fieldTypeSchema>;
}

/** Core's Kind findings as the wire carries them: a fixed message per code, or Core's own where it
 * names only the Kind's declarations; the field or section, the Kind id, a value enum's allowed
 * values and a declared type. Never a submitted value. A string over its bound is dropped and the
 * set marked truncated, never cut. */
export function projectKindDiagnostics(error: KindConformanceError, registry: KindRegistry): DiagnosticSet {
  const items: KindFinding[] = [];
  let truncated = false;
  const kind = registry.kinds.get(error.governs);
  for (const violation of error.violations) {
    const parsed = kindDiagnosticCodeSchema.safeParse(violation.code);
    if (!parsed.success || items.length === 16) {
      truncated = true;
      continue;
    }
    const code = parsed.data;
    const item: KindFinding = { code, severity: "error", message: KIND_DIAGNOSTIC_MESSAGES[code] };
    if (fits(violation.field))
      item.location = { kind: code === "KIND_SECTION_MISSING" ? "section" : "field", name: violation.field };
    else if (violation.field !== undefined) truncated = true;
    if (fits(kind?.id)) item.kindId = kind.id;
    else if (kind?.id !== undefined) truncated = true;
    if (code === "KIND_FIELD_VALUE" && kind && typeof violation.field === "string") {
      const allowed = kind.fields.values[violation.field];
      if (allowed !== undefined) {
        if (allowed.length <= 16 && allowed.every((value) => fits(value))) item.allowedValues = [...allowed];
        else truncated = true;
      }
    }
    if (code === "KIND_FIELD_TYPE" && kind && typeof violation.field === "string") {
      const types = kind.fields.types ?? {};
      const declared = fieldTypeSchema.safeParse(Object.hasOwn(types, violation.field) ? types[violation.field] : undefined);
      if (declared.success) item.expectedType = declared.data;
    }
    if (
      (code === "KIND_FIELD_MISSING" || code === "KIND_SECTION_MISSING") &&
      fits(violation.message, 512) &&
      kindDiagnosticMessageAllowed({ code, message: violation.message, location: item.location, kindId: item.kindId })
    )
      item.message = violation.message;
    items.push(item);
  }
  return { version: 2, items, truncated };
}

/** The findings, cut until the refusal fits the contract's answer bound: first the allowed values,
 * then the Kind ids, then the locations (each item then takes its fixed text), then whole items. */
export function fittedDiagnostics(contract: WriteContract, diagnostics: DiagnosticSet): DiagnosticSet {
  const set = structuredClone(diagnostics);
  const size = () =>
    canonicalJsonByteLength(refusal(contract, "validation_failed", { details: { writeState: "not_applied", diagnostics: set } }));
  const limit = contract.maximumOutputBytes;
  if (size() <= limit) return set;
  set.truncated = true;
  const fixedText = (item: DiagnosticSet["items"][number]) => {
    if (Object.hasOwn(KIND_DIAGNOSTIC_MESSAGES, item.code))
      item.message = KIND_DIAGNOSTIC_MESSAGES[item.code as keyof typeof KIND_DIAGNOSTIC_MESSAGES];
  };
  for (const item of set.items) delete (item as { allowedValues?: unknown }).allowedValues;
  if (size() > limit)
    for (const item of set.items) {
      delete (item as { kindId?: unknown }).kindId;
      fixedText(item);
    }
  if (size() > limit)
    for (const item of set.items) {
      delete (item as { location?: unknown }).location;
      fixedText(item);
    }
  while (set.items.length && size() > limit) set.items.pop();
  return set;
}

/** What a saved write passes on beside its receipt. */
export interface WriteReport {
  warnings?: { code: string; severity: "error" | "warning"; field?: string }[];
  guidance?: { field: string; value: string; description: string }[];
  links?: z.infer<typeof writeLinksSchema>;
}

/** What a saved write passes on beside its receipt, bounded: at most 16 of each, every string at
 * most 256 bytes (a guidance description 512); an item over a bound is dropped, never cut. A
 * warning carries its code, severity and field, never Core's message, which may quote a value. */
export function writeReport(result: {
  readonly doc: OkfDocument;
  readonly warnings: readonly { code: string; severity?: string; field?: string }[];
  readonly guidance: readonly { field: string; value: string; description: string }[];
}): WriteReport {
  const warnings = result.warnings
    .filter((warning) => fits(warning.code, 64))
    .slice(0, 16)
    .map((warning) => ({
      code: warning.code,
      severity: warning.severity === "error" ? ("error" as const) : ("warning" as const),
      ...(fits(warning.field) ? { field: warning.field } : {}),
    }));
  const guidance = result.guidance
    .filter((item) => fits(item.field) && fits(item.value) && fits(item.description, 512))
    .slice(0, 16)
    .map(({ field, value, description }) => ({ field, value, description }));
  let links: WriteReport["links"];
  try {
    const parsed = parseLinksFromDoc(result.doc);
    const distinct = [...new Set(parsed.map((link) => link.to))];
    const targets = distinct.filter((to) => fits(to)).slice(0, 16);
    links = { count: parsed.length, targets, truncated: targets.length !== distinct.length };
  } catch {
    links = undefined;
  }
  return {
    ...(warnings.length ? { warnings } : {}),
    ...(guidance.length ? { guidance } : {}),
    ...(links ? { links } : {}),
  };
}

/** The receipt, without what it passes on when the whole answer would not fit the contract's
 * bound. */
export function fittedReceipt<D extends Record<string, unknown> & WriteReport>(contract: WriteContract, data: D): D {
  if (canonicalJsonByteLength({ ok: true, operationId: contract.id, data }) <= contract.maximumOutputBytes) return data;
  const { warnings: _warnings, guidance: _guidance, links: _links, ...receipt } = data;
  return receipt as D;
}
