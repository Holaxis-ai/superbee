/**
 * `kinds.change-field.v1`: add or remove one field on a Kind with Core's Kind field mutation, as a
 * patch of the definition document that declares the Kind, proved against the documents the Kind
 * governs.
 *
 * Core makes the change (`prepareKindFieldMutation`): it edits only `fields.required`, `optional`,
 * `values`, `descriptions`, `value_descriptions` and `types` for that field, keeps every other key,
 * and refuses a reserved name. The field is named as the model lists it, and stored where the
 * definition keeps it (`progress_status` on a bundle that stores it under another name).
 *
 * Before the save, a change that narrows the Kind (Core's `classifyKindChanges`: a required field,
 * values or a type added, or values taken away) is checked against the frontmatter of every
 * document of that type, as the hosted service proves a model change: the change must not make any
 * document invalid, sections aside. Only findings the change introduces count (ones a document
 * did not already have under the Kind as it was), so a document already out of step on another
 * field does not block it. A failure is `definition_incompatible` with findings, and
 * more documents than the check reads is `instance_bound`. A Kind that governs Convention,
 * Connector, Site or View is not changed here, and only on OKF 0.1 and 0.2, unless the door says
 * otherwise (`allowReservedKinds`, `editions`). The check runs on each attempt Core makes, so it
 * judges the definition it saves; it does not hold the documents still while the definition
 * saves. So a narrowing change that saved is checked again, best effort: a document saved before
 * that second read that fails the saved Kind is named in a warning, and the answer stays saved; a
 * document saved after the second read is still missed. A door closes the gap through its `store`
 * alone only when every write through that store, documents included, saves only while the
 * request's snapshot is current, refusing otherwise as its compare-and-swap does (Core then tries
 * again, or answers `version_conflict` with `expectedVersion`). Guarding the definition save
 * alone is not enough: a document checked against the old Kind could still save after it.
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { KindFieldMutationConflict, mutateDocument } from "@superbee/core/document-mutation";
import { queryHeads } from "@superbee/core/engine";
import { classifyKindChanges } from "@superbee/core/kind-changes";
import {
  CONVENTION_TYPE,
  PROGRESS_STATUS_FIELD,
  RESERVED_KIND_FIELD_NAMES,
  parseConventionDoc,
  progressStatusStorageField,
  resolveKindFieldCoordinate,
  validateAgainstKind,
  type KindConvention,
  type KindRegistry,
} from "@superbee/core/kinds";
import { SUPPORTED_OKF_AUTHORING_VERSIONS, type OkfAuthoringVersion } from "@superbee/core/okf-authoring";
import type { StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import { canonicalJsonByteLength } from "./canonical-json.js";
import {
  bundleEdition,
  fits,
  invalidInput,
  notApplied,
  reportSaved,
  stillActive,
  watchedStore,
  writeClock,
  writeKinds,
  writeRefusal,
  type DocumentWritePorts,
} from "./document-writes.js";
import {
  KIND_CHANGE_MAX_INSTANCES,
  kindsChangeFieldContract,
  type DefinitionDetails,
} from "./kinds-change-field-contract.js";
import { defineOperation } from "./operation.js";

/** A Kind field change's ports: the document-write ports (the legacy `timestamp` is not the
 * door's to author here), and how the door's store says a read went past its bound. */
export interface KindChangePorts extends Omit<DocumentWritePorts, "authoredTimestamp"> {
  /** Whether `error` means a read went past the store's own bound. The check then answers
   * `instance_bound` instead of a failure. Absent: no error means that. */
  readonly readLimitExceeded?: (error: unknown) => boolean;
  /** The OKF editions the door changes Kinds on. Absent: 0.1 and 0.2. */
  readonly editions?: readonly string[];
  /** The caller may change a Kind that governs Convention, Connector, Site or View, for a door over
   * the caller's own folder. Absent: refused, as the hosted service refuses them. */
  readonly allowReservedKinds?: boolean;
}

/** The editions a Kind changes on when the door names none. */
const DEFAULT_EDITIONS: readonly string[] = ["0.1", "0.2"];
const isAuthoringEdition = (edition: string): edition is OkfAuthoringVersion =>
  (SUPPORTED_OKF_AUTHORING_VERSIONS as readonly string[]).includes(edition);

type ChangeInput = z.output<typeof kindsChangeFieldContract.input>;
type ChangeData = z.output<typeof kindsChangeFieldContract.data>;
type Finding = DefinitionDetails["findings"][number] & { instances?: { count: number; ids: string[] } };

/** Types whose Kind is the model's own: not changed here, as the hosted service refuses them. */
const RESERVED_GOVERNED_TYPES: ReadonlySet<string> = new Set([CONVENTION_TYPE, "Connector", "View", "Site"]);
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(RESERVED_KIND_FIELD_NAMES);

/** `findings` as `definitionDetails`: each string at most 256 bytes (a longer one is left out and
 * marks the set truncated), at most 16 findings and 16 ids each. */
function details(findings: readonly Finding[]): DefinitionDetails {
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
const incompatible = (findings: readonly Finding[]) => notApplied("definition_incompatible", { definitionDetails: details(findings) });

const BOUND: Finding = { rule: "instance_bound", detail: "the documents this check must read exceed its read limits" };

/** The input's rules across fields, in this order, before anything is read. */
function checkInput({ kind, field, action, required, values, type }: ChangeInput): void {
  if (kind.trim() !== kind || !kind.trim()) throw invalidInput("kind", "Send the type the Kind governs, exactly as the model lists it.");
  if (field.trim() !== field || !field.trim()) throw invalidInput("field", "Send the field name without leading or trailing spaces.");
  if (action === "remove" && (required !== undefined || values !== undefined || type !== undefined))
    throw invalidInput("(input)", "required, values and type go with add, not remove.");
  if (action === "add" && RESERVED_FIELD_NAMES.has(field)) throw invalidInput("field", "This name is reserved and cannot be a Kind field.");
  if (values?.some((value) => !value.trim())) throw invalidInput("values", "Each value needs a non-space character.");
  if (type === "https-url-list" && values !== undefined) throw invalidInput("values", "An https-url-list field takes no values.");
}

/** The fields a change from `before` to `after` restricts, or nothing when it narrows nothing (no
 * required field, values or type added or changed, no values taken away). */
function narrowed(before: KindConvention, after: KindConvention): ReadonlySet<string> | undefined {
  const changes = classifyKindChanges(before, after);
  const restricted = new Set([
    ...changes.enumsAdded.map(({ field }) => field),
    ...changes.enumsNarrowed.map(({ field }) => field),
    ...changes.typesUpdated.map(({ field }) => field),
  ]);
  return changes.requiredAdded.length === 0 && restricted.size === 0 ? undefined : restricted;
}

/**
 * Checks the documents `kind` governs against it, reading their heads only: how many it read and
 * the findings the change from `before` introduces, or `bound` when there are more than the check
 * reads. A finding counts only when the document did not already have it under `before`: the same
 * code on the same field, counted (Core gives one per offending value, so a second bad value on a
 * field already flagged counts), never by message, which names the allowed values. So a document already out of step on an unrelated field never blocks a
 * change, and a new optional field, which no document can fail, never does either.
 */
async function check(
  store: StorageBackend,
  before: KindConvention,
  kind: KindConvention,
  restricted: ReadonlySet<string>,
  ports: KindChangePorts,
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
  // Section debt is not this change's to judge: only the frontmatter is checked.
  const frontmatterOnly: KindConvention = { ...kind, sections: [] };
  const priorOnly: KindConvention = { ...before, sections: [] };
  const key = (warning: { code: string; field?: string }) => JSON.stringify([warning.code, warning.field ?? null]);
  const failing = new Map<string, { rule: string; detail: string; field?: string; ids: string[] }>();
  for (const head of heads) {
    const doc = { id: head.id, frontmatter: head.frontmatter, body: "" };
    // How many of each finding the document had: Core gives one per offending value, so a second
    // bad value on a field already flagged is a new finding.
    const prior = new Map<string, number>();
    for (const warning of validateAgainstKind(doc, priorOnly)) prior.set(key(warning), (prior.get(key(warning)) ?? 0) + 1);
    for (const warning of validateAgainstKind(doc, frontmatterOnly)) {
      const left = prior.get(key(warning)) ?? 0;
      if (left > 0) {
        prior.set(key(warning), left - 1);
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
 * The check after the save, for a change that narrowed: the first check does not hold the
 * documents still, so the saved Kind is checked again. No document had a finding the change
 * introduced before the save, so any such finding now is a document saved after the first read
 * and before this one. Best
 * effort: a document saved after this read is still missed. It never fails the saved write: what
 * it cannot do, it says.
 */
async function recheck(
  store: StorageBackend,
  before: KindConvention,
  kind: KindConvention,
  restricted: ReadonlySet<string>,
  ports: KindChangePorts,
  context: Parameters<typeof stillActive>[0],
  limit: number,
): Promise<ChangeData["warnings"]> {
  let result: Awaited<ReturnType<typeof check>> | undefined;
  if (!context.signal.aborted && Date.now() < context.deadline.getTime()) {
    try {
      result = await check(store, before, kind, restricted, ports);
    } catch {
      result = undefined;
    }
  }
  if (result === undefined) return [{ code: "instances_not_rechecked", severity: "warning" }];
  if (result === "bound") return [{ code: "instances_not_rechecked", severity: "warning", definitionDetails: details([BOUND]) }];
  if (result.findings.length === 0) return undefined;
  // Bounded as the receipt must be: findings are dropped, last first, until the answer fits.
  const definitionDetails = details(result.findings);
  const warning = { code: "instances_invalid_after_save" as const, severity: "warning" as const, definitionDetails };
  while (definitionDetails.findings.length > 0 && canonicalJsonByteLength(warning) > limit) {
    definitionDetails.findings.pop();
    definitionDetails.truncated = true;
  }
  return [warning];
}

export const kindsChangeField = defineOperation<
  typeof kindsChangeFieldContract.id,
  typeof kindsChangeFieldContract.input,
  typeof kindsChangeFieldContract.data,
  (typeof kindsChangeFieldContract.refusals)[number],
  KindChangePorts
>(kindsChangeFieldContract, async (ports, input, context) => {
  const { store, actor, producer } = ports;
  const { kind: governs, field: requested, action, required, values, type, expectedVersion } = input;
  checkInput(input);

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  let edition: string | undefined;
  let instancesChecked = 0;
  // The Kind the last attempt proved and the fields it restricts, when the change narrows.
  let proved: { before: KindConvention; kind: KindConvention; restricted: ReadonlySet<string> } | undefined;
  // Set once Core is asked for the change: from then on its input refusals are about the change.
  let constructing = false;
  try {
    stillActive(context);
    edition = await bundleEdition(backend);
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const target = registry.kinds.get(governs);
    if (!target) throw invalidInput("kind", "No Kind governs this type. inspect_bundle_model lists the Kinds this bundle declares.");
    if (RESERVED_GOVERNED_TYPES.has(governs) && ports.allowReservedKinds !== true)
      throw incompatible([{ rule: "definition_invalid", conventionId: target.id, type: governs, field: "governs" }]);
    if (!isAuthoringEdition(edition) || !(ports.editions ?? DEFAULT_EDITIONS).includes(edition))
      throw incompatible([{ rule: "definition_invalid", conventionId: target.id, detail: ports.editions ? "Kind field changes are not made on this bundle's OKF edition." : "Kind field changes are made on OKF 0.1 and 0.2 bundles." }]);
    const okfVersion = edition;
    // The model's name for a declared field, else a new field where this edition stores it.
    const field =
      resolveKindFieldCoordinate(okfVersion, target, requested)?.storageField ??
      (requested === PROGRESS_STATUS_FIELD ? (progressStatusStorageField(okfVersion) ?? requested) : requested);
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id: target.id,
      registry,
      mode: "patch",
      onAbsent: "fail",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      strict: true,
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now: writeClock(ports, context),
      input: () => {
        stillActive(context);
        constructing = true;
        return {
          kind: "kind-field" as const,
          mutation: {
            governs,
            field,
            action,
            ...(required === undefined ? {} : { required }),
            ...(values === undefined ? {} : { values: [...values] }),
            ...(type === undefined ? {} : { type }),
            okfVersion,
          },
        };
      },
      // On each attempt's candidate: the definition as it would be saved, against the documents.
      assertCandidate: async (existing, candidate, { okfVersion: edition }) => {
        stillActive(context);
        constructing = false;
        if (!existing) return;
        const before = parseConventionDoc(existing, { okfVersion: edition });
        const after = parseConventionDoc({ id: target.id, ...candidate }, { okfVersion: edition });
        if (!before.ok || !after.ok || after.kind.governs !== governs)
          throw incompatible([{ rule: "definition_invalid", conventionId: target.id, type: governs }]);
        const restricted = narrowed(before.kind, after.kind);
        proved = restricted && { before: before.kind, kind: after.kind, restricted };
        instancesChecked = 0;
        if (!restricted) return;
        const result = await check(backend, before.kind, after.kind, restricted, ports);
        stillActive(context);
        if (result === "bound") throw incompatible([BOUND]);
        if (result.findings.length > 0) throw incompatible(result.findings);
        instancesChecked = result.checked;
      },
    });
    await reportSaved(ports, { ...result, edition });
    // What is left of the answer's bound for the warning, past the receipt and the array around it.
    const room = (receipt: ChangeData) =>
      kindsChangeFieldContract.maximumOutputBytes -
      canonicalJsonByteLength({ ok: true, operationId: kindsChangeFieldContract.id, data: { ...receipt, warnings: [] } });
    const data: ChangeData = {
      documentId: target.id,
      version: result.version,
      changed: result.changed,
      kind: governs,
      field,
      instancesChecked,
    };
    const warnings = result.changed && proved ? await recheck(backend, proved.before, proved.kind, proved.restricted, ports, context, room(data)) : undefined;
    return warnings ? { ...data, warnings } : data;
  } catch (error) {
    throw writeRefusal(kindsChangeFieldContract, error, {
      started: started(),
      registry,
      conflict: "version_conflict",
      edition,
      inputError: (refused) => {
        if (refused instanceof KindFieldMutationConflict) return notApplied("version_conflict", {}, refused);
        if (!constructing) return undefined;
        return notApplied("invalid_input", {}, refused);
      },
    });
  }
});
