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
 * document of that type, as the hosted service proves a model change: each document must be valid
 * under the changed Kind, sections aside. A failure is `definition_incompatible` with findings, and
 * more documents than the check reads is `instance_bound`. A Kind that governs Convention,
 * Connector, Site or View is not changed here. The check runs on each attempt Core makes, so it
 * judges the definition it saves; it does not hold the documents still while the definition
 * saves (a door whose store is a snapshot closes that).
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
import type { StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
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
}

type ChangeInput = z.output<typeof kindsChangeFieldContract.input>;
type ChangeData = z.output<typeof kindsChangeFieldContract.data>;
type Finding = DefinitionDetails["findings"][number] & { instances?: { count: number; ids: string[] } };

/** Types whose Kind is the model's own: not changed here, as the hosted service refuses them. */
const RESERVED_GOVERNED_TYPES: ReadonlySet<string> = new Set([CONVENTION_TYPE, "Connector", "View", "Site"]);
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(RESERVED_KIND_FIELD_NAMES);

/** A `definition_incompatible` refusal with `findings`, each string at most 256 bytes (a longer one
 * is left out and marks the set truncated), at most 16 findings and 16 ids each. */
function incompatible(findings: readonly Finding[]) {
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
  const definitionDetails: DefinitionDetails = { version: 1, findings: items, truncated };
  return notApplied("definition_incompatible", { definitionDetails });
}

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

/**
 * Proves the change from `before` to `after` against the documents `after` governs, reading their
 * heads only, and answers how many it checked. A change that narrows nothing reads nothing.
 */
async function prove(
  store: StorageBackend,
  before: KindConvention,
  after: KindConvention,
  ports: KindChangePorts,
  context: Parameters<typeof stillActive>[0],
): Promise<number> {
  const changes = classifyKindChanges(before, after);
  // The fields whose values or type the change adds to, changes or takes values from.
  const restricted = new Set([
    ...changes.enumsAdded.map(({ field }) => field),
    ...changes.enumsNarrowed.map(({ field }) => field),
    ...changes.typesUpdated.map(({ field }) => field),
  ]);
  if (changes.requiredAdded.length === 0 && restricted.size === 0) return 0;
  const bounded = () =>
    incompatible([{ rule: "instance_bound", detail: "the documents this check must read exceed its read limits" }]);
  let heads;
  try {
    heads = await queryHeads(store, { type: after.governs }, { onSkip: () => {} });
  } catch (error) {
    if (ports.readLimitExceeded?.(error)) throw bounded();
    throw error;
  }
  stillActive(context);
  // The rule a Kind governs by, `String(type)`, as validation reads it.
  heads = heads.filter((head) => String(head.frontmatter.type) === after.governs);
  if (heads.length > KIND_CHANGE_MAX_INSTANCES) throw bounded();
  // Section debt is not this change's to judge: only the frontmatter is checked.
  const kind: KindConvention = { ...after, sections: [] };
  const failing = new Map<string, { rule: string; detail: string; field?: string; ids: string[] }>();
  for (const head of heads) {
    for (const warning of validateAgainstKind({ id: head.id, frontmatter: head.frontmatter, body: "" }, kind)) {
      const key = JSON.stringify([warning.code, warning.field ?? null]);
      const rule =
        (warning.code === "KIND_FIELD_VALUE" || warning.code === "KIND_FIELD_ARITY" || warning.code === "KIND_FIELD_TYPE") &&
        warning.field !== undefined &&
        restricted.has(warning.field)
          ? "restriction_violated"
          : "instance_invalid";
      const entry = failing.get(key) ?? { rule, detail: warning.code, ...(warning.field === undefined ? {} : { field: warning.field }), ids: [] };
      if (!entry.ids.includes(head.id)) entry.ids.push(head.id);
      failing.set(key, entry);
    }
  }
  if (failing.size > 0)
    throw incompatible(
      [...failing.values()]
        .sort((a, b) => `${a.detail}:${a.field ?? ""}`.localeCompare(`${b.detail}:${b.field ?? ""}`))
        .map(({ ids, ...entry }) => ({
          ...entry,
          conventionId: after.id,
          type: after.governs,
          instances: { count: ids.length, ids: [...ids].sort().slice(0, 16) },
        })),
    );
  return heads.length;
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
      throw incompatible([{ rule: "definition_invalid", conventionId: target.id, type: governs, field: "governs" }]);
    if (edition !== "0.1" && edition !== "0.2")
      throw incompatible([{ rule: "definition_invalid", conventionId: target.id, detail: "Kind field changes are made on OKF 0.1 and 0.2 bundles." }]);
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
        instancesChecked = await prove(backend, before.kind, after.kind, ports, context);
      },
    });
    await reportSaved(ports, { ...result, edition });
    const data: ChangeData = {
      documentId: target.id,
      version: result.version,
      changed: result.changed,
      kind: governs,
      field,
      instancesChecked,
    };
    return data;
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
