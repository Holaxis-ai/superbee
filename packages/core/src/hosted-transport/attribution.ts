/**
 * Attribution on hosted writes: the spellings only the host assigns, and the content producer a
 * client may name for a document it pushes. The host imports these same rules, so a client and
 * the host cannot disagree on them.
 */

/** The producer a hosted write records (superbee-hosted `HOSTED_KIND_WRITE.producer`). */
export const HOSTED_PRODUCER = "process:superbee-hosted";

/**
 * Attribution spellings only the host assigns: its principals (`person:`, `app:`, `connection:`,
 * `workload:`) and the producers it records for its doors (`agent/`, `app/`, `connection/`, `mcp/`,
 * `superbee/`). The same rule as the host's one-shot creation (superbee-hosted
 * `HOST_ASSIGNED_ATTRIBUTION`). A local agent's own name (`anthropic/claude`) and `process:` values
 * are not among them.
 */
export const HOST_ASSIGNED_ATTRIBUTION = /^(?:(?:person|app|connection|workload):|(?:agent|app|connection|mcp|superbee)\/)/i;

/** Whether a carried attribution value is spelled like one only the host assigns. */
export const isHostAssignedAttribution = (value: unknown): boolean => typeof value === "string" && HOST_ASSIGNED_ATTRIBUTION.test(value.trim());

/** The longest producer a push may name. */
export const PUSHABLE_PRODUCER_MAX = 128;

/**
 * Whether `value` is a content producer a push may name for its document
 * (`X-Superbee-Producer`), so the host records it as `generated.by` beside the person:
 * - an OKF `<producer>/<version>` actor, so never a scheme form (`human:`, `process:`);
 * - printable ASCII, at most {@link PUSHABLE_PRODUCER_MAX} characters;
 * - not spelled like a producer only the host assigns ({@link isHostAssignedAttribution});
 * - no `.` in its first segment: the host names a sign-in-verified client `<host name>/<slug>`,
 *   and a host name always has a dot, so a push can never claim that form.
 * So `anthropic/claude` and `openai/codex` are pushable; `process:superbee`, `human:ada`,
 * `mcp/unverified-client` and `chatgpt.com/oauth-client` are not.
 */
export function isPushableProducer(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= PUSHABLE_PRODUCER_MAX &&
    /^[!-~]+$/.test(value) &&
    /^[^/:.]+\/[^/]+$/.test(value) &&
    !isHostAssignedAttribution(value)
  );
}
