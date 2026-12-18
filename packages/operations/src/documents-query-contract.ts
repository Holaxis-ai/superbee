/** `documents.query.v1`'s contract: document heads matching filters and Core's selection
 * options, in id order or newest first, up to 100 at a time, with keyset paging in id order, or
 * only how many match. A head the answer cannot carry (frontmatter that does not parse, or over
 * 16 KiB) is named in `skipped` and left out, never a failed query; a page over 512 KiB is
 * `result_too_large`. */
import { z } from "zod";
import { isSafeConceptId } from "./contract-rules.js";
import { documentIdSchema, frontmatterSchema, versionSchema } from "./document-schemas.js";
import { inputIssuesSchema } from "./document-write-schemas.js";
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
const matchCodeUnits = 200;
const queryPrefix = boundedString(512, true).superRefine((value, ctx) => {
  if (!value) return;
  if (!isSafeConceptId(value.endsWith("/") ? value.slice(0, -1) : value))
    ctx.addIssue({ code: "custom", message: "must be a canonical prefix" });
});

/** The filters a query applies, as Core's `QueryFilter` plus the section. */
export const documentQueryFilterSchema = z.object({
  match: z
    .string()
    .regex(/\S/)
    // JSON Schema counts Unicode code points. Enforce the tighter UTF-16 bound here.
    .refine((value) => value.length <= matchCodeUnits)
    .meta({
      maxLength: matchCodeUnits,
      description: "Each whitespace-separated word must occur as a case-insensitive substring of the title, id or Kind. Up to 200 UTF-16 code units.",
    })
    .optional(),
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

/** The rules a `fieldsAnyOf` name or value follows so it reaches Core's selection grammar
 * (`key=a,b`) exactly as given; each broken rule is refused at its path with its own message. */
const FIELDS_ANY_OF_RULES =
  "Values may not contain commas or start or end with a space; field names may not contain = or start or end with a space.";
const unpadded = (value: string) => value.trim() === value;
const selectionValue = queryText.superRefine((value, ctx) => {
  if (value.includes(",")) ctx.addIssue({ code: "custom", message: "A value may not contain a comma." });
  if (!unpadded(value)) ctx.addIssue({ code: "custom", message: "A value may not start or end with a space." });
});
const selectionFields = z.record(queryText, z.array(selectionValue).min(1).max(32)).superRefine((fields, ctx) => {
  const names = Object.keys(fields);
  if (names.length > 32) ctx.addIssue({ code: "custom", message: "At most 32 fields." });
  for (const name of names) {
    if (name.includes("=")) ctx.addIssue({ code: "custom", path: [name], message: "A field name may not contain =." });
    if (!unpadded(name))
      ctx.addIssue({ code: "custom", path: [name], message: "A field name may not start or end with a space." });
  }
});

/** The selection options Core's `applyQuerySelectionFilters` applies after the filters, the
 * ones the CLI's `query` and local Views have. All optional; a door that cannot serve them omits
 * these keys from its input schema, so a caller who sends one is refused with `invalid_input`. */
export const documentQuerySelectionSchema = z.object({
  fieldsAnyOf: selectionFields
    .describe(
      `Each field must equal one of its listed values (arrays match on membership, values compare as text). progress_status here is the workflow status field of the document's Kind, whatever it is stored as; a document without a Kind does not match it. ${FIELDS_ANY_OF_RULES}`,
    )
    .optional(),
  open: z
    .boolean()
    .describe("Only documents whose Kind does not mark their current values as finished (terminal). Documents without a Kind, or whose Kind declares no terminal values, stay.")
    .optional(),
  count: z
    .boolean()
    .describe("Answer only count, how many documents match (after after, when given), with an empty documents list.")
    .optional(),
});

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
      ...documentQuerySelectionSchema.shape,
    })
    .strict(),
  data: z
    .object({
      documents: z
        .array(z.object({ id: z.string(), frontmatter: frontmatterSchema, version: versionSchema }).strict())
        .max(QUERY_MAX_DOCUMENTS),
      /** Documents left out, each with its reason: frontmatter that does not parse, is over 16 KiB as
       * canonical JSON, or holds what canonical JSON does not encode. Left out before `limit`, so a
       * full page still means more may match; absent when none were. */
      skipped: z
        .array(z.object({ id: documentIdSchema, reason: z.string().max(QUERY_SKIPPED_REASON_CHARS) }).strict())
        .max(QUERY_MAX_SKIPPED)
        .optional(),
      /** With `count`: how many documents match. */
      count: integer().min(0).optional(),
    })
    .strict(),
  refusals: STORE_READ_REFUSALS,
  /** An `invalid_input` refusal names what to fix: each issue's input path and a fixed message. */
  error: { inputIssues: inputIssuesSchema.optional() },
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: 512 * 1024,
});
