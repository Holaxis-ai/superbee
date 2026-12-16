/** One run over deliberately linked documents. The host holds the binding lock throughout. */
import { planRecordOverlay } from "../record-overlay/plan.js";
import { buildSourceIndex } from "../record-overlay/source-index.js";
import type { OverlayReceipt } from "../record-overlay/types.js";
import { hasProtectedSourcePending, isSourceState, MachineStateConflict, type MachineState, type SourceState } from "./machine-state.js";
import { observeAdmittedSource } from "./observe.js";
import { createSourceOverlayAdapter, type SourceOverlayOptions, type SourceOverlaySnapshot } from "./overlay.js";
import { planSnapshotTargets, type PendingCreation } from "./snapshot-targets.js";
import { capacityFacts, SnapshotRefusal, prepareSnapshotAdmission, observeSnapshot, type ObserveSnapshotOptions, type SnapshotCapacityInput } from "./snapshot.js";
import type { ObserveSourceOptions, PageCommit, SourceRunReceipt, CommitResult } from "./types.js";

export interface LinkedCheckpoint {
  pendingCreation?: PendingCreation;
  observation: SourceState | null;
  accepted: SourceOverlaySnapshot;
}

/** Atomically replace both halves under the same exclusive lock. Reject stale writes. */
export type PublishCheckpoint = (next: LinkedCheckpoint) => Promise<void>;

interface LinkedRun extends Pick<SourceOverlayOptions, "content" | "actor" | "signals"> {
  checkpoint: LinkedCheckpoint;
}

export class LinkedSourceError extends Error {
  readonly code: "snapshot_overlay_policy_invalid" | "state_persist_failed";
  constructor(code: LinkedSourceError["code"], cause: unknown) {
    super(code, { cause });
    this.code = code;
  }
}

type Delivery = {
  state: MachineState;
  commit(page: PageCommit): Promise<CommitResult>;
};

/** Neither an observer nor a host can advance the cursor separately from accepted field values. */
async function executeLinkedOverlay<R extends SourceRunReceipt>(
  options: SourceOverlayOptions, checkpoint: LinkedCheckpoint, publish: PublishCheckpoint,
  observe: (delivery: Delivery, reconcile: () => Promise<void>) => Promise<R>,
  targets?: Awaited<ReturnType<typeof planSnapshotTargets>>,
) {
  const adapter = targets?.adapter ?? createSourceOverlayAdapter(options);
  const feed = options.policy.feed;
  let observation = checkpoint.observation;
  let revision = 0;
  const version = () => observation ? String(revision) : null;
  const updated = new Set<string>();
  let applied = 0, refused = 0;
  let commitError: unknown, publicationError: LinkedSourceError | undefined;
  const count = (receipt: OverlayReceipt) => {
    for (const r of receipt.results) if (r.op === "apply-owned-fields" && r.outcome === "applied" && r.target && !targets?.created.has(r.target)) updated.add(r.target);
    applied += receipt.results.filter(r => r.outcome === "applied").length;
    refused += receipt.refusals.length + receipt.results.filter(r => r.outcome === "refused").length;
  };
  async function persist(next: SourceState | null, pendingCreation?: PendingCreation) {
    try {
      await publish({ ...(pendingCreation ? { pendingCreation } : {}), observation: next, accepted: adapter.stagedSnapshot() ?? adapter.snapshot() });
    } catch (error) {
      publicationError = new LinkedSourceError("state_persist_failed", error);
      throw publicationError;
    }
    if (pendingCreation) return String(revision);
    adapter.consume();
    observation = next;
    return String(++revision);
  }
  const state: MachineState = {
    async read(key) {
      if (key !== feed) throw new MachineStateConflict(key);
      return observation ? { state: structuredClone(observation), version: String(revision) } : null;
    },
    async write(key, next, expected) {
      if (key !== feed || expected !== version()) throw new MachineStateConflict(key);
      return persist(next);
    },
  };
  async function reconcile() {
    if (!observation) return;
    if (!isSourceState(observation) || hasProtectedSourcePending(observation)) throw new Error("Invalid linked source state");
    count((await adapter.reconcile(observation, new Date().toISOString())).receipt);
    await persist(observation);
  }
  try {
    const receipt = await observe({ state, async commit(page) {
      try {
        if (targets?.marker && !page.replay) {
          await persist(observation, targets.marker);
          page = { ...page, establishments: targets.establishments };
        }
        const result = await adapter.commit(page);
        count(result.receipt);
        return result;
      } catch (error) {
        commitError = error;
        throw error;
      }
    } }, reconcile);
    // The driver reports a failed state write as an outcome. Never publish a summary over it.
    if (publicationError) throw publicationError;
    adapter.discard();
    const findings = receipt.findings.length ? await adapter.applyFindings(receipt.findings, receipt.observed_at) : null;
    const findingRefusals = findings ? findings.refusals.length + findings.results.filter(r => r.outcome === "refused").length : 0;
    return { receipt, created: targets?.created.size ?? 0, updated: updated.size, applied, refused, commitError, findingRefusals };
  } finally {
    adapter.discard();
  }
}

export type LinkedSnapshotOptions = LinkedRun & { createMissing?: boolean; resume?: boolean } & Omit<ObserveSnapshotOptions, "state" | "capacity" | "commit"> &
  Pick<SnapshotCapacityInput, "maxEnvelopeBytes" | "envelopeOverheadBytes">;

/** Preview is input admission only. A run revalidates under the host lock before any effect. */
async function prepare(options: LinkedSnapshotOptions) {
  const { bound, snapshot, previousBindingDigest, content, checkpoint, signals, actor, maxEnvelopeBytes, envelopeOverheadBytes } = options;
  const overlays = await buildSourceIndex(content.bundle, { type: bound.kind.governs });
  const capacity = { accepted: checkpoint.accepted, overlays, maxEnvelopeBytes, envelopeOverheadBytes };
  const { admission, snapshot: decoded } = prepareSnapshotAdmission({ bound, snapshot, previousBindingDigest, capacity, state: checkpoint.observation });
  const overlay = { content, policy: bound.policy, actor, overlays, accepted: checkpoint.accepted, sameBundle: true, signals };
  try {
    await planRecordOverlay({ ...overlay, ops: content, changes: [], observedAt: new Date().toISOString() });
  } catch (error) {
    throw new LinkedSourceError("snapshot_overlay_policy_invalid", error);
  }
  try {
    const targets = await planSnapshotTargets(options, overlay, admission, decoded.data);
    if (targets?.marker) {
      const markerBytes = new TextEncoder().encode(JSON.stringify({ pendingCreation: targets.marker })).length;
      admission.capacity = capacityFacts(bound, decoded, checkpoint.observation,
        { ...capacity, envelopeOverheadBytes: envelopeOverheadBytes + markerBytes }, targets.establishments);
    }
    return { admission: { ...admission, candidates: targets?.candidates ?? 0, resumeRequired: !!targets?.resuming }, overlay, capacity, targets };
  } catch (error) {
    if (error instanceof SnapshotRefusal) throw error;
    throw new SnapshotRefusal("SNAPSHOT_TARGET_CONFLICT");
  }
}

export async function previewLinkedSnapshot(options: LinkedSnapshotOptions) {
  return (await prepare(options)).admission;
}

export async function runLinkedSnapshot(options: LinkedSnapshotOptions, publish: PublishCheckpoint) {
  // Publishing reconciled values can yield control to the caller before observation.
  // Retain the admitted bytes and binding even if the caller reuses its input buffers.
  options = { ...options, bound: structuredClone(options.bound),
    snapshot: { ...options.snapshot, bytes: new Uint8Array(options.snapshot.bytes) } };
  const { overlay, capacity, targets } = await prepare(options);
  if (!!targets?.resuming !== !!options.resume) throw new SnapshotRefusal("SNAPSHOT_RESUME_REQUIRED");
  return executeLinkedOverlay(overlay, options.checkpoint, publish, async (delivery, reconcile) => {
    if (!targets?.resuming) await reconcile();
    return observeSnapshot({ ...options, ...delivery, capacity });
  }, targets);
}

export async function runLinkedSource<Spec, Cursor>(
  options: LinkedRun & Omit<ObserveSourceOptions<Spec, Cursor>, "state" | "prepareCommit" | "commit">,
  publish: PublishCheckpoint,
) {
  const { content, actor, checkpoint, signals } = options;
  const bound = structuredClone(options.bound);
  const overlays = await buildSourceIndex(content.bundle, { type: bound.kind.governs });
  return executeLinkedOverlay({ content, policy: bound.policy, actor, overlays, accepted: checkpoint.accepted, sameBundle: true, signals },
    checkpoint, publish, (delivery, reconcile) =>
      observeAdmittedSource({ ...options, bound, ...delivery, prepareCommit: undefined }, reconcile));
}
