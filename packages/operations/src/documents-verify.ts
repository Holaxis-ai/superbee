/**
 * `documents.verify.v1`: append one OKF verification event to a stored document with Core's
 * `verify` mutation, at the version the caller read.
 *
 * The verifier is the door's `actor`, the identity it admitted; the instant is the door's clock.
 * Neither is input. Core appends `{ by, at }` (an event already recorded, same verifier and same
 * instant, answers `changed: false`), keeps the body and every other field, and refuses a stored
 * `verified` that is not a list of events rather than replace it. The result is validated strictly
 * against its Kind and saved with a compare-and-swap: on `expectedVersion` when the caller sends
 * one, else on the version each attempt read, up to Core's attempt bound (`version_conflict`).
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { OkfActorError, isOkfActor } from "@superbee/core/okf-actor";
import { supportsEdition } from "@superbee/core/okf-authoring";
import { mutateDocument } from "@superbee/core/document-mutation";
import type { KindRegistry } from "@superbee/core/kinds";
import type { OkfDocument } from "@superbee/core/storage";
import { latestVerifiedAt, trustTier, verificationEvents } from "@superbee/core/verification";
import type { z } from "zod";
import {
  bundleEdition,
  checkCandidate,
  fits,
  fittedReceipt,
  notApplied,
  refuseReservedId,
  reportSaved,
  stillActive,
  watchedStore,
  writeClock,
  writeKinds,
  writeRefusal,
  writeReport,
  type CandidateCheckPorts,
  type DocumentWritePorts,
} from "./document-writes.js";
import { documentsVerifyContract } from "./documents-verify-contract.js";
import { defineOperation } from "./operation.js";

/** A verification's ports: the document-write ports (its `actor` is the verifier, its `clock` the
 * instant recorded) and the door's candidate check. */
export interface VerifyPorts extends DocumentWritePorts, CandidateCheckPorts {}

type VerifyData = z.output<typeof documentsVerifyContract.data>;

const unsupported = () => notApplied("verification_unsupported");
const verifierRefused = (cause?: unknown) => notApplied("verifier_refused", {}, cause);

export const documentsVerify = defineOperation<
  typeof documentsVerifyContract.id,
  typeof documentsVerifyContract.input,
  typeof documentsVerifyContract.data,
  (typeof documentsVerifyContract.refusals)[number],
  VerifyPorts
>(documentsVerifyContract, async (ports, input, context) => {
  const { store, actor, producer } = ports;
  const { documentId: id, expectedVersion } = input;
  refuseReservedId(id);

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  let edition: string | undefined;
  let prior: OkfDocument | undefined;
  try {
    stillActive(context);
    edition = await bundleEdition(backend);
    if (!supportsEdition("verification", edition)) throw unsupported();
    if (!isOkfActor(actor, edition)) throw verifierRefused();
    // A verification is a person's act: a door writing for its person through an agent cannot
    // record that person as the verifier.
    if (producer !== undefined && producer !== actor) throw verifierRefused();
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const now = writeClock(ports, context);
    const at = now();
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "patch",
      onAbsent: "fail",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      strict: true,
      actor,
      now,
      input: (_existing, { okfVersion }) => {
        stillActive(context);
        // The edition read above may have changed by this attempt's read.
        if (!supportsEdition("verification", okfVersion)) throw unsupported();
        return { kind: "verify" as const, event: { by: actor, at } };
      },
      // Core calls this on each candidate it could save (one per attempt), before the Kind check.
      assertCandidate: async (existing, candidate) => {
        stillActive(context);
        if (!existing) return;
        prior = existing;
        await checkCandidate(ports, existing, { id, ...candidate }, context);
      },
    });
    await reportSaved(ports, { ...result, ...(prior ? { prior } : {}), edition });
    const events = verificationEvents(result.doc.frontmatter);
    const latestAt = latestVerifiedAt(events, edition);
    const { warnings } = writeReport(result);
    const data: VerifyData = {
      documentId: id,
      version: result.version,
      changed: result.changed,
      trust: trustTier(result.doc.frontmatter, edition),
      verified: { count: events.length, ...(fits(latestAt) ? { latestAt } : {}) },
      ...(warnings ? { warnings } : {}),
    };
    return fittedReceipt(documentsVerifyContract, data);
  } catch (error) {
    throw writeRefusal(documentsVerifyContract, error, {
      started: started(),
      registry,
      conflict: "version_conflict",
      inputError: (refused) => (refused instanceof OkfActorError ? verifierRefused(refused) : undefined),
    });
  }
});
