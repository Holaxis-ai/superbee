/**
 * `recipes.preview-evolution.v1` and `recipes.apply-evolution.v1`: Core's recipe evolution, over a
 * store and the recipe sources a door offers.
 *
 * Core plans, binds the plan token, writes each target with an exact-version compare-and-swap and
 * checks the bundle again afterwards. A door that commits a set of writes at once passes
 * `commitSet`: Core then prepares every planned write first and the door saves them together, so the
 * bundle's Kinds are never left half evolved. This module resolves the recipe, keeps the request's
 * deadline and cancellation across every store call, says on the wire what an apply did and did not
 * write, and keeps each Core failure as the refusal's `cause` for a door that presents its own errors.
 */
import {
  RecipeEvolutionBlocked,
  RecipeEvolutionInterrupted,
  RecipeEvolutionPlanChanged,
  RecipeEvolutionPostcondition,
  RecipeInputError,
  applyRecipeEvolution,
  planRecipeEvolution,
  type DocumentSetCommit,
  type RecipeEvolutionApplyResult,
  type RecipeEvolutionCompletedDefinition,
  type RecipeEvolutionPlan,
} from "@superbee/core/recipe-lifecycle";
import { resolveRecipe, type RecipeSource } from "@superbee/core/recipe-sources";
import type { LoadResult, LoadedRecipe } from "@superbee/core/recipes";
import { InvalidInputError, MalformedDocumentError, VersionConflict, type StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import {
  RECIPE_EVOLUTION_MAX_BLOCKERS,
  recipesApplyEvolutionContract,
  recipesPreviewEvolutionContract,
} from "./recipes-evolution-contract.js";
import { OperationRefusal, defineOperation, type OperationContext } from "./operation.js";
import { OperationStopped, checkActive, engineRefusal } from "./run.js";

export interface RecipeEvolutionPorts {
  /** The bundle, already scoped to the caller. */
  readonly store: StorageBackend;
  /** Core's recipe sources, asked in order; the first that addresses the reference answers. The
   * door decides which it offers: built-ins anywhere, a folder or a plugin only where the caller
   * is on the same machine. */
  readonly recipeSources: readonly RecipeSource[];
  /** True for an error the door's store throws when a read passes the door's own bound; such a
   * failure answers `result_too_large` instead of `internal_error`. */
  readonly readLimitExceeded?: (error: unknown) => boolean;
}

export interface RecipeEvolutionApplyPorts extends RecipeEvolutionPorts {
  /** Who the writes are attributed to, as the door admitted the caller. Absent: Core's default. */
  readonly actor?: string;
  /**
   * Saves the whole planned set at once, or nothing: each write is the document as it is to be
   * stored and the version it replaces. It answers each new version, in order, and a store that
   * reads the bundle after the commit, through which the apply checks the bundle again. A
   * `VersionConflict` says a target moved; an `OperationRefusal` (a scope, capacity or
   * compatibility refusal, say) passes to the caller as it is, `not_applied` unless it names its
   * own `writeState`; any other failure, whatever its type, is an unknown outcome. The writes name
   * no writer: the door attributes the set to the caller it admitted, as `actor` says. Absent:
   * each target is written through `store` in turn.
   */
  readonly commitSet?: DocumentSetCommit;
}

type PlanData = z.output<typeof recipesPreviewEvolutionContract.data>;
type ApplyData = z.output<typeof recipesApplyEvolutionContract.data>;

async function recipeFor(sources: readonly RecipeSource[], reference: string): Promise<LoadedRecipe> {
  let loaded: LoadResult;
  try {
    loaded = await resolveRecipe(reference, sources);
  } catch (error) {
    // A recipe file that does not parse is the recipe's failure, not the bundle's.
    if (error instanceof MalformedDocumentError) throw new OperationRefusal("recipe_invalid", error.message, undefined, { cause: error });
    throw error;
  }
  if (loaded.ok) return loaded.recipe;
  throw new OperationRefusal(
    loaded.error.code === "RECIPE_NOT_FOUND" ? "recipe_not_found" : "recipe_invalid",
    loaded.error.message,
    undefined,
    { cause: loaded.error },
  );
}

/** The store, stopping the request at its deadline or cancellation before every call. Evolution
 * reads every document when a Kind changes, so the request's own bound is what limits it. */
function guarded(store: StorageBackend, context: OperationContext): StorageBackend {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        checkActive(context);
        return value.apply(target, args);
      };
    },
  });
}

const bundleOf = (store: StorageBackend, context: OperationContext) => ({ root: "/bound-bundle", backend: guarded(store, context) });

function recipeLifecycleRefusal(error: unknown, readLimitExceeded?: (error: unknown) => boolean): never {
  if (error instanceof RecipeInputError) throw new OperationRefusal("recipe_invalid", error.message, undefined, { cause: error });
  if (readLimitExceeded?.(error)) throw new OperationRefusal("result_too_large", undefined, undefined, { cause: error });
  throw error;
}

/** Core's plan in the wire's names, at most `RECIPE_EVOLUTION_MAX_BLOCKERS` blockers. */
function planData(plan: RecipeEvolutionPlan): PlanData {
  const versions = (row: { expected_version: string | null; desired_version: string }) => ({
    expectedVersion: row.expected_version,
    desiredVersion: row.desired_version,
  });
  return {
    id: plan.id,
    version: plan.version,
    source: plan.source,
    okfVersion: plan.okf_version as PlanData["okfVersion"],
    ready: plan.ready,
    changed: plan.changed,
    writes: plan.writes,
    planToken: plan.plan_token,
    definitions: plan.definitions.map((row) => ({
      id: row.id,
      governs: row.governs,
      action: row.action,
      stamp: row.stamp,
      ...versions(row),
      addedPaths: row.added_paths,
      ...(row.description_replacements ? { descriptionReplacements: row.description_replacements } : {}),
    })),
    ...(plan.orphaned_definitions ? { orphanedDefinitions: plan.orphaned_definitions } : {}),
    ...(plan.reference_assets
      ? {
          referenceAssets: {
            rows: plan.reference_assets.rows.map((row) => ({ id: row.id, action: row.action, stamp: row.stamp, ...versions(row) })),
            counts: {
              updates: plan.reference_assets.counts.updates,
              stampWrites: plan.reference_assets.counts.stamp_writes,
              unchanged: plan.reference_assets.counts.unchanged,
              missing: plan.reference_assets.counts.missing,
            },
          },
        }
      : {}),
    counts: {
      definitions: plan.counts.definitions,
      updates: plan.counts.updates,
      stampWrites: plan.counts.stamp_writes,
      unchanged: plan.counts.unchanged,
      missing: plan.counts.missing,
      instancesChecked: plan.counts.instances_checked,
      blockers: plan.counts.blockers,
    },
    blockers: plan.blockers.slice(0, RECIPE_EVOLUTION_MAX_BLOCKERS),
  };
}

const writtenRow = (row: RecipeEvolutionCompletedDefinition) => ({
  id: row.id,
  changed: row.changed,
  stamped: row.stamped,
  version: row.version,
});

const STATUS = { evolved: "evolved", stamped: "stamped", "already current": "already_current" } as const;

/** Core's apply result in the wire's names. */
function applyData(result: RecipeEvolutionApplyResult): ApplyData {
  return {
    status: STATUS[result.recipe],
    id: result.id,
    version: result.version,
    source: result.source,
    changed: result.changed,
    planToken: result.plan_token,
    definitions: result.definitions.map(writtenRow),
    ...(result.orphaned_definitions ? { orphanedDefinitions: result.orphaned_definitions } : {}),
    ...(result.reference_assets
      ? { referenceAssets: { rows: result.reference_assets.rows.map(writtenRow), counts: { ...result.reference_assets.counts } } }
      : {}),
    counts: { ...result.counts },
  };
}

/** The targets an apply wrote, out of the ones Core handled. */
const writtenRows = (rows: readonly RecipeEvolutionCompletedDefinition[]) =>
  rows.filter((row) => row.stamped).map((row) => ({ ...writtenRow(row), ...(row.asset_kind ? { assetKind: row.asset_kind } : {}) }));

function causeOf<T>(error: unknown, type: abstract new (...args: never[]) => T): T | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth += 1) {
    if (current instanceof type) return current;
  }
  return undefined;
}

const APPLY_REFUSALS: readonly string[] = recipesApplyEvolutionContract.refusals;

/**
 * A failure the apply knows came before its first write: the same refusal, saying `not_applied`.
 * Core's apply writes only inside its write loop (or the set commit) and its postcondition, which it
 * wraps, so anything else it throws came from its first plan or, with a set commit, from preparing
 * the set. A read past the door's bound answers `result_too_large`.
 */
function beforeWriting(error: unknown, readLimitExceeded?: (error: unknown) => boolean): OperationRefusal {
  const notApplied = { writeState: "not_applied" };
  if (error instanceof OperationRefusal) {
    return new OperationRefusal(error.code, error.answerMessage, { ...error.details, ...notApplied }, { cause: error.cause ?? error });
  }
  const engine = engineRefusal(error);
  const code =
    error instanceof OperationStopped
      ? error.code
      : engine && APPLY_REFUSALS.includes(engine)
        ? engine
        : readLimitExceeded?.(error)
          ? "result_too_large"
          : "internal_error";
  return new OperationRefusal(code, undefined, notApplied, { cause: error });
}

/**
 * The refusal for a failure of Core's apply, saying what was written. Core's own refusals before
 * the first write (a stale token, a blocked plan) wrote nothing. Once writing, Core stops at the
 * first failed target and reports what it handled: a lost compare-and-swap or a refused write left
 * that target unwritten, so the state is known; any other failure may have saved it. Core's
 * `completed` also lists targets the plan left alone; only the ones this apply wrote count. The
 * door's own refusal at its store or its set commit, before it saved that write, passes as it is.
 */
function applyRefusal(error: unknown, readLimitExceeded?: (error: unknown) => boolean): OperationRefusal {
  const refuse = (code: string, details: Record<string, unknown>, message?: string) =>
    new OperationRefusal(code, message, details, { cause: error });
  if (error instanceof RecipeEvolutionPlanChanged) return refuse("version_conflict", { writeState: "not_applied" });
  if (error instanceof RecipeEvolutionBlocked) return refuse("plan_blocked", { writeState: "not_applied" });
  if (error instanceof RecipeEvolutionInterrupted) {
    const completed = writtenRows(error.completed);
    const progress = { completed, pending: [...error.pending] };
    const known = { writeState: completed.length > 0 ? "partial" : "not_applied", ...progress };
    if (error.reason === "race" || error.reason === "edition_changed")
      return refuse("version_conflict", known, "The bundle changed while the plan was being applied. Preview the recipe again.");
    if (error.reason === "write_policy") return refuse("write_rejected", known);
    // The door's refusal describes its one write (or its set commit). With nothing written before
    // it, it passes as it is; after earlier targets were written, their state and lists win.
    const door = error.cause instanceof OperationRefusal ? error.cause : undefined;
    if (door) {
      if (completed.length === 0 && door.details?.writeState !== undefined) return door;
      const details =
        completed.length === 0
          ? { ...known, ...door.details }
          : { ...door.details, ...known, ...(door.details?.writeState === "unknown" ? { writeState: "unknown" } : {}) };
      return new OperationRefusal(door.code, door.answerMessage, details, { cause: door.cause });
    }
    // The guarded store stopped the request before the call, so that target was not written.
    const stopped = causeOf(error.cause, OperationStopped);
    if (stopped) return refuse(stopped.code, known);
    // Core refuses an actor it cannot record before writing anything for that target.
    if (causeOf(error.cause, InvalidInputError)) return refuse("write_rejected", known);
    return refuse("write_outcome_unknown", { writeState: "unknown", ...progress });
  }
  if (error instanceof RecipeEvolutionPostcondition) {
    return refuse("postcondition_failed", {
      writeState: "applied",
      completed: writtenRows(error.completed),
      pending: [],
      reason: error.reason,
    });
  }
  if (error instanceof RecipeInputError) return beforeWriting(new OperationRefusal("recipe_invalid", error.message, undefined, { cause: error }));
  return beforeWriting(error, readLimitExceeded);
}

export const recipesPreviewEvolution = defineOperation(
  recipesPreviewEvolutionContract,
  async ({ store, recipeSources, readLimitExceeded }: RecipeEvolutionPorts, input, context) => {
    const recipe = await recipeFor(recipeSources, input.recipe);
    checkActive(context);
    const plan = await planRecipeEvolution(bundleOf(store, context), recipe).catch((error: unknown) =>
      recipeLifecycleRefusal(error, readLimitExceeded),
    );
    return planData(plan);
  },
);

export const recipesApplyEvolution = defineOperation(
  recipesApplyEvolutionContract,
  async ({ store, recipeSources, actor, commitSet, readLimitExceeded }: RecipeEvolutionApplyPorts, input, context) => {
    let recipe: LoadedRecipe;
    try {
      recipe = await recipeFor(recipeSources, input.recipe);
      checkActive(context);
    } catch (error) {
      throw beforeWriting(error, readLimitExceeded);
    }
    // The door's commit, stopping the request at its deadline or cancellation before it saves, and
    // reading the bundle afterwards under the same watch. Only a lost race or the door's own
    // refusal says nothing was saved; any other failure, whatever its type, may have saved the set.
    const commit: DocumentSetCommit | undefined =
      commitSet &&
      (async (writes) => {
        try {
          checkActive(context);
        } catch (error) {
          throw error instanceof OperationStopped ? new OperationRefusal(error.code, undefined, undefined, { cause: error }) : error;
        }
        let committed: Awaited<ReturnType<DocumentSetCommit>>;
        try {
          committed = await commitSet(writes);
        } catch (error) {
          if (error instanceof VersionConflict || error instanceof OperationRefusal) throw error;
          const progress = { completed: [], pending: writes.map((write) => write.doc.id) };
          throw new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown", ...progress }, { cause: error });
        }
        return { versions: committed.versions, after: guarded(committed.after, context) };
      });
    let result: RecipeEvolutionApplyResult;
    try {
      result = await applyRecipeEvolution(bundleOf(store, context), recipe, input.planToken, {
        ...(actor === undefined ? {} : { actor }),
        ...(commit === undefined ? {} : { commit }),
      });
    } catch (error) {
      throw applyRefusal(error, readLimitExceeded);
    }
    // Core has written and checked the bundle. A failure from here on cannot say nothing was saved.
    try {
      return applyData(result);
    } catch (error) {
      throw new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown" }, { cause: error });
    }
  },
);
