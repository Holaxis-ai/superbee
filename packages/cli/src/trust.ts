/**
 * The one CLI rendering of OKF trust-tier counts, shared by `status` and `home` so the two
 * reports never disagree on key names or order. Highest tier first: the signal a reader wants is
 * "how much of this bundle has a human behind it".
 */
import { bundleTrustTierCounts, type OkfDocument, type TrustTierCounts } from "@superbee/core";

export interface TrustCountsRow {
  human_reviewed: number;
  machine_confirmed: number;
  unverified: number;
}

/**
 * Present when Core can compute a trust summary for this bundle.
 */
export function trustCountsRow(
  okfVersion: string | null | undefined,
  docs: ReadonlyArray<Pick<OkfDocument, "frontmatter">>,
): TrustCountsRow | undefined {
  const counts = bundleTrustTierCounts(okfVersion, docs);
  return counts === null ? undefined : trustCountsRowFromCounts(counts);
}

/** Core's trust-tier counts (as the bundle health report carries them) in the CLI's key names and order. */
export function trustCountsRowFromCounts(counts: TrustTierCounts): TrustCountsRow {
  return {
    human_reviewed: counts["human-reviewed"],
    machine_confirmed: counts["machine-confirmed"],
    unverified: counts.unverified,
  };
}
