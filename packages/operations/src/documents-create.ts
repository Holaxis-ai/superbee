/**
 * `documents.create.v1`: one new document, written with Core's create-only mutation over the store.
 *
 * Core validates the candidate strictly against its Kind, adds the managed frontmatter (timestamp,
 * attribution, the edition's clocks) and saves with an expect-absent compare-and-swap, so an
 * existing id answers `document_exists` and never overwrites. Before that, this operation refuses
 * an id that is not in its canonical spelling, and one that would share a file or folder with a
 * stored document or blob on a case-insensitive or normalizing filesystem.
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { mutateDocument } from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
import { FoldedPaths, foldPath } from "@superbee/core/path-fold";
import { isReservedFile, nonCanonicalDocumentId, pathFromConceptId, type OkfDocument, type StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import { documentsCreateContract } from "./documents-create-contract.js";
import {
  checkFrontmatter,
  fittedReceipt,
  invalidInput,
  notApplied,
  stillActive,
  watchedStore,
  writeRefusal,
  writeReport,
} from "./document-writes.js";
import { defineOperation } from "./operation.js";

export interface CreatePorts {
  /** The bundle, already scoped to the caller. */
  readonly store: StorageBackend;
  /** Who the write is attributed to, as the door admitted the caller. Absent: no attribution. */
  readonly actor?: string;
  /** The OKF 0.2 content producer (`generated.by`), when it is not the actor. */
  readonly producer?: string;
}

type CreateData = z.output<typeof documentsCreateContract.data>;

/** The stored paths `id` would share one file or one folder with, other than its own: each stored
 * document at `<id>.md` and each blob at its key, folded as the portable export folds them. */
async function collisions(store: StorageBackend, id: string): Promise<boolean> {
  const ids = await store.list();
  if (ids.includes(id)) return false; // The create's own compare-and-swap answers an exact id.
  const paths = new FoldedPaths<string>();
  for (const stored of ids) paths.add(`${stored}.md`, `${stored}.md`);
  for (const key of await store.listBlobs()) paths.add(key, key);
  const path = pathFromConceptId(id);
  return paths.meets(path).some((other) => other !== path);
}

export const documentsCreate = defineOperation<
  typeof documentsCreateContract.id,
  typeof documentsCreateContract.input,
  typeof documentsCreateContract.data,
  (typeof documentsCreateContract.refusals)[number],
  CreatePorts
>(documentsCreateContract, async ({ store, actor, producer }, input, context) => {
  const { documentId: id, frontmatter, body } = input;
  if (frontmatter === undefined || body === undefined) throw invalidInput("(input)", "Send frontmatter and body.");
  checkFrontmatter(frontmatter);
  // Folded, so `Index` or `LOG` is refused too: on a case-insensitive disk it is the bundle's own file.
  if (isReservedFile(pathFromConceptId(foldPath(id))))
    throw invalidInput("documentId", "This id is kept for a bundle's own files (index, log). Choose another id.");
  if (nonCanonicalDocumentId(id) !== null) throw notApplied("document_id_not_canonical");

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  try {
    stillActive(context);
    if (await collisions(store, id)) throw notApplied("document_id_collision");
    stillActive(context);
    registry = await loadKinds({ root: "/", backend });
    stillActive(context);
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "create-only",
      strict: true,
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now: () => context.now.toISOString(),
      buildCandidate: () => ({ frontmatter: structuredClone(frontmatter) as OkfDocument["frontmatter"], body }),
      assertCandidate: () => stillActive(context),
    });
    const data: CreateData = { documentId: id, version: result.version, changed: result.changed, ...writeReport(result) };
    return fittedReceipt(documentsCreateContract, data);
  } catch (error) {
    throw writeRefusal(documentsCreateContract, error, { started: started(), registry, conflict: "document_exists" });
  }
});
