/** Check the platform-neutral path helpers against Node POSIX normalization. */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { relativeHref, isExternalHref, normalizeSegments } from "../src/links.js";

const SEGMENT_CASES = ["a/b/c", "a/./b", "a/../b", "../a", "a/b/../../c", "../../x", "a//b", "./a", "a/b/..", ""];

test("normalizeSegments parity: pure normalizer === node:path.posix.join across the raw table", () => {
  for (const input of SEGMENT_CASES) {
    // path.posix.join with a `.` base yields the same normalization normalizeSegments performs,
    // minus join's leading-`./` for a fully-popped path — compare on the segment arrays.
    const expected = path.posix.join(".", input).split("/").filter((s) => s !== "." && s !== "");
    assert.deepEqual(
      normalizeSegments(input.split("/")),
      expected,
      `normalizeSegments(${JSON.stringify(input)})`,
    );
  }
});

/** Canonical-ID emit reference on node:path.posix. */
function referenceRelativeHref(fromId: string, target: string): string {
  const t = target.trim();
  if (isExternalHref(t)) return t;
  const targetId = t;
  const slash = fromId.lastIndexOf("/");
  const fromDir = slash >= 0 ? fromId.slice(0, slash) : "";
  return path.posix.relative(fromDir, `${targetId}.md`);
}

const RELATIVE_CASES: Array<[string, string]> = [
  ["tasks/alpha", "tasks/beta"],
  ["tasks/alpha", "designs/home"],
  ["alpha", "docs/deep/x"],
  ["a/b/c", "a/x"],
  ["a/b", "a/b"],
  ["deep/nest/from", "top"],
  // Ancestor hubs: the target id equals or prefixes the source's directory.
  ["projects/a", "projects"],
  ["a/b/c", "a"],
  ["a/b/c", "a/b"],
  ["x", "https://example.com/keep"],
];

test("relativeHref parity: pure string helpers === node:path.posix reference across the table", () => {
  for (const [fromId, target] of RELATIVE_CASES) {
    assert.equal(
      relativeHref(fromId, target),
      referenceRelativeHref(fromId, target),
      `relativeHref(${JSON.stringify(fromId)}, ${JSON.stringify(target)})`,
    );
  }
});
