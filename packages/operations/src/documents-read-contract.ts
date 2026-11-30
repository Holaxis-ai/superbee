/** `documents.read.v1`'s contract: one whole document and its version, by id. */
import { z } from "zod";
import { documentIdSchema, frontmatterSchema, versionSchema } from "./document-schemas.js";
import { defineContract } from "./operation.js";

export const documentsReadContract = defineContract({
  id: "documents.read.v1",
  input: z.object({ documentId: documentIdSchema }).strict(),
  data: z
    .object({
      document: z.object({ id: z.string(), frontmatter: frontmatterSchema, body: z.string() }).strict(),
      version: versionSchema,
    })
    .strict(),
  refusals: [
    "invalid_input",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ],
  maximumInputBytes: 64 * 1024,
  maximumOutputBytes: 1024 * 1024,
});
