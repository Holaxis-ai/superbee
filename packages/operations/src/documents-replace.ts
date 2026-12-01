/**
 * `documents.replace.v1`: replace one stored document's whole authored frontmatter and body with
 * Core's replace-document mutation, at the version the caller read.
 *
 * The managed frontmatter the stored document carries is kept as stored (OKF 0.1's `timestamp` is
 * refreshed); a field the caller left out is removed. Core validates the result strictly against
 * its Kind and saves with a compare-and-swap on `expectedVersion`. A replace never creates (a
 * missing document is `document_not_found`), and keeps the type unless the door allows a change
 * (checked against the new Kind). A body that is a truncated preview of the stored one, or that
 * drops or relabels a link, is refused unless the door allows it (`ChangePorts`).
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import {
  DocumentNotFoundError,
  mutateDocument,
  prepareDocumentMutationCandidate,
  type PrepareDocumentMutationOptions,
} from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import type { OkfDocument } from "@superbee/core/storage";
import type { z } from "zod";
import { MANAGED_FIELDS } from "./document-write-schemas.js";
import {
  assertBodyPreserved,
  bodyPosture,
  bundleEdition,
  checkCandidate,
  checkAuthoredTimestamp,
  checkFrontmatter,
  fittedReceipt,
  notApplied,
  refreshLegacyClock,
  refuseReservedId,
  reportSaved,
  stillActive,
  watchedStore,
  writeRefusal,
  writeReport,
  writeClock,
  writeKinds,
  type CandidateCheckPorts,
  type ChangePorts,
  type DocumentWritePorts,
} from "./document-writes.js";
import { documentsReplaceContract } from "./documents-replace-contract.js";
import { defineOperation } from "./operation.js";
import { assertBundleRules, assertWholeReplaceRules, type WriteRulePorts } from "./write-rules.js";

/** Who decides the managed frontmatter a replace saves (`ReplacePorts.managed`): the stored
 * values, kept (`keep`); or Core, as its whole overwrite decides them (`core`). */
export type ManagedFields = "keep" | "core";

/** A replace's ports: the document-write ports, the door's candidate check and what it lets a
 * caller change. */
export interface ReplacePorts extends DocumentWritePorts, CandidateCheckPorts, ChangePorts, WriteRulePorts {
  /**
   * The managed frontmatter the replacement carries. `keep` (absent): every managed field the
   * stored document carries, as stored (OKF 0.1's `timestamp` refreshed). `core`, for a door whose
   * caller replaces a document whole with only what it authors: Core decides them as its whole
   * overwrite does, at the version read. The replacement carries only the caller's fields, Core
   * stamps and attributes it, so a stored managed field Core does not restamp (`verified` on OKF
   * 0.1, `actor` on 0.2) is gone, and a replacement that differs only in what Core would stamp or
   * attribute changes nothing. With `authoredTimestamp`, the legacy timestamp is compared whether
   * or not this replacement sends one, as Core's overwrite compares it for a caller that authors
   * it. OKF 0.3 keeps them whatever the door says.
   */
  readonly managed?: ManagedFields;
}

type ReplaceData = z.output<typeof documentsReplaceContract.data>;

/**
 * `authored` as Core's whole overwrite of `existing` decides it: when Core's overwrite would find
 * nothing to change (it compares after stamping and attributing, so a resend that differs only in
 * what Core stamps or attributes is unchanged), the stored document, which the replace then saves
 * as no change; otherwise `authored`, which the replace stamps and attributes as the overwrite
 * would. Anything Core refuses here is the replace's own to refuse, in its order.
 */
function overwriteDecides(
  existing: OkfDocument,
  authored: { frontmatter: OkfDocument["frontmatter"]; body: string },
  options: Omit<PrepareDocumentMutationOptions, "mode" | "strict">,
) {
  try {
    const decided = prepareDocumentMutationCandidate(existing, authored, { ...options, mode: "overwrite", strict: false });
    if (!decided.changed) return { frontmatter: structuredClone(existing.frontmatter), body: existing.body };
  } catch {
    // Refused below, where the replace checks the candidate.
  }
  return authored;
}

/** The authored document with every managed field the stored one carries, as stored, except a
 * `timestamp` the caller authored. */
function replacement(existing: OkfDocument, frontmatter: Record<string, unknown>, body: string, authored: boolean) {
  const next = { ...frontmatter } as OkfDocument["frontmatter"];
  for (const field of MANAGED_FIELDS)
    if (Object.hasOwn(existing.frontmatter, field) && !(authored && field === "timestamp")) next[field] = existing.frontmatter[field];
  return { frontmatter: next, body };
}

export const documentsReplace = defineOperation<
  typeof documentsReplaceContract.id,
  typeof documentsReplaceContract.input,
  typeof documentsReplaceContract.data,
  (typeof documentsReplaceContract.refusals)[number],
  ReplacePorts
>(documentsReplaceContract, async (ports, input, context) => {
  const { store, actor, producer } = ports;
  const { documentId: id, expectedVersion, frontmatter, body } = input;
  checkFrontmatter(frontmatter, ports);
  const authored = Object.hasOwn(frontmatter, "timestamp");
  refuseReservedId(id);

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  let edition: string | undefined;
  let prior: OkfDocument | undefined;
  try {
    stillActive(context);
    edition = await bundleEdition(backend);
    checkAuthoredTimestamp(frontmatter, edition, "frontmatter");
    const kinds = await writeKinds(ports, backend);
    registry = kinds;
    stillActive(context);
    const okf03 = edition === "0.3";
    const now = writeClock(ports, context);
    const managedByCore = ports.managed === "core" && !okf03;
    // Core's overwrite compares the legacy timestamp whenever its caller authors one, sent or not.
    const compareTimestamp = authored || (managedByCore && ports.authoredTimestamp === true);
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "replace-document",
      onAbsent: "fail",
      expectedVersion,
      strict: true,
      ...bodyPosture(ports, edition),
      ...(compareTimestamp ? { compareTimestamp: true } : {}),
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now,
      buildCandidate: (existing, { okfVersion }) => {
        stillActive(context);
        // Core answers a missing document before it builds; a replace never creates.
        if (!existing) throw new DocumentNotFoundError(id);
        assertWholeReplaceRules(ports, id, existing, body);
        if (managedByCore) {
          const authoredOnly = { frontmatter: structuredClone(frontmatter) as OkfDocument["frontmatter"], body };
          return overwriteDecides(existing, authoredOnly, {
            id, registry: kinds, okfVersion, now, actor, producer, compareTimestamp,
          });
        }
        const candidate = replacement(existing, frontmatter, body, authored);
        return { ...candidate, frontmatter: refreshLegacyClock(candidate.frontmatter, okfVersion, now, authored || ports.keepLegacyTimestamp === true) };
      },
      // Core calls this on the one candidate it could save (with `expectedVersion` there is one
      // attempt; a concurrent write answers `version_conflict`), after its own body guard and
      // before the Kind check. The door's check answers before this write's own.
      assertCandidate: async (existing, candidate) => {
        stillActive(context);
        if (!existing) return;
        prior = existing;
        await checkCandidate(ports, existing, { id, ...candidate }, context);
        await assertBundleRules(ports, backend, existing, { id, ...candidate }, "frontmatter");
        if (!ports.allowTypeChange && candidate.frontmatter.type !== existing.frontmatter.type) throw notApplied("invalid_input");
        // OKF 0.3 keeps each link's text in Core's own guard (`preserveLinkText`).
        if (!okf03) assertBodyPreserved(existing, candidate.body, ports);
      },
    });
    await reportSaved(ports, { ...result, ...(prior ? { prior } : {}), edition });
    const data: ReplaceData = { documentId: id, version: result.version, changed: result.changed, ...writeReport(result) };
    return fittedReceipt(documentsReplaceContract, data);
  } catch (error) {
    throw writeRefusal(documentsReplaceContract, error, { started: started(), registry, conflict: "version_conflict", edition });
  }
});
