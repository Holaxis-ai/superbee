/**
 * `documents.create.v1`: one new document, written with Core's create-only mutation over the store.
 *
 * Core validates the candidate strictly against its Kind, adds the managed frontmatter (timestamp,
 * attribution, the edition's clocks) and saves with an expect-absent compare-and-swap, so an
 * existing id answers `document_exists` and never overwrites. Before that, this operation refuses
 * an id that is not in its canonical spelling, and one that would share a file or folder with a
 * stored document or blob on a case-insensitive or normalizing filesystem. Behind each such
 * refusal (its `cause`, which a door in the same process may say; never on the wire) is the error
 * Core gives for the id: the spelling to use, or the stored path it collides with.
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { mutateDocument } from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import { FoldedPaths } from "@superbee/core/path-fold";
import {
  NonCanonicalDocumentIdError,
  nonCanonicalDocumentId,
  pathFromConceptId,
  suggestCanonicalDocumentId,
  type OkfDocument,
  type StorageBackend,
} from "@superbee/core/storage";
import type { z } from "zod";
import { documentsCreateContract } from "./documents-create-contract.js";
import {
  aliasOf,
  bundleEdition,
  checkAuthoredTimestamp,
  checkFrontmatter,
  fittedReceipt,
  invalidInput,
  notApplied,
  refuseReservedId,
  reportSaved,
  reservedFileHeld,
  stillActive,
  watchedStore,
  writeRefusal,
  writeReport,
  writeClock,
  writeKinds,
  type DocumentWritePorts,
} from "./document-writes.js";
import { defineOperation } from "./operation.js";
import { assertBundleRules, type WriteRulePorts } from "./write-rules.js";

/** A create's ports: the document-write ports, and the rules the door asks for (`dependencies`). */
export interface CreatePorts extends DocumentWritePorts, WriteRulePorts {}

type CreateData = z.output<typeof documentsCreateContract.data>;

/** A stored path `id` would share one file or one folder with, other than its own (each stored
 * document at `<id>.md` and each blob at its key, folded as the portable export folds them), or
 * nothing. `ids` are the stored document ids. */
async function collision(store: StorageBackend, ids: readonly string[], id: string): Promise<string | undefined> {
  if (ids.includes(id)) return undefined; // The create's own compare-and-swap answers an exact id.
  const paths = new FoldedPaths<string>();
  for (const stored of ids) paths.add(`${stored}.md`, `${stored}.md`);
  for (const key of await store.listBlobs()) paths.add(key, key);
  const path = pathFromConceptId(id);
  return paths.meets(path).find((other) => other !== path);
}

/** Core's refusal of `id`, which is not in its canonical spelling, as Core's create words it: with
 * the canonical spelling to use instead, or that it names a stored document, or no spelling when
 * that one is itself another spelling of a stored path. Nothing when the store cannot be listed. */
async function nonCanonicalRefusal(store: StorageBackend, id: string): Promise<unknown> {
  const why = nonCanonicalDocumentId(id);
  if (why === null) return undefined;
  const suggested = suggestCanonicalDocumentId(id);
  if (suggested === undefined) return new NonCanonicalDocumentIdError(id, why, undefined);
  try {
    const ids = await store.list();
    const exists = ids.includes(suggested);
    if (!exists && (await collision(store, ids, suggested)) !== undefined) return new NonCanonicalDocumentIdError(id, why, undefined);
    return new NonCanonicalDocumentIdError(id, why, { id: suggested, exists });
  } catch {
    // The refusal stands without Core's words when the store cannot say.
    return undefined;
  }
}

export const documentsCreate = defineOperation<
  typeof documentsCreateContract.id,
  typeof documentsCreateContract.input,
  typeof documentsCreateContract.data,
  (typeof documentsCreateContract.refusals)[number],
  CreatePorts
>(documentsCreateContract, async (ports, input, context) => {
  const { store, actor, producer } = ports;
  const { documentId: id, frontmatter, body } = input;
  if (frontmatter === undefined || body === undefined) throw invalidInput("(input)", "Send frontmatter and body.");
  checkFrontmatter(frontmatter, ports);
  refuseReservedId(id, await reservedFileHeld(store, id));
  // Behind each refusal of the id (its `cause`, never on the wire) is Core's error for it, naming
  // the spelling to use, so a door in the same process can say it.
  if (nonCanonicalDocumentId(id) !== null) throw notApplied("document_id_not_canonical", {}, await nonCanonicalRefusal(store, id));

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  try {
    stillActive(context);
    const other = await collision(store, await store.list(), id);
    if (other !== undefined) throw notApplied("document_id_collision", {}, aliasOf(pathFromConceptId(id), other));
    stillActive(context);
    const edition = await bundleEdition(backend);
    checkAuthoredTimestamp(frontmatter, edition, "frontmatter");
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "create-only",
      strict: true,
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now: writeClock(ports, context),
      buildCandidate: () => ({ frontmatter: structuredClone(frontmatter) as OkfDocument["frontmatter"], body }),
      assertCandidate: async (_existing, candidate) => {
        stillActive(context);
        await assertBundleRules(ports, backend, undefined, { id, ...candidate }, "frontmatter");
      },
    });
    await reportSaved(ports, { ...result, edition });
    const data: CreateData = { documentId: id, version: result.version, changed: result.changed, ...writeReport(result) };
    return fittedReceipt(documentsCreateContract, data);
  } catch (error) {
    throw writeRefusal(documentsCreateContract, error, { started: started(), registry, conflict: "document_exists" });
  }
});
