/** `bundles.inspect.v1`: a bundle's description, the tools the caller may use on it and its store's
 * capabilities, each from the door. Which tools a caller may use is admission, so the door answers
 * it; the operation only asks in a fixed order and shapes the answer. */
import {
  bundlesInspectContract,
  type BundleCapabilities,
  type PublicBundle,
} from "./bundles-inspect-contract.js";
import { defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/**
 * `offeredTools` answers the tool names (from `@superbee/operations/tools`) the caller may use on
 * this bundle, only those of `operations` when given, and is asked first; `capabilities` is asked
 * after it, so a door that learns what the store can do while deciding the tools can report it.
 */
export interface InspectPorts {
  readonly describeBundle: () => Promise<PublicBundle>;
  readonly offeredTools: (operations: readonly string[] | undefined) => Promise<readonly string[]>;
  readonly capabilities: () => Promise<BundleCapabilities>;
}

export const bundlesInspect = defineOperation(
  bundlesInspectContract,
  async ({ describeBundle, offeredTools, capabilities }: InspectPorts, { operations }, context) => {
    const tools = await offeredTools(operations);
    checkActive(context);
    const can = await capabilities();
    checkActive(context);
    const bundle = await describeBundle();
    checkActive(context);
    // The door's answers as they are: one the schema does not admit fails the seal.
    return { bundle, operations: [...tools], capabilities: can };
  },
);
