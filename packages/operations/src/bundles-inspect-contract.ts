/** `bundles.inspect.v1`'s contract: what a bundle is, the tools this caller may use on it, and what
 * its store can do. */
import { z } from "zod";
import { defineContract, RUN_REFUSALS } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** A bundle as a listing or an inspection describes it. A door fills what it knows; a bundle kept
 * as a plain folder has only its id and name, from `docs/bundle`. */
export const publicBundleSchema = z
  .object({
    bundleId: z.string(),
    name: z.string(),
    purpose: z.string(),
    domains: z.array(z.string()),
    lifecycle: z.string(),
    sensitivity: z.string(),
  })
  .strict();
export type PublicBundle = z.output<typeof publicBundleSchema>;

/** The v1 filter stays fixed as tools are added. Omitting the filter lists all offered tools.
 * An empty selection lists none. */
export const INSPECT_OPERATION_IDS = [
  "bundles.list.v1",
  "bundles.inspect.v1",
  "bundles.model.v1",
  "bundles.graph.v1",
  "documents.query.v1",
  "documents.read.v1",
  "documents.relationships.v1",
  "documents.edges.v1",
  "documents.create.v1",
  "documents.update.v1",
  "documents.replace.v1",
  "candidates.read.v1",
  "candidates.discard.v1",
  "comments.read.v1",
  "comments.create.v1",
] as const;

export const INSPECT_FILTER_HELP =
  "The v1 filter accepts only the operation IDs listed in the input schema. Omit operations to see all tool names available to this connection, including tools outside the filter.";
const inspectOperations = z
  .array(z.enum(INSPECT_OPERATION_IDS))
  .max(INSPECT_OPERATION_IDS.length)
  .optional()
  .describe(INSPECT_FILTER_HELP);

/** What the bundle's store can do. */
export const bundleCapabilitiesSchema = z
  .object({
    history: z.boolean(),
    enforcedCas: z.boolean(),
    blobs: z.boolean(),
    projections: z.boolean(),
    backlinks: z.boolean(),
  })
  .strict();
export type BundleCapabilities = z.output<typeof bundleCapabilitiesSchema>;

export const INSPECT_MAX_OUTPUT_BYTES = 32 * 1024;

export const bundlesInspectContract = defineContract({
  id: "bundles.inspect.v1",
  input: z.object({ operations: inspectOperations }).strict(),
  data: z
    .object({
      bundle: publicBundleSchema,
      /** Tool names, not operation ids. */
      operations: z.array(z.string()),
      capabilities: bundleCapabilitiesSchema,
    })
    .strict(),
  refusals: RUN_REFUSALS,
  messages: { invalid_input: `Invalid bundle inspection input. ${INSPECT_FILTER_HELP}` },
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: INSPECT_MAX_OUTPUT_BYTES,
});
