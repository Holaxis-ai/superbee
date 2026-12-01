/**
 * `documents.create.v1`'s contract: create one new document, never overwriting. The first of the
 * document writes; update, replace and delete take the same answer and refusal shapes
 * (`document-write-schemas.ts`).
 *
 * A create says what it saved in two states only: `not_applied` (nothing) or `unknown` (the save
 * may or may not have landed). It retries nothing.
 */
import { z } from "zod";
import { documentIdSchema } from "./document-schemas.js";
import {
  FRONTMATTER_TYPE_RULE,
  hasFrontmatterType,
  writeDataShape,
  writeErrorShape,
  writeFields,
} from "./document-write-schemas.js";
import { defineContract } from "./operation.js";

/** The largest create input, in canonical-JSON bytes: 1 MiB less a 64 KiB margin, so a document
 * that fits it also fits a whole-document read's 1 MiB answer. */
export const DOCUMENT_WRITE_INPUT_BYTES = 983_040;
/** The largest create answer, in canonical-JSON bytes. A receipt over it drops what it passes on
 * beside the receipt (`warnings`, `guidance`, `links`) before the receipt itself. */
export const DOCUMENT_WRITE_OUTPUT_BYTES = 16 * 1024;

export const documentsCreateContract = defineContract({
  id: "documents.create.v1",
  // `frontmatter` and `body` are optional here and required by `run`: a door may accept another way
  // to supply the document (a create it recovers from its own store) and spread this shape.
  input: z
    .object({
      documentId: documentIdSchema,
      expectAbsent: z.literal(true),
      frontmatter: writeFields
        .refine(hasFrontmatterType, {
          message: "frontmatter needs a type: a non-empty string, as inspect_bundle_model lists them.",
        })
        .meta(FRONTMATTER_TYPE_RULE)
        .optional()
        .describe("The new document's frontmatter: type, title and the fields its Kind requires."),
      body: z.string().optional().describe("The new document's Markdown body."),
    })
    .strict(),
  data: z.object(writeDataShape).strict(),
  refusals: [
    "invalid_input",
    "document_exists",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "write_outcome_unknown",
    "internal_error",
    "document_id_not_canonical",
    "document_id_collision",
  ],
  messages: {
    invalid_input:
      "The create input is invalid; nothing was saved. Send documentId, expectAbsent: true, frontmatter (type, title and the fields the Kind requires) and body. Do not send managed frontmatter (timestamp, actor, generated, superbee_updated_by, verified, okf_version).",
    document_exists: "The document already exists; read it before making changes.",
    validation_failed: "The candidate or bundle conventions failed validation; no change was saved.",
    result_too_large: "The candidate exceeds the supported size limit.",
    cancelled: "The write was cancelled before publication.",
    deadline_exceeded: "The deadline elapsed before publication.",
    write_outcome_unknown:
      "The save outcome is unknown. Read the same document before making another write; do not create a replacement ID.",
    internal_error: "The write could not be prepared.",
    document_id_not_canonical:
      "The document id is not canonical: a path segment starts or ends with whitespace, or the id is not in Unicode NFC. Nothing was saved; create it under its canonical spelling.",
    document_id_collision:
      "Another document or file in this bundle differs from this id only by letter case or Unicode form, in its name or a folder, so the two would be one file or folder on a case-insensitive filesystem. Nothing was saved; use that document or choose a distinct id.",
  },
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: DOCUMENT_WRITE_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
