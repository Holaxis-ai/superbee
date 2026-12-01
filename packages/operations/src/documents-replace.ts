/**
 * `documents.replace.v1`: replace one stored document's whole authored frontmatter and body with
 * Core's replace-document mutation, at the version the caller read.
 *
 * The managed frontmatter the stored document carries is kept as stored; a field the caller left
 * out is removed. Core validates the result strictly against its Kind and saves with a
 * compare-and-swap on `expectedVersion`. A replace never creates (a missing document is
 * `document_not_found`) and never changes the type. A body that is a truncated preview of the
 * stored one is always refused; one that drops or relabels a link only when the door does not allow
 * link removal (`allowLinkRemoval`).
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { mutateDocument, DocumentNotFoundError } from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import type { OkfDocument } from "@superbee/core/storage";
import type { z } from "zod";
import { MANAGED_FIELDS } from "./document-write-schemas.js";
import {
  assertBodyPreserved,
  bundleEdition,
  checkCandidate,
  checkFrontmatter,
  fittedReceipt,
  notApplied,
  refuseReservedId,
  stillActive,
  watchedStore,
  writeRefusal,
  writeReport,
  writeClock,
  writeKinds,
  type CandidateCheckPorts,
  type DocumentWritePorts,
} from "./document-writes.js";
import { documentsReplaceContract } from "./documents-replace-contract.js";
import { defineOperation } from "./operation.js";

export interface ReplacePorts extends DocumentWritePorts, CandidateCheckPorts {
  /** Whether this caller's replace may drop or relabel a link: the door's to decide, for example
   * when the caller holds the whole document it read or a person approved a diff showing the
   * removal. Absent: links are kept. */
  readonly allowLinkRemoval?: boolean;
}

type ReplaceData = z.output<typeof documentsReplaceContract.data>;

/** The authored document with every managed field the stored one carries, as stored. */
function replacement(existing: OkfDocument, frontmatter: Record<string, unknown>, body: string) {
  const next = { ...frontmatter } as OkfDocument["frontmatter"];
  for (const field of MANAGED_FIELDS) if (Object.hasOwn(existing.frontmatter, field)) next[field] = existing.frontmatter[field];
  return { frontmatter: next, body };
}

export const documentsReplace = defineOperation<
  typeof documentsReplaceContract.id,
  typeof documentsReplaceContract.input,
  typeof documentsReplaceContract.data,
  (typeof documentsReplaceContract.refusals)[number],
  ReplacePorts
>(documentsReplaceContract, async (ports, input, context) => {
  const { store, actor, producer, allowLinkRemoval = false } = ports;
  const { documentId: id, expectedVersion, frontmatter, body } = input;
  checkFrontmatter(frontmatter);
  refuseReservedId(id);

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  let edition: string | undefined;
  try {
    stillActive(context);
    edition = await bundleEdition(backend);
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const okf03 = edition === "0.3";
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "replace-document",
      onAbsent: "fail",
      expectedVersion,
      strict: true,
      bodyReplace: { replaceLinks: allowLinkRemoval },
      preserveLinkText: okf03,
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now: writeClock(ports, context),
      buildCandidate: (existing) => {
        stillActive(context);
        // Core answers a missing document before it builds; a replace never creates.
        if (!existing) throw new DocumentNotFoundError(id);
        return replacement(existing, frontmatter, body);
      },
      // Core calls this on the one candidate it could save (with `expectedVersion` there is one
      // attempt; a concurrent write answers `version_conflict`), after its own body guard and
      // before the Kind check. The door's check answers before this write's own.
      assertCandidate: async (existing, candidate) => {
        stillActive(context);
        if (!existing) return;
        await checkCandidate(ports, existing, { id, ...candidate }, context);
        if (candidate.frontmatter.type !== existing.frontmatter.type) throw notApplied("invalid_input");
        // OKF 0.3 keeps each link's text in Core's own guard (`preserveLinkText`).
        if (!okf03) assertBodyPreserved(existing, candidate.body, allowLinkRemoval);
      },
    });
    const data: ReplaceData = { documentId: id, version: result.version, changed: result.changed, ...writeReport(result) };
    return fittedReceipt(documentsReplaceContract, data);
  } catch (error) {
    throw writeRefusal(documentsReplaceContract, error, { started: started(), registry, conflict: "version_conflict", edition });
  }
});
