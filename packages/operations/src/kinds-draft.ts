/**
 * `kinds.preview-draft.v1` and `kinds.apply-draft.v1`: Core's Kind draft (`@superbee/core/kind-authoring`)
 * over a store.
 *
 * Core reads the Kinds and every document of the type, infers the draft (or takes the built-in
 * recipe's definition of the type), measures the findings the documents would have under it, and
 * binds all of that in the plan token. The apply makes the plan again from the bundle as it is and
 * refuses unless the token matches, so the draft is checked against the documents at the time it
 * is written; then it creates the definition, or rewrites the declined one in place at the version
 * the plan read. The text it stores is Core's, the same through every door.
 *
 * Like `kinds.change-field.v1`, the documents are not held still while the definition saves, so a
 * saved draft is checked again, best effort (`kind-instance-check.ts`): a document saved since the
 * plan's read that fails the saved Kind, beyond what the plan measured, is named in `warnings`.
 *
 * Every refusal says what was saved (`document-writes.ts`); Core's own refusal is its `cause`.
 */
import { mutateDocument } from "@superbee/core/document-mutation";
import { queryHeads } from "@superbee/core/engine";
import {
  KindAuthoringError,
  draftPromotions,
  prepareKindDraft,
  prepareKindDraftMutation,
  warningsAfterApply,
  type KindDraftPlan,
} from "@superbee/core/kind-authoring";
import { parseConventionDoc, type KindRegistry } from "@superbee/core/kinds";
import type { StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import { canonicalJsonByteLength } from "./canonical-json.js";
import {
  fits,
  invalidInput,
  recordedProducer,
  reportSaved,
  stillActive,
  watchedStore,
  writeClock,
  writeRefusal,
  type DocumentWritePorts,
} from "./document-writes.js";
import { frontmatterFindings, recheck, type PriorFindings, type ReadLimitPorts } from "./kind-instance-check.js";
import { KIND_DRAFT_MAX_INSTANCES, kindsApplyDraftContract, kindsPreviewDraftContract } from "./kinds-draft-contract.js";
import { OperationRefusal, defineOperation, type OperationContext, type StorePorts } from "./operation.js";
import { isReservedGovernedType, kindGoverning } from "./write-rules.js";

/** A draft preview's ports: the store, and how the door's store says a read went past its bound. */
export interface KindDraftPorts extends StorePorts, ReadLimitPorts {}
/** A draft apply's ports: the document-write ports, and the read bound's. */
export interface KindDraftApplyPorts extends DocumentWritePorts, ReadLimitPorts {}

type PreviewData = z.output<typeof kindsPreviewDraftContract.data>;
type ApplyData = z.output<typeof kindsApplyDraftContract.data>;

const KIND_MESSAGE = "Send the type exactly as the documents spell it, without leading or trailing spaces.";
const RESERVED_MESSAGE = "Convention, Connector, View and Site are the model's own types: a draft never defines their Kinds.";

/** The refusal Core's Kind authoring refusal means; nothing was saved. Core's error is its cause. */
function authoringRefusal(error: KindAuthoringError, writes: boolean): OperationRefusal {
  const code =
    error.reason === "already-governed"
      ? "kind_governed"
      : error.reason === "no-instances"
        ? "no_instances"
        : "version_conflict";
  return new OperationRefusal(code, undefined, writes ? { writeState: "not_applied" } : undefined, { cause: error });
}

/** Core's draft plan for `type`, reading at most `KIND_DRAFT_MAX_INSTANCES` documents. */
async function draftPlan(store: StorageBackend, type: string, ports: ReadLimitPorts, context: OperationContext, writes: boolean): Promise<KindDraftPlan> {
  const tooMany = (cause?: unknown) =>
    new OperationRefusal("result_too_large", undefined, writes ? { writeState: "not_applied" } : undefined, { cause });
  try {
    const heads = await queryHeads(store, { type }, { onSkip: () => {} });
    if (heads.filter((head) => String(head.frontmatter.type) === type).length > KIND_DRAFT_MAX_INSTANCES) throw tooMany();
    stillActive(context);
    const plan = await prepareKindDraft({ root: "/", backend: store }, type);
    // A new definition follows the rule every new Convention follows: none for a type a Kind
    // governs under a near-miss spelling (Core looks the type up exactly).
    const near = plan.redraftOver ? undefined : kindGoverning(plan.registry, type);
    if (near) throw new KindAuthoringError("already-governed", near.governs, { id: near.id });
    return plan;
  } catch (error) {
    if (error instanceof KindAuthoringError) throw authoringRefusal(error, writes);
    if (!(error instanceof OperationRefusal) && ports.readLimitExceeded?.(error)) throw tooMany(error);
    throw error;
  }
}

/** Core's plan in the wire's names. */
function previewData(plan: KindDraftPlan): PreviewData {
  const { fields, path, sections } = plan.candidateKind;
  return {
    kind: plan.type,
    documentId: plan.candidateDoc.id,
    redraft: plan.redraftOver !== undefined,
    instances: plan.stats.count,
    warningsAfterApply: plan.warnings,
    candidate: {
      required: [...fields.required],
      optional: [...fields.optional],
      ...(Object.keys(fields.values).length > 0 ? { values: structuredClone(fields.values) } : {}),
      ...(path === undefined ? {} : { path }),
      ...(sections !== undefined && sections.length > 0 ? { sections: [...sections] } : {}),
    },
    ...(plan.catalog ? { catalog: { recipe: plan.catalog.recipeId, siblings: [...plan.catalog.siblings] } } : {}),
    ...(plan.replacesProse.length > 0 ? { replacesProse: plan.replacesProse.map((row) => ({ ...row })) } : {}),
    ...(plan.replacesFields.length > 0 ? { replacesFields: plan.replacesFields.map((row) => ({ ...row })) } : {}),
    promotions: draftPromotions(plan.candidateKind, plan.stats).map((row) => ({
      declaration: row.declaration,
      present: plan.stats.count - row.warnings_if_added,
      warningsIfAdded: row.warnings_if_added,
    })),
    planToken: plan.token,
  };
}

/** Links the replaced body carried that the new one does not, as a write reports links. */
function dropped(links: readonly { to: string }[]): ApplyData["droppedLinks"] {
  if (links.length === 0) return undefined;
  const distinct = [...new Set(links.map((link) => link.to))];
  const targets = distinct.filter((to) => fits(to)).slice(0, 16);
  return { count: links.length, targets, truncated: targets.length !== distinct.length };
}

export const kindsPreviewDraft = defineOperation(kindsPreviewDraftContract, async (ports: KindDraftPorts, input, context) => {
  if (input.kind.trim() !== input.kind) throw new OperationRefusal("invalid_input", KIND_MESSAGE);
  if (isReservedGovernedType(input.kind)) throw new OperationRefusal("invalid_input", RESERVED_MESSAGE);
  return previewData(await draftPlan(ports.store, input.kind, ports, context, false));
});

export const kindsApplyDraft = defineOperation(kindsApplyDraftContract, async (ports: KindDraftApplyPorts, input, context) => {
  const { store, actor } = ports;
  if (input.kind.trim() !== input.kind) throw invalidInput("kind", KIND_MESSAGE);
  if (isReservedGovernedType(input.kind)) throw invalidInput("kind", RESERVED_MESSAGE);
  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  let redraft = false;
  try {
    stillActive(context);
    // The plan made again from the bundle as it is: the token binds what the preview showed.
    const plan = await draftPlan(backend, input.kind, ports, context, true);
    registry = plan.registry;
    redraft = plan.redraftOver !== undefined;
    const prepared = prepareKindDraftMutation({ root: "/", backend }, plan, input.planToken, {
      ...(actor === undefined ? {} : { actor }),
      now: writeClock(ports, context),
    });
    const result = await mutateDocument({ ...prepared.options, ...recordedProducer(ports, plan.okfVersion) });
    await reportSaved(ports, { ...result, edition: plan.okfVersion });
    const saved = parseConventionDoc(result.doc, { okfVersion: plan.okfVersion });
    const data: ApplyData = {
      kind: plan.type,
      documentId: plan.candidateDoc.id,
      version: result.version,
      changed: result.changed,
      warningsAfterApply: saved.ok ? warningsAfterApply(saved.kind, plan.instances) : plan.warnings,
    };
    const links = result.changed ? dropped(prepared.droppedLinks) : undefined;
    if (links) data.droppedLinks = links;
    if (!result.changed || !saved.ok) return data;
    // What each previewed document already failed under the saved Kind was measured and accepted.
    const planned = new Map(plan.instances.map((doc) => [doc.id, doc]));
    const measured = frontmatterFindings(saved.kind);
    const prior: PriorFindings = (doc) => {
      const was = planned.get(doc.id);
      return was ? measured(was) : [];
    };
    const restricted = new Set([...Object.keys(saved.kind.fields.values), ...Object.keys(saved.kind.fields.types ?? {})]);
    const room =
      kindsApplyDraftContract.maximumOutputBytes -
      canonicalJsonByteLength({ ok: true, operationId: kindsApplyDraftContract.id, data: { ...data, warnings: [] } });
    const warnings = await recheck(backend, saved.kind, restricted, prior, ports, context, room);
    return warnings ? { ...data, warnings } : data;
  } catch (error) {
    if (error instanceof KindAuthoringError) throw authoringRefusal(error, true);
    throw writeRefusal(kindsApplyDraftContract, error, {
      started: started(),
      registry,
      conflict: redraft ? "version_conflict" : "document_exists",
    });
  }
});
