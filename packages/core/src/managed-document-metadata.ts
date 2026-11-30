/** Exact managed fields shared by authoring ownership and domain inference.
 * Prefix and transport exclusions belong to their own consumers, not this authority. */
export const MANAGED_DOCUMENT_METADATA_FIELDS: readonly string[] = Object.freeze([
  "generated", "verified", "superbee_updated_by", "actor", "timestamp",
]);

const MANAGED = new Set(MANAGED_DOCUMENT_METADATA_FIELDS);

export function isManagedDocumentMetadataField(field: string): boolean {
  return MANAGED.has(field);
}
