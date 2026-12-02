/**
 * The contracts of recipe installation: `recipes.preview-install.v1` (a read) plans adding a recipe
 * to a bundle that does not hold it yet, and `recipes.apply-install.v1` (a write) creates exactly
 * the documents of the plan whose token the caller previewed. Two ids, so a door admits the read and
 * the write separately. Installing never overwrites: a target the bundle already holds is either
 * the recipe's own document (`already_installed`) or blocks the plan.
 */
import { z } from "zod";
import { versionSchema } from "./document-schemas.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";
import { recipeReferenceSchema } from "./recipes-evolution-contract.js";

/** How long a preview stays good: an apply whose `preparedAt` is older answers `preview_expired`. */
export const RECIPE_INSTALL_CONFIRMATION_MS = 15 * 60 * 1000;
export const RECIPE_INSTALL_MAX_OUTPUT_BYTES = 256 * 1024;

/** Why a plan cannot be applied, in the order a preview checks them. */
export const RECIPE_INSTALL_BLOCKERS = [
  "unsupported_edition",
  "unsupported_connectors",
  "unsupported_views",
  "result_too_large",
  "invalid_artifact",
  "target_conflict",
  "target_deleted",
] as const;

const recipeReference = recipeReferenceSchema("install");
/** The time the preview prepared the documents; they carry it, and the apply sends it back. */
const preparedAt = z.string().datetime();

/** One document the recipe installs, and what the apply would do with it: `create` it,
 * `already_installed` (the bundle holds this recipe's document already), `conflict` (something
 * else is there) or `tombstoned` (a deleted document held the id). A View is its registry document. */
const target = z
  .object({
    id: z.string(),
    type: z.enum(["Convention", "Connector", "View", "Reference"]),
    title: z.string(),
    action: z.enum(["create", "already_installed", "conflict", "tombstoned"]),
  })
  .strict();

export const recipesPreviewInstallContract = defineContract({
  id: "recipes.preview-install.v1",
  input: z.object({ recipe: recipeReference }).strict(),
  data: z
    .object({
      recipe: z.string(),
      title: z.string(),
      version: z.string(),
      preparedAt,
      /** `ready` to apply; `blocked` (see `blockers`); `already_installed`: nothing to create. */
      status: z.enum(["ready", "blocked", "already_installed"]),
      /** Only when ready: what the apply sends back. It binds the bundle state this preview read. */
      planToken: versionSchema.optional(),
      targets: z.array(target),
      blockers: z.array(z.enum(RECIPE_INSTALL_BLOCKERS)),
      /** When ready: the Kinds the recipe's new Kinds link to that the bundle would not hold. The
       * install goes ahead, as Core's installer does; those links resolve once the Kinds exist. */
      missingKinds: z.array(z.string()).optional(),
      /** The plan is ready and this door would admit this caller's apply. */
      applyAllowed: z.boolean(),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "recipe_not_found",
    "recipe_invalid",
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
  maximumOutputBytes: RECIPE_INSTALL_MAX_OUTPUT_BYTES,
});

const created = z.object({ id: z.string(), version: versionSchema }).strict();

export const recipesApplyInstallContract = defineContract({
  id: "recipes.apply-install.v1",
  input: z.object({ recipe: recipeReference, preparedAt, planToken: versionSchema }).strict(),
  data: z
    .object({
      status: z.literal("committed"),
      /** The request this install was made under, as the door names it. */
      requestId: z.string(),
      /** Every document the install created, in plan order. */
      documents: z.array(created).min(1),
    })
    .strict(),
  refusals: [
    "invalid_input",
    "recipe_not_found",
    "recipe_invalid",
    "preview_expired",
    "version_conflict",
    "write_rejected",
    "write_outcome_unknown",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ],
  messages: {
    recipe_not_found: "No recipe source here offers that recipe.",
    recipe_invalid: "The recipe cannot be read, or cannot target this bundle.",
    preview_expired: "Preview the recipe again before installing it.",
    version_conflict: "The preview no longer matches this bundle. Preview the recipe again.",
    write_rejected: "The bundle refused a planned document. Preview again to continue.",
    write_outcome_unknown: "A write may or may not have been saved. Preview again to see the bundle as it is.",
  },
  /**
   * A refusal says what was written (`writeState`, first): `not_applied`; `partial`, where a door
   * writes document by document, the `completed` ones were written and the `pending` ones were not;
   * `unknown`, a write may or may not have saved, after the `completed` ones. A door that commits
   * the set at once never answers `partial`.
   */
  error: {
    /** What this apply wrote before the refusal, in order; a View's entry by its path. */
    completed: z.array(created).optional(),
    /** The documents the plan would still create. */
    pending: z.array(z.string()).optional(),
  },
  writes: true,
  writeStates: ["not_applied", "partial", "unknown"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: RECIPE_INSTALL_MAX_OUTPUT_BYTES,
});
