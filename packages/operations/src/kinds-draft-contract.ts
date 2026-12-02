/**
 * The contracts of drafting a Kind: `kinds.preview-draft.v1` (a read) proposes a Kind for a type
 * no Kind declares anything for, from the documents of that type, and `kinds.apply-draft.v1` (a
 * write) saves exactly the draft whose token the caller previewed. Two ids, so a door admits the
 * read and the write separately.
 *
 * The draft is inferred from the documents (a field present on every one is required, one present
 * on some optional; values, sections and a path only where every document agrees), or, for a type
 * a built-in recipe defines, that recipe's definition as it is. Either way the preview measures
 * how many findings the documents would have under it (`warningsAfterApply`), and the token binds
 * that number with the draft and the documents' shape: an apply after any of them changed answers
 * `version_conflict`. A type whose only definition declares nothing (a declined Kind) is drafted
 * over that definition, in place (`redraft`); the preview names the prose and fields it replaces.
 * A type a Kind governs under a near-miss spelling is `kind_governed`, as for every new Convention;
 * the model's own types (Convention, Connector, View, Site) are `invalid_input`: a draft never
 * defines their Kinds.
 */
import { z } from "zod";
import { versionSchema } from "./document-schemas.js";
import { DOCUMENT_WRITE_MESSAGES, WRITE_INVALID_INPUT_MESSAGE, writeErrorShape, writeLinksSchema } from "./document-write-schemas.js";
import { integer } from "./json-schema.js";
import { KIND_CHANGE_WARNING_CODES, definitionDetailsSchema } from "./kinds-change-field-contract.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, boundedString } from "./read-schemas.js";
import { planTokenSchema } from "./recipes-evolution-contract.js";

/** The most documents a draft reads; a type with more is refused `result_too_large`. */
export const KIND_DRAFT_MAX_INSTANCES = 5_000;
export const KIND_DRAFT_MAX_OUTPUT_BYTES = 256 * 1024;

/** The type the Kind would govern, exactly as the documents' `type` spells it. */
const kind = boundedString(256);

const KIND_DRAFT_MESSAGES = {
  kind_governed:
    "A Kind already governs this type, or a type spelled like it (case, spaces, hyphens and underscores aside); change that Kind with change_kind_field instead. A Kind that declares nothing for this exact type is drafted over.",
  no_instances: "No document has this type, so there is nothing to draft a Kind from.",
} as const;

export const kindsPreviewDraftContract = defineContract({
  id: "kinds.preview-draft.v1",
  input: z.object({ kind }).strict(),
  data: z
    .object({
      kind: z.string(),
      /** The definition document the apply saves. */
      documentId: z.string(),
      /** True when the apply rewrites the type's existing definition, which declares nothing (a
       * declined Kind); false when it creates one. */
      redraft: z.boolean(),
      /** How many documents of the type the draft was made from. */
      instances: integer().nonnegative(),
      /** How many findings those documents would have under the draft: 0 for an inferred draft. */
      warningsAfterApply: integer().nonnegative(),
      candidate: z
        .object({
          required: z.array(z.string()),
          optional: z.array(z.string()),
          values: z.record(z.string(), z.array(z.string())).optional(),
          path: z.string().optional(),
          sections: z.array(z.string()).optional(),
        })
        .strict(),
      /** When a built-in recipe defines the type: that recipe, whose definition the draft is, and
       * the other types it defines, which the apply does not add. */
      catalog: z.object({ recipe: z.string(), siblings: z.array(z.string()) }).strict().optional(),
      /** Redraft only: the existing description and body the apply replaces. */
      replacesProse: z
        .array(z.object({ field: z.enum(["description", "body"]), current: z.string(), proposed: z.string() }).strict())
        .optional(),
      /** Redraft only: the existing frontmatter values the apply changes; `proposed` null removes one. */
      replacesFields: z.array(z.object({ field: z.string(), current: z.unknown(), proposed: z.unknown() }).strict()).optional(),
      /** Declarations the draft leaves out that could be added afterwards, each with how many of
       * the documents have it and how many would then fail. */
      promotions: z
        .array(z.object({ declaration: z.string(), present: integer().nonnegative(), warningsIfAdded: integer().nonnegative() }).strict()),
      /** What the apply sends back. */
      planToken: planTokenSchema,
    })
    .strict(),
  refusals: ["invalid_input", "kind_governed", "no_instances", "version_conflict", "result_too_large", "cancelled", "deadline_exceeded", "internal_error"],
  messages: {
    ...KIND_DRAFT_MESSAGES,
    version_conflict: "The type's definition changed while the draft was read. Preview again.",
    result_too_large: "The type has more documents than a draft reads, or the draft does not fit an answer.",
  },
  retryable: ["version_conflict", "deadline_exceeded"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: KIND_DRAFT_MAX_OUTPUT_BYTES,
});

export const kindsApplyDraftContract = defineContract({
  id: "kinds.apply-draft.v1",
  input: z.object({ kind, planToken: planTokenSchema }).strict(),
  data: z
    .object({
      kind: z.string(),
      /** The definition document saved. */
      documentId: z.string(),
      version: versionSchema,
      changed: z.boolean(),
      /** The findings the previewed documents have under the saved Kind. */
      warningsAfterApply: integer().nonnegative(),
      /** Redraft only: links the replaced body carried that the new one does not. */
      droppedLinks: writeLinksSchema.optional(),
      /** The check after the save (best effort), when it found documents saved since the preview's
       * read that fail the saved Kind, or could not complete. The Kind is saved either way. */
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
  refusals: [
    "invalid_input",
    "kind_governed",
    "no_instances",
    "version_conflict",
    "document_exists",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
  ],
  messages: {
    ...KIND_DRAFT_MESSAGES,
    invalid_input: WRITE_INVALID_INPUT_MESSAGE,
    version_conflict: "The documents or the definition changed since the preview; nothing was saved. Preview the draft again.",
    document_exists:
      "Another document holds the id the draft would create (a definition created since, or one governing another type); nothing was saved. Inspect the bundle model, then preview again.",
    validation_failed: DOCUMENT_WRITE_MESSAGES.validation_failed,
    result_too_large: "The type has more documents than a draft reads; nothing was saved.",
    cancelled: DOCUMENT_WRITE_MESSAGES.cancelled,
    deadline_exceeded: DOCUMENT_WRITE_MESSAGES.deadline_exceeded,
    write_outcome_unknown: DOCUMENT_WRITE_MESSAGES.write_outcome_unknown,
    internal_error: DOCUMENT_WRITE_MESSAGES.internal_error,
  },
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: KIND_DRAFT_MAX_OUTPUT_BYTES,
});
