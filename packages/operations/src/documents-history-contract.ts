/** `documents.history.v1`'s contract: one page of a document's own versions, newest first. */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, STORE_READ_REFUSALS } from "./read-schemas.js";

/** The most versions one page holds. */
export const HISTORY_MAX_VERSIONS = 100;

export const documentsHistoryContract = defineContract({
  id: "documents.history.v1",
  input: z
    .object({
      documentId: documentIdSchema,
      limit: integer().min(1).max(HISTORY_MAX_VERSIONS).default(20),
      /** Page back from this `seq`: only older rows are listed. */
      before: integer().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
      includeContent: z.literal(true).optional(),
    })
    .strict(),
  data: z
    .object({
      documentId: z.string(),
      versions: z
        .array(
          z
            .object({
              seq: integer().min(1),
              version: versionSchema,
              actor: z.string(),
              timestamp: z.string(),
              agent: z.string().optional(),
              content: z.string().optional(),
            })
            .strict(),
        )
        .max(HISTORY_MAX_VERSIONS),
      more: z.boolean(),
      /** Every version of the lineage, on the first page (no `before`) only. */
      total: integer().min(0).optional(),
    })
    .strict(),
  refusals: STORE_READ_REFUSALS,
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: 1024 * 1024,
});
