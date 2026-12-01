/**
 * What the document writes share at run time: the frontmatter guard, the store wrapper that marks
 * where the save starts, the refusal each failure means, the Kind findings as the wire carries
 * them, and the receipt, each bounded by the calling contract. `documents.create.v1` uses them
 * first; update, replace and delete follow.
 *
 * Every refusal says what was saved. Everything before the store's first `write*` or `delete*`
 * call is `not_applied`; once one has started, any failure but the store's own refusals before a
 * byte is written is `unknown`.
 */
import { KindConformanceError } from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import { parseLinksFromDoc } from "@superbee/core/links";
import {
  InvalidInputError,
  MalformedDocumentError,
  VersionConflict,
  type OkfDocument,
  type StorageBackend,
} from "@superbee/core/storage";
import type { z } from "zod";
import { canonicalJsonByteLength } from "./canonical-json.js";
import { fieldTypeSchema } from "./bundles-model-contract.js";
import { versionSchema } from "./document-schemas.js";
import {
  KIND_DIAGNOSTIC_MESSAGES,
  MANAGED_FIELDS,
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
const fits = (value: unknown, maximum = 256): value is string =>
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

const MANAGED_MESSAGE =
  "Managed frontmatter is set by the server; remove it (timestamp, actor, generated, superbee_updated_by, verified, okf_version).";

/** The frontmatter is plain JSON data, nested at most 8 levels, with safe key names and no managed
 * field. (A `__proto__` key never reaches here: schema parsing drops it.) */
export function checkFrontmatter(frontmatter: Record<string, unknown>, at = "frontmatter"): void {
  const visit = (value: unknown, depth: number, path: string): void => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    // Containers are bounded, not their scalar leaves.
    if (depth > 8) throw invalidInput(path, "Collections may nest at most 8 levels deep.");
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, depth + 1, `${path}.${index}`));
      return;
    }
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
      throw invalidInput(path, "Only JSON values are accepted.");
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key) || !key || encoder.encode(key).byteLength > 256)
        throw invalidInput(path, "A field name is empty, reserved or longer than 256 bytes.");
      visit(child, depth + 1, `${path}.${key}`);
    }
  };
  visit(frontmatter, 0, at);
  for (const key of Object.keys(frontmatter)) if (MANAGED_FIELDS.has(key)) throw invalidInput(`${at}.${key}`, MANAGED_MESSAGE);
}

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
 * compare-and-swap (`conflict`: `document_exists` for a create), a non-canonical id and an id the
 * filesystem holds under another spelling. Anything else after the save started is an unknown
 * outcome; before it, Core's refusals say nothing was saved.
 */
export function writeRefusal(
  contract: WriteContract,
  error: unknown,
  { started, registry, conflict }: { readonly started: boolean; readonly registry?: KindRegistry; readonly conflict: string },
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
  if (error instanceof KindConformanceError) {
    let diagnostics: DiagnosticSet | undefined;
    try {
      diagnostics = registry && fittedDiagnostics(contract, projectKindDiagnostics(error, registry));
    } catch {
      diagnostics = undefined;
    }
    return notApplied("validation_failed", diagnostics ? { diagnostics } : {}, error);
  }
  if (error instanceof InvalidInputError || error instanceof MalformedDocumentError)
    return notApplied("validation_failed", {}, error);
  return notApplied("internal_error", {}, error);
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
