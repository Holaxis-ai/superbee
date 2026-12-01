// `kind draft "<Type>"` / `kind dismiss "<Type>"` — the creation and decline halves of
// agent-proposed Kinds (design: designs/agent-proposed-kinds, PR 1).
//
// `draft` is READ-ONLY without `--apply`: it infers a candidate convention from the type's
// existing instances (or adopts the builtin definition verbatim for a catalog-covered type),
// MEASURES the post-apply warning count by validating every instance, prices each candidate
// promotion, and hands back one exact apply command bound to a state-bound plan token — the
// `recipe evolve` discipline. `--apply` recomputes the whole plan and refuses on any drift.
//
// `dismiss` records a deliberate human decline as a DECLARATION-FREE convention (`governs` only:
// zero validation obligations — core accepts an absent `fields:` without warning). The governs
// registration is what durably silences every proactive channel, on every synced machine; the
// record's body names drafting a Kind as the priced reopen route.
//
// What these commands store is Core's default prose, which names no door: any door performing the
// same action writes the same bytes. Commands go only in the receipt this door prints (`apply`,
// `reopen`, `help`).
import {
  KindAuthoringError, prepareKindDraft, prepareKindDraftMutation, prepareKindDismissal,
  appliedKindDraftWarnings, draftPromotions,
} from "@superbee/core/kind-authoring";
import { openBundle } from "../bundle.js";
import { CliError } from "../errors.js";
import { cliInvocation } from "../invocation.js";
import { commandFragment, commandQuoted, commandToken, type CommandText } from "../command-text.js";
import { mutationCliError, runMutation, type MutateResult, type MutationWording } from "../mutate.js";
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

/** Presentation-only mapping of core facts to the established CLI contract. */
function authoringCliError(error: unknown, type: string, values: KindDraftFlags): never {
  if (!(error instanceof KindAuthoringError)) throw error;
  const inv = cliInvocation(), suffix = targetSuffix(values), id = error.details.id;
  switch (error.reason) {
    case "already-governed": throw new CliError("USAGE", `'${type}' is already governed by '${id}' — the Kind exists; evolve it instead of drafting a second one`, { help: `${inv} kind field ${commandQuoted(type)} add <name>` });
    case "no-instances": throw new CliError("USAGE", `no documents of type '${type}' exist in this bundle — there is nothing to infer a Kind from`, { help: `${inv} list` });
    case "plan-changed": throw new CliError("STALE_HEAD", `kind draft plan changed (expected ${error.details.expected}, current ${error.details.current}); inspect a fresh plan before applying`, { details: { expected_plan: error.details.expected, current_plan: error.details.current }, help: `${inv} kind draft ${commandQuoted(type)}${suffix}` });
    case "edition-changed": throw new CliError("STALE_HEAD", `the bundle format changed while applying the '${type}' draft — rerun '${inv} kind draft ${commandQuoted(type)}'`, { help: `${inv} kind draft ${commandQuoted(type)}${suffix}` });
    case "redraft-changed": throw new CliError("STALE_HEAD", `'${id}' is no longer a declaration-free convention governing '${type}' — re-run '${inv} kind draft ${commandQuoted(type)}' against the current bundle`, { help: `${inv} kinds` });
    case "dismiss-governed": throw new CliError("USAGE", `'${type}' is governed by '${id}' — dismiss records a decline for an UNGOVERNED type; a declared Kind is a decision already made`, { help: `${inv} kinds` });
  }
}
async function authoringRead<T>(read: () => Promise<T> | T, type: string, values: KindDraftFlags): Promise<T> {
  try { return await read(); } catch (error) { return authoringCliError(error, type, values); }
}
/** The wording for a failed draft or dismissal write: Core's authoring refusals, then the mutation's. */
async function authoringWriteCliError(
  error: unknown,
  type: string,
  values: KindDraftFlags,
  wording: MutationWording,
): Promise<CliError> {
  if (error instanceof KindAuthoringError) return authoringCliError(error, type, values);
  return mutationCliError(error, wording);
}

export async function kindDraftCommand(
  type: string,
  values: KindDraftFlags,
  stdout: (s: string) => void,
): Promise<void> {
  const inv = cliInvocation();
  const suffix = targetSuffix(values);
  const bundle = await openBundle(values.dir);
  // Run: Core's read-only plan, its refusals worded next to the call.
  const plan = await authoringRead(() => prepareKindDraft(bundle, type), type, values);

  // Print the plan when nothing is to be applied.
  if (values.apply === undefined) {
    const candidate: Record<string, unknown> = {
      convention: plan.candidateDoc.id,
      governs: plan.type,
      required: plan.candidateKind.fields.required,
      optional: plan.candidateKind.fields.optional,
    };
    if (plan.candidateKind.path !== undefined) candidate.path = plan.candidateKind.path;
    if (Object.keys(plan.candidateKind.fields.values).length > 0) candidate.values = plan.candidateKind.fields.values;
    if (plan.candidateKind.sections !== undefined && plan.candidateKind.sections.length > 0) {
      candidate.sections = plan.candidateKind.sections;
    }
    const receipt: Record<string, unknown> = {
      draft: plan.type,
      instances: plan.stats.count,
      warnings_after_apply: plan.warnings,
      candidate,
    };
    if (plan.catalog) {
      receipt.catalog = plan.catalog.recipeId;
      if (plan.catalog.siblings.length > 0) {
        receipt.catalog_note =
          `recipe '${plan.catalog.recipeId}' also defines ${plan.catalog.siblings.join(", ")}; ` +
          `'${inv} recipe evolve ${commandToken(plan.catalog.recipeId)}' completes it`;
      }
    }
    if (plan.redraftOver) receipt.redrafts = plan.redraftOver.id;
    if (plan.replacesProse.length > 0) receipt.replaces_prose = plan.replacesProse;
    if (plan.replacesFields.length > 0) receipt.replaces_fields = plan.replacesFields;
    const promotions = draftPromotions(plan.candidateKind, plan.stats);
    if (promotions.length > 0) receipt.promotions = promotions;
    const applies = plan.redraftOver
      ? `apply rewrites '${plan.candidateDoc.id}' as drafted, keeping its title and every frontmatter key the draft does not own`
      : "apply creates the Kind as drafted";
    const replaced = plan.replacesProse.length > 0 || plan.replacesFields.length > 0
      ? `; it overwrites the current values under replaces_prose and replaces_fields, so restore anything worth keeping with '${inv} doc update ${commandToken(plan.candidateDoc.id)}' after apply`
      : "";
    receipt.note = `${applies}${replaced}; promotions are separate follow-ups via '${inv} kind field ${commandQuoted(plan.type)} add <name> --required'`;
    receipt.plan_token = plan.token;
    // O1 (design appendix): these exact bytes — the --dir echo and the acceptance-gate
    // comment — are load-bearing for skill-less agents and pinned by test. The gate must sit
    // beside the command an agent would copy, not only in skill prose.
    receipt.apply = `${inv} kind draft ${commandQuoted(plan.type)} --apply ${commandToken(plan.token)}${suffix}   # after the human accepts`;
    stdout(render(receipt, resolveMode(values)));
    return;
  }

  // Run: Core's guarded apply specification, written through the seam without wording.
  const prepared = await authoringRead(() => prepareKindDraftMutation(bundle, plan, values.apply!, { actor: values.actor?.trim() }), type, values);
  let result: MutateResult;
  try {
    result = await runMutation(prepared.options);
  } catch (error) {
    throw await authoringWriteCliError(error, type, values, {
      ...prepared.options,
      helpOnKindReject: `${inv} kinds`,
      errors: {
        staleHead: () => new CliError("STALE_HEAD", `'${plan.candidateDoc.id}' changed during redraft. Inspect a fresh plan before applying.`, {
          help: `${inv} kind draft ${commandQuoted(plan.type)}${suffix}`,
        }),
        // No governance claim without evidence (review F2): create-only sees only the conflict,
        // and the occupying doc may be a convention governing a DIFFERENT type (slug collision)
        // rather than a concurrently created Kind for this one.
        alreadyExists: () =>
          new CliError(
            "ALREADY_EXISTS",
            `'${plan.candidateDoc.id}' already exists — created concurrently, or the id is occupied by a ` +
              `convention governing a different type; nothing was written. Inspect '${inv} kinds', then ` +
              `re-run '${inv} kind draft ${commandQuoted(plan.type)}'`,
            { help: `${inv} kinds` },
          ),
      },
    });
  }

  // Print: the warnings the applied Kind leaves, measured after the write.
  const measured = await appliedKindDraftWarnings(bundle, plan);
  const droppedOnRedraft = prepared.droppedLinks;
  const receipt: Record<string, unknown> = {
    draft: plan.type,
    applied: true,
    convention: plan.candidateDoc.id,
    changed: result.changed,
    version: result.version,
    warnings_after_apply: measured,
  };
  // The O4 wholesale replacement is permitted, not silent: name every outbound link the dismissal
  // record carried that the accepted schema's body does not, so the caller can re-add it.
  if (result.changed && droppedOnRedraft.length > 0) {
    receipt.dropped_links = droppedOnRedraft.map((l) => ({ to: l.to, text: l.text, ...(l.bundle === undefined ? {} : { bundle: l.bundle }) }));
  }
  receipt.help = [`${inv} kinds`];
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
  // Run: Core's dismissal specification, its refusals worded next to the call.
  const prepared = await authoringRead(() => prepareKindDismissal(bundle, type, {
    actor: values.actor?.trim(),
    reason: values.reason,
  }), type, values);
  const { id, catalog } = prepared;
  if (!prepared.options) {
    stdout(render({ dismissed: type, convention: id, changed: false, help: [`${inv} kinds`] }, resolveMode(values)));
    return;
  }
  // Run: Core's declaration-free convention, written through the seam without wording.
  let result: MutateResult;
  try {
    result = await runMutation(prepared.options);
  } catch (error) {
    throw await authoringWriteCliError(error, type, values, {
      ...prepared.options,
      helpOnKindReject: `${inv} kinds`,
      errors: {
        alreadyExists: () =>
          new CliError(
            "ALREADY_EXISTS",
            `'${id}' already exists (it governs a different type) — pick the decline record's own id by hand via 'doc write', or inspect '${inv} kinds'`,
            { help: `${inv} kinds` },
          ),
      },
    });
  }

  // Print.
  stdout(
    render(
      {
        dismissed: type,
        convention: id,
        changed: result.changed,
        version: result.version,
        ...(catalog ? { catalog: catalog.recipeId } : {}),
        reopen: `${inv} kind draft ${commandQuoted(type)}${suffix}`,
        help: [`${inv} kinds`],
      },
      resolveMode(values),
    ),
  );
}
