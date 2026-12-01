import { MalformedDocumentError } from "@superbee/core";
import { resolveRecipe as resolveFromSources } from "@superbee/core/recipe-sources";
import type { LoadResult } from "@superbee/core/recipes";
import { CliError, frontmatterDetails } from "./errors.js";
import { registeredRecipe } from "./source-plugins.js";
import { builtinNames, builtinRecipeSource } from "./recipe-source-builtin.js";
import { filesRecipeSource } from "./recipe-source-filesystem.js";
import { looksLikeRecipePath } from "./recipe-ref.js";
import type { RecipeSource } from "./recipe-source-contract.js";

/** The default resolution order: registered source plugins, built-in names, then a filesystem path. */
export const DEFAULT_SOURCES: RecipeSource[] = [{kind:"files",resolve:registeredRecipe}, builtinRecipeSource(), filesRecipeSource()];

/** A reference that reads as a place rather than a name: a path (separator, leading `.` or `~`,
 * a drive letter, absolute) or a URL. */
function addressesAPlace(ref: string): boolean {
  return looksLikeRecipePath(ref) || /^[.~]/.test(ref) || /^[A-Za-z]:/.test(ref) || /^file:/i.test(ref) || ref.includes("://");
}

/**
 * The recipe sources an operations door offers (the typed tools, the catalog, `op run`): names
 * only, registered source plugins then built-ins, and never a folder. A reference that reads as a
 * path or URL is not found, before any source sees it and without the reference in the message.
 * The CLI's own recipe commands keep {@link DEFAULT_SOURCES}, folder paths included.
 */
export function operationsDoorRecipeSources(): RecipeSource[] {
  const placesRefused: RecipeSource = {
    kind: "files",
    resolve: async (ref) =>
      addressesAPlace(ref)
        ? { ok: false, error: { code: "RECIPE_NOT_FOUND", message: "this door names recipes; it does not read a recipe from a path or URL" } }
        : null,
  };
  return [placesRefused, { kind: "files", resolve: registeredRecipe }, builtinRecipeSource()];
}

/** The recipe `init` applies when `--recipe` is omitted. */
export const DEFAULT_RECIPE_REF = "context-notes";

export async function resolveRecipe(ref: string, sources: RecipeSource[] = DEFAULT_SOURCES): Promise<LoadResult> {
  try {
    return await resolveFromSources(ref, sources, {
      notFoundMessage: (missing) =>
        `unknown recipe '${missing}' (built-ins: ${builtinNames().join(", ")}; registered source plugins: <plugin-id>:<recipe-key>; or a path to a recipe folder)`,
    });
  } catch (error) {
    // A recipe folder is caller input, so frontmatter it cannot parse is a usage error.
    if (error instanceof MalformedDocumentError) throw new CliError("USAGE", error.message, { details: frontmatterDetails(error) });
    throw error;
  }
}
