import { normalizeV01DocumentForWrite, normalizeV02DocumentForWrite } from "./document-write-policy.js";
import { InvalidInputError } from "./errors.js";
import { isUsableTimestamp } from "./frontmatter-contract.js";
import { inventoryGuardFor, InventoryGuardConflict, type InventoryGuardRequest } from "./inventory-guard.js";
import type { OkfAuthoringVersion } from "./okf-authoring.js";
import { assertSafeConceptId, isReservedFile, pathFromConceptId } from "./paths.js";
import type { OkfDocument, StorageBackend, Version, WriteOptions } from "./types.js";

/** A normalized document and the head version from the deciding storage write. */
export interface WriteResult {
  doc: OkfDocument;
  version: Version;
}

export function assertWritableConceptDocument(doc: OkfDocument): string {
  assertSafeConceptId(doc.id);
  const rel = pathFromConceptId(doc.id);
  if (isReservedFile(rel)) {
    throw new InvalidInputError(
      `'${doc.id}' maps to a reserved file (${rel}); use the index/log accessors, not writeDoc.`,
    );
  }
  const type = doc.frontmatter?.type;
  if (typeof type !== "string" || type.trim() === "") {
    throw new InvalidInputError(
      `OKF conformance: frontmatter.type is required and must be non-empty (concept '${doc.id}').`,
    );
  }
  return type;
}

export type DocumentInventoryPremise = Pick<InventoryGuardRequest, "target" | "domain" | "inventory">;

export async function persistDocForEdition(
  backend: StorageBackend,
  doc: OkfDocument,
  type: string,
  okfVersion: OkfAuthoringVersion,
  options?: WriteOptions,
  inventoryPremise?: DocumentInventoryPremise,
): Promise<WriteResult> {
  let saved: OkfDocument;
  if (okfVersion === "0.1") {
    const existingTimestamp = doc.frontmatter.timestamp;
    const timestamp = isUsableTimestamp(existingTimestamp)
      ? { preserveExisting: true as const, existingTimestamp }
      : { preserveExisting: false as const, fallbackTimestamp: new Date().toISOString() };
    saved = normalizeV01DocumentForWrite(doc, type, timestamp);
  } else {
    saved = normalizeV02DocumentForWrite(doc, type);
  }
  let version: Version;
  if (inventoryPremise) {
    if (inventoryPremise.target.edition !== okfVersion) throw new InventoryGuardConflict("edition");
    if (typeof options?.expectedVersion !== "string") throw new InvalidInputError("Inventory-guarded persistence requires a target version.");
    const result = await inventoryGuardFor(backend).compareInventoryAndWrite({ ...inventoryPremise, id: doc.id, expectedVersion: options.expectedVersion, doc: saved,
      options: { ...(options.actor === undefined ? {} : { actor: options.actor }), ...(options.agent === undefined ? {} : { agent: options.agent }) } });
    version = result.version;
  } else {
    // The storage write itself refuses if the root no longer declares the edition these rules came from.
    version = await backend.write(doc.id, saved, { ...options, expectedEdition: okfVersion });
  }
  return { doc: saved, version };
}
