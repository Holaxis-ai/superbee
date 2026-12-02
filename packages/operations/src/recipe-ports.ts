/**
 * What the recipe operations share: finding the recipe through the door's sources, keeping the
 * request's deadline and cancellation across every store call, and the door's set commit under the
 * same watch.
 */
import type { DocumentSetCommit, DocumentSetWrite } from "@superbee/core/recipe-lifecycle";
import { resolveRecipe, type RecipeSource } from "@superbee/core/recipe-sources";
import type { LoadResult, LoadedRecipe } from "@superbee/core/recipes";
import { MalformedDocumentError, VersionConflict, type StorageBackend } from "@superbee/core/storage";
import { OperationRefusal, type OperationContext } from "./operation.js";
import { OperationStopped, checkActive, engineRefusal } from "./run.js";

/** The ports every recipe operation takes. */
export interface RecipePorts {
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

export async function recipeFor(sources: readonly RecipeSource[], reference: string): Promise<LoadedRecipe> {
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

/** The store, stopping the request at its deadline or cancellation before every call. A recipe
 * plan may read every document, so the request's own bound is what limits it. */
export function guarded(store: StorageBackend, context: OperationContext): StorageBackend {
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

export const bundleOf = (store: StorageBackend, context: OperationContext) => ({ root: "/bound-bundle", backend: guarded(store, context) });

export function causeOf<T>(error: unknown, type: abstract new (...args: never[]) => T): T | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth += 1) {
    if (current instanceof type) return current;
  }
  return undefined;
}

/**
 * The door's commit, with whatever else its set carries (an install's View files), stopping the
 * request at its deadline or cancellation before it saves, and reading the bundle afterwards under
 * the same watch. Only a lost race (`VersionConflict`) or the
 * door's own refusal says nothing was saved; any other failure, whatever its type, may have saved
 * the set and answers `write_outcome_unknown`, with `unknown(writes)` after its `writeState`.
 */
export function guardedCommit<Rest extends unknown[] = []>(
  commitSet: (writes: readonly DocumentSetWrite[], ...rest: Rest) => ReturnType<DocumentSetCommit>,
  context: OperationContext,
  unknown: (writes: readonly DocumentSetWrite[]) => Record<string, unknown> = () => ({}),
): (writes: readonly DocumentSetWrite[], ...rest: Rest) => ReturnType<DocumentSetCommit> {
  return async (writes, ...rest) => {
    try {
      checkActive(context);
    } catch (error) {
      throw error instanceof OperationStopped ? new OperationRefusal(error.code, undefined, undefined, { cause: error }) : error;
    }
    let committed: Awaited<ReturnType<DocumentSetCommit>>;
    try {
      committed = await commitSet(writes, ...rest);
    } catch (error) {
      if (error instanceof VersionConflict || error instanceof OperationRefusal) throw error;
      throw new OperationRefusal("write_outcome_unknown", undefined, { writeState: "unknown", ...unknown(writes) }, { cause: error });
    }
    return { versions: committed.versions, after: guarded(committed.after, context) };
  };
}

/**
 * A failure an apply knows came before its first write: the same refusal, saying `not_applied`.
 * A refusal of the operation's own passes with its code; an engine failure the contract lists keeps
 * its code; a read past the door's bound answers `result_too_large`; anything else `internal_error`.
 */
export function beforeWriting(
  error: unknown,
  refusals: readonly string[],
  readLimitExceeded?: (error: unknown) => boolean,
): OperationRefusal {
  const notApplied = { writeState: "not_applied" };
  if (error instanceof OperationRefusal) {
    return new OperationRefusal(error.code, error.answerMessage, { ...error.details, ...notApplied }, { cause: error.cause ?? error });
  }
  const engine = engineRefusal(error);
  const code =
    error instanceof OperationStopped
      ? error.code
      : engine && refusals.includes(engine)
        ? engine
        : readLimitExceeded?.(error)
          ? "result_too_large"
          : "internal_error";
  return new OperationRefusal(code, undefined, notApplied, { cause: error });
}
