/**
 * The check of a Kind against the documents it governs, which every write of a Kind's definition
 * runs (`kinds.change-field.v1`, `kinds.apply-draft.v1`): read the heads of the documents of that
 * type, validate each against the Kind (frontmatter only: section debt is not a definition
 * change's to judge), and keep the findings a document did not already have. What it "already had"
 * is the caller's: under the Kind as it was, for a field change; as the plan measured it, for a
 * draft. The check does not hold the documents still while the definition saves, so a write runs
 * it again after the save, best effort (`recheck`), and says what it found in a warning.
 */
import { queryHeads } from "@superbee/core/engine";
import { validateAgainstKind, type KindConvention } from "@superbee/core/kinds";
import type { OkfDocument, StorageBackend } from "@superbee/core/storage";
import { canonicalJsonByteLength } from "./canonical-json.js";
import { fits, notApplied, type stillActive } from "./document-writes.js";
import { KIND_CHANGE_MAX_INSTANCES, type DefinitionDetails, type KIND_CHANGE_WARNING_CODES } from "./kinds-change-field-contract.js";

/** How a door's store says a read went past its own bound. */
export interface ReadLimitPorts {
  /** Whether `error` means a read went past the store's own bound. The check then answers
   * `instance_bound` instead of a failure. Absent: no error means that. */
  readonly readLimitExceeded?: (error: unknown) => boolean;
}

export type Finding = DefinitionDetails["findings"][number] & { instances?: { count: number; ids: string[] } };

/** What a document already failed, before the change: the findings the check does not count. */
export type PriorFindings = (doc: OkfDocument) => readonly { code: string; field?: string }[];

/** A warning a saved definition write carries. */
export interface InstanceWarning {
  code: (typeof KIND_CHANGE_WARNING_CODES)[number];
  severity: "warning";
  definitionDetails?: DefinitionDetails;
}

/** `findings` as `definitionDetails`: each string at most 256 bytes (a longer one is left out and
 * marks the set truncated), at most 16 findings and 16 ids each. */
export function details(findings: readonly Finding[]): DefinitionDetails {
  let truncated = findings.length > 16;
  const items = findings.slice(0, 16).map((finding) => {
    const item: Finding = { rule: finding.rule };
    for (const key of ["conventionId", "type", "field", "detail"] as const) {
      const value = finding[key];
      if (value === undefined) continue;
      if (fits(value)) item[key] = value;
      else truncated = true;
    }
    if (finding.instances) {
      const ids = finding.instances.ids.slice(0, 16).filter((id) => fits(id));
      if (ids.length !== finding.instances.ids.length) truncated = true;
      item.instances = { count: finding.instances.count, ids };
    }
    return item;
  });
  return { version: 1, findings: items, truncated };
}

/** A `definition_incompatible` refusal naming `findings`. */
export const incompatible = (findings: readonly Finding[]) => notApplied("definition_incompatible", { definitionDetails: details(findings) });

/** The finding of a check that would read more documents than it may. */
export const BOUND: Finding = { rule: "instance_bound", detail: "the documents this check must read exceed its read limits" };

/** The findings `kind` (frontmatter only) gives `doc`: what a document "already had" under it. */
export const frontmatterFindings = (kind: KindConvention): PriorFindings => {
  const frontmatterOnly: KindConvention = { ...kind, sections: [] };
  return (doc) => validateAgainstKind({ ...doc, body: "" }, frontmatterOnly);
};

/**
 * Checks the documents `kind` governs against it, reading their heads only: how many it read and
 * the findings not in `prior`, or `bound` when there are more than the check reads. A finding
 * counts only when the document did not already have it: the same code on the same field, counted
 * (Core gives one per offending value, so a second bad value on a field already flagged counts),
 * never by message, which names the allowed values. So a document already out of step on an
 * unrelated field never blocks a change, and a new optional field, which no document can fail,
 * never does either. A finding on a field in `restricted` is `restriction_violated`.
 */
export async function check(
  store: StorageBackend,
  kind: KindConvention,
  restricted: ReadonlySet<string>,
  prior: PriorFindings,
  ports: ReadLimitPorts,
): Promise<{ checked: number; findings: Finding[] } | "bound"> {
  let heads;
  try {
    heads = await queryHeads(store, { type: kind.governs }, { onSkip: () => {} });
  } catch (error) {
    if (ports.readLimitExceeded?.(error)) return "bound";
    throw error;
  }
  // The rule a Kind governs by, `String(type)`, as validation reads it.
  heads = heads.filter((head) => String(head.frontmatter.type) === kind.governs);
  if (heads.length > KIND_CHANGE_MAX_INSTANCES) return "bound";
  const findingsOf = frontmatterFindings(kind);
  const key = (warning: { code: string; field?: string }) => JSON.stringify([warning.code, warning.field ?? null]);
  const failing = new Map<string, { rule: string; detail: string; field?: string; ids: string[] }>();
  for (const head of heads) {
    const doc = { id: head.id, frontmatter: head.frontmatter, body: "" };
    // How many of each finding the document had: Core gives one per offending value, so a second
    // bad value on a field already flagged is a new finding.
    const had = new Map<string, number>();
    for (const warning of prior(doc)) had.set(key(warning), (had.get(key(warning)) ?? 0) + 1);
    for (const warning of findingsOf(doc)) {
      const left = had.get(key(warning)) ?? 0;
      if (left > 0) {
        had.set(key(warning), left - 1);
        continue;
      }
      const rule =
        (warning.code === "KIND_FIELD_VALUE" || warning.code === "KIND_FIELD_ARITY" || warning.code === "KIND_FIELD_TYPE") &&
        warning.field !== undefined &&
        restricted.has(warning.field)
          ? "restriction_violated"
          : "instance_invalid";
      const entry = failing.get(key(warning)) ?? { rule, detail: warning.code, ...(warning.field === undefined ? {} : { field: warning.field }), ids: [] };
      if (!entry.ids.includes(head.id)) entry.ids.push(head.id);
      failing.set(key(warning), entry);
    }
  }
  const findings = [...failing.values()]
    .sort((a, b) => `${a.detail}:${a.field ?? ""}`.localeCompare(`${b.detail}:${b.field ?? ""}`))
    .map(({ ids, ...entry }) => ({
      ...entry,
      conventionId: kind.id,
      type: kind.governs,
      instances: { count: ids.length, ids: [...ids].sort().slice(0, 16) },
    }));
  return { checked: heads.length, findings };
}

/**
 * The check after the save: the first check does not hold the documents still, so the saved Kind
 * is checked again. No document had a finding outside `prior` before the save, so any such finding
 * now is a document saved after the first read and before this one. Best effort: a document saved
 * after this read is still missed. It never fails the saved write: what it cannot do, it says.
 * The warning is bounded to `limit` bytes: findings are dropped, last first, until it fits.
 */
export async function recheck(
  store: StorageBackend,
  kind: KindConvention,
  restricted: ReadonlySet<string>,
  prior: PriorFindings,
  ports: ReadLimitPorts,
  context: Parameters<typeof stillActive>[0],
  limit: number,
): Promise<InstanceWarning[] | undefined> {
  let result: Awaited<ReturnType<typeof check>> | undefined;
  if (!context.signal.aborted && Date.now() < context.deadline.getTime()) {
    try {
      result = await check(store, kind, restricted, prior, ports);
    } catch {
      result = undefined;
    }
  }
  if (result === undefined) return [{ code: "instances_not_rechecked", severity: "warning" }];
  if (result === "bound") return [{ code: "instances_not_rechecked", severity: "warning", definitionDetails: details([BOUND]) }];
  if (result.findings.length === 0) return undefined;
  const definitionDetails = details(result.findings);
  const warning = { code: "instances_invalid_after_save" as const, severity: "warning" as const, definitionDetails };
  while (definitionDetails.findings.length > 0 && canonicalJsonByteLength(warning) > limit) {
    definitionDetails.findings.pop();
    definitionDetails.truncated = true;
  }
  return [warning];
}
