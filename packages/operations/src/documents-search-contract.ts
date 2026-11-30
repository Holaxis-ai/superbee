/** `documents.search.v1`'s contract: ranked full-text hits with excerpts, Core's search request and
 * result as schemas. */
import { z } from "zod";
import { SEARCH_FACETS, SEARCH_LIMITS, SEARCH_MATCHES, SEARCH_MATCH_FIELDS } from "@superbee/core/search";
import { versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { RUN_REFUSALS, defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** The largest answer, as canonical JSON. A page of long hits can exceed it before 50 hits: the
 * page then ends early with a cursor at the cut. */
export const SEARCH_MAX_OUTPUT_BYTES = 64 * 1024;
/** The refusal for a corpus over its source's index limit or configured bound, or a query too
 * broad to rank. */
export const SEARCH_TOO_LARGE =
  "This bundle is too large to search here. Use query_documents and read_document instead.";

/** Unreadable documents a search names, and the reason kept for each (the bounds query uses). */
export const SEARCH_MAX_SKIPPED = 20;
export const SEARCH_SKIPPED_REASON_CHARS = 300;

const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).byteLength;
const facetValues = z
  .array(z.object({ value: z.string(), count: integer().min(1) }).strict())
  .max(SEARCH_LIMITS.maxFacetValues);
const terms = z.array(z.string()).max(SEARCH_LIMITS.maxQueryTerms);

export const documentsSearchContract = defineContract({
  id: "documents.search.v1",
  // Core's request. Core's own check of the whole request (`validateSearchRequest`) runs in `run`.
  input: z
    .object({
      query: z.string().min(1).max(SEARCH_LIMITS.maxQueryBytes),
      match: z.enum(SEARCH_MATCHES).default("auto"),
      type: z.string().min(1).max(SEARCH_LIMITS.maxFilterBytes).optional(),
      tag: z.string().min(1).max(SEARCH_LIMITS.maxFilterBytes).optional(),
      prefix: z.string().min(1).max(SEARCH_LIMITS.maxPrefixBytes).optional(),
      limit: integer().min(1).max(SEARCH_LIMITS.maxRows).default(SEARCH_LIMITS.defaultRows),
      excludeConventions: z.boolean().optional(),
      cursor: z.string().min(1).max(SEARCH_LIMITS.maxCursorBytes).optional(),
      facets: z.array(z.enum(SEARCH_FACETS)).max(SEARCH_FACETS.length).optional(),
    })
    .strict(),
  data: z
    .object({
      hits: z
        .array(
          z
            .object({
              id: z.string(),
              version: versionSchema,
              title: z.string().optional(),
              type: z.string().optional(),
              tags: z.array(z.string()),
              score: integer().min(0),
              matchedTerms: z
                .array(z.object({ term: z.string(), fields: z.array(z.enum(SEARCH_MATCH_FIELDS)).min(1) }).strict())
                .min(1)
                .max(SEARCH_LIMITS.maxQueryTerms),
              excerpt: z.string().refine((value) => bytes(value) <= SEARCH_LIMITS.excerptBytes),
            })
            .strict(),
        )
        .max(SEARCH_LIMITS.maxRows),
      query: z
        .object({
          requestedMatch: z.enum(SEARCH_MATCHES),
          effectiveMatch: z.enum(["all", "any"]),
          fallbackUsed: z.boolean(),
          terms: terms.min(1),
          ignoredTerms: terms.min(1).optional(),
        })
        .strict(),
      total: integer().min(0),
      /** Documents the source could not read, first in id order; absent when it read them all.
       * `corpus.skipped` counts every one. */
      skipped: z
        .array(z.object({ id: z.string(), reason: z.string().max(SEARCH_SKIPPED_REASON_CHARS) }).strict())
        .max(SEARCH_MAX_SKIPPED)
        .optional(),
      facets: z.object({ type: facetValues.optional(), tags: facetValues.optional() }).strict().optional(),
      nextCursor: z.string().optional(),
      corpus: z
        .object({
          documents: integer().min(0),
          indexed: integer().min(0),
          skipped: integer().min(0),
          reindexPending: integer().min(0),
        })
        .strict(),
      guidance: z.string().optional(),
    })
    .strict(),
  refusals: RUN_REFUSALS,
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: SEARCH_MAX_OUTPUT_BYTES,
});
