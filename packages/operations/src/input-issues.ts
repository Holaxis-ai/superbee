/**
 * What a refused input got wrong, from the schema's issues: the input path (keys and positions)
 * and a fixed message per issue code. Zod's own text can quote the submitted value
 * (`received 'x'`), so it is never passed on; only a contract's own refinement messages are, and
 * those are fixed strings. A contract opts in by declaring `inputIssues` in its `error`.
 */
import type { z } from "zod";

const encoder = new TextEncoder();
const MAX_ISSUES = 16;
const fits = (value: string) => encoder.encode(value).byteLength <= 256;

/** Keys and positions joined with dots. A path over 256 bytes keeps its first segment, so a long
 * or many-level caller key is never sent back whole. */
function issuePath(path: readonly PropertyKey[]): string {
  const joined = path.map(String).join(".");
  if (fits(joined)) return joined || "(input)";
  const first = String(path[0] ?? "");
  return fits(first) ? first : "(input)";
}

function issueMessage(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      // Zod names the received kind of value (`received undefined`), never the value itself.
      return /received undefined$/.test(issue.message) ? "Required." : `Expected ${issue.expected}.`;
    case "unrecognized_keys": {
      const keys = issue.keys.filter(fits).join(", ");
      const message = `Not accepted here: ${keys}.`;
      return keys && fits(message) ? message : "This object has keys the operation does not accept.";
    }
    case "invalid_value": {
      const values = JSON.stringify(issue.values);
      return fits(`Expected ${values}.`) ? `Expected ${values}.` : "Not one of the allowed values.";
    }
    case "invalid_union":
      return "Does not match any accepted form.";
    case "too_big":
      return `Too large (at most ${String(issue.maximum)}).`;
    case "too_small":
      return `Too small (at least ${String(issue.minimum)}).`;
    case "invalid_format":
      return `Not a valid ${issue.format}.`;
    case "custom":
      return fits(issue.message) ? issue.message : "Invalid value.";
    default:
      return "Invalid value.";
  }
}

/** At most 16 distinct issues, or `undefined` when there are none. */
export function inputIssuesOf(error: z.ZodError): { path: string; message: string }[] | undefined {
  const issues: { path: string; message: string }[] = [];
  const seen = new Set<string>();
  for (const issue of error.issues) {
    const entry = { path: issuePath(issue.path), message: issueMessage(issue) };
    const key = `${entry.path}\u0000${entry.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push(entry);
    if (issues.length === MAX_ISSUES) break;
  }
  return issues.length ? issues : undefined;
}
