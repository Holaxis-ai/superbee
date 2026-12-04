import { versionOfBytes } from "@superbee/core/versioning";

/**
 * `sha256:<hex>` of a checkout's random id: the recovery binding (`X-Superbee-Checkout`) an
 * identified write and its outcome lookup are pinned to, never the id itself. The CLI derives a
 * checkout's binding with it, and a hosted client mints its own from a fresh id.
 */
export function checkoutBindingDigest(checkoutId: string): string {
  return versionOfBytes(checkoutId);
}
