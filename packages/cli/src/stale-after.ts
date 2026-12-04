import { editionSupport, parseTimestamp, resolveOkfEdition, staleAfterInstant, supportedEditionsText } from "@superbee/core";
import { CliError } from "./errors.js";

/** The CLI input boundary shares the core instant grammar and retains the producer's spelling. */
export function parseStaleAfter(raw: string | undefined): string | undefined {
  if (raw !== undefined && staleAfterInstant(raw) === null && parseTimestamp(raw, "0.3") === null) {
    throw new CliError("USAGE", "--stale-after requires a valid ISO-8601 date and time with a zone (e.g. 2026-09-07T12:00:00Z); an OKF v0.3 bundle also accepts a date (e.g. 2026-09-07)");
  }
  return raw;
}

/** Why the mutation's current edition refuses a `stale_after` value: the edition does not take it, or it is not an instant. */
export type StaleAfterEditionRefusal = { unsupported: string } | "invalid";

/** Check the mutation's current edition, including every CAS retry, without wording a refusal. */
export function staleAfterEditionRefusal(value: string | undefined, edition: string | undefined): StaleAfterEditionRefusal | undefined {
  if (value === undefined || edition === "0.3") return undefined;
  // An unknown edition is the write path's to refuse, with its own message.
  const resolved = resolveOkfEdition(edition), support = editionSupport("expiry", resolved);
  if (support === "unknown") return undefined;
  if (support === "unsupported") return { unsupported: resolved };
  if (staleAfterInstant(value) === null) return "invalid";
  return undefined;
}

/** The `--stale-after` wording for an edition refusal. */
export function staleAfterEditionCliError(refusal: StaleAfterEditionRefusal): CliError {
  return refusal !== "invalid"
    ? new CliError("USAGE", `--stale-after requires an OKF ${supportedEditionsText("expiry", "or", "v")} bundle; this bundle retains v${refusal.unsupported}. Omit the flag or explicitly migrate the bundle first.`)
    : new CliError("USAGE", "--stale-after requires a valid ISO-8601 date and time with a zone (e.g. 2026-09-07T12:00:00Z)");
}

/** Check the mutation's current edition, including every CAS retry. */
export function assertStaleAfterEdition(value: string | undefined, edition: string | undefined): void {
  const refusal = staleAfterEditionRefusal(value, edition);
  if (refusal !== undefined) throw staleAfterEditionCliError(refusal);
}
