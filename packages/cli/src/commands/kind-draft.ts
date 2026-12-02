// `kind draft "<Type>"` / `kind dismiss "<Type>"` — the creation and decline halves of
// agent-proposed Kinds (design: designs/agent-proposed-kinds, PR 1).
//
// Both run the shared operations (`@superbee/operations`), as every door does:
// - `draft` without `--apply` is `kinds.preview-draft.v1`, read-only: the candidate inferred from
//   the type's existing instances (or the builtin definition for a catalog-covered type), the
//   MEASURED post-apply warning count, each priced promotion, and one exact apply command bound to
//   the plan token. `--apply` is `kinds.apply-draft.v1`: it makes the plan again and refuses on
//   any drift, then checks the instances once more after the save.
// - `dismiss` creates a DECLARATION-FREE convention (`governs` only) recording a deliberate human
//   decline with `documents.create.v1` and the local door's Convention rule, its text Core's; it
//   durably silences every proactive channel on every synced machine, and its body names drafting
//   a Kind as the priced reopen route. A type already declined is refused as already existing.
//
// What these store is Core's text, which names no door. Commands go only in the receipt this door
// prints (`apply`, `reopen`, `help`), each with the `--dir` the command ran with, so it runs as
// printed.
import { backendFor } from "@superbee/core/bundle-ops";
import { DocumentReplaceRefusedError } from "@superbee/core/document-replace-rules";
import { KindAuthoringError, prepareKindDismissal } from "@superbee/core/kind-authoring";
import { VersionConflict } from "@superbee/core/storage";
import {
  KIND_DRAFT_MAX_INSTANCES,
  OperationRefusal,
  kindsApplyDraft,
  documentsCreate,
  isReservedGovernedType,
  kindsPreviewDraft,
  parseInput,
  runParsed,
  type Operation,
} from "@superbee/operations";
import type { z } from "zod";
import { openBundle } from "../bundle.js";
import { CliError, classifyBundleError } from "../errors.js";
import { cliInvocation } from "../invocation.js";
import { cliOperationContext, guardedForWrites, operationFailure } from "../local-operations.js";
import { commandFragment, commandQuoted, commandToken, type CommandText } from "../command-text.js";
import { render, resolveMode, type OutputFlags } from "../output.js";

export interface KindDraftFlags extends OutputFlags {
  dir?: string;
  actor?: string;
  apply?: string;
  reason?: string;
}

/** The `--dir` echo every emitted command carries (offers/recipes rows' pattern). */
function targetSuffix(values: Pick<KindDraftFlags, "dir">): CommandText {
  let suffix = commandFragment``;
  if (values.dir !== undefined) suffix = commandFragment`${suffix} --dir ${commandToken(values.dir)}`;
  return suffix;
}

/** Runs `operation` on `input` as the contract parses it; a refused input is the caller's to fix. */
async function run<I extends z.ZodObject, D extends z.ZodObject, P extends object>(
  operation: Operation<string, I, D, P, string>,
  ports: P,
  input: z.input<I>,
): Promise<z.output<D>> {
  const context = cliOperationContext();
  const parsed = parseInput(operation, input, context);
  if (!parsed.ok) {
    const issues = (parsed.answer.error.inputIssues as readonly { path: string }[] | undefined)?.map((issue) => issue.path) ?? [];
    throw new CliError("USAGE", `${parsed.answer.error.message}${issues.length > 0 ? ` (${issues.join(", ")})` : ""}`);
  }
  return runParsed(operation, ports, parsed.input, context);
}

/** The CLI error for an operation's refusal of a draft or a dismissal: Core's authoring refusal
 * worded with the command that recovers, a taken id, a redraft that lost its compare-and-swap,
 * the instance bound; anything else as the CLI words the failure behind it. */
function authoringCliError(error: unknown, type: string, values: KindDraftFlags): CliError {
  const inv = cliInvocation(), suffix = targetSuffix(values);
  const redraft = commandFragment`${inv} kind draft ${commandQuoted(type)}${suffix}`;
  const kinds = commandFragment`${inv} kinds${suffix}`;
  if (!(error instanceof OperationRefusal)) return classifyBundleError(error);
  const cause = error.cause;
  if (cause instanceof KindAuthoringError) {
    const id = cause.details.id;
    switch (cause.reason) {
      case "already-governed": {
        const governs = cause.type;
        const as = governs !== type ? ` (as '${governs}', a near-miss spelling)` : "";
        return new CliError("USAGE", `'${type}' is already governed by '${id}'${as} — the Kind exists; evolve it instead of drafting a second one`, { help: `${inv} kind field ${commandQuoted(governs)} add <name>${suffix}` });
      }
      case "no-instances": return new CliError("USAGE", `no documents of type '${type}' exist in this bundle — there is nothing to infer a Kind from`, { help: `${inv} list${suffix}` });
      case "plan-changed": return new CliError("STALE_HEAD", `kind draft plan changed (expected ${cause.details.expected}, current ${cause.details.current}); inspect a fresh plan before applying`, { details: { expected_plan: cause.details.expected, current_plan: cause.details.current }, help: redraft });
      case "edition-changed": return new CliError("STALE_HEAD", `the bundle format changed while applying the '${type}' draft — inspect a fresh plan before applying`, { help: redraft });
      case "redraft-changed": return new CliError("STALE_HEAD", `'${id}' is no longer a declaration-free convention governing '${type}' — inspect a fresh plan against the current bundle`, { help: redraft });
      case "dismiss-governed": return new CliError("USAGE", `'${type}' is governed by '${id}' — dismiss records a decline for an UNGOVERNED type; a declared Kind is a decision already made`, { help: kinds });
    }
  }
  if (error.code === "result_too_large") {
    return new CliError("USAGE", `'${type}' has more documents than a draft reads (${KIND_DRAFT_MAX_INSTANCES.toLocaleString("en-US")}); nothing was written`);
  }
  const documentId = cause instanceof VersionConflict ? cause.id : undefined;
  if (error.code === "document_exists") {
    // No governance claim without evidence: create-only sees only the conflict, and the occupying
    // doc may be a convention governing a DIFFERENT type (slug collision) rather than a
    // concurrently created Kind for this one.
    return new CliError(
      "ALREADY_EXISTS",
      `'${documentId ?? "the definition's id"}' already exists — created concurrently, or the id is occupied by a convention governing a different type; nothing was written. Inspect the bundle's Kinds, then draft again`,
      { help: kinds },
    );
  }
  if (error.code === "version_conflict" && documentId !== undefined) {
    return new CliError("STALE_HEAD", `'${documentId}' changed during redraft. Inspect a fresh plan before applying.`, { help: redraft });
  }
  const failure = operationFailure(error);
  return failure instanceof CliError ? failure : classifyBundleError(failure);
}

export async function kindDraftCommand(
  type: string,
  values: KindDraftFlags,
  stdout: (s: string) => void,
): Promise<void> {
  const inv = cliInvocation();
  const suffix = targetSuffix(values);
  const bundle = await openBundle(values.dir);

  // Print the plan when nothing is to be applied.
  if (values.apply === undefined) {
    let plan;
    try {
      plan = await run(kindsPreviewDraft, { store: backendFor(bundle) }, { kind: type });
    } catch (error) {
      throw authoringCliError(error, type, values);
    }
    const candidate: Record<string, unknown> = {
      convention: plan.documentId,
      governs: plan.kind,
      required: plan.candidate.required,
      optional: plan.candidate.optional,
    };
    if (plan.candidate.path !== undefined) candidate.path = plan.candidate.path;
    if (plan.candidate.values !== undefined) candidate.values = plan.candidate.values;
    if (plan.candidate.sections !== undefined) candidate.sections = plan.candidate.sections;
    const receipt: Record<string, unknown> = {
      draft: plan.kind,
      instances: plan.instances,
      warnings_after_apply: plan.warningsAfterApply,
      candidate,
    };
    if (plan.catalog) {
      receipt.catalog = plan.catalog.recipe;
      if (plan.catalog.siblings.length > 0) {
        receipt.catalog_note =
          `recipe '${plan.catalog.recipe}' also defines ${plan.catalog.siblings.join(", ")}; ` +
          `'${inv} recipe evolve ${commandToken(plan.catalog.recipe)}${suffix}' completes it`;
      }
    }
    if (plan.redraft) receipt.redrafts = plan.documentId;
    if (plan.replacesProse) receipt.replaces_prose = plan.replacesProse;
    if (plan.replacesFields) receipt.replaces_fields = plan.replacesFields;
    if (plan.promotions.length > 0) {
      receipt.promotions = plan.promotions.map((row) => ({
        declaration: row.declaration,
        present: `${row.present}/${plan.instances}`,
        warnings_if_added: row.warningsIfAdded,
      }));
    }
    const applies = plan.redraft
      ? `apply rewrites '${plan.documentId}' as drafted, keeping its title and every frontmatter key the draft does not own`
      : "apply creates the Kind as drafted";
    const replaced = plan.replacesProse || plan.replacesFields
      ? `; it overwrites the current values under replaces_prose and replaces_fields, so restore anything worth keeping with '${inv} doc update ${commandToken(plan.documentId)}${suffix}' after apply`
      : "";
    receipt.note = `${applies}${replaced}; promotions are separate follow-ups via '${inv} kind field ${commandQuoted(plan.kind)} add <name> --required${suffix}'`;
    receipt.plan_token = plan.planToken;
    // O1 (design appendix): these exact bytes — the --dir echo and the acceptance-gate
    // comment — are load-bearing for skill-less agents and pinned by test. The gate must sit
    // beside the command an agent would copy, not only in skill prose.
    receipt.apply = `${inv} kind draft ${commandQuoted(plan.kind)} --apply ${commandToken(plan.planToken)}${suffix}   # after the human accepts`;
    stdout(render(receipt, resolveMode(values)));
    return;
  }

  // Apply: the operation makes the plan again and saves it only if the token still matches.
  let applied;
  try {
    applied = await run(
      kindsApplyDraft,
      { store: backendFor(guardedForWrites(bundle)), ...(values.actor ? { actor: values.actor.trim() } : {}) },
      { kind: type, planToken: values.apply },
    );
  } catch (error) {
    throw authoringCliError(error, type, values);
  }
  const receipt: Record<string, unknown> = {
    draft: applied.kind,
    applied: true,
    convention: applied.documentId,
    changed: applied.changed,
    version: applied.version,
    warnings_after_apply: applied.warningsAfterApply,
  };
  // The O4 wholesale replacement is permitted, not silent: name every outbound link target the
  // dismissal record carried that the accepted schema's body does not, so the caller can re-add it.
  if (applied.droppedLinks) receipt.dropped_links = applied.droppedLinks.targets;
  if (applied.warnings) {
    receipt.instance_warnings = applied.warnings.map((warning) => ({
      code: warning.code,
      documents: [...new Set((warning.definitionDetails?.findings ?? []).flatMap((finding) => finding.instances?.ids ?? []))],
    }));
  }
  receipt.help = [`${inv} kinds${suffix}`];
  stdout(render(receipt, resolveMode(values)));
}

export async function kindDismissCommand(
  type: string,
  values: KindDraftFlags,
  stdout: (s: string) => void,
): Promise<void> {
  const inv = cliInvocation();
  const suffix = targetSuffix(values);
  const bundle = await openBundle(values.dir);
  const reopen = commandFragment`${inv} kind draft ${commandQuoted(type)}${suffix}`;
  if (isReservedGovernedType(type)) {
    throw new CliError("USAGE", `'${type}' is one of the model's own types (Convention, Connector, View, Site); a decline is never recorded for it`);
  }
  // Core's decline text for this type, built here: the record is an ordinary new Convention.
  let prepared;
  try {
    prepared = await prepareKindDismissal(bundle, type, values.reason === undefined ? {} : { reason: values.reason });
  } catch (error) {
    if (error instanceof KindAuthoringError) throw authoringCliError(new OperationRefusal("kind_governed", undefined, undefined, { cause: error }), type, values);
    throw error;
  }
  if (!prepared.options?.buildCandidate) {
    throw new CliError("ALREADY_EXISTS", `'${type}' is already declined by '${prepared.id}'; nothing was written. Reopen it by drafting a Kind`, { help: reopen });
  }
  const candidate = await prepared.options.buildCandidate(undefined, {} as never);
  // `documents.create.v1` with the local door's Convention rule: no second Kind for a type a Kind
  // governs under any near-miss spelling, and none for the model's own types.
  let created;
  try {
    created = await run(
      documentsCreate,
      {
        store: backendFor(guardedForWrites(bundle)),
        rules: ["convention_schema"] as const,
        ...(values.actor ? { actor: values.actor.trim() } : {}),
      },
      { documentId: prepared.id, expectAbsent: true, frontmatter: candidate.frontmatter, body: candidate.body },
    );
  } catch (error) {
    const cause = error instanceof OperationRefusal ? error.cause : undefined;
    if (cause instanceof DocumentReplaceRefusedError && cause.refusal.reason === "convention_overwrite") {
      const governs = cause.refusal.governs;
      throw new CliError("USAGE", `'${type}' is governed by '${cause.refusal.id}'${governs !== undefined && governs !== type ? ` (as '${governs}')` : ""} — dismiss records a decline for an UNGOVERNED type; nothing was written`, { help: commandFragment`${inv} kinds${suffix}` });
    }
    throw authoringCliError(error, type, values);
  }
  stdout(
    render(
      {
        dismissed: type,
        convention: created.documentId,
        changed: created.changed,
        version: created.version,
        ...(prepared.catalog ? { catalog: prepared.catalog.recipeId } : {}),
        reopen,
        help: [`${inv} kinds${suffix}`],
      },
      resolveMode(values),
    ),
  );
}
