/**
 * Freshness derivation from the document's edition-neutral meaningful-change clock.
 *
 * OKF v0.2's `stale_after` supplies an absolute instant; v0.1 `timestamp` and v0.2
 * `generated.at` supply the instant of the last meaningful change. The remaining
 * staleness rules are consumer judgments layered on top:
 *   - `empty` — the meaningful-change time is unavailable or an explicit deadline is invalid.
 *   - `stale` — a declared dependency was written more recently than this concept,
 *               OR the concept's age exceeds `maxAgeMs`.
 *   - `fresh` — otherwise.
 * The v0.2 absolute instant takes precedence, then dependency-newer, then the age rule.
 * OKF 0.3 uses the explicit deadline for its freshness verdict.
 *
 * Pure and dependency-free, hence directly unit-testable.
 */

import type { FreshnessOptions, FreshnessResult, OkfDocument } from "./types.js";
import { meaningfulChangeTimeField, meaningfulChangeTimeValue } from "./meaningful-change-time.js";
import { parseIsoInstant, parseOkfTimestamp } from "./verification.js";
import { isAbsentOkfValue } from "./okf-authored-values.js";

/** A deadline must name an explicit instant; rounding up avoids expiring sub-ms instants early. */
export function staleAfterInstant(value: unknown): number | null {
  return typeof value === "string" ? parseIsoInstant(value, "ceil") : null;
}

type Deadline =
  | { state: "absent" }
  | { state: "invalid"; value: unknown }
  | { state: "valid"; value: string; instant: number };

/** The report and verdict share one interpretation of the stored deadline. */
export function readStaleAfter(frontmatter: OkfDocument["frontmatter"], okfVersion?: string): Deadline {
  if ((okfVersion !== "0.2" && okfVersion !== "0.3") || !Object.hasOwn(frontmatter, "stale_after")) {
    return { state: "absent" };
  }
  const value = frontmatter.stale_after;
  if (okfVersion === "0.3" && isAbsentOkfValue(value)) {
    return { state: "absent" };
  }
  const instant = okfVersion === "0.3" ? parseOkfTimestamp(value, "ceil") : staleAfterInstant(value);
  if (instant === null) return { state: "invalid", value };
  return { state: "valid", value: value instanceof Date ? value.toISOString() : String(value), instant };
}

/** Parse a clock to epoch milliseconds. v0.2 requires an explicit ISO instant; legacy mode is permissive. */
export function parseTimestamp(ts: unknown, okfVersion?: string): number | null {
  if (okfVersion === "0.3") return parseOkfTimestamp(ts);
  if (okfVersion === "0.2") return typeof ts === "string" ? parseIsoInstant(ts) : null;
  if (ts instanceof Date) {
    const ms = ts.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof ts === "number") {
    return Number.isFinite(ts) ? ts : null;
  }
  if (typeof ts !== "string" || ts.trim() === "") return null;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
}

/** Diagnose only an effective, present legacy clock; standard generated.at diagnostics own shadowing values. */
export function invalidLegacyTimestamp(
  frontmatter: { readonly generated?: unknown; readonly timestamp?: unknown },
  okfVersion?: string,
): { field: "timestamp"; value: unknown } | undefined {
  if (okfVersion !== "0.2" || !Object.hasOwn(frontmatter, "timestamp")
    || meaningfulChangeTimeField(frontmatter) !== "timestamp"
    || parseTimestamp(frontmatter.timestamp, okfVersion) !== null) return undefined;
  return { field: "timestamp", value: frontmatter.timestamp };
}

/**
 * Derive a freshness verdict from `generated.at`, falling back to legacy `timestamp`.
 *
 * @param doc     the concept document (v0.2 `stale_after` and meaningful-change clocks are consulted).
 * @param options bundle edition, `now` (defaults to the current instant), `maxAgeMs`, and
 *                the ISO timestamps of upstream `dependsOn` artifacts.
 */
export function freshness(doc: OkfDocument, options: FreshnessOptions = {}): FreshnessResult {
  return freshnessAgainstDeadline(doc, options, readStaleAfter(doc.frontmatter, options.okfVersion));
}

export function freshnessAgainstDeadline(doc: OkfDocument, options: FreshnessOptions, deadline: Deadline): FreshnessResult {
  const parseClock = (value: unknown) => parseTimestamp(value, options.okfVersion);
  const tsMs = parseClock(meaningfulChangeTimeValue(doc.frontmatter));
  const now = (options.now ?? new Date()).getTime();
  if (deadline.state === "valid" && now >= deadline.instant) {
    return {
      verdict: "stale",
      ...(tsMs === null ? {} : { ageMs: now - tsMs }),
      reason: `now is on or after stale_after ${deadline.value}`,
    };
  }
  const invalidDeadline = deadline.state === "invalid";
  const invalidReason = "invalid stale_after (expected an ISO instant with a time zone)";
  if (options.okfVersion === "0.3") {
    const age = tsMs === null ? {} : { ageMs: now - tsMs };
    if (deadline.state === "valid") return { verdict: "fresh", ...age };
    const reason = invalidDeadline
      ? "invalid stale_after (expected a calendar date or RFC 3339 instant)"
      : "no stale_after deadline";
    return { verdict: "empty", ...age, reason };
  }
  if (tsMs === null) {
    return { verdict: "empty", reason: invalidDeadline ? invalidReason : "no usable meaningful-change time (`generated.at` or `timestamp`)" };
  }

  const ageMs = now - tsMs;

  // Dependency-based staleness wins: any dependency newer than this concept.
  if (options.dependsOn && options.dependsOn.length > 0) {
    for (const dep of options.dependsOn) {
      const depMs = parseClock(dep);
      if (depMs !== null && depMs > tsMs) {
        return {
          verdict: "stale",
          ageMs,
          reason: `a dependency (${dep}) is newer than this concept`,
        };
      }
    }
  }

  if (typeof options.maxAgeMs === "number" && ageMs > options.maxAgeMs) {
    return {
      verdict: "stale",
      ageMs,
      reason: `age ${ageMs}ms exceeds max ${options.maxAgeMs}ms`,
    };
  }

  if (invalidDeadline) return { verdict: "empty", ageMs, reason: invalidReason };
  return { verdict: "fresh", ageMs };
}
