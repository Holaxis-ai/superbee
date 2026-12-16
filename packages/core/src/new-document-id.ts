/** New document IDs must also survive archive extraction. Keep archive dependencies
 * out of the pure path grammar used for reads, including browser search. */
import type { ConceptId } from "./types.js";
import { NonCanonicalDocumentIdError } from "./errors.js";
import { assertSafeConceptId, canonicalizeIdText, isReservedFile, nonCanonicalSpelling, pathFromConceptId, type NonCanonicalDocumentId } from "./paths.js";
import { unportableEntryPath } from "./portable-export-contract.js";

/** Apply extraction rules only to new documents. Existing references retain their spelling rules. */
export function nonCanonicalDocumentId(id: string): NonCanonicalDocumentId | null {
  const spelling = nonCanonicalSpelling(id);
  if (spelling) return spelling;
  return unportableEntryPath(`${id}.md`) ? "unportable_path" : null;
}

/**
 * Refuse a NEW document id outside its canonical spelling (see {@link nonCanonicalDocumentId}).
 * Callers apply this only where a document is about to be created; existing ids stay readable,
 * writable and deletable. `exists` reports whether the suggested spelling is already a document,
 * so the refusal never steers a create onto it.
 */
export function assertCanonicalNewDocumentId(id: ConceptId, exists: (candidate: ConceptId) => boolean = () => false): void {
  const why = nonCanonicalDocumentId(id);
  if (why === null) return;
  const suggested = suggestCanonicalDocumentId(id);
  throw new NonCanonicalDocumentIdError(id, why, suggested === undefined ? undefined : { id: suggested, exists: exists(suggested) });
}

/** A canonical, safe spelling of `id`, or undefined when cleaning it leaves no usable id. */
export function suggestCanonicalDocumentId(id: string): string | undefined {
  const candidate = canonicalizeIdText(id);
  if (candidate === id || nonCanonicalDocumentId(candidate) !== null) return undefined;
  try {
    assertSafeConceptId(candidate);
  } catch {
    return undefined;
  }
  return isReservedFile(pathFromConceptId(candidate)) ? undefined : candidate;
}
