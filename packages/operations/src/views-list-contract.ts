/** `views.list.v1`'s contract: one page of a bundle's registered Views, in id order. */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, STORE_READ_REFUSALS, boundedString } from "./read-schemas.js";

/** The most Views one page holds. */
export const VIEWS_PAGE_SIZE = 100;
/** The longest title and description a row carries, in characters after trimming. A longer one is
 * left out of the row, as one that is not a string is. */
export const VIEW_TITLE_MAX = 120;
export const VIEW_DESCRIPTION_MAX = 320;
/** The longest `actor` and `timestamp` a row carries, in characters. A longer one is left out. */
export const VIEW_LABEL_MAX = 256;
/** What a View asks of the bundle when it runs: nothing, reads, or reads and proposed changes. */
export const VIEW_ACCESS = ["none", "bundle-read", "bundle-propose"] as const;
/** How a View asks to be shown. */
export const VIEW_PRESENTATIONS = ["workspace", "inline", "adaptive"] as const;

export const viewRowSchema = z
  .object({
    /** The id of the View's document, the name every View read takes. */
    registryId: documentIdSchema,
    /** That document's version. */
    version: versionSchema,
    title: z.string().max(VIEW_TITLE_MAX).optional(),
    description: z.string().max(VIEW_DESCRIPTION_MAX).optional(),
    access: z.enum(VIEW_ACCESS),
    presentation: z.enum(VIEW_PRESENTATIONS).optional(),
    /** Who last changed the View's document, and when, as its frontmatter says. */
    actor: z.string().max(VIEW_LABEL_MAX).optional(),
    timestamp: z.string().max(VIEW_LABEL_MAX).optional(),
  })
  .strict();
export type ViewRow = z.output<typeof viewRowSchema>;

export const viewsListContract = defineContract({
  id: "views.list.v1",
  input: z
    .object({
      /** Only Views whose id sorts after this one, in UTF-16 code units: the last page's `next`. */
      after: boundedString(512, true).optional(),
      limit: integer().min(1).max(VIEWS_PAGE_SIZE).default(VIEWS_PAGE_SIZE),
    })
    .strict(),
  data: z
    .object({
      views: z.array(viewRowSchema).max(VIEWS_PAGE_SIZE),
      /** The last id on this page, present only when more Views follow it: pass it as `after`. */
      next: documentIdSchema.optional(),
    })
    .strict(),
  refusals: STORE_READ_REFUSALS,
  maximumInputBytes: READ_INPUT_BYTES,
  // A full page of rows at their bounds, JSON-escaped.
  maximumOutputBytes: 512 * 1024,
});
