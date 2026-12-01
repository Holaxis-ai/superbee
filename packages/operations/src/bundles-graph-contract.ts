/** `bundles.graph.v1`'s contract: every document head, the declared model and every link between
 * documents, in one bounded read of the whole bundle. */
import { z } from "zod";
import { bundleModelFields } from "./bundles-model-contract.js";
import { documentIdSchema, frontmatterSchema, versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** The most documents a graph holds; more is `result_too_large`, never a cut. */
export const GRAPH_MAX_DOCUMENTS = 1000;
/** The most links a graph holds; more is `result_too_large`. */
export const GRAPH_MAX_RELATIONSHIPS = 10000;
/** The most bytes of documents (canonical JSON) a graph read parses. */
export const GRAPH_MAX_SOURCE_BYTES = 8 * 1024 * 1024;
export const GRAPH_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export const bundlesGraphContract = defineContract({
  id: "bundles.graph.v1",
  /** `includeBodies`: each document's body too. Absent: heads only. */
  input: z.object({ includeBodies: z.literal(true).optional() }).strict(),
  data: z
    .object({
      complete: z.literal(true),
      /** The version of this whole answer: `versionOfBytes` over its canonical graph JSON. */
      readIdentity: versionSchema,
      counts: z.object({ documents: integer().nonnegative(), relationships: integer().nonnegative() }).strict(),
      ...bundleModelFields,
      documents: z
        .array(
          z
            .object({ id: documentIdSchema, frontmatter: frontmatterSchema, version: versionSchema, body: z.string().optional() })
            .strict(),
        )
        .max(GRAPH_MAX_DOCUMENTS),
      relationships: z
        .array(z.object({ from: documentIdSchema, to: documentIdSchema, text: z.string(), href: z.string() }).strict())
        .max(GRAPH_MAX_RELATIONSHIPS),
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
  messages: { backend_unavailable: "The bundle backend is unavailable." },
  retryable: ["backend_unavailable", "deadline_exceeded"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: GRAPH_MAX_OUTPUT_BYTES,
  largeAnswer: true,
});
