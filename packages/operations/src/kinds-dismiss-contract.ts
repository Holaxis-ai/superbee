/**
 * `kinds.dismiss.v1`'s contract: record that the person declined a Kind for a type, as a
 * definition that governs the type and declares nothing. It changes no document of the type and
 * checks none; it stops the type being proposed for a Kind again. Drafting a Kind for the type
 * later (`kinds.preview-draft.v1`) rewrites this definition in place.
 *
 * The definition's text is the bundle's own: it says the Kind was declined, with `reason` when
 * given, and that drafting a Kind reopens it. A type a Kind already declares something for is
 * refused `kind_governed`; one already declined answers `changed: false`.
 */
import { z } from "zod";
import { versionSchema } from "./document-schemas.js";
import { DOCUMENT_WRITE_MESSAGES, WRITE_INVALID_INPUT_MESSAGE, writeErrorShape } from "./document-write-schemas.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, boundedString } from "./read-schemas.js";

export const KIND_DISMISS_MAX_OUTPUT_BYTES = 16 * 1024;

export const kindsDismissContract = defineContract({
  id: "kinds.dismiss.v1",
  input: z
    .object({
      /** The type, exactly as the documents' `type` spells it. */
      kind: boundedString(256),
      /** Why the person declined, in their words; stored in the definition's body. */
      reason: boundedString(1024).optional(),
    })
    .strict(),
  data: z
    .object({
      kind: z.string(),
      /** The definition that records the decline. */
      documentId: z.string(),
      version: versionSchema,
      /** False when the type was already declined. */
      changed: z.boolean(),
      /** When a built-in recipe defines the type: that recipe, which the stored text names. */
      catalog: z.object({ recipe: z.string() }).strict().optional(),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "kind_governed",
    "document_exists",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
  ],
  messages: {
    invalid_input: WRITE_INVALID_INPUT_MESSAGE,
    kind_governed: "A Kind that declares fields or rules already governs this type; a decline is only for a type no Kind constrains.",
    document_exists:
      "Another document holds the id the decline would create (a definition governing another type); nothing was saved. Inspect the bundle model.",
    validation_failed: DOCUMENT_WRITE_MESSAGES.validation_failed,
    result_too_large: DOCUMENT_WRITE_MESSAGES.result_too_large,
    cancelled: DOCUMENT_WRITE_MESSAGES.cancelled,
    deadline_exceeded: DOCUMENT_WRITE_MESSAGES.deadline_exceeded,
    write_outcome_unknown: DOCUMENT_WRITE_MESSAGES.write_outcome_unknown,
    internal_error: DOCUMENT_WRITE_MESSAGES.internal_error,
  },
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: KIND_DISMISS_MAX_OUTPUT_BYTES,
});
