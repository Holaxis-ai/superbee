/**
 * The contracts of recipe evolution: `recipes.preview-evolution.v1` (a read) plans the upgrade of
 * what a recipe already installed in the bundle, and `recipes.apply-evolution.v1` (a write) applies
 * exactly the plan whose token the caller previewed. Two ids, so a door admits the read and the
 * write separately.
 */
import { z } from "zod";
import { modelEditionSchema } from "./bundles-model-contract.js";
import { versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES, boundedString } from "./read-schemas.js";

/** The most blockers a preview lists, in Core's order; `counts.blockers` counts them all. */
export const RECIPE_EVOLUTION_MAX_BLOCKERS = 100;
export const RECIPE_EVOLUTION_MAX_OUTPUT_BYTES = 1024 * 1024;

/** A plan token: Core's digest over the plan, the bundle state it read and the recipe's content. */
export const planTokenSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const recipeReference = boundedString(1024).describe(
  "The recipe to evolve to, as this door's recipe sources name it: a built-in recipe name, or another reference the door offers.",
);

/** The installed document's recipe stamp, relative to the recipe being planned. */
const stampState = z.enum(["current", "stale", "foreign", "missing"]);
const action = z.enum(["missing", "unchanged", "update"]);
const count = () => integer().min(0);

const blocker = z
  .object({ code: z.string(), id: z.string(), message: z.string(), field: z.string().optional() })
  .strict();

const definition = z
  .object({
    id: z.string(),
    /** The Kind a convention governs; `Connector` on a Connector row. */
    governs: z.string(),
    action,
    stamp: stampState,
    expectedVersion: versionSchema.nullable(),
    desiredVersion: versionSchema,
    addedPaths: z.array(z.string()),
    descriptionReplacements: z
      .array(z.object({ path: z.string(), old: z.string(), new: z.string() }).strict())
      .optional(),
  })
  .strict();

const reference = z
  .object({
    id: z.string(),
    action,
    stamp: stampState,
    expectedVersion: versionSchema.nullable(),
    desiredVersion: versionSchema,
  })
  .strict();

/** Documents this recipe's stamp still owns that the recipe no longer declares. Evolution never
 * writes them. */
const orphanedDefinitions = z
  .array(z.object({ id: z.string(), type: z.enum(["Convention", "Connector", "Reference"]) }).strict())
  .optional();

/** One target an apply has handled: `changed` when its content was updated, `stamped` when this
 * apply wrote it (a content update or the recipe stamp alone). */
const written = z.object({ id: z.string(), changed: z.boolean(), stamped: z.boolean(), version: versionSchema }).strict();

export const recipesPreviewEvolutionContract = defineContract({
  id: "recipes.preview-evolution.v1",
  input: z.object({ recipe: recipeReference }).strict(),
  data: z
    .object({
      id: z.string(),
      version: z.string(),
      /** Where the door's source found the recipe; never part of the plan token. */
      source: z.string(),
      okfVersion: modelEditionSchema,
      /** No blockers: the plan can be applied. */
      ready: z.boolean(),
      /** Content only: whether any definition or Reference changes. */
      changed: z.boolean(),
      /** Every write the apply would make, stamp-only writes included. */
      writes: count(),
      /** What the apply sends back. It binds the bundle state this preview read. */
      planToken: planTokenSchema,
      definitions: z.array(definition),
      orphanedDefinitions,
      /** Only for a recipe that declares References; `writes` and `changed` cover them too. */
      referenceAssets: z
        .object({
          rows: z.array(reference),
          counts: z
            .object({ updates: count(), stampWrites: count(), unchanged: count(), missing: count() })
            .strict(),
        })
        .strict()
        .optional(),
      counts: z
        .object({
          definitions: count(),
          updates: count(),
          stampWrites: count(),
          unchanged: count(),
          missing: count(),
          instancesChecked: count(),
          blockers: count(),
        })
        .strict(),
      /** The first `RECIPE_EVOLUTION_MAX_BLOCKERS`; `counts.blockers` counts them all. */
      blockers: z.array(blocker).max(RECIPE_EVOLUTION_MAX_BLOCKERS),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "recipe_not_found",
    "recipe_invalid",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ],
  messages: {
    recipe_not_found: "No recipe source here offers that recipe.",
    recipe_invalid: "The recipe cannot be read, or cannot target this bundle.",
  },
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: RECIPE_EVOLUTION_MAX_OUTPUT_BYTES,
});

/**
 * What an apply refusal says was written. `not_applied`: nothing. `partial`: the `completed` targets
 * were written and the `pending` ones were not. `applied`: every planned write was made, but the
 * bundle did not read as the plan promised afterwards. `unknown`: one write may or may not have
 * saved; `completed` were written before it.
 */
export const APPLY_WRITE_STATES = ["not_applied", "partial", "applied", "unknown"] as const;

export const recipesApplyEvolutionContract = defineContract({
  id: "recipes.apply-evolution.v1",
  input: z.object({ recipe: recipeReference, planToken: planTokenSchema }).strict(),
  data: z
    .object({
      /** `evolved`: content was updated; `stamped`: only recipe stamps were written; `already_current`: nothing. */
      status: z.enum(["evolved", "stamped", "already_current"]),
      id: z.string(),
      version: z.string(),
      source: z.string(),
      /** True whenever anything was written. */
      changed: z.boolean(),
      planToken: planTokenSchema,
      definitions: z.array(written),
      /** Read again after the writes; evolution never writes them. */
      orphanedDefinitions,
      referenceAssets: z
        .object({
          rows: z.array(written),
          counts: z.object({ updated: count(), stamped: count(), unchanged: count() }).strict(),
        })
        .strict()
        .optional(),
      counts: z.object({ updated: count(), stamped: count(), unchanged: count() }).strict(),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "recipe_not_found",
    "recipe_invalid",
    "validation_failed",
    "plan_changed",
    "plan_blocked",
    "concurrent_change",
    "write_rejected",
    "postcondition_failed",
    "write_outcome_unknown",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ],
  messages: {
    recipe_not_found: "No recipe source here offers that recipe.",
    recipe_invalid: "The recipe cannot be read, or cannot target this bundle.",
    plan_changed: "The bundle or the recipe changed since that plan was previewed. Preview again and apply the new plan.",
    plan_blocked: "That plan has blockers, so nothing was written.",
    concurrent_change: "The bundle changed while the plan was being applied. Preview again to continue.",
    write_rejected: "The bundle refused a planned write. Preview again to continue.",
    postcondition_failed:
      "Every planned write was made, but the bundle could not be confirmed to match the plan afterwards. Preview again.",
    write_outcome_unknown: "A write may or may not have been saved. Preview again to see the bundle as it is.",
  },
  error: {
    writeState: z.enum(APPLY_WRITE_STATES),
    /** The targets written before the refusal, in plan order; a Reference carries `assetKind`. */
    completed: z
      .array(written.extend({ assetKind: z.literal("reference").optional() }).strict())
      .optional(),
    /** The targets the plan would still write. */
    pending: z.array(z.string()).optional(),
    /** On `postcondition_failed`: the bundle read differently (`changed`), or could not be read
     * (`unverifiable`). */
    reason: z.enum(["changed", "unverifiable"]).optional(),
  },
  write: { unknownOutcome: "write_outcome_unknown" },
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: RECIPE_EVOLUTION_MAX_OUTPUT_BYTES,
});
