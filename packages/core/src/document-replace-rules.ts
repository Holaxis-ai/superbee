/**
 * Rules for replacing a whole document (every frontmatter field and the body at once), judged
 * against the stored version on each write attempt. Pure and browser-safe. Each refusal is a
 * {@link DocumentReplaceRefusedError} with a stable `reason` and the facts a caller needs to word
 * its own error.
 */

import { InvalidInputError } from "./errors.js";
import type { ConceptId, OkfDocument } from "./types.js";

export type DocumentReplaceRefusal =
  /**
   * The stored document is a Kind Convention. A whole replace carries no schema fields, so it
   * would drop the Convention's schema and un-declare its Kind. `governs` is the stored value when
   * it is a non-blank string.
   */
  | { reason: "convention_overwrite"; id: ConceptId; governs: string | undefined }
  /** The stored body is non-empty and the replace supplies no body and does not ask to blank it. */
  | { reason: "body_would_blank"; id: ConceptId; existingBodyChars: number };

/** A whole-document replace the engine refuses. `refusal` carries the reason and its facts. */
export class DocumentReplaceRefusedError extends InvalidInputError {
  readonly reason: DocumentReplaceRefusal["reason"];
  readonly refusal: DocumentReplaceRefusal;
  constructor(refusal: DocumentReplaceRefusal) {
    super(refusal.reason === "convention_overwrite"
      ? `Refusing to replace Kind Convention '${refusal.id}' whole: it would drop the Convention's schema and un-declare the '${refusal.governs ?? "(unknown)"}' Kind.`
      : `'${refusal.id}' already has a non-empty body and no body was given; refusing to blank it.`);
    this.name = "DocumentReplaceRefusedError";
    this.reason = refusal.reason;
    this.refusal = refusal;
  }
}

export interface WholeDocumentReplaceIntent {
  /** Whether the replace supplies a body (an empty supplied body still counts as supplied). */
  bodySupplied: boolean;
  /** The caller asks to blank a non-empty stored body. */
  allowBlankBody?: boolean;
}

/**
 * Refuse a whole replace of `id` over `existing` (the stored version; `undefined` for a create,
 * which is always allowed): a Kind Convention under `conventions/`, and a non-empty body blanked
 * without a body or an explicit request to blank it.
 */
export function assertWholeDocumentReplace(
  id: ConceptId,
  existing: OkfDocument | undefined,
  intent: WholeDocumentReplaceIntent,
): void {
  if (!existing) return;
  if (id.startsWith("conventions/") && existing.frontmatter.type === "Convention") {
    const governs = existing.frontmatter.governs;
    throw new DocumentReplaceRefusedError({
      reason: "convention_overwrite",
      id,
      governs: typeof governs === "string" && governs.trim() ? governs : undefined,
    });
  }
  if (!intent.bodySupplied && !intent.allowBlankBody && existing.body.trim() !== "") {
    throw new DocumentReplaceRefusedError({ reason: "body_would_blank", id, existingBodyChars: existing.body.length });
  }
}
