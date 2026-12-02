/**
 * `documents.verify.v1`: append one OKF verification event to a stored document with Core's
 * `verify` mutation, at the version the caller read.
 *
 * The verifier is the door's `actor`, the identity it admitted; the instant is the door's: its
 * `verifiedAt` when its own caller stated one (the local CLI's `--at`), else the write's clock.
 * Neither is input. Core appends `{ by, at }` (an event already recorded, same verifier and same
 * instant, answers `changed: false`), keeps the body and every other field, and refuses a stored
 * `verified` that is not a list of events rather than replace it. The result is validated strictly
 * against its Kind and saved with a compare-and-swap: on `expectedVersion` when the caller sends
 * one, else on the version each attempt read, up to Core's attempt bound (`version_conflict`).
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { OkfActorError, isOkfActor } from "@superbee/core/okf-actor";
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

/** A verification's ports: the document-write ports (its `actor` is the verifier), the door's
 * candidate check, and the instant its own caller stated. */
export interface VerifyPorts extends DocumentWritePorts, CandidateCheckPorts {
  /** The instant the verification records, as the door's own caller stated it (the local CLI's
   * `--at`), kept as stated where the bundle's edition reads it. Never input: a door whose caller
   * is not the bundle's owner leaves it out. Absent: the write's clock (`clock`, else the request's
   * `now`). */
  readonly verifiedAt?: string;
}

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
    if (edition !== "0.2" && edition !== "0.3") throw unsupported();
    if (!isOkfActor(actor, edition)) throw verifierRefused();
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const now = writeClock(ports, context);
    const at = ports.verifiedAt ?? now();
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "patch",
      onAbsent: "fail",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      strict: true,
      actor,
      ...(producer === undefined ? {} : { producer }),
      now,
      input: (_existing, { okfVersion }) => {
        stillActive(context);
        // The edition read above may have changed by this attempt's read.
        if (okfVersion !== "0.2" && okfVersion !== "0.3") throw unsupported();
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
      edition,
      inputError: (refused) => (refused instanceof OkfActorError ? verifierRefused(refused) : undefined),
    });
  }
});
