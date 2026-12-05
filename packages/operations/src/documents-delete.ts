/**
 * `documents.delete.v1`: remove one stored document at the exact version the caller read.
 *
 * The operation refuses a bundle whose edition Core cannot author (`validation_failed`, the gate
 * Core's own `deleteDoc` runs), then reads the document: at another version it answers
 * `version_conflict` with the current one (a file that does not parse is left to the port's
 * compare-and-swap). Then the door's `deleteDocument` port removes it with its own compare-and-swap on
 * that version and names the removal. A document the port finds absent answers ok with
 * `changed: false` and no versions, whatever version was sent, since the document is not there (a
 * store that keeps what it removed may answer a repeat at the same version itself, with its
 * versions). A stale version on a document that is there is still `version_conflict`, and a read
 * that fails is never success. Links are never checked or changed.
 *
 * Every refusal says what was saved: before the port is called, nothing; the port's own refusals
 * (its compare-and-swap, an id it holds under another spelling) say nothing
 * too; anything else from the port is an unknown outcome.
 */
import { assertOkfMutationVersion } from "@superbee/core/okf-authoring";
import { MalformedDocumentError, VersionConflict, type StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import { versionSchema } from "./document-schemas.js";
import { bundleEdition, notApplied, refuseReservedId, stillActive, writeRefusal } from "./document-writes.js";
import { documentsDeleteContract } from "./documents-delete-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";

/** What a removal committed: the version that names it, the version that left, and whether it
 * removed anything now (false only for a removal the store had already made at this version). */
export interface DocumentRemoval {
  readonly version: string;
  readonly deletedVersion: string;
  readonly changed: boolean;
}

/**
 * Removes `id` only while it is at `expectedVersion`: otherwise Core's `VersionConflict`. A
 * document already absent throws an error whose `code` is `ENOENT`, unless the store answers for
 * that removal itself. A refusal before anything is removed may be an `OperationRefusal` with
 * `writeState: "not_applied"`.
 */
export type DocumentDeleter = (
  id: string,
  /** `expectedEdition`: the edition the door checked the delete under; a store that can, refuses the
   * removal in its own critical section when the root no longer declares it (Core's `BundleEditionChanged`). */
  options: { readonly expectedVersion: string; readonly expectedEdition?: string },
) => Promise<DocumentRemoval>;

export interface DeletePorts {
  /** The bundle, already scoped to the caller. */
  readonly store: StorageBackend;
  /** The removal itself. */
  readonly deleteDocument: DocumentDeleter;
}

type DeleteData = z.output<typeof documentsDeleteContract.data>;

const isMissing = (error: unknown) =>
  Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT");

export const documentsDelete = defineOperation<
  typeof documentsDeleteContract.id,
  typeof documentsDeleteContract.input,
  typeof documentsDeleteContract.data,
  (typeof documentsDeleteContract.refusals)[number],
  DeletePorts
>(documentsDeleteContract, async ({ store, deleteDocument }, input, context) => {
  const { documentId: id, expectedVersion } = input;
  refuseReservedId(id);
  stillActive(context);
  let edition: string;
  try {
    // The edition gate Core's own `deleteDoc` runs: a bundle Core cannot author is not changed.
    edition = await bundleEdition(store);
    assertOkfMutationVersion(edition, "delete", expectedVersion);
  } catch (error) {
    throw writeRefusal(documentsDeleteContract, error, { started: false, conflict: "version_conflict" });
  }
  try {
    const { version } = await store.read(id);
    if (version !== expectedVersion) {
      const current = versionSchema.safeParse(version);
      throw notApplied(
        "version_conflict",
        current.success ? { currentVersion: current.data } : {},
        new VersionConflict(id, expectedVersion, version),
      );
    }
  } catch (error) {
    // Absent: the port answers, as it may for a removal it already made. A stored file whose
    // frontmatter does not parse has no version this read can give; the port's own
    // compare-and-swap decides whether it is at `expectedVersion`, so a broken file can be removed.
    if (!isMissing(error) && !(error instanceof MalformedDocumentError))
      throw writeRefusal(documentsDeleteContract, error, { started: false, conflict: "version_conflict" });
  }
  stillActive(context);
  let removal: DocumentRemoval;
  try {
    removal = await deleteDocument(id, { expectedVersion, expectedEdition: edition });
  } catch (error) {
    // The store answers absence only when it removed nothing: what the caller asked for holds, and
    // no removal is known, so there are no versions to name.
    if (isMissing(error)) return { documentId: id, changed: false, deleted: true } satisfies DeleteData;
    throw writeRefusal(documentsDeleteContract, error, { started: true, conflict: "version_conflict" });
  }
  if (
    !removal ||
    !versionSchema.safeParse(removal.version).success ||
    removal.deletedVersion !== expectedVersion ||
    typeof removal.changed !== "boolean"
  )
    throw new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown" });
  const data: DeleteData = {
    documentId: id,
    version: removal.version,
    deletedVersion: removal.deletedVersion,
    changed: removal.changed,
    deleted: true,
  };
  return data;
});
