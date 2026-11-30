/** `documents.query.v1`'s contract: document heads matching exact filters, in id order or newest
 * first, up to 100 at a time, with keyset paging in id order. */
import { z } from "zod";
import { assertSafeConceptId } from "@superbee/core/storage";
import { documentIdSchema, frontmatterSchema, versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, STORE_READ_REFUSALS, boundedString, optionalSection } from "./read-schemas.js";

/** The most heads one query answers. */
export const QUERY_MAX_DOCUMENTS = 100;
/** Malformed documents a query names, and the parser reason kept for each. */
export const QUERY_MAX_SKIPPED = 20;
export const QUERY_SKIPPED_REASON_CHARS = 300;
/** The row orders a query answers: canonical id (the default) or newest meaningful change first. */
export const QUERY_ORDERS = ["id", "newest"] as const;
export type QueryOrder = (typeof QUERY_ORDERS)[number];

const queryText = boundedString(256);
const queryPrefix = boundedString(512, true).superRefine((value, ctx) => {
  if (!value) return;
  try {
    assertSafeConceptId(value.endsWith("/") ? value.slice(0, -1) : value);
  } catch {
    ctx.addIssue({ code: "custom", message: "must be a canonical prefix" });
  }
});

/** The exact filters a query applies, as Core's `QueryFilter` plus the section. */
export const documentQueryFilterSchema = z.object({
  type: queryText.optional(),
  tags: z
    .array(queryText)
    .max(32)
    .refine((v) => new Set(v).size === v.length)
    .optional(),
  prefix: queryPrefix.optional(),
  fields: z
    .record(queryText, queryText)
    .refine((v) => Object.keys(v).length <= 32)
    .optional(),
  excludeConventions: z.boolean().optional(),
  section: optionalSection,
});
export type DocumentQueryFilter = z.output<typeof documentQueryFilterSchema>;

export const documentsQueryContract = defineContract({
  id: "documents.query.v1",
  input: z
    .object({
      ...documentQueryFilterSchema.shape,
      limit: integer().min(1).max(QUERY_MAX_DOCUMENTS).default(25),
      /** Row order before the limit: canonical ID (the default) or newest meaningful change first. */
      order: z.enum(QUERY_ORDERS).optional(),
      /** Keyset paging in id order: only rows whose id sorts after this string, in UTF-16 code units
       * ("" starts the walk). Valid only in id order; `run` refuses it with `order: "newest"`. */
      after: boundedString(512, true).optional(),
    })
    .strict(),
  data: z
    .object({
      documents: z
        .array(z.object({ id: z.string(), frontmatter: frontmatterSchema, version: versionSchema }).strict())
        .max(QUERY_MAX_DOCUMENTS),
      /** Documents left out because their frontmatter does not parse; absent when none were. */
      skipped: z
        .array(z.object({ id: documentIdSchema, reason: z.string().max(QUERY_SKIPPED_REASON_CHARS) }).strict())
        .max(QUERY_MAX_SKIPPED)
        .optional(),
    })
    .strict(),
  refusals: STORE_READ_REFUSALS,
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: 512 * 1024,
});
