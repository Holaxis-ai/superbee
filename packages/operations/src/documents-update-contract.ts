/**
 * `documents.update.v1`'s contract: change part of one stored document at the version a caller
 * read. Send only the change: `setFields` and `removeFields` for frontmatter, `bodyEdit` for one
 * passage or `body` for a whole new body, or `fieldAction` alone for a single field. It never
 * creates, never changes managed frontmatter, and changes a document's type only where the door
 * allows it.
 *
 * The answer and refusal shapes are the document writes' (`document-write-schemas.ts`), with the
 * field-action scope on the receipt and, on `field_action_refused`, what to correct.
 */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { REPLACE_ALL_GUIDANCE, documentWriteMessages, writeDataShape, writeErrorShape, writeFields } from "./document-write-schemas.js";
import { DOCUMENT_WRITE_INPUT_BYTES, DOCUMENT_WRITE_OUTPUT_BYTES } from "./documents-create-contract.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";

const sourceSelector = z.union([z.object({ id: z.string() }).strict(), z.object({ resource: z.string() }).strict()]);
const sourceEntry = z.object({ resource: z.string(), id: z.string().optional() }).passthrough();
// Only the exact names tags and sources have dedicated entry schemas. RE2 clients
// cannot use lookahead, and the hosted checker cannot use JSON Schema's "not".
// Match a shorter prefix, a differing character, or any suffix after either name.
const kindListField = new RegExp(
  [
    "^$",
    "^[^ts]",
    ...["tags", "sources"].flatMap((name) => [
      ...Array.from(name.slice(1), (letter, i) => `^${name.slice(0, i + 1)}($|[^${letter}])`),
      `^${name}[\\s\\S]`,
    ]),
  ].join("|"),
);

/** One field action, as a caller sends it. Core decides which fields it may name and what it does. */
export const fieldActionSchema = z.union([
  z.object({ action: z.literal("set"), field: z.string(), value: z.unknown().optional() }).strict(),
  z.object({ action: z.literal("add"), field: z.literal("tags"), value: z.string() }).strict(),
  z.object({ action: z.literal("add"), field: z.literal("sources"), value: sourceEntry }).strict(),
  z.object({ action: z.literal("remove"), field: z.literal("tags"), value: z.string() }).strict(),
  z.object({ action: z.literal("remove"), field: z.literal("sources"), selector: sourceSelector }).strict(),
  z
    .object({
      action: z.literal("edit"),
      field: z.literal("sources"),
      selector: sourceSelector,
      patch: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z.object({ action: z.literal("replace-all"), field: z.literal("tags"), value: z.array(z.string()) }).strict(),
  z.object({ action: z.literal("replace-all"), field: z.literal("sources"), value: z.array(sourceEntry) }).strict(),
  // A list field the document's Kind declares (string-list or https-url-list), replaced whole.
  z
    .object({
      action: z.literal("replace-all"),
      field: z
        .string()
        .refine((field) => kindListField.test(field), "Use strings for tags and objects with a resource string for sources.")
        .meta({
          pattern: kindListField.source,
          description: "A field the document's Kind declares as string-list or https-url-list.",
        }),
      // Core checks members after resolving the Kind, so a bad member still gives field_action_refused.
      value: z.array(z.unknown()).meta({ items: { type: "string" } }),
    })
    .strict(),
]);

const correctiveText = z.string().max(256);
const correctiveSelector = z.union([
  z.object({ id: correctiveText }).strict(),
  z.object({ resource: correctiveText }).strict(),
]);

/** What a refused field action should change: Core's reason, the field, the selector it should use
 * and the sources it could mean, each bounded. On `field_action_refused` only. */
export const fieldActionDetailsSchema = z
  .object({
    reason: z.enum([
      "ambiguous-source",
      "source-has-id",
      "source-not-found",
      "source-id-conflict",
      "invalid-source-id",
      "unsupported-set-field",
    ]),
    field: correctiveText.optional(),
    supportedFields: z.array(correctiveText).max(16).optional(),
    selector: correctiveSelector.optional(),
    recommendedSelector: correctiveSelector.optional(),
    candidates: z
      .array(
        z
          .object({
            id: correctiveText.optional(),
            resource: correctiveText.optional(),
            title: correctiveText.optional(),
          })
          .strict(),
      )
      .max(16)
      .optional(),
    total: integer().nonnegative().optional(),
    truncated: z.boolean(),
  })
  .strict();
export type FieldActionDetails = z.infer<typeof fieldActionDetailsSchema>;

const UPDATE_REFUSALS = [
  "field_action_refused",
  "invalid_input",
  "document_not_found",
  "version_conflict",
  "body_edit_mismatch",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "write_outcome_unknown",
  "internal_error",
  "document_id_not_canonical",
  "document_id_collision",
] as const;

export const documentsUpdateContract = defineContract({
  id: "documents.update.v1",
  // Rules across fields (one kind of change, removeFields beside setFields) run in `run`.
  input: z
    .object({
      documentId: documentIdSchema,
      expectedVersion: versionSchema
        .optional()
        .describe(
          "The version from your last read or write. Absent: each attempt saves at the version it read, never over a concurrent change; after a few concurrent changes it answers version_conflict. A whole new body, or a fieldAction edit or replace-all, needs it.",
        ),
      fieldAction: fieldActionSchema
        .optional()
        .describe("One explicit core field action. Do not mix with setFields, removeFields, body or bodyEdit."),
      setFields: writeFields.optional(),
      removeFields: z.array(z.string()).max(32).optional(),
      bodyEdit: z.object({ oldText: z.string().min(1), newText: z.string() }).strict().optional(),
      body: z.string().optional(),
    })
    .strict(),
  data: z.object(writeDataShape).strict(),
  refusals: UPDATE_REFUSALS,
  messages: documentWriteMessages(
    UPDATE_REFUSALS,
    `The update input is invalid. Nothing was saved. Send setFields, removeFields, bodyEdit or body, or send fieldAction alone. ${REPLACE_ALL_GUIDANCE} A whole new body or a fieldAction edit or replace-all needs expectedVersion. For other changes, send it to refuse changes since your read. Do not send managed fields or remove type.`,
  ),
  error: { ...writeErrorShape, fieldActionDetails: fieldActionDetailsSchema.optional() },
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: DOCUMENT_WRITE_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
