/**
 * `documents.replace.v1`'s contract: replace one stored document's whole authored frontmatter and
 * body at the version a caller read. The write that may restructure a document or remove its
 * links; it never creates, deletes or renames, and changes type only where the door allows it. The
 * answer and refusal shapes are the document writes' (`document-write-schemas.ts`); a replace
 * never reports a field-action scope.
 */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import {
  FRONTMATTER_TYPE_RULE,
  WRITE_INVALID_INPUT_MESSAGE,
  documentWriteMessages,
  hasFrontmatterType,
  writeDataShape,
  writeErrorShape,
} from "./document-write-schemas.js";
import { DOCUMENT_WRITE_INPUT_BYTES, DOCUMENT_WRITE_OUTPUT_BYTES } from "./documents-create-contract.js";
import { defineContract } from "./operation.js";

const REPLACE_REFUSALS = [
  "invalid_input",
  "document_not_found",
  "version_conflict",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "write_outcome_unknown",
  "internal_error",
  "document_id_not_canonical",
  "document_id_collision",
] as const;

export const documentsReplaceContract = defineContract({
  id: "documents.replace.v1",
  // Link removal is the door's to allow (a port), never a key here: the strict root refuses one.
  input: z
    .object({
      documentId: documentIdSchema,
      expectedVersion: versionSchema,
      frontmatter: z
        .record(z.string(), z.unknown())
        .refine((value) => Object.keys(value).length <= 32)
        .refine(hasFrontmatterType)
        .meta(FRONTMATTER_TYPE_RULE)
        .describe("Complete authored frontmatter. Managed fields are carried from the stored document."),
      body: z.string(),
    })
    .strict(),
  data: z.object(writeDataShape).strict(),
  refusals: REPLACE_REFUSALS,
  messages: documentWriteMessages(REPLACE_REFUSALS, WRITE_INVALID_INPUT_MESSAGE),
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: DOCUMENT_WRITE_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
