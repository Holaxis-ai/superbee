/**
 * `documents.create.v1`: one new document, written with Core's create-only mutation over the store.
 *
 * Core validates the candidate strictly against its Kind, adds the managed frontmatter (timestamp,
 * attribution, the edition's clocks) and saves with an expect-absent compare-and-swap, so an
 * existing id answers `document_exists` and never overwrites. Before that, this operation refuses
 * an id that is not in its canonical spelling, and one that would share a file or folder with a
 * stored document or blob on a case-insensitive or normalizing filesystem.
 *
 * Every refusal says what was saved. Everything before the store's write is `not_applied`; once
 * the write has started, any failure but the compare-and-swap's own refusal is `unknown`.
 */
import { KindConformanceError, mutateDocument } from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
import { parseLinksFromDoc } from "@superbee/core/links";
import { FoldedPaths } from "@superbee/core/path-fold";
import {
  InvalidInputError,
  MalformedDocumentError,
  VersionConflict,
  isReservedFile,
  nonCanonicalDocumentId,
  pathFromConceptId,
  type OkfDocument,
  type StorageBackend,
} from "@superbee/core/storage";
import type { z } from "zod";
import { canonicalJsonByteLength } from "./canonical-json.js";
import { documentsCreateContract } from "./documents-create-contract.js";
import { versionSchema } from "./document-schemas.js";
import {
  KIND_DIAGNOSTIC_MESSAGES,
  MANAGED_FIELDS,
  UNSAFE_KEYS,
  kindDiagnosticCodeSchema,
  kindDiagnosticMessageAllowed,
  type DiagnosticSet,
  type InputIssue,
  type KindDiagnosticCode,
} from "./document-write-schemas.js";
import { fieldTypeSchema } from "./bundles-model-contract.js";
import { OperationRefusal, defineOperation, refusal, type OperationContext } from "./operation.js";

export interface CreatePorts {
  /** The bundle, already scoped to the caller. */
  readonly store: StorageBackend;
  /** Who the write is attributed to, as the door admitted the caller. Absent: no attribution. */
  readonly actor?: string;
  /** The OKF 0.2 content producer (`generated.by`), when it is not the actor. */
  readonly producer?: string;
}

type CreateData = z.output<typeof documentsCreateContract.data>;

const encoder = new TextEncoder();
const fits = (value: unknown, maximum = 256): value is string =>
  typeof value === "string" && encoder.encode(value).byteLength <= maximum;

/** A refusal that says nothing was saved. */
const notApplied = (code: string, details: Record<string, unknown> = {}, cause?: unknown) =>
  new OperationRefusal(code, undefined, { writeState: "not_applied", ...details }, { cause });

const invalid = (path: string, message: string) =>
  notApplied("invalid_input", { inputIssues: [{ path: issuePath(path), message }] satisfies InputIssue[] });

/** An input path of keys and positions. A path over 256 bytes keeps its first segment, so a long
 * caller key is never sent back whole. */
function issuePath(path: string): string {
  if (encoder.encode(path).byteLength <= 256) return path || "(input)";
  const first = path.split(".")[0] ?? "";
  return fits(first) ? first : "(input)";
}

const MANAGED_MESSAGE =
  "Managed frontmatter is set by the server; remove it (timestamp, actor, generated, superbee_updated_by, verified, okf_version).";

/** The frontmatter is plain JSON data, nested at most 8 levels, with safe key names and no managed
 * field. (A `__proto__` key never reaches here: schema parsing drops it.) */
function checkFrontmatter(frontmatter: Record<string, unknown>): void {
  const visit = (value: unknown, depth: number, path: string): void => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    // Containers are bounded, not their scalar leaves.
    if (depth > 8) throw invalid(path, "Collections may nest at most 8 levels deep.");
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, depth + 1, `${path}.${index}`));
      return;
    }
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
      throw invalid(path, "Only JSON values are accepted.");
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key) || !key || encoder.encode(key).byteLength > 256)
        throw invalid(path, "A field name is empty, reserved or longer than 256 bytes.");
      visit(child, depth + 1, `${path}.${key}`);
    }
  };
  visit(frontmatter, 0, "frontmatter");
  for (const key of Object.keys(frontmatter))
    if (MANAGED_FIELDS.has(key)) throw invalid(`frontmatter.${key}`, MANAGED_MESSAGE);
}

/** The stored paths `id` would share one file or one folder with, other than its own: each stored
 * document at `<id>.md` and each blob at its key, folded as the portable export folds them. */
async function collisions(store: StorageBackend, id: string): Promise<boolean> {
  const ids = await store.list();
  if (ids.includes(id)) return false; // The create's own compare-and-swap answers an exact id.
  const paths = new FoldedPaths<string>();
  for (const stored of ids) paths.add(`${stored}.md`, `${stored}.md`);
  for (const key of await store.listBlobs()) paths.add(key, key);
  const path = pathFromConceptId(id);
  return paths.meets(path).some((other) => other !== path);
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
function projectKindDiagnostics(error: KindConformanceError, registry: KindRegistry): DiagnosticSet {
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
    const item: KindFinding = {
      code,
      severity: "error",
      message: KIND_DIAGNOSTIC_MESSAGES[code],
    };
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

/** The findings, cut until the refusal fits the answer bound: first the allowed values, then the
 * Kind ids, then the locations (each item then takes its fixed text), then whole items. */
function fittedDiagnostics(diagnostics: DiagnosticSet): DiagnosticSet {
  const set = structuredClone(diagnostics);
  const size = () =>
    canonicalJsonByteLength(
      refusal(documentsCreateContract, "validation_failed", { details: { writeState: "not_applied", diagnostics: set } }),
    );
  const limit = documentsCreateContract.maximumOutputBytes;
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

/** What a saved write passes on beside its receipt, bounded: at most 16 of each, every string at
 * most 256 bytes (a guidance description 512); an item over a bound is dropped, never cut. A
 * warning carries its code, severity and field, never Core's message, which may quote a value. */
function writeReport(result: {
  readonly doc: OkfDocument;
  readonly warnings: readonly { code: string; severity?: string; field?: string }[];
  readonly guidance: readonly { field: string; value: string; description: string }[];
}): Pick<CreateData, "warnings" | "guidance" | "links"> {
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
  let links: CreateData["links"];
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

/** The receipt, without what it passes on when the whole answer would not fit its bound. */
function fitted(data: CreateData): CreateData {
  const answer = (value: CreateData) => ({ ok: true, operationId: documentsCreateContract.id, data: value });
  if (canonicalJsonByteLength(answer(data)) <= documentsCreateContract.maximumOutputBytes) return data;
  const { warnings: _warnings, guidance: _guidance, links: _links, ...receipt } = data;
  return receipt;
}

export const documentsCreate = defineOperation<
  typeof documentsCreateContract.id,
  typeof documentsCreateContract.input,
  typeof documentsCreateContract.data,
  (typeof documentsCreateContract.refusals)[number],
  CreatePorts
>(documentsCreateContract, async ({ store, actor, producer }, input, context) => {
  const active = () => {
    if (context.signal.aborted) throw notApplied("cancelled");
    if (Date.now() >= context.deadline.getTime()) throw notApplied("deadline_exceeded");
  };
  const { documentId: id, frontmatter, body } = input;
  if (frontmatter === undefined || body === undefined) throw invalid("(input)", "Send frontmatter and body.");
  checkFrontmatter(frontmatter);
  if (isReservedFile(pathFromConceptId(id)))
    throw invalid("documentId", "This id is kept for a bundle's own files (index, log). Choose another id.");
  if (nonCanonicalDocumentId(id) !== null) throw notApplied("document_id_not_canonical");

  let started = false;
  let registry: KindRegistry | undefined;
  // The store as the mutation sees it: the one write it makes starts the save, and from then on a
  // failure may have saved.
  const backend = new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "write") return value.bind(target);
      return (...args: unknown[]) => {
        active();
        started = true;
        return value.apply(target, args);
      };
    },
  });
  try {
    active();
    if (await collisions(store, id)) throw notApplied("document_id_collision");
    active();
    registry = await loadKinds({ root: "/", backend });
    active();
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "create-only",
      strict: true,
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now: () => context.now.toISOString(),
      buildCandidate: () => ({ frontmatter: structuredClone(frontmatter) as OkfDocument["frontmatter"], body }),
      assertCandidate: () => active(),
    });
    return fitted({ documentId: id, version: result.version, changed: result.changed, ...writeReport(result) });
  } catch (error) {
    throw refusalOf(error, { started, registry });
  }
});

/** What a failure while creating means. A port or a check may already have said, as an
 * `OperationRefusal`; otherwise the compare-and-swap's refusal is `document_exists`, anything after
 * the write started is an unknown outcome, and Core's refusals before it say nothing was saved. */
function refusalOf(
  error: unknown,
  { started, registry }: { readonly started: boolean; readonly registry: KindRegistry | undefined },
): OperationRefusal {
  if (error instanceof OperationRefusal) {
    if (error.details?.writeState !== undefined || started) return error;
    return new OperationRefusal(error.code, error.answerMessage, { writeState: "not_applied", ...error.details }, { cause: error.cause });
  }
  if (error instanceof VersionConflict) {
    const current = versionSchema.safeParse(error.actual);
    return notApplied("document_exists", current.success ? { currentVersion: current.data } : {}, error);
  }
  if (started) return new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown" }, { cause: error });
  if (error instanceof KindConformanceError) {
    let diagnostics: DiagnosticSet | undefined;
    try {
      diagnostics = registry && fittedDiagnostics(projectKindDiagnostics(error, registry));
    } catch {
      diagnostics = undefined;
    }
    return notApplied("validation_failed", diagnostics ? { diagnostics } : {}, error);
  }
  // Core's own canonical-spelling check, and a filesystem that already holds the id under another
  // spelling outside the documents and blobs listed above.
  if (error instanceof InvalidInputError && error.name === "NonCanonicalDocumentIdError")
    return notApplied("document_id_not_canonical", {}, error);
  if (error instanceof InvalidInputError && error.name === "FilesystemIdentityAliasError")
    return notApplied("document_id_collision", {}, error);
  if (error instanceof InvalidInputError || error instanceof MalformedDocumentError)
    return notApplied("validation_failed", {}, error);
  return notApplied("internal_error", {}, error);
}
