/**
 * `documents.verify.v1`'s contract: record that the caller has verified one stored document, as an
 * OKF `verified` event `{ by, at }` (OKF 0.2 and 0.3). The input names only the document and,
 * optionally, the version the caller reviewed. Who verified and when are never input: the door
 * supplies them (`by` is the identity it admitted, `at` its clock), so a caller cannot record a
 * verification for someone else or at another time. The body and every other field stay as stored.
 *
 * The refusal shapes are the document writes' (`document-write-schemas.ts`).
 */
import { z } from "zod";
import { TRUST_TIERS } from "./contract-rules.js";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { DOCUMENT_WRITE_MESSAGES, writeDataShape, writeErrorShape } from "./document-write-schemas.js";
import { DOCUMENT_WRITE_OUTPUT_BYTES } from "./documents-create-contract.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

const VERIFY_REFUSALS = [
  "invalid_input",
  "document_not_found",
  "version_conflict",
  "verification_unsupported",
  "verifier_refused",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "write_outcome_unknown",
  "internal_error",
  "document_id_collision",
] as const;

export const documentsVerifyContract = defineContract({
  id: "documents.verify.v1",
  input: z
    .object({
      documentId: documentIdSchema,
      expectedVersion: versionSchema
        .optional()
        .describe(
          "The version you reviewed. Absent: the verification is recorded on the document as it is then, never over a concurrent change; after a few concurrent changes it answers version_conflict.",
        ),
    })
    .strict(),
  data: z
    .object({
      documentId: z.string(),
      version: versionSchema,
      /** False when this verifier's event at this instant was already recorded. */
      changed: z.boolean(),
      /** The document's trust tier after the write, as the bundle's edition derives it. */
      trust: z.enum(TRUST_TIERS),
      /** How many verification events the document carries, and the latest one's `at` (left out
       * when it has none or it is over 256 bytes). */
      verified: z.object({ count: integer().nonnegative(), latestAt: z.string().max(256).optional() }).strict(),
      warnings: writeDataShape.warnings,
    })
    .strict(),
  refusals: VERIFY_REFUSALS,
  messages: {
    invalid_input: "The verify input is invalid; nothing was saved. Send documentId, and optionally expectedVersion. Who verified and when are set by the server.",
    document_not_found: DOCUMENT_WRITE_MESSAGES.document_not_found,
    version_conflict: DOCUMENT_WRITE_MESSAGES.version_conflict,
    verification_unsupported:
      "This bundle's OKF edition defines no verification events (they need OKF 0.2 or 0.3); nothing was saved.",
    verifier_refused:
      "This connection has no identity that can be recorded as a verifier in this bundle's OKF edition; nothing was saved.",
    validation_failed: DOCUMENT_WRITE_MESSAGES.validation_failed,
    result_too_large: DOCUMENT_WRITE_MESSAGES.result_too_large,
    cancelled: DOCUMENT_WRITE_MESSAGES.cancelled,
    deadline_exceeded: DOCUMENT_WRITE_MESSAGES.deadline_exceeded,
    write_outcome_unknown: DOCUMENT_WRITE_MESSAGES.write_outcome_unknown,
    internal_error: DOCUMENT_WRITE_MESSAGES.internal_error,
    document_id_collision: DOCUMENT_WRITE_MESSAGES.document_id_collision,
  },
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
