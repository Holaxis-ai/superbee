/** Known OKF timestamp slots shared by authored-write validation and read-only diagnostics. */
import { OkfTimestampRefusedError } from "./errors.js";
import { parseIsoInstant, parseOkfTimestamp } from "./verification.js";

import { isAbsentOkfValue, isOkfRecord as record, okfValuesEqual as equal, authoredOkfRows, type OkfRecord as RecordValue } from "./okf-authored-values.js";

export interface InvalidOkfTimestamp { field: string; value: unknown }

function scan(frontmatter: RecordValue, existing: RecordValue | undefined, okfVersion: string): InvalidOkfTimestamp[] {
  const currentEdition = okfVersion === "0.3";
  const findings: InvalidOkfTimestamp[] = [];
  const slot = (owner: unknown, key: string, field: string, previous?: unknown, required = false): void => {
    if (!record(owner) || !Object.hasOwn(owner, key)) return;
    const value = owner[key];
    if (currentEdition) {
      if ((!required && isAbsentOkfValue(value)) || parseOkfTimestamp(value) !== null) return;
    } else if (typeof value === "string" && parseIsoInstant(value) !== null) return;
    if (record(previous) && Object.hasOwn(previous, key) && equal(value, previous[key])) return;
    findings.push({ field, value });
  };
  const window = (owner: unknown, prefix: string, previous?: unknown): void => {
    slot(owner, "from", `${prefix}.from`, previous);
    slot(owner, "to", `${prefix}.to`, previous);
  };
  slot(frontmatter.generated, "at", "generated.at", existing?.generated);
  slot(frontmatter, "stale_after", "stale_after", existing);
  window(frontmatter.usage_window, "usage_window", existing?.usage_window);
  for (const key of ["verified", "sources"] as const) {
    const allowBare = key === "verified" || currentEdition;
    authoredOkfRows(frontmatter[key], existing?.[key], allowBare).forEach(({ entry, index }) => {
      const path = !Array.isArray(frontmatter[key]) ? key : `${key}[${index}]`;
      if (key === "verified") slot(entry, "at", `${path}.at`, undefined, true);
      else {
        slot(entry, "last_modified", `${path}.last_modified`);
        if (record(entry)) window(entry.usage_window, `${path}.usage_window`);
      }
    });
  }
  return findings;
}

/** Inspect stored values without normalizing, inferring offsets, or validating arbitrary extensions. */
export function invalidOkfTimestamps(frontmatter: RecordValue, okfVersion = "0.2"): InvalidOkfTimestamp[] {
  return scan(frontmatter, undefined, okfVersion);
}

/** Reject newly supplied invalid timestamps while preserving unchanged imported values. */
export function assertAuthoredOkfTimestamps(frontmatter: RecordValue, existing?: RecordValue, okfVersion = "0.2"): void {
  const first = scan(frontmatter, existing, okfVersion)[0];
  if (!first) return;
  const requirement = okfVersion === "0.3"
    ? "a valid date or RFC 3339 date-time (e.g. 2026-09-08 or 2026-09-08T18:30:00Z)"
    : "a valid ISO-8601 date and time with an explicit UTC offset (e.g. 2026-09-08T18:30:00Z or 2026-09-08T12:30:00-06:00)";
  throw new OkfTimestampRefusedError(first.field, `OKF v${okfVersion} ${first.field} requires ${requirement}`);
}
