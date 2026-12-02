/**
 * `documents.update.v1`: change part of one stored document with Core's patch mutation, at the
 * version the caller read.
 *
 * The change is frontmatter fields to set or remove, one passage of the body or a whole new body,
 * or one field action (tags and sources) that Core applies to the stored document. Core validates
 * the result strictly against its Kind, keeps the managed frontmatter, refreshes OKF 0.1's
 * `timestamp` and saves with a compare-and-swap on `expectedVersion`, so a document changed since
 * the read answers `version_conflict`. A caller may omit `expectedVersion`: then each attempt reads
 * the stored document and saves with a compare-and-swap on the version it read, never over a
 * concurrent change (Core's mutation, as `links.add.v1` saves), and after Core's attempt bound
 * answers `version_conflict`. A field action `edit` or `replace-all` still needs a version. The
 * type is never removed, and changed only where the door allows it (checked against the new
 * Kind). A body that is a truncated preview of the stored one, or that drops or relabels a link,
 * is refused unless the door allows it (`ChangePorts`).
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { mutateDocument, DocumentNotFoundError } from "@superbee/core/document-mutation";
import { FieldActionError, type FieldAction, type FieldActionScope } from "@superbee/core/document-field-actions";
import type { KindRegistry } from "@superbee/core/kinds";
import type { OkfDocument } from "@superbee/core/storage";
import type { z } from "zod";
import { MANAGED_FIELDS, UNSAFE_KEYS, type InputIssue } from "./document-write-schemas.js";
import {
  MANAGED_MESSAGE,
  assertBodyPreserved,
  bodyPosture,
  bundleEdition,
  checkAuthoredTimestamp,
  checkCandidate,
  checkJsonData,
  fits,
  fittedReceipt,
  invalidInput,
  managedField,
  notApplied,
  refreshLegacyClock,
  refuseReservedId,
  reportSaved,
  stillActive,
  watchedStore,
  writeRefusal,
  writeReport,
  writeClock,
  writeKinds,
  type CandidateCheckPorts,
  type ChangePorts,
  type DocumentWritePorts,
} from "./document-writes.js";
import { documentsUpdateContract, fieldActionDetailsSchema, type FieldActionDetails } from "./documents-update-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
import { assertBundleRules, type WriteRulePorts } from "./write-rules.js";

/** An update's ports: the document-write ports, the door's candidate check and what it lets a
 * caller change. */
export interface UpdatePorts extends DocumentWritePorts, CandidateCheckPorts, ChangePorts, WriteRulePorts {}

type UpdateInput = z.output<typeof documentsUpdateContract.input>;
type UpdateData = z.output<typeof documentsUpdateContract.data>;

/** A type the update may not change or remove: its message is the whole answer. A door that
 * allows type changes still never removes it. */
const immutableType = (ports: ChangePorts) =>
  new OperationRefusal(
    "invalid_input",
    ports.allowTypeChange
      ? "Document type cannot be removed by an update. To change it, send the new type in setFields."
      : "Document type cannot be changed or removed by an update. Omit type from the changes.",
    { writeState: "not_applied" },
  );

/** The input as data: JSON only, no lists in `setFields`, and no managed field (`managedField`), no
 * type unless the door allows a change, and no tags or sources outside `fieldAction`. In this
 * order, so the first problem found is the one answered. `removeFields` never names the type; a
 * new type the door allows is Core's to judge, which refuses one that is missing or not a string,
 * in its own words, so the type is never removed. */
function checkData({ setFields, removeFields, fieldAction }: UpdateInput, ports: UpdatePorts): void {
  if (removeFields?.includes("type")) throw immutableType(ports);
  if (setFields !== undefined) {
    checkJsonData(setFields, "setFields", {
      listMessage:
        "setFields takes no lists. A link is a Markdown link in the body, not a frontmatter field. Change tags or sources with fieldAction; send other lists with replace_document.",
    });
    for (const key of Object.keys(setFields)) {
      if (key === "type" && !ports.allowTypeChange) throw immutableType(ports);
      if (managedField(key, ports)) throw invalidInput(`setFields.${key}`, MANAGED_MESSAGE);
      if (key === "tags" || key === "sources")
        throw invalidInput(`setFields.${key}`, `Change ${key} with fieldAction (add, remove or replace-all), alone in its call.`);
    }
  }
  if (fieldAction !== undefined) {
    checkJsonData(fieldAction, "fieldAction");
    if (fieldAction.field === "type" && !ports.allowTypeChange) throw immutableType(ports);
    if (MANAGED_FIELDS.has(fieldAction.field) || UNSAFE_KEYS.has(fieldAction.field))
      throw invalidInput("fieldAction.field", MANAGED_MESSAGE);
    if (fieldAction.action === "set" && !Object.hasOwn(fieldAction, "value"))
      throw invalidInput("fieldAction.value", "A set action needs a value.");
  }
}

/** One kind of change, and `removeFields` that can be applied beside `setFields`. Every rule that
 * fails is named. */
function checkChanges({ setFields, removeFields, body, bodyEdit, fieldAction }: UpdateInput): void {
  const set = Object.keys(setFields ?? {});
  const remove = removeFields ?? [];
  const issues: InputIssue[] = [];
  if (
    (!set.length && !remove.length && body === undefined && bodyEdit === undefined && fieldAction === undefined) ||
    (body !== undefined && bodyEdit !== undefined)
  )
    issues.push({
      path: "(input)",
      message: "Send a change: setFields, removeFields, bodyEdit or body (not both body and bodyEdit), or fieldAction.",
    });
  if (fieldAction !== undefined && (setFields !== undefined || removeFields !== undefined || body !== undefined || bodyEdit !== undefined))
    issues.push({ path: "(input)", message: "Supply fieldAction alone, without legacy changes or body changes." });
  if (
    set.length + remove.length > 32 ||
    new Set(remove).size !== remove.length ||
    remove.some(
      (key) => !key || UNSAFE_KEYS.has(key) || MANAGED_FIELDS.has(key) || key === "type" || set.includes(key) || !fits(key),
    )
  )
    issues.push({
      path: "(input)",
      message:
        "removeFields: at most 32 names with setFields, each once, and never type, a managed field or a field in setFields.",
    });
  if (issues.length) throw notApplied("invalid_input", { inputIssues: issues });
}

/** Exactly one occurrence of `oldText`, overlapping ones included, replaced as written. */
function editBody(body: string, edit: { oldText: string; newText: string }): string {
  const start = body.indexOf(edit.oldText);
  if (start < 0 || body.indexOf(edit.oldText, start + 1) !== -1) throw notApplied("body_edit_mismatch");
  return body.slice(0, start) + edit.newText + body.slice(start + edit.oldText.length);
}

/** The stored document with the fields set and removed and the body changed. Core then refuses a
 * patch that replaces a list or a declared list field. */
function patched(existing: OkfDocument, { setFields, removeFields, body, bodyEdit }: UpdateInput) {
  const frontmatter: OkfDocument["frontmatter"] = { ...existing.frontmatter, ...(setFields as OkfDocument["frontmatter"]) };
  for (const key of removeFields ?? []) delete frontmatter[key];
  return { frontmatter, body: bodyEdit === undefined ? (body ?? existing.body) : editBody(existing.body, bodyEdit) };
}

/** Core's field-action findings, each string at most 256 bytes and each list at most 16 items; an
 * item over a bound is dropped and the details marked truncated, never cut. */
function fieldActionDetails(error: FieldActionError): FieldActionDetails | undefined {
  let truncated = (error.details.total ?? 0) > (error.details.candidates?.length ?? 0);
  const bounded = (value: unknown): unknown => {
    if (typeof value === "string" && !fits(value)) {
      truncated = true;
      return undefined;
    }
    if (Array.isArray(value)) {
      if (value.length > 16) truncated = true;
      return value
        .slice(0, 16)
        .map(bounded)
        .filter((item) => item !== undefined);
    }
    if (value && typeof value === "object") {
      const entries = Object.entries(value)
        .map(([key, child]) => [key, bounded(child)] as const)
        .filter(([, child]) => child !== undefined);
      return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return value;
  };
  const parsed = fieldActionDetailsSchema.safeParse({ ...(bounded(error.details) as object), truncated });
  return parsed.success ? parsed.data : undefined;
}

/** What a field action changed, as the receipt carries it: a selector or source id over 256 bytes
 * is left out and the scope marked truncated. */
function receiptScope(scope: FieldActionScope): UpdateData["scope"] {
  // The input admits neither `upsert` nor `unset`, so Core never reports either here.
  if (scope.action === "upsert" || scope.action === "unset" || !fits(scope.field)) return undefined;
  const selector = scope.selector && Object.values(scope.selector).every((value) => typeof value === "string" && fits(value)) ? scope.selector : undefined;
  const ids = scope.affectedSourceIds?.slice(0, 16).filter((id) => fits(id));
  return {
    field: scope.field,
    action: scope.action,
    outcome: scope.outcome,
    ...(selector ? { selector: selector as NonNullable<UpdateData["scope"]>["selector"] } : {}),
    ...(ids ? { affectedSourceIds: ids } : {}),
    truncated: Boolean((scope.selector && !selector) || (scope.affectedSourceIds && ids?.length !== scope.affectedSourceIds.length)),
  };
}

export const documentsUpdate = defineOperation<
  typeof documentsUpdateContract.id,
  typeof documentsUpdateContract.input,
  typeof documentsUpdateContract.data,
  (typeof documentsUpdateContract.refusals)[number],
  UpdatePorts
>(documentsUpdateContract, async (ports, input, context) => {
  const { store, actor, producer } = ports;
  const { documentId: id, expectedVersion, fieldAction, setFields, removeFields } = input;
  checkData(input, ports);
  checkChanges(input);
  // Core changes a list entry or the whole list only as the caller saw it.
  if (expectedVersion === undefined && (fieldAction?.action === "edit" || fieldAction?.action === "replace-all"))
    throw invalidInput("expectedVersion", `A fieldAction ${fieldAction.action} needs expectedVersion, the version you read.`);
  refuseReservedId(id);

  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  let edition: string | undefined;
  let prior: OkfDocument | undefined;
  // Set once Core asks for the change: from then on its input refusals are about the fields.
  let constructing = false;
  const authored = setFields !== undefined && Object.hasOwn(setFields, "timestamp");
  try {
    stillActive(context);
    edition = await bundleEdition(backend);
    checkAuthoredTimestamp(setFields, edition, "setFields");
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const okf03 = edition === "0.3";
    const now = writeClock(ports, context);
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "patch",
      onAbsent: "fail",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      strict: true,
      ...bodyPosture(ports, edition),
      ...(authored ? { compareTimestamp: true } : {}),
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now,
      ...(fieldAction !== undefined
        ? {
            input: () => {
              constructing = true;
              return { kind: "field-action" as const, action: fieldAction as FieldAction };
            },
          }
        : {
            buildCandidate: (existing: OkfDocument | undefined, { okfVersion }) => {
              stillActive(context);
              constructing = true;
              if (!existing) throw new DocumentNotFoundError(id);
              const candidate = patched(existing, input);
              // A field action refreshes it in Core.
              return { ...candidate, frontmatter: refreshLegacyClock(candidate.frontmatter, okfVersion, now, authored || ports.keepLegacyTimestamp === true) };
            },
          }),
      // Core calls this on each candidate it could save (with `expectedVersion` there is one
      // attempt; a concurrent write answers `version_conflict`; without, one per attempt), after
      // its own body guard and before the Kind check. The door's check answers before this
      // write's own.
      assertCandidate: async (existing, candidate) => {
        stillActive(context);
        if (!existing) return;
        prior = existing;
        await checkCandidate(ports, existing, { id, ...candidate }, context);
        await assertBundleRules(ports, backend, existing, { id, ...candidate }, "setFields");
        // OKF 0.3 keeps each link's text in Core's own guard (`preserveLinkText`).
        if (!okf03) assertBodyPreserved(existing, candidate.body, ports);
      },
    });
    await reportSaved(ports, { ...result, ...(prior ? { prior } : {}), edition });
    const scope = result.scope && receiptScope(result.scope);
    const data: UpdateData = {
      documentId: id,
      version: result.version,
      changed: result.changed,
      ...(scope ? { scope } : {}),
      ...writeReport(result),
    };
    return fittedReceipt(documentsUpdateContract, data);
  } catch (error) {
    const fieldChange = fieldAction !== undefined || setFields !== undefined || removeFields !== undefined;
    throw writeRefusal(documentsUpdateContract, error, {
      started: started(),
      registry,
      conflict: "version_conflict",
      edition,
      inputError: (refused) => {
        if (!constructing || !fieldChange) return undefined;
        const details = refused instanceof FieldActionError ? fieldActionDetails(refused) : undefined;
        return notApplied("field_action_refused", details ? { fieldActionDetails: details } : {}, refused);
      },
    });
  }
});
