import { EditionUnsupportedFieldError, OkfTimestampRefusedError, parseTimestamp, staleAfterInstant, supportedEditionsText } from "@superbee/core";
import { CliError } from "./errors.js";

/** The CLI input boundary shares the core instant grammar and retains the producer's spelling. */
export function parseStaleAfter(raw: string | undefined): string | undefined {
  if (raw !== undefined && staleAfterInstant(raw) === null && parseTimestamp(raw, "0.3") === null) {
    throw new CliError("USAGE", "--stale-after requires a valid ISO-8601 date and time with a zone (e.g. 2026-09-07T12:00:00Z); an OKF v0.3 bundle also accepts a date (e.g. 2026-09-07)");
  }
  return raw;
}

/**
 * The `--stale-after` wording for Core refusing the flag's value: the bundle's edition has no
 * expiry, or does not take this value. `undefined` when the flag was not given or Core refused
 * something else.
 */
export function staleAfterCliError(error: unknown, staleAfter: string | undefined): CliError | undefined {
  if (staleAfter === undefined) return undefined;
  if (error instanceof EditionUnsupportedFieldError && error.field === "stale_after")
    return new CliError("USAGE", `--stale-after requires an OKF ${supportedEditionsText("expiry", "or", "v")} bundle; this bundle retains v${error.edition}. Omit the flag or explicitly migrate the bundle first.`);
  if (error instanceof OkfTimestampRefusedError && error.field === "stale_after")
    return new CliError("USAGE", "--stale-after requires a valid ISO-8601 date and time with a zone (e.g. 2026-09-07T12:00:00Z)");
  return undefined;
}
