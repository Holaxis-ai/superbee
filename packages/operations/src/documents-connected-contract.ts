/** `documents.connected.v1`'s contract: the documents a search finds (or one known document), and
 * the documents connected to them by links within a few hops, each with the links that reached it.
 * Heads only, no bodies. */
import { z } from "zod";
import { SEARCH_LIMITS } from "./contract-rules.js";
import { documentIdSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** The most documents one answer names, matches and connected documents together. More is `more`. */
export const CONNECTED_MAX_DOCUMENTS = 100;
/** The most links a path follows from a match. */
export const CONNECTED_MAX_HOPS = 3;
/** How many of a search's best matches the walk starts from. */
export const CONNECTED_MATCHES = 10;
/** Titles, types and link texts are cut to this many characters. */
export const CONNECTED_TEXT_CHARS = 256;
export const CONNECTED_MAX_OUTPUT_BYTES = 1024 * 1024;

const text = z.string().max(CONNECTED_TEXT_CHARS);
// Ids in the answer come from the store, as in `documents.edges.v1`: one that fails the input's id
// check must not turn the whole answer into `internal_error`.
const head = { id: z.string(), title: text.optional(), type: text.optional() };
/** One link on a path: `outgoing` was written in the document before it on the path, `incoming`
 * in the document after it (a backlink). */
const link = z
  .object({ from: z.string(), to: z.string(), text, direction: z.enum(["outgoing", "incoming"]) })
  .strict();

export const documentsConnectedContract = defineContract({
  id: "documents.connected.v1",
  input: z
    .object({
      /** Words to search for, as `documents.search.v1` searches them; or give `documentId`. */
      query: z.string().min(1).max(SEARCH_LIMITS.maxQueryBytes).optional(),
      /** Start from this document instead of a search. */
      documentId: documentIdSchema.optional(),
      /** How many links out to follow from each match, both ways. */
      hops: integer().min(1).max(CONNECTED_MAX_HOPS).default(1),
    })
    .strict(),
  data: z
    .object({
      /** The search's best matches, best first, or the one document asked for. */
      matches: z.array(z.object(head).strict()).max(CONNECTED_MAX_DOCUMENTS),
      /** Every other document within `hops` links of a match, nearest first, each once, with the
       * shortest path of links from a match that reached it. */
      connected: z
        .array(
          z
            .object({
              ...head,
              hops: integer().min(1).max(CONNECTED_MAX_HOPS),
              path: z.array(link).min(1).max(CONNECTED_MAX_HOPS),
            })
            .strict(),
        )
        .max(CONNECTED_MAX_DOCUMENTS),
      /** More documents are connected within `hops` than the answer holds. */
      more: z.boolean(),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "backend_unavailable",
    "document_not_found",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
    "links_unavailable",
  ],
  messages: {
    backend_unavailable: "Links are still being indexed. Try again.",
    links_unavailable: "Links are not indexed for this bundle.",
  },
  retryable: ["backend_unavailable", "deadline_exceeded"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: CONNECTED_MAX_OUTPUT_BYTES,
});
