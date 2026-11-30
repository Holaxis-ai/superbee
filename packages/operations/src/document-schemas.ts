/** Schemas several document operations share: a document id, a version and frontmatter. */
import { z } from "zod";
import { assertSafeConceptId } from "@superbee/core/storage";

const encoder = new TextEncoder();

/** A document id: Core's `assertSafeConceptId` decides, within 512 UTF-8 bytes. */
export const documentIdSchema = z
  .string()
  .refine((value) => value.length > 0 && encoder.encode(value).byteLength <= 512)
  .superRefine((value, ctx) => {
    try {
      assertSafeConceptId(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "must be a canonical document id" });
    }
  });

/** An opaque document version, as Core's `contentVersion` writes it. */
export const versionSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** A readable Markdown document may have metadata and no Kind. */
export const frontmatterSchema = z.object({ type: z.string().optional() }).passthrough();
