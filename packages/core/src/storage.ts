/** Runtime-neutral storage contract for Worker, browser, and custom backend consumers. */

export type {
  BlobKey,
  ConceptId,
  DeleteOptions,
  Frontmatter,
  HeadQueryOptions,
  HeadResult,
  OkfDocument,
  QueryFilter,
  ReadBlobResult,
  ReadResult,
  ReservedFilename,
  ReservedReadResult,
  StorageBackend,
  StorageCapabilities,
  Version,
  VersionInfo,
  WriteOptions,
} from "./types.js";

export { FilesystemIdentityAliasError, InvalidInputError, NonCanonicalDocumentIdError } from "./errors.js";
export { compareCodeUnits } from "./code-unit-order.js";
export { MalformedDocumentError } from "./frontmatter-contract.js";
export {
  RESERVED_FILENAMES,
  assertSafeBlobKey,
  assertSafeConceptId,
  assertSafeReservedDir,
  assertSafeReservedFilename,
  compareStorageKeys,
  conceptIdFromPath,
  isReservedFile,
  nonCanonicalSpelling,
  pathFromConceptId,
  toPosix,
} from "./paths.js";
export { nonCanonicalDocumentId, suggestCanonicalDocumentId } from "./new-document-id.js";
export type { NonCanonicalDocumentId } from "./paths.js";
export { VersionConflict, isContentVersion, stripETagWrapper } from "./version-transport.js";
// The journaled-backend seam: what an adapter adds to `StorageBackend` to host a browser-local
// working copy's intent journal. Runtime-neutral, like the seam it extends.
export { IntentHoldConflict, IntentStateConflict } from "./journaled-backend.js";
export type {
  IntentPatch,
  IntentRecord,
  JournaledBackend,
  JournaledDeleteOptions,
  JournaledDeleteResult,
  JournaledHead,
  JournaledHeadsOptions,
  JournaledReadResult,
  JournaledWriteOptions,
  MetaRecord,
  NewIntentRecord,
} from "./journaled-backend.js";
// The wire request identity (`WriteOptions.requestId`) and the outcome shape an authority records
// for it: runtime-neutral, so Worker and browser consumers reach them through this seam.
export { isRequestIdentity } from "./uncertain-write.js";
export type { Outcome } from "./uncertain-write.js";
// The heads digest a wire authority and a working copy both mint over every document id and
// version, so a client can learn in one round trip whether anything changed.
export { headsDigest, isHeadsDigest, sortHeads } from "./heads-digest.js";
export type { DocumentHead } from "./heads-digest.js";

// Optional file-only frozen ordinary-file journal; no broader backend requirement.
export * from "./blob-journal.js";

export { captureBlobHead, encodeBlobKey, isBlobContentType, isSafeBlobKey } from "./blob-contract.js";
// The one admission check every backend applies before storing a reserved file, for adapters
// outside this repository.
export { assertStorableReservedWrite } from "./reserved-write.js";
export type { BlobHead } from "./blob-contract.js";

export { INVENTORY_GUARD_DOMAIN, InventoryGuardConflict, InventoryGuardUnsupported, inventoryGuardFor } from "./inventory-guard.js";
export { BundleEditionChanged } from "./edition-boundary.js";
export type { InventoryEntry, InventoryGuard, InventoryGuardTarget, InventoryGuardRequest, InventoryGuardResult } from "./inventory-guard.js";
