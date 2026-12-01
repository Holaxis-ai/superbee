/**
 * `documents.delete.v1`'s contract: remove one stored document at the exact version a caller read.
 * There is no link, force or cascade key: links to the document are neither checked nor changed.
 *
 * `deleted` is the end state (the document is not there); `changed` says whether this call removed
 * anything. A document already gone answers ok with `changed: false` and no versions, whatever
 * version was sent. When a removal is known, the receipt's `version` names it, so a decoder that
 * reads `data.version` as what was committed keeps working, and `deletedVersion` is the version
 * that left. The refusals are the document writes' (`document-write-schemas.ts`).
 */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { WRITE_INVALID_INPUT_MESSAGE, documentWriteMessages, writeErrorShape } from "./document-write-schemas.js";
import { DOCUMENT_WRITE_OUTPUT_BYTES } from "./documents-create-contract.js";
import { defineContract } from "./operation.js";

/** The largest delete input, in canonical-JSON bytes: an id and a version. */
export const DOCUMENT_DELETE_INPUT_BYTES = 65_536;

const DELETE_REFUSALS = [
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

export const documentsDeleteContract = defineContract({
  id: "documents.delete.v1",
  input: z.object({ documentId: documentIdSchema, expectedVersion: versionSchema }).strict(),
  data: z
    .object({
      documentId: z.string(),
      // Absent only when the document was already gone (`changed: false`).
      version: versionSchema.optional(),
      deletedVersion: versionSchema.optional(),
      changed: z.boolean(),
      deleted: z.literal(true),
    })
    .strict(),
  refusals: DELETE_REFUSALS,
  messages: documentWriteMessages(DELETE_REFUSALS, WRITE_INVALID_INPUT_MESSAGE),
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: DOCUMENT_DELETE_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
