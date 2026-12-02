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
 * Connector, Site or View is never changed here: those change only through recipe evolution. A
 * Kind changes on every edition Core authors. The check runs on each attempt Core makes, so it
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
import { classifyKindChanges } from "@superbee/core/kind-changes";
import {
  CONVENTION_TYPE,
  PROGRESS_STATUS_FIELD,
  RESERVED_KIND_FIELD_NAMES,
  parseConventionDoc,
  progressStatusStorageField,
  resolveKindFieldCoordinate,
  type KindConvention,
  type KindRegistry,
} from "@superbee/core/kinds";
import { SUPPORTED_OKF_AUTHORING_VERSIONS, type OkfAuthoringVersion } from "@superbee/core/okf-authoring";
import type { z } from "zod";
import { canonicalJsonByteLength } from "./canonical-json.js";
import {
  bundleEdition,
  invalidInput,
  notApplied,
  reportSaved,
  stillActive,
  watchedStore,
  writeClock,
  writeKinds,
  writeRefusal,
  type DocumentWritePorts,
  recordedProducer,
} from "./document-writes.js";
import { kindsChangeFieldContract } from "./kinds-change-field-contract.js";
import { BOUND, check, frontmatterFindings, incompatible, recheck, type ReadLimitPorts } from "./kind-instance-check.js";
import { defineOperation } from "./operation.js";

/** A Kind field change's ports: the document-write ports, and how the door's store says a read
 * went past its bound. */
export interface KindChangePorts extends DocumentWritePorts, ReadLimitPorts {}

const isAuthoringEdition = (edition: string): edition is OkfAuthoringVersion =>
  (SUPPORTED_OKF_AUTHORING_VERSIONS as readonly string[]).includes(edition);

type ChangeInput = z.output<typeof kindsChangeFieldContract.input>;
type ChangeData = z.output<typeof kindsChangeFieldContract.data>;

/** Types whose Kind is the model's own: changed only through recipe evolution, never here. */
const RESERVED_GOVERNED_TYPES: ReadonlySet<string> = new Set([CONVENTION_TYPE, "Connector", "View", "Site"]);
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(RESERVED_KIND_FIELD_NAMES);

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

export const kindsChangeField = defineOperation<
  typeof kindsChangeFieldContract.id,
  typeof kindsChangeFieldContract.input,
  typeof kindsChangeFieldContract.data,
  (typeof kindsChangeFieldContract.refusals)[number],
  KindChangePorts
>(kindsChangeFieldContract, async (ports, input, context) => {
  const { store, actor } = ports;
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
    if (RESERVED_GOVERNED_TYPES.has(governs))
      throw incompatible([{ rule: "definition_invalid", conventionId: target.id, type: governs, field: "governs", detail: "This Kind is the model's own and changes only through recipe evolve." }]);
    if (!isAuthoringEdition(edition))
      throw incompatible([{ rule: "definition_invalid", conventionId: target.id, detail: "Kind field changes are not made on this bundle's OKF edition." }]);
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
      ...recordedProducer(ports, okfVersion),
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
        const result = await check(backend, after.kind, restricted, frontmatterFindings(before.kind), ports);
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
    const warnings = result.changed && proved ? await recheck(backend, proved.kind, proved.restricted, frontmatterFindings(proved.before), ports, context, room(data)) : undefined;
    return warnings ? { ...data, warnings } : data;
  } catch (error) {
    throw writeRefusal(kindsChangeFieldContract, error, {
      started: started(),
      registry,
      conflict: "version_conflict",
      inputError: (refused) => {
        if (refused instanceof KindFieldMutationConflict) return notApplied("version_conflict", {}, refused);
        if (!constructing) return undefined;
        return notApplied("invalid_input", {}, refused);
      },
    });
  }
});
