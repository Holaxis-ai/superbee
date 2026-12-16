import { parseMarkdown } from "../document-codec.js";
import { mutateDocument } from "../document-mutation.js";
import { isExcludedRecord } from "../record-overlay/policy.js";
import { isRequestIdentity } from "../uncertain-write.js";
import { diffPage } from "./driver.js";
import type { LinkedSnapshotOptions } from "./linked.js";
import type { SourceOverlayOptions } from "./overlay.js";
import { type SnapshotDocument, SNAPSHOT_MAX_RECORDS, SnapshotRefusal, type SnapshotAdmission } from "./snapshot.js";
import { createSourceTargetAdapter } from "./target.js";

export const SNAPSHOT_CREATE_LIMIT = 100;

/** A failed publication leaves the previous cursor and these exact planned document hashes.
 * Only a new, explicit approval can adopt matching writes or try the missing ones again. */
export interface PendingCreation {
  sha256: string;
  actor: string;
  at: string;
  targets: Record<string, string>;
}

export async function planSnapshotTargets(options: LinkedSnapshotOptions, overlay: SourceOverlayOptions, admission: SnapshotAdmission, data: SnapshotDocument) {
  const { bound, checkpoint, actor, content } = options;
  const { policy, kind, resource } = bound;
  const pending = checkpoint.pendingCreation;
  function conflict(): never { throw new SnapshotRefusal("SNAPSHOT_TARGET_CONFLICT"); }
  if (!options.createMissing) {
    if (pending) conflict();
    return;
  }
  if (!kind.path?.endsWith("/") || kind.sections?.length || !policy.auto_apply.includes("new") || policy.needs_review.includes("new") || !policy.owned_fields.includes("title"))
    throw new SnapshotRefusal("SNAPSHOT_CREATION_POLICY_INVALID");
  if (pending !== undefined && (!pending || !pending.targets || Array.isArray(pending.targets)
    || !Object.keys(pending.targets).length || pending.sha256 !== admission.sha256
    || pending.actor !== actor || !Number.isFinite(Date.parse(pending.at)))) conflict();
  const at = pending?.at ?? (options.now?.() ?? new Date()).toISOString();
  const { records } = checkpoint.observation ?? { records: {} };
  const diff = diffPage({ records }, { ...data, more: false, nextCursor: null }, bound, at);
  const accepted = new Map(checkpoint.accepted.entries.map(e => [e.external_id, e.target]));
  for (const [id, target] of accepted) {
    const matches = overlay.overlays.lookup(resource, id, { type: kind.governs });
    if (matches.length !== 1 || matches[0]!.id !== target) conflict();
  }
  const changes = diff.changes.filter(c => c.after && !isExcludedRecord(policy, c.external_id, c.after.title) && !accepted.has(c.external_id));
  if (changes.some(c => c.change_kind !== "new")) conflict();
  if (changes.length > SNAPSHOT_CREATE_LIMIT) throw new SnapshotRefusal("SNAPSHOT_CREATION_LIMIT");
  const created = new Set<string>();
  const adapter = createSourceTargetAdapter({
    // Paths are bundle-relative. Two feeds racing for the same identity must contend for one path.
    overlay, bound, namespace: { contract: 1, authority: "local-snapshot", bundle: "local" },
    generation: admission.sha256, intentScope: bound.bindingDigest,
    limits: { inventory: SNAPSHOT_MAX_RECORDS, establishmentsPerPage: SNAPSHOT_CREATE_LIMIT, intentBytes: 262144 },
    async admit({ action, target, expectedVersion }) {
      return action === "create" || pending && Object.hasOwn(pending.targets, target) && pending.targets[target] === expectedVersion
        ? { kind: "admitted" } : { kind: "held", code: "adoption_required" };
    },
    creation: {
      contract: 1, acceptsRequestId: isRequestIdentity,
      async deliver(intent, { phase }) {
        if (phase !== "initial") return { kind: "unknown" };
        const result = await mutateDocument({ ...content, mode: "create-only", id: intent.target, strict: true,
          requestId: intent.requestId, actor, now: () => intent.createdAt, buildCandidate: () => parseMarkdown(intent.content, intent.target) });
        created.add(intent.target);
        return { kind: "committed", version: result.version };
      },
    },
  });
  const { establishments } = await adapter.prepareCommit({ changes, observed_at: at, feed: policy.feed, provider: resource,
    page: 1, replay: false, baseline: !checkpoint.observation, complete: data.complete, records: {} });
  const rows = Object.values(establishments);
  const targets = Object.fromEntries(rows.map(e => [e.target, e.intent?.local ?? e.expectedVersion!]));
  if (pending && (Object.keys(pending.targets).length !== rows.length || rows.some(e => pending.targets[e.target] !== targets[e.target]))) conflict();
  const marker = { sha256: admission.sha256, actor, at, targets };
  const candidates = rows.filter(e => e.kind === "create").length;
  const extra = new TextEncoder().encode(JSON.stringify(marker)).length + 32;
  // Budget the new acceptance tuples as well as the compact interruption marker.
  const added = changes.map(c => ({ feed: policy.feed, resource, external_id: c.external_id,
    target: establishments[c.external_id]!.target, after: c.after }));
  if (admission.capacity.acceptedTuples + candidates > SNAPSHOT_MAX_RECORDS ||
    admission.capacity.upperBoundBytes + extra + new TextEncoder().encode(JSON.stringify(added)).length > options.maxEnvelopeBytes)
    throw new SnapshotRefusal("SNAPSHOT_CAPACITY_EXCEEDED");
  return { adapter, candidates, created, resuming: !!pending, establishments, marker: rows.length ? marker : undefined };
}
