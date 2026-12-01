// Compatibility surface; inference and authoring policy live in core.
export {
  ENUM_MIN_INSTANCES, ENUM_MIN_DISTINCT, ENUM_MAX_DISTINCT, SECTION_PROMOTION_FLOOR,
  kindDeclaresAnything, conventionSlugForType, collectInstanceStats,
  draftPromotions, warningsAfterApply, draftPlanToken,
} from "@superbee/core/kind-authoring";
export type { DraftInstanceStats, DraftPromotion } from "@superbee/core/kind-authoring";

import { inferKindCandidate as inferCore } from "@superbee/core/kind-authoring";
import type { DraftInstanceStats } from "@superbee/core/kind-authoring";
import type { OkfDocument } from "@superbee/core";
/** Inference and its default description are core-owned; this keeps the CLI's old signature. */
export function inferKindCandidate(type: string, instances: readonly OkfDocument[], stats?: DraftInstanceStats) {
  return inferCore(type, instances, stats);
}
