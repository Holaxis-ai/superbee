/**
 * `bundles.list.v1`'s contract: the bundles a connection can reach. Contract only: which bundles a
 * caller can reach is the door's directory and its admission, so there is nothing for an operation
 * to run over ports, and a single local folder has no list to give. A door that lists bundles parses
 * and seals with this contract.
 */
import { z } from "zod";
import { publicBundleSchema } from "./bundles-inspect-contract.js";
import { defineContract, RUN_REFUSALS } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** The most bundles one answer names; a door stops listing there. */
export const LIST_MAX_BUNDLES = 100;
export const LIST_MAX_OUTPUT_BYTES = 128 * 1024;

export const bundlesListContract = defineContract({
  id: "bundles.list.v1",
  input: z.object({}).strict(),
  data: z.object({ bundles: z.array(publicBundleSchema).max(LIST_MAX_BUNDLES) }).strict(),
  refusals: RUN_REFUSALS,
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: LIST_MAX_OUTPUT_BYTES,
});
