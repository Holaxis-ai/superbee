/** `documents.read.v1`: one whole document and its version, by id. */
import { z } from "zod";
import { readDocVersioned } from "@superbee/core/engine";
import { documentIdSchema, frontmatterSchema, versionSchema } from "./document-schemas.js";
import { defineOperation } from "./operation.js";

export const documentsRead = defineOperation({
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
  // Core refuses unsafe ids and the reserved index and log files, then reads. The document is
  // rebuilt so its key order is the wire's whatever order a store returns.
  run: async ({ store }, { documentId }) => {
    const { doc, version } = await readDocVersioned(store, documentId);
    return { document: { id: doc.id, frontmatter: doc.frontmatter, body: doc.body }, version };
  },
});
