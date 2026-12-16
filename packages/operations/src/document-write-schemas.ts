/**
 * Schemas the document writes share: what a write's answer carries when it saves (`writeDataShape`)
 * and the details its refusals carry (`writeErrorShape`). `documents.create.v1` is the first write
 * to use them; update, replace and delete follow with the same shapes. No engine code: a browser
 * client imports these through the contracts.
 *
 * Every string a refusal or a receipt carries is bounded, and none quotes a submitted value: a
 * finding names a code, a field or section, a Kind and the Kind's own declarations, never what the
 * caller sent.
 */
import { z } from "zod";
import { fieldTypeSchema } from "./bundles-model-contract.js";
import { versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";

const encoder = new TextEncoder();

/** Frontmatter Superbee sets on every write; no caller may send it. */
export const MANAGED_FIELDS: ReadonlySet<string> = new Set([
  "actor",
  "superbee_updated_by",
  "generated",
  "verified",
  "timestamp",
  "okf_version",
]);
/** Object keys no caller may name anywhere in a write. */
export const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export const REPLACE_ALL_GUIDANCE =
  "Send fieldAction replace-all with the full list for tags, sources or a Kind field typed string-list or https-url-list.";

/**
 * The message of each document-write refusal but `invalid_input`, the same for every write that
 * gives it. `invalid_input` is worded per write, in its contract.
 */
export const DOCUMENT_WRITE_MESSAGES = Object.freeze({
  field_action_refused:
    `The field change was refused. Nothing was saved. Use fieldAction add or remove for tags or sources. ${REPLACE_ALL_GUIDANCE} Select a source to edit or remove by exact id or unique id-less resource. For edit or replace-all, supply the version you read from the document or retained candidate. Other nested collections require a complete-document write.`,
  document_not_found: "The document was not found.",
  document_exists: "The document already exists; read it before making changes.",
  version_conflict: "The document changed; read it and reconcile your changes before trying again.",
  body_edit_mismatch:
    "The passage must match exactly once. Read the document and choose a unique passage before trying again.",
  validation_failed: "The candidate or bundle conventions failed validation; no change was saved.",
  result_too_large: "The candidate exceeds the supported size limit.",
  cancelled: "The write was cancelled before publication.",
  deadline_exceeded: "The deadline elapsed before publication.",
  write_outcome_unknown:
    "The save outcome is unknown. Read the same document before making another write; do not create a replacement ID.",
  internal_error: "The write could not be prepared.",
  document_id_not_canonical:
    "Nothing was saved. Choose a portable document id in NFC with no hidden names, device names, trailing dots, edge whitespace, invisible formatting or conflicts with superbee-export.json.",
  document_id_collision:
    "Another document or file in this bundle differs from this id only by letter case or Unicode form, in its name or a folder, so the two would be one file or folder on a case-insensitive filesystem. Nothing was saved; use that document or choose a distinct id.",
} as const);
export type DocumentWriteRefusal = keyof typeof DOCUMENT_WRITE_MESSAGES | "invalid_input";

/** A write contract's messages: `invalidInput` for `invalid_input`, the shared text for the rest. */
export function documentWriteMessages<const C extends DocumentWriteRefusal>(
  refusals: readonly C[],
  invalidInput: string,
): Readonly<Record<C, string>> {
  return Object.freeze(
    Object.fromEntries(
      refusals.map((code) => [code, code === "invalid_input" ? invalidInput : DOCUMENT_WRITE_MESSAGES[code as keyof typeof DOCUMENT_WRITE_MESSAGES]]),
    ) as Record<C, string>,
  );
}

/** The `invalid_input` message of a write with no wording of its own (replace, delete). */
export const WRITE_INVALID_INPUT_MESSAGE = "The write input is invalid; nothing was saved.";

/** At most 32 frontmatter fields in one write. */
export const writeFields = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length <= 32, { message: "At most 32 fields." });

/** What JSON Schema can say of the frontmatter `type` rule (a string with a non-space character),
 * advertised on every whole-frontmatter input. */
export const FRONTMATTER_TYPE_RULE = Object.freeze({
  required: ["type"],
  properties: { type: { type: "string", pattern: "\\S" } },
});
export const hasFrontmatterType = (value: Record<string, unknown>): boolean =>
  typeof value.type === "string" && value.type.trim().length > 0;

const bounded = (max: number) => z.string().refine((value) => encoder.encode(value).byteLength <= max);
/** A name, code or value a finding carries: at most 256 UTF-8 bytes. */
const findingString = bounded(256);
/** A finding's message: a fixed text per code, or Core's text built only from a Kind's declarations. */
const findingMessage = bounded(512);
/** `error` refused the write; `warning` did not by itself. */
const severity = z.enum(["error", "warning"]);

export const KIND_DIAGNOSTIC_CODES = [
  "KIND_FIELD_MISSING",
  "KIND_FIELD_ARITY",
  "KIND_FIELD_VALUE",
  "KIND_FIELD_TYPE",
  "KIND_SECTION_MISSING",
  "KIND_FIELD_UNDECLARED",
] as const;
export type KindDiagnosticCode = (typeof KIND_DIAGNOSTIC_CODES)[number];
export const kindDiagnosticCodeSchema = z.enum(KIND_DIAGNOSTIC_CODES);

/** The fixed message of each Kind finding. */
export const KIND_DIAGNOSTIC_MESSAGES: Readonly<Record<KindDiagnosticCode, string>> = Object.freeze({
  KIND_FIELD_MISSING: "A required field is missing.",
  KIND_FIELD_ARITY: "This field takes exactly one value, not a list.",
  KIND_FIELD_VALUE: "This field's value is not one of the allowed values.",
  KIND_FIELD_TYPE: "This field's value does not have the declared type.",
  KIND_SECTION_MISSING: "A required body section is missing. Sections are level-1 headings (# Name).",
  KIND_FIELD_UNDECLARED: "The Kind does not declare this field.",
});

/** The fixed message of each body finding (a write that edits an existing body). */
export const BODY_DIAGNOSTIC_MESSAGES = Object.freeze({
  BODY_PREVIEW_TRUNCATED:
    "The body is a truncated preview or only the start of the stored body. Read the whole document first; use bodyEdit for one passage, or omit body to change fields only.",
  BODY_LINK_REMOVAL:
    "The edit removes an existing link. Keep each link's target (its text may change); removing a link needs the person's approval.",
} as const);
/** The link-removal messages answers carried before one message served every edition. Stored
 * answers may still carry them, so a finding with one of them still parses. */
const PRIOR_LINK_REMOVAL_MESSAGE =
  "The edit removes or relabels an existing link. Keep every link as it is, or read the whole document and call replace_document to remove or relabel links.";
export const OKF03_LINK_REMOVAL_MESSAGE =
  "The edit removes or relabels an existing link. Keep each link’s target and label, then try again.";

/** The messages of the earlier answer shape, which stored answers and pinned clients may still
 * carry; a finding with one of them is still a valid finding. This (and diagnostic set version 1)
 * is answer history a door already serves, kept so that door can seal its answers through these
 * schemas; it is not dead code, and no door's later history belongs here. */
const EARLIER_FINDING_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  KIND_FIELD_MISSING: "A required field is missing.",
  KIND_FIELD_ARITY: "A field must contain exactly one value.",
  KIND_FIELD_VALUE: "A field value is not allowed.",
  KIND_FIELD_TYPE: "A field value does not have the declared type.",
  KIND_SECTION_MISSING: "A required body section is missing.",
  BODY_PREVIEW_TRUNCATED:
    "The body contains a truncated preview or is only the beginning of the stored body. Read the complete document before editing; use bodyEdit for a unique passage or omit body for field-only changes.",
  BODY_LINK_REMOVAL:
    "The edit removes or relabels an existing typed link occurrence. Preserve each link, or use replace_document for intentional restructuring when the host exposes it; otherwise request an authorized replacement workflow.",
});

/**
 * Two codes may carry Core's own message, because Core builds it only from the Kind's declarations
 * (the document's type, the declared field or section, the Kind id), never from a submitted value:
 * `validateAgainstKind`'s exact wording. Accepted only in that shape, with the finding's own
 * location and Kind id, so no other text can ride in a finding.
 */
function coreWordedMessage(item: { code: string; location?: { name: string }; kindId?: string }, message: string) {
  const name = item.location?.name;
  const kindId = item.kindId;
  if (name === undefined || kindId === undefined) return false;
  const prefix = /^'[^'\n]{1,256}' /.exec(message)?.[0];
  if (prefix === undefined) return false;
  const rest = message.slice(prefix.length);
  return item.code === "KIND_FIELD_MISSING"
    ? rest === `requires a non-empty '${name}' field (declared by ${kindId}).`
    : item.code === "KIND_SECTION_MISSING" && rest === `expects a '# ${name}' body section (declared by ${kindId}).`;
}

/** Whether a Kind finding's message is its code's fixed text, the earlier fixed text, or Core's
 * declarations-only wording. */
export const kindDiagnosticMessageAllowed = (item: {
  code: KindDiagnosticCode;
  message: string;
  location?: { name: string };
  kindId?: string;
}): boolean =>
  item.message === KIND_DIAGNOSTIC_MESSAGES[item.code] ||
  item.message === EARLIER_FINDING_MESSAGES[item.code] ||
  coreWordedMessage(item, item.message);

const location = (kind: "field" | "section") => z.object({ kind: z.literal(kind), name: findingString }).strict().optional();
const kindItem = (code: KindDiagnosticCode, extra: z.ZodRawShape = {}) =>
  z
    .object({
      code: z.literal(code),
      severity,
      message: findingMessage,
      location: location(code === "KIND_SECTION_MISSING" ? "section" : "field"),
      kindId: findingString.optional(),
      ...extra,
    })
    .strict()
    .refine((item) => kindDiagnosticMessageAllowed(item as Parameters<typeof kindDiagnosticMessageAllowed>[0]), {
      message: "A finding's message is its code's fixed text or Core's declared-only text.",
    });
const kindDiagnosticItem = z.discriminatedUnion("code", [
  kindItem("KIND_FIELD_MISSING"),
  kindItem("KIND_FIELD_ARITY"),
  kindItem("KIND_FIELD_VALUE", { allowedValues: z.array(findingString).max(16).optional() }),
  kindItem("KIND_FIELD_TYPE", { expectedType: fieldTypeSchema.optional() }),
  kindItem("KIND_SECTION_MISSING"),
  kindItem("KIND_FIELD_UNDECLARED"),
]);
const bodyDiagnosticItem = z.discriminatedUnion("code", [
  z
    .object({
      code: z.literal("BODY_PREVIEW_TRUNCATED"),
      severity,
      message: z.union([
        z.literal(BODY_DIAGNOSTIC_MESSAGES.BODY_PREVIEW_TRUNCATED),
        z.literal(EARLIER_FINDING_MESSAGES.BODY_PREVIEW_TRUNCATED!),
      ]),
    })
    .strict(),
  z
    .object({
      code: z.literal("BODY_LINK_REMOVAL"),
      severity,
      message: z.union([
        z.literal(BODY_DIAGNOSTIC_MESSAGES.BODY_LINK_REMOVAL),
        z.literal(PRIOR_LINK_REMOVAL_MESSAGE),
        z.literal(OKF03_LINK_REMOVAL_MESSAGE),
        z.literal(EARLIER_FINDING_MESSAGES.BODY_LINK_REMOVAL!),
      ]),
    })
    .strict(),
]);

/** What a `validation_failed` refusal found: at most 16 findings. Version 2 carries Kind and body
 * findings; version 1 (Kind findings only) is the earlier shape. */
export const diagnosticSetSchema = z.discriminatedUnion("version", [
  z.object({ version: z.literal(1), items: z.array(kindDiagnosticItem).max(16), truncated: z.boolean() }).strict(),
  z
    .object({
      version: z.literal(2),
      items: z.array(z.union([kindDiagnosticItem, bodyDiagnosticItem])).max(16),
      truncated: z.boolean(),
    })
    .strict(),
]);
export type DiagnosticSet = z.infer<typeof diagnosticSetSchema>;

/** What a refused input got wrong: the input path (keys and positions, never a submitted value)
 * and a fixed message. On `invalid_input` only. */
export const inputIssuesSchema = z
  .array(z.object({ path: findingString, message: findingString }).strict())
  .max(16);
export type InputIssue = z.infer<typeof inputIssuesSchema>[number];

/** What a saved write registered, from Core's parse of the stored document: every link (`count`)
 * and the distinct documents they point to. */
export const writeLinksSchema = z
  .object({ count: integer().nonnegative(), targets: z.array(findingString).max(16), truncated: z.boolean() })
  .strict();

const correctiveText = z.string().max(256);
const correctiveSelector = z.union([
  z.object({ id: correctiveText }).strict(),
  z.object({ resource: correctiveText }).strict(),
]);

/** A saved write's receipt: the document, its new version, whether anything changed, and what the
 * write passes on beside it. A door may add keys before or after these. */
export const writeDataShape = {
  documentId: z.string(),
  version: versionSchema,
  changed: z.boolean(),
  /** What a field action changed; only a write that takes one answers it. */
  scope: z
    .object({
      field: z.string().max(256),
      action: z.enum(["set", "add", "remove", "edit", "replace-all"]),
      outcome: z.enum(["added", "removed", "edited", "unchanged", "replaced"]),
      selector: correctiveSelector.optional(),
      affectedSourceIds: z.array(correctiveText).max(16).optional(),
      truncated: z.boolean(),
    })
    .strict()
    .optional(),
  /** Core's findings on a saved write that did not block it. */
  warnings: z
    .array(z.object({ code: findingString, severity, field: findingString.optional() }).strict())
    .max(16)
    .optional(),
  /** The Kind's description of each enum value this write set. */
  guidance: z
    .array(z.object({ field: findingString, value: findingString, description: findingMessage }).strict())
    .max(16)
    .optional(),
  links: writeLinksSchema.optional(),
};

/** The details a write's refusal may carry after `writeState`. `retryable` is always false: a
 * write retries nothing unless its contract names the code, and these name none. */
export const writeErrorShape = {
  retryable: z.literal(false),
  currentVersion: versionSchema.optional(),
  diagnostics: diagnosticSetSchema.optional(),
  inputIssues: inputIssuesSchema.optional(),
};
