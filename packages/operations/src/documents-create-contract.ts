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
  documentWriteMessages,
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

const CREATE_REFUSALS = [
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
] as const;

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
  refusals: CREATE_REFUSALS,
  messages: documentWriteMessages(
    CREATE_REFUSALS,
    "The create input is invalid; nothing was saved. Send documentId, expectAbsent: true, frontmatter (type, title and the fields the Kind requires) and body. Do not send managed frontmatter (timestamp, actor, generated, superbee_updated_by, verified, okf_version).",
  ),
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: DOCUMENT_WRITE_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
