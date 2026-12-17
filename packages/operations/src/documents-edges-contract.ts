/** `documents.edges.v1`'s contract: the link facts matching selectors, one row per authored link. */
import { z } from "zod";
import { isSafeConceptId } from "./contract-rules.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** At most this many rows on one page; `next` reads on. */
export const EDGES_MAX_ROWS = 1_000;
export const EDGES_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_SELECTOR_BYTES = 1024;
const MAX_SELECTOR_VALUES = 32;
const MAX_CURSOR_BYTES = 1024;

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
  if (!isSafeConceptId(value.endsWith("/") ? value.slice(0, -1) : value))
    ctx.addIssue({ code: "custom", message: "must be a canonical document id or id/ prefix" });
});
/** One selector, or 1 to 32 of them: a row matches any (union within a facet). */
const selectors = z.union([selector, z.array(selector).min(1).max(MAX_SELECTOR_VALUES)]);

/** A page's `next`, handed back unchanged as `after`: the written position of the page's last
 * row. Its form, `<ordinal>:<document id>`, is the operation's own; a caller does not build one.
 * Paging binds no snapshot: a write between pages that adds or removes links before the cursor in
 * its document repeats or skips that many unchanged links; other documents are unaffected. */
const CURSOR = /^(0|[1-9][0-9]{0,15}):(.+)$/su;
export function decodeEdgesCursor(cursor: string): { from: string; ordinal: number } | undefined {
  const match = CURSOR.exec(cursor);
  if (!match) return undefined;
  const ordinal = Number(match[1]);
  const from = match[2]!;
  return Number.isSafeInteger(ordinal) && isSafeConceptId(from) && !loneSurrogate.test(from) ? { from, ordinal } : undefined;
}
export function encodeEdgesCursor({ from, ordinal }: { from: string; ordinal: number }): string {
  return `${ordinal}:${from}`;
}
const cursor = z
  .string()
  .refine((value) => encoder.encode(value).byteLength <= MAX_CURSOR_BYTES && decodeEdgesCursor(value) !== undefined, {
    message: "must be a next this operation answered",
  });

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
      /** Include titles for this end of the links on the page. */
      titles: z.enum(["to", "from"]).optional(),
      /** The last page's `next`, with the same selectors: the rows after that page. A write between
       * pages that adds or removes links before it in its document repeats or skips that many. */
      after: cursor.optional(),
    })
    .strict(),
  data: z
    .object({
      /** In the order links are written: by linking document in code points, then as written in it. */
      edges: z.array(edge).max(EDGES_MAX_ROWS),
      /** Only when requested. Missing documents and untitled nodes have no entry. */
      titles: z.record(z.string(), z.string()).optional(),
      /** Present only when more rows match: pass it as `after` for the next page. */
      next: z.string().max(MAX_CURSOR_BYTES).optional(),
    })
    .strict(),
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
