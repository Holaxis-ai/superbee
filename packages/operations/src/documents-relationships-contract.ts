/** `documents.relationships.v1`'s contract: one page of a document's direct incoming and outgoing
 * links, each with the neighbor's title. */
import { z } from "zod";
import { GRAPH_MAX_RELATIONSHIPS } from "./bundles-graph-contract.js";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, bundleIdSchema } from "./read-schemas.js";

/** The most links one page holds. */
export const RELATIONSHIPS_PAGE_SIZE = 30;
export const RELATIONSHIPS_MAX_OUTPUT_BYTES = 128 * 1024;

const direction = z.enum(["incoming", "outgoing"]);
/** A position in a page read from the whole graph: valid only for the graph it came from. */
const graphCursor = z
  .object({ readIdentity: versionSchema, documentId: documentIdSchema, offset: integer().min(1).max(GRAPH_MAX_RELATIONSHIPS) })
  .strict();
const position = z.object({ direction, documentId: documentIdSchema, labelKey: versionSchema }).strict();
/** A position in an index's page. It names its bundle: the caller hands it back unchanged. */
const indexCursor = z.object({ bundleId: bundleIdSchema, documentId: documentIdSchema, after: position }).strict();
/** The `next` of a page, handed back unchanged. */
export const relationshipsCursorSchema = z.union([graphCursor, indexCursor]);

export const documentsRelationshipsContract = defineContract({
  id: "documents.relationships.v1",
  input: z.object({ documentId: documentIdSchema, cursor: relationshipsCursorSchema.optional() }).strict(),
  data: z
    .object({
      links: z
        .array(
          z
            .object({ documentId: documentIdSchema, title: z.string().max(256), label: z.string().max(256), direction })
            .strict(),
        )
        .max(RELATIONSHIPS_PAGE_SIZE),
      next: relationshipsCursorSchema.optional(),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "backend_unavailable",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ],
  messages: { backend_unavailable: "Relationships are still being indexed. Try again." },
  retryable: ["backend_unavailable", "deadline_exceeded"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: RELATIONSHIPS_MAX_OUTPUT_BYTES,
});
