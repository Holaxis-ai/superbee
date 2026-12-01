import { parseTimestamp } from "@superbee/core";
import { CliError } from "./errors.js";

/** True when the mutation's current edition refuses raw author timestamp input (v0.2 needs an explicit offset). */
export function authoredLegacyTimestampRefused(value: unknown, edition: string | undefined): boolean {
  return value !== undefined && edition === "0.2" && parseTimestamp(value, edition) === null;
}

/** The `--timestamp` wording for that refusal. */
export function authoredLegacyTimestampCliError(): CliError {
  return new CliError("USAGE", "--timestamp requires a real ISO-8601 date and time with an explicit UTC offset (Z or numeric), e.g. 2026-09-08T12:30:00Z");
}

/** Check raw author input against the mutation's current edition before metadata or no-op handling. */
export function assertAuthoredLegacyTimestamp(value: unknown, edition: string | undefined): void {
  if (authoredLegacyTimestampRefused(value, edition)) throw authoredLegacyTimestampCliError();
}
