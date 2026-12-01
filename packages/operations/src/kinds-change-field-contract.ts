/**
 * `kinds.change-field.v1`'s contract: add or remove one field on a Kind, in the definition document
 * that declares it. `add` declares the field optional, or required with `required: true`; `values`
 * restricts it to those values and `type` sets its value type. Adding a field already declared
 * moves or restricts it. `remove` takes the field out of the Kind with its values, description and
 * type. Adding what is declared, or removing what is not, changes nothing.
 *
 * A change that narrows the Kind (a required field, values or a type added) is checked against the
 * documents the Kind governs; one that would make any of them invalid (a finding the document did
 * not already have under the Kind as it was) is refused
 * `definition_incompatible`, naming the documents, and nothing is saved. A narrowing change that
 * saved is checked again, best effort: a document saved before that second read that fails it is
 * named in `warnings` (`instances_invalid_after_save`); one saved after that read is still missed.
 * A check that could not run again says so (`instances_not_rechecked`). Both still answer saved.
 */
import { z } from "zod";
import { fieldTypeSchema } from "./bundles-model-contract.js";
import { versionSchema } from "./document-schemas.js";
import { DOCUMENT_WRITE_MESSAGES, WRITE_INVALID_INPUT_MESSAGE, writeErrorShape } from "./document-write-schemas.js";
import { DOCUMENT_WRITE_OUTPUT_BYTES } from "./documents-create-contract.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { boundedString } from "./read-schemas.js";

/** The most documents a Kind change checks; a Kind that governs more is refused `instance_bound`. */
export const KIND_CHANGE_MAX_INSTANCES = 5_000;
/** The most values a field change restricts a field to. */
export const KIND_CHANGE_MAX_VALUES = 64;

const correctiveText = z.string().max(256);
/** Why a Kind change was refused: the check's findings, at most 16. Each names a rule, the
 * definition document, the type and field concerned, a detail, and the documents that fail (the
 * count and at most 16 ids); never a field value, a body or an author. On `definition_incompatible`
 * only. The same shape as the hosted service's model changes. */
export const definitionDetailsSchema = z
  .object({
    version: z.literal(1),
    findings: z
      .array(
        z
          .object({
            rule: correctiveText,
            conventionId: correctiveText.optional(),
            type: correctiveText.optional(),
            field: correctiveText.optional(),
            detail: correctiveText.optional(),
            instances: z
              .object({ count: integer().nonnegative(), ids: z.array(correctiveText).max(16) })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(16),
    truncated: z.boolean(),
  })
  .strict();
export type DefinitionDetails = z.infer<typeof definitionDetailsSchema>;

/** What a saved change says beside its receipt: documents of the type that fail the saved Kind
 * on the check after the save, or that check could not complete. */
export const KIND_CHANGE_WARNING_CODES = ["instances_invalid_after_save", "instances_not_rechecked"] as const;

const KIND_CHANGE_REFUSALS = [
  "invalid_input",
  "document_not_found",
  "version_conflict",
  "definition_incompatible",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "write_outcome_unknown",
  "internal_error",
] as const;

export const kindsChangeFieldContract = defineContract({
  id: "kinds.change-field.v1",
  // Rules across fields (`required`, `values` and `type` only with `add`) run in `run`.
  input: z
    .object({
      /** The type the Kind governs, exactly as inspect_bundle_model lists it. */
      kind: boundedString(256),
      /** The field, by the name inspect_bundle_model lists. */
      field: boundedString(256),
      action: z.enum(["add", "remove"]),
      required: z.boolean().optional(),
      values: z.array(boundedString(256)).min(1).max(KIND_CHANGE_MAX_VALUES).optional(),
      type: fieldTypeSchema.optional(),
      /** The version of the Kind's definition document the caller read (the model's
       * `definitions`). Absent: the change is made to the definition as it is then. */
      expectedVersion: versionSchema.optional(),
    })
    .strict(),
  data: z
    .object({
      /** The definition document that declares the Kind. */
      documentId: z.string(),
      version: versionSchema,
      changed: z.boolean(),
      kind: z.string(),
      /** The field as the definition stores it. */
      field: z.string(),
      /** How many documents the change was checked against; 0 when it narrows nothing. */
      instancesChecked: integer().nonnegative(),
      /** The check after the save (best effort), when it found documents saved before its read
       * that fail the saved Kind, or could not complete. The change is saved either way. */
      warnings: z
        .array(
          z
            .object({
              code: z.enum(KIND_CHANGE_WARNING_CODES),
              severity: z.literal("warning"),
              definitionDetails: definitionDetailsSchema.optional(),
            })
            .strict(),
        )
        .max(1)
        .optional(),
    })
    .strict(),
  refusals: KIND_CHANGE_REFUSALS,
  messages: {
    invalid_input: WRITE_INVALID_INPUT_MESSAGE,
    document_not_found: DOCUMENT_WRITE_MESSAGES.document_not_found,
    version_conflict: "The Kind changed; inspect the bundle model again and reconcile your change before trying again.",
    definition_incompatible:
      "The change would make documents the Kind governs invalid, or changes a Kind that cannot be changed here; nothing was saved. error.definitionDetails names what fails.",
    validation_failed: DOCUMENT_WRITE_MESSAGES.validation_failed,
    result_too_large: DOCUMENT_WRITE_MESSAGES.result_too_large,
    cancelled: DOCUMENT_WRITE_MESSAGES.cancelled,
    deadline_exceeded: DOCUMENT_WRITE_MESSAGES.deadline_exceeded,
    write_outcome_unknown: DOCUMENT_WRITE_MESSAGES.write_outcome_unknown,
    internal_error: DOCUMENT_WRITE_MESSAGES.internal_error,
  },
  error: { ...writeErrorShape, definitionDetails: definitionDetailsSchema.optional() },
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: 64 * 1024,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
