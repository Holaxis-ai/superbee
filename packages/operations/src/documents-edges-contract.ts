/** `documents.edges.v1`'s contract: the link facts matching selectors, one row per authored link. */
import { z } from "zod";
import { assertSafeConceptId } from "@superbee/core/storage";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** At most this many rows; more is `result_too_large`, never a cut. */
export const EDGES_MAX_ROWS = 1_000;
export const EDGES_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_SELECTOR_BYTES = 1024;
const MAX_SELECTOR_VALUES = 32;

const encoder = new TextEncoder();
/** A lone surrogate would be stored as U+FFFD and match rows Core's string comparison never does. */
const loneSurrogate = /[\uD800-\uDFFF]/u;
const bounded = z
  .string()
  .refine(
    (value) =>
      value.trim() !== "" && !loneSurrogate.test(value) && encoder.encode(value).byteLength <= MAX_SELECTOR_BYTES,
  );
/** One canonical document id (exact) or a canonical id followed by `/` (every id under it). */
const selector = bounded.superRefine((value, ctx) => {
  try {
    assertSafeConceptId(value.endsWith("/") ? value.slice(0, -1) : value);
  } catch {
    ctx.addIssue({ code: "custom", message: "must be a canonical document id or id/ prefix" });
  }
});
/** One selector, or 1 to 32 of them: a row matches any (union within a facet). */
const selectors = z.union([selector, z.array(selector).min(1).max(MAX_SELECTOR_VALUES)]);

/** `to` is the id the source's link resolves to; that document need not exist. */
const edge = z.object({ from: z.string(), to: z.string(), text: z.string() }).strict();

export const documentsEdgesContract = defineContract({
  id: "documents.edges.v1",
  input: z
    .object({
      /** The linking document: outgoing links. */
      from: selectors.optional(),
      /** The linked document: incoming links (backlinks). */
      to: selectors.optional(),
      /** The link's text, exactly: no trimming, no case folding. */
      text: bounded.optional(),
    })
    .strict(),
  data: z.object({ edges: z.array(edge).max(EDGES_MAX_ROWS) }).strict(),
  refusals: [
    "invalid_input",
    "backend_unavailable",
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
  maximumOutputBytes: EDGES_MAX_OUTPUT_BYTES,
});
