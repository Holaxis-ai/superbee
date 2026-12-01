/**
 * `links.add.v1`'s contract: add one link from a stored document to another document, by appending
 * `[text](href)` to the end of its body. A link is its target plus its exact text, so adding the
 * same link again changes nothing. The target is a document in this bundle, or one in the bundle a
 * door names by its declared alias (an `okf://alias/id.md` link). It never removes or relabels a
 * link: that is a whole-document replace.
 *
 * The answer and refusal shapes are the document writes' (`document-write-schemas.ts`).
 */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { documentWriteMessages, writeErrorShape } from "./document-write-schemas.js";
import { DOCUMENT_WRITE_OUTPUT_BYTES } from "./documents-create-contract.js";
import { defineContract } from "./operation.js";
import { boundedString } from "./read-schemas.js";

/** The bound on a link add's input, in UTF-8 bytes. */
export const LINK_ADD_INPUT_BYTES = 16 * 1024;

/** What `links.add.v1` passes on beside its receipt: Core's findings on the link it added, which
 * never block it. `LINK_TARGET_ABSENT`: no document is at the target yet (a link may point ahead).
 * `LINK_TYPE_VIOLATION`, `LINK_TYPE_CASE_VARIANT`: the text names a link type the source's Kind
 * declares, and the target's Kind or the spelling differs. `LINK_ALIAS_UNDECLARED`: the bundle does
 * not declare the alias. `LINK_LINT_UNAVAILABLE`: these checks could not run; the link is saved. */
export const LINK_ADD_WARNING_CODES = [
  "LINK_TARGET_ABSENT",
  "LINK_TYPE_VIOLATION",
  "LINK_TYPE_CASE_VARIANT",
  "LINK_ALIAS_UNDECLARED",
  "LINK_LINT_UNAVAILABLE",
] as const;

const LINK_ADD_REFUSALS = [
  "invalid_input",
  "document_not_found",
  "version_conflict",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "write_outcome_unknown",
  "internal_error",
  "document_id_collision",
] as const;

export const linksAddContract = defineContract({
  id: "links.add.v1",
  input: z
    .object({
      /** The document the link is added to. */
      documentId: documentIdSchema,
      /** The linked document: its id in this bundle, or with `alias` its id in that bundle; or an
       * `okf://alias/id.md` link. */
      to: boundedString(1024),
      /** The link's text, which is its type where the source's Kind declares links. Absent or
       * blank: the target id. */
      text: boundedString(1024, true).optional(),
      /** The alias this bundle declares for the target's bundle (`docs/dependencies`). */
      alias: boundedString(256).optional(),
      /** The version the caller read. Absent: the link is added to the document as it is then. */
      expectedVersion: versionSchema.optional(),
    })
    .strict(),
  data: z
    .object({
      documentId: z.string(),
      version: versionSchema,
      changed: z.boolean(),
      /** The linked document's id, in this bundle or in `alias`'s. */
      to: z.string(),
      alias: z.string().optional(),
      href: z.string(),
      text: z.string(),
      warnings: z
        .array(
          z
            .object({
              code: z.enum(LINK_ADD_WARNING_CODES),
              severity: z.literal("warning"),
              field: z.enum(["to", "text", "alias"]),
            })
            .strict(),
        )
        .max(LINK_ADD_WARNING_CODES.length)
        .optional(),
    })
    .strict(),
  refusals: LINK_ADD_REFUSALS,
  messages: documentWriteMessages(
    LINK_ADD_REFUSALS,
    "The link input is invalid; nothing was saved. Send documentId and to (a document id, or with alias an id in that bundle); text is optional and has no [, ], \\ or line break.",
  ),
  error: writeErrorShape,
  writes: true,
  writeStates: ["not_applied", "unknown"],
  maximumInputBytes: LINK_ADD_INPUT_BYTES,
  maximumOutputBytes: DOCUMENT_WRITE_OUTPUT_BYTES,
});
