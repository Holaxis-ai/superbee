/** Check the platform-neutral path helpers against Node POSIX normalization. */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { normalizeSegments, isExternalHref, relativeHref, resolveConceptId } from "../src/links.js";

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

test("OKF 0.3 resolves URI references without aliasing opaque schemes or source descriptions", () => {
  assert.equal(resolveConceptId("metrics/source", "urn:note.md", "0.3"), null);
  assert.equal(resolveConceptId("metrics/source", "urn:note.md", "0.2"), "metrics/urn:note");
  assert.equal(resolveConceptId("metrics/source", "all project records.md", "0.3"), null);
  assert.equal(resolveConceptId("metrics/source", "all%20project%20records.md", "0.3"), "metrics/all project records");
  assert.equal(resolveConceptId("metrics/source", "%FF.md", "0.3"), null);
  assert.equal(resolveConceptId("metrics/source", "%C0%AF.md", "0.3"), null);
  assert.equal(resolveConceptId("metrics/source", "%25FF.md", "0.3"), "metrics/%FF");
  assert.equal(resolveConceptId("metrics/source", "%FF.md", "0.2"), "metrics/%FF");
  assert.equal(resolveConceptId("metrics/source", "a[b].md", "0.3"), null);
  assert.equal(resolveConceptId("metrics/source", "a%5Bb%5D.md", "0.3"), "metrics/a[b]");
  assert.equal(resolveConceptId("metrics/source", "1:a.md", "0.3"), null);
  assert.equal(resolveConceptId("metrics/source", "./1:a.md", "0.3"), "metrics/1:a");
  assert.equal(resolveConceptId("metrics/source", "1%3Aa.md", "0.3"), "metrics/1:a");
});
