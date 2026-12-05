// The CLI door for `recipe add`: the recipe it loaded is installed through
// `recipes.preview-install.v1` then `recipes.apply-install.v1` over the local bundle, and the
// command prints Core's whole install result, as it always has.
//
// The command resolves the recipe itself (built-ins, plugins and, because a person typed it, a
// folder path or a verified index entry), then offers the operations that one recipe only. The
// operations doors (`localBundlePorts`, the tools, `op run`) never get this source: they name
// recipes through `operationsDoorRecipeSources()`.
//
// The door installs as every door does: a document this recipe wrote at an older version is kept
// for `recipe evolve`, and any other different document at a target stops the install before it
// writes. Core's result comes back through `onInstalled`. A refusal keeps Core's failure (or the
// checkout guard's) as its cause, so its CLI code and message stay the ones `classifyBundleError`
// gives.
import type { Bundle } from "@superbee/core";
import { backendFor, readBundleEdition } from "@superbee/core/bundle-ops";
import { resolveOkfAuthoringVersion } from "@superbee/core/okf-authoring";
import { prepareRecipeInstall, RecipeLifecycleError, type RecipeInstallResult } from "@superbee/core/recipe-lifecycle";
import type { LoadedRecipe } from "@superbee/core/recipes";
import {
  OperationRefusal,
  recipesApplyInstall,
  recipesPreviewInstall,
  type RecipeInstallApplyPorts,
} from "@superbee/operations";
import { CliError, classifyBundleError } from "./errors.js";
import { guardedForWrites, operationFailure, runWhole, type RefusalWords } from "./local-operations.js";

/** A preview and its apply race other writers; a lost race plans again, as often as this. */
const ATTEMPTS = 5;

/** The failure behind a refusal (Core's error, or the checkout guard's), worded as the CLI words it. */
const said: RefusalWords = (refused, { thrown, error }) => {
  let current = thrown ? error : refused;
  while (current instanceof OperationRefusal && current.cause !== undefined) current = current.cause;
  return classifyBundleError(operationFailure(current));
};

/** A lost race: the bundle moved between the preview and the apply. Core's own refusals of the
 * recipe (a View or Reference that differs, say) are not races. */
function lostRace(error: unknown): boolean {
  if (!(error instanceof OperationRefusal) || error.code !== "version_conflict") return false;
  let current: unknown = error;
  while (current instanceof Error && current.cause !== undefined) current = current.cause;
  return !(current instanceof RecipeLifecycleError);
}

/**
 * Installs `recipe` into `bundle` through the install operations and answers Core's result. Core's
 * own checks that need no target read run first, in Core's order and words: the bundle's edition
 * (the command's read, `edition`, else read here), then preparing the recipe for it. The operations read the edition
 * again: a preview and its apply are compared by their plan token.
 */
export async function installRecipeThroughOperations(
  bundle: Bundle,
  recipe: LoadedRecipe,
  actor: string | undefined,
  edition?: string,
): Promise<RecipeInstallResult> {
  try {
    const okfVersion = resolveOkfAuthoringVersion(edition ?? (await readBundleEdition(bundle)));
    prepareRecipeInstall(recipe, { okfVersion, now: new Date().toISOString() });
  } catch (error) {
    throw classifyBundleError(error);
  }

  const reference = recipe.id;
  let result: RecipeInstallResult | undefined;
  const ports: RecipeInstallApplyPorts = {
    store: backendFor(guardedForWrites(bundle)),
    recipeSources: [{ kind: "files", resolve: async (ref) => (ref === reference ? { ok: true, recipe } : null) }],
    onInstalled: (installed) => {
      result = installed;
    },
    ...(actor === undefined ? {} : { actor }),
  };
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    result = undefined;
    const plan = await runWhole(recipesPreviewInstall, ports, { recipe: reference }, said);
    // Nothing to create: Core's answer over the bundle as it is, unless the bundle moved meanwhile.
    if (plan.status === "already_installed") {
      if (result !== undefined) return result;
      continue;
    }
    if (plan.status === "blocked") {
      const conflicts = plan.targets.filter(({ action }) => action === "conflict").map(({ id }) => id);
      if (conflicts.length > 0)
        throw new CliError(
          "ALREADY_EXISTS",
          `recipe '${recipe.id}' cannot be installed: the bundle holds a different ${conflicts.join(", ")} (changed by hand, written by another recipe, or written by none); nothing was written`,
          {
            details: { blockers: plan.blockers, conflicts },
            help: "change or remove those documents so they match the recipe or are gone, then add the recipe again",
          },
        );
      throw new CliError("USAGE", `recipe '${recipe.id}' cannot be installed in this bundle (${plan.blockers.join(", ")}); nothing was written`, {
        details: { blockers: plan.blockers },
      });
    }
    let raced = false;
    try {
      const input = { recipe: reference, preparedAt: plan.preparedAt, planToken: plan.planToken! };
      await runWhole(recipesApplyInstall, ports, input, (refused, refusal) => ((raced = lostRace(refusal.error)), said(refused, refusal)));
    } catch (error) {
      if (raced) continue;
      throw error;
    }
    if (result !== undefined) return result;
  }
  throw new CliError("STALE_HEAD", `the bundle kept changing while recipe '${recipe.id}' was installed; run the command again`);
}
