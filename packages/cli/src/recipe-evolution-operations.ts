// The CLI door for recipe evolution: `recipe evolve` runs the `recipes.preview-evolution.v1` and
// `recipes.apply-evolution.v1` operations over the local bundle, then presents their answers in the
// receipt shape this command has always printed (Core's plan and apply result, snake_case).
//
// The CLI resolves the recipe itself (its sources include folders and plugins on this machine, and
// a hosted checkout refuses some recipes before the bundle is read), then offers the operation that
// one recipe. A refusal keeps Core's failure as its cause, so every CLI code, message and detail
// stays the one `classifyBundleError` has always given.
import { randomUUID } from "node:crypto";
import type { RecipeEvolutionApplyResult, RecipeEvolutionPlan } from "@superbee/core/recipe-lifecycle";
import type { LoadedRecipe } from "@superbee/core/recipes";
import type { StorageBackend } from "@superbee/core/storage";
import {
  OperationRefusal,
  parseInput,
  recipesApplyEvolution,
  recipesPreviewEvolution,
  runParsed,
  seal,
  type Operation,
  type OperationContext,
  type RecipeEvolutionPorts,
  type RefusalAnswer,
} from "@superbee/operations";
import type { z } from "zod";
import { CliError, classifyBundleError } from "./errors.js";

type PlanData = z.output<typeof recipesPreviewEvolution.data>;
type ApplyData = z.output<typeof recipesApplyEvolution.data>;

/** A local command has no deadline and no other caller to cancel it. */
function localContext(): OperationContext {
  return { requestId: randomUUID(), now: new Date(), deadline: new Date(8.64e15), signal: new AbortController().signal };
}

function refusedError({ error }: RefusalAnswer, usage: string): CliError {
  if (error.code === "invalid_input") return new CliError("USAGE", usage);
  return new CliError("RUNTIME", error.message, { details: { code: error.code, ...(error.writeState ? { write_state: error.writeState } : {}) } });
}

async function run<I extends z.ZodObject, D extends z.ZodObject, P extends object>(
  operation: Operation<string, I, D, P, string>,
  ports: P,
  input: z.input<I>,
  usage: string,
): Promise<z.output<D>> {
  const context = localContext();
  const parsed = parseInput(operation, input, context);
  if (!parsed.ok) throw refusedError(parsed.answer, usage);
  let data: z.output<D>;
  try {
    data = await runParsed(operation, ports, parsed.input as z.output<I>, context);
  } catch (error) {
    throw classifyBundleError(error instanceof OperationRefusal && error.cause !== undefined ? error.cause : error);
  }
  const sealed = seal(operation, data, operation.write ? { saved: { code: operation.write.unknownOutcome } } : {});
  if (!sealed.ok) throw refusedError(sealed, usage);
  return sealed.data;
}

const offering = (reference: string, recipe: LoadedRecipe): RecipeEvolutionPorts["recipeSources"] => [
  { kind: "files", resolve: async (ref) => (ref === reference ? { ok: true, recipe } : null) },
];

export async function previewRecipeEvolution(store: StorageBackend, reference: string, recipe: LoadedRecipe): Promise<RecipeEvolutionPlan> {
  const data = await run(
    recipesPreviewEvolution,
    { store, recipeSources: offering(reference, recipe) },
    { recipe: reference },
    "the recipe reference is longer than 1024 bytes",
  );
  return planReceipt(data);
}

export async function applyRecipeEvolutionPlan(
  store: StorageBackend,
  reference: string,
  recipe: LoadedRecipe,
  planToken: string,
  actor: string | undefined,
): Promise<RecipeEvolutionApplyResult> {
  const data = await run(
    recipesApplyEvolution,
    { store, recipeSources: offering(reference, recipe), ...(actor === undefined ? {} : { actor }) },
    { recipe: reference, planToken },
    "--apply requires the exact plan_token a 'recipe evolve' plan printed (sha256:<64 hex digits>)",
  );
  return applyReceipt(data);
}

/** The operation's plan as Core states it, key for key, which is what this command prints. */
export function planReceipt(data: PlanData): RecipeEvolutionPlan {
  const versions = (row: { expectedVersion: string | null; desiredVersion: string }) => ({
    expected_version: row.expectedVersion,
    desired_version: row.desiredVersion,
  });
  return {
    recipe: "evolution plan",
    id: data.id,
    version: data.version,
    source: data.source,
    okf_version: data.okfVersion,
    ready: data.ready,
    changed: data.changed,
    writes: data.writes,
    plan_token: data.planToken,
    definitions: data.definitions.map((row) => ({
      id: row.id,
      governs: row.governs,
      action: row.action,
      stamp: row.stamp,
      ...versions(row),
      added_paths: row.addedPaths,
      ...(row.descriptionReplacements ? { description_replacements: row.descriptionReplacements } : {}),
    })),
    ...(data.orphanedDefinitions ? { orphaned_definitions: data.orphanedDefinitions } : {}),
    ...(data.referenceAssets
      ? {
          reference_assets: {
            rows: data.referenceAssets.rows.map((row) => ({ id: row.id, action: row.action, stamp: row.stamp, ...versions(row) })),
            counts: {
              updates: data.referenceAssets.counts.updates,
              stamp_writes: data.referenceAssets.counts.stampWrites,
              unchanged: data.referenceAssets.counts.unchanged,
              missing: data.referenceAssets.counts.missing,
            },
          },
        }
      : {}),
    counts: {
      definitions: data.counts.definitions,
      updates: data.counts.updates,
      stamp_writes: data.counts.stampWrites,
      unchanged: data.counts.unchanged,
      missing: data.counts.missing,
      instances_checked: data.counts.instancesChecked,
      blockers: data.counts.blockers,
    },
    blockers: data.blockers,
  };
}

const STATUS = { evolved: "evolved", stamped: "stamped", already_current: "already current" } as const;

/** The operation's apply answer as Core states it, key for key. */
export function applyReceipt(data: ApplyData): RecipeEvolutionApplyResult {
  return {
    recipe: STATUS[data.status],
    id: data.id,
    version: data.version,
    source: data.source,
    changed: data.changed,
    plan_token: data.planToken,
    definitions: data.definitions.map((row) => ({ ...row })),
    ...(data.orphanedDefinitions ? { orphaned_definitions: data.orphanedDefinitions } : {}),
    ...(data.referenceAssets
      ? {
          reference_assets: {
            rows: data.referenceAssets.rows.map(({ id, ...row }) => ({ id, asset_kind: "reference" as const, ...row })),
            counts: { ...data.referenceAssets.counts },
          },
        }
      : {}),
    counts: { ...data.counts },
  };
}
