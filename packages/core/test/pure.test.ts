/**
 * Unit tests for the pure (dependency-free) engine functions: path identity,
 * cross-link extraction/resolution, freshness derivation, the context-note
 * mapping, and the ported content_type inference.
 *
 * These modules import no filesystem or YAML runtime, so they run directly under
 * Node's built-in TypeScript stripping (see test/ts-loader.mjs).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  conceptIdFromPath,
  pathFromConceptId,
  reservedPath,
  isReservedFile,
  assertSafeConceptId,
  assertSafeReservedDir,
} from "../src/paths.js";
import {
  extractMarkdownLinks,
  resolveConceptId,
  relativeHref,
  parseLinksFromDoc,
  isExternalHref,
} from "../src/links.js";
import { freshness, parseTimestamp } from "../src/freshness.js";
import { meaningfulChangeTimeValue } from "../src/meaningful-change-time.js";
import {
  extensionOfDocKey,
  inferContentTypeFromDocKey,
  inferContentTypeForNewBlob,
} from "../src/content-type.js";
import type { OkfDocument } from "../src/types.js";
import { InvalidInputError } from "../src/errors.js";

test("paths: reserved files keep bundle-relative keys at the root and in nested directories", () => {
  assert.equal(reservedPath("", "index.md"), "index.md");
  assert.equal(reservedPath("a/b", "log.md"), "a/b/log.md");
});

test("paths: conceptId <-> path round-trip and reserved detection", () => {
  assert.equal(conceptIdFromPath("tables/users.md"), "tables/users");
  assert.equal(conceptIdFromPath("./a/b.md"), "a/b");
  assert.equal(pathFromConceptId("tables/users"), "tables/users.md");
  assert.equal(pathFromConceptId("tables/users.md"), "tables/users.md.md");
  assert.equal(conceptIdFromPath(pathFromConceptId("tables/users.md")), "tables/users.md");
  assert.ok(isReservedFile("index.md"));
  assert.ok(isReservedFile("datasets/log.md"));
  assert.ok(!isReservedFile("datasets/events.md"));
});

test("paths: assertSafeConceptId rejects traversal / absolute", () => {
  assert.doesNotThrow(() => assertSafeConceptId("a/b/c"));
  assert.doesNotThrow(() => assertSafeConceptId("a/b.md"));
  assert.throws(() => assertSafeConceptId("../escape"));
  assert.throws(() => assertSafeConceptId("/abs/path"));
  assert.throws(() => assertSafeConceptId(""));
  // A mixed sub + parent-dir-escape id (a legitimate-looking prefix that still climbs out).
  assert.throws(() => assertSafeConceptId("concepts/../../../etc/passwd"));
  for (const alias of ["./a/b", "a//b", "a\\b", "a/./b", "a/b/"]) {
    assert.throws(() => assertSafeConceptId(alias), InvalidInputError);
  }
  assert.throws(() => assertSafeConceptId("a.md/b"), InvalidInputError);
  assert.doesNotThrow(() => assertSafeConceptId("a/b.md"));
});

test("paths: safe nonblank concept ids retain their exact boundary bytes", () => {
  const ids = [
    "ordinary/id",
    " internal space/id ",
    " leading/id",
    "trailing/id ",
    'quoted/"id"',
    "--option-like",
    "utf8/café-🚀",
  ];
  for (const id of ids) {
    assert.doesNotThrow(() => assertSafeConceptId(id), JSON.stringify(id));
    assert.equal(pathFromConceptId(id), `${id}.md`, JSON.stringify(id));
  }
  for (const id of ["", " ", "\t\n", "line\nbreak"]) {
    assert.throws(() => assertSafeConceptId(id), InvalidInputError, JSON.stringify(id));
  }
});

test("paths: assertSafeReservedDir rejects traversal / absolute but allows the bundle root", () => {
  assert.doesNotThrow(() => assertSafeReservedDir("")); // "" == bundle root, always valid
  assert.doesNotThrow(() => assertSafeReservedDir("a/b/c"));
  assert.throws(() => assertSafeReservedDir("../escape"));
  assert.throws(() => assertSafeReservedDir("/abs/dir"));
  assert.throws(() => assertSafeReservedDir("sub/../../../tmp")); // mixed sub + escape
});

test("paths: storage order preserves locale sorting with a code-point tie-break", async () => {
  const { compareStorageKeys } = await import("../src/paths.js");
  assert.equal(compareStorageKeys("same", "same"), 0);
  assert.equal(Math.sign(compareStorageKeys("z", "a")), Math.sign("z".localeCompare("a")));
  assert.ok(compareStorageKeys("cafe\u0301", "caf\u00e9") < 0);
  assert.ok(compareStorageKeys("caf\u00e9", "cafe\u0301") > 0);
});

test("links: extractMarkdownLinks skips images, keeps text links", () => {
  const links = extractMarkdownLinks("see [x](/a.md) and ![img](/p.png) and [y](./b.md)");
  assert.deepEqual(links, [
    { text: "x", href: "/a.md" },
    { text: "y", href: "./b.md" },
  ]);
});

test("links: extractMarkdownLinks stays linear on hostile input and resumes at later links", () => {
  assert.deepEqual(extractMarkdownLinks(`${"[\\".repeat(100_000)}tail`), []);
  assert.deepEqual(extractMarkdownLinks(`${"[](!".repeat(100_000)}tail`), []);
  assert.deepEqual(extractMarkdownLinks("[outer](bad [inner](ok))"), [{ text: "inner", href: "ok" }]);
  assert.deepEqual(extractMarkdownLinks("[bad] xx [good](ok)"), [{ text: "good", href: "ok" }]);
  assert.deepEqual(extractMarkdownLinks("[empty]() [space](not allowed.md) [good](/good.md)"), [
    { text: "good", href: "/good.md" },
  ]);
});

test("links: extractMarkdownLinks retains the established valid-link grammar", () => {
  assert.deepEqual(
    extractMarkdownLinks("[outer[inner](a(b)c) [multi\nline](two) ![image](ignored) [a](one)[b](two)"),
    [
      { text: "inner", href: "a(b" },
      { text: "multi\nline", href: "two" },
      { text: "a", href: "one" },
      { text: "b", href: "two" },
    ],
  );
});

test("links: a stray [ before a real link does not become part of that link", () => {
  const edges = (body: string) => parseLinksFromDoc({ id: "notes/n", frontmatter: { type: "Note" }, body })
    .map((l) => ({ to: l.to, text: l.text }));
  const task = [{ to: "tasks/x", text: "Task" }];
  // In inline code, in a fenced block, and in prose on the same line and on a later line.
  assert.deepEqual(edges("see `a[0]` and [Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("see `a[` and [Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("see `a[` and\n\n[Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("```\nx = [\n```\n\n[Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("an open [ bracket then [Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("an open [ bracket\n\nlater [Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("\\[ escaped then [Task](/tasks/x.md)"), task);
  // A stray [ no longer decides whether what follows is an image.
  assert.deepEqual(edges("![ stray then [Task](/tasks/x.md)"), task);
  assert.deepEqual(edges("[ stray then ![pic](/tasks/x.md)"), []);
  // An open bracket inside code within link text does not restart the link.
  assert.deepEqual(edges("[see `x[` y](/tasks/x.md)"), [{ to: "tasks/x", text: "see `x[` y" }]);
  assert.deepEqual(edges("`a[` then [see `x[` y](/tasks/x.md)"), [{ to: "tasks/x", text: "see `x[` y" }]);
  // A link written entirely inside code after a stray prose bracket opens at its own bracket.
  assert.deepEqual(edges("an open [ bracket then `[a](/tasks/x.md)`"), [{ to: "tasks/x", text: "a" }]);
  assert.deepEqual(edges("item [3 of the list\n\n```\n[reviews](/tasks/x.md)\n```"), [{ to: "tasks/x", text: "reviews" }]);
  // Unchanged: nested brackets in link text are still not a link (the scanner does not balance brackets).
  assert.deepEqual(edges("[a [b] c](/tasks/x.md)"), []);
  // Unchanged: the scanner does not read backslash escapes, so this still registers.
  assert.deepEqual(edges("\\[Task\\](/tasks/x.md)"), [{ to: "tasks/x", text: "Task\\" }]);
});

test("links: resolveConceptId handles absolute, relative, parent, anchors, external", () => {
  assert.equal(resolveConceptId("tables/events", "/references/metrics/m.md"), "references/metrics/m");
  assert.equal(resolveConceptId("tables/events", "./users.md"), "tables/users");
  assert.equal(resolveConceptId("tables/events", "../references/m.md"), "references/m");
  assert.equal(resolveConceptId("tables/events", "/a/b.md#section"), "a/b");
  assert.equal(resolveConceptId("a/b", "https://example.com/x.md"), null); // external
  assert.equal(resolveConceptId("a/b", "./notes.txt"), null); // non-.md
  assert.equal(isExternalHref("mailto:x@y.com"), true);
});

test("links: parseLinksFromDoc keeps broken links, drops non-concept links", () => {
  const doc: OkfDocument = {
    id: "notes/a",
    frontmatter: { type: "Note" },
    body: "[live](/notes/b.md) [encoded](./release%20plan.md) [broken](/notes/ghost.md) [outside](../../b.md) [ext](https://x.io)",
  };
  const links = parseLinksFromDoc(doc);
  assert.deepEqual(
    links.map((l) => l.to),
    ["notes/b", "notes/release plan", "notes/ghost"],
  );
  assert.equal(links[0]!.from, "notes/a");
});

test("links: malformed paths that cannot name canonical concepts never become graph edges", () => {
  assert.equal(resolveConceptId("notes/a", "/foo.md/bar.md"), null);
  const doc: OkfDocument = {
    id: "notes/a",
    frontmatter: { type: "Note" },
    body: "[invalid](/foo.md/bar.md) [valid](/foo/bar.md)",
  };
  assert.deepEqual(parseLinksFromDoc(doc).map((link) => link.to), ["foo/bar"]);
});

test("links: resolveConceptId returns null for a reserved-filename target (index.md/log.md), any directory level, any href form", () => {
  // Bundle-root reserved files, relative form.
  assert.equal(resolveConceptId("notes/a", "index.md"), null);
  assert.equal(resolveConceptId("notes/a", "log.md"), null);
  assert.equal(resolveConceptId("notes/a", "./log.md"), null);
  // Bundle-root reserved files, absolute form.
  assert.equal(resolveConceptId("notes/a", "/index.md"), null);
  assert.equal(resolveConceptId("notes/a", "/log.md"), null);
  // Nested reserved files (§3.1: reserved at ANY directory level), relative + absolute.
  assert.equal(resolveConceptId("notes/a", "../log.md"), null);
  assert.equal(resolveConceptId("concepts/a", "./sub/index.md"), null);
  assert.equal(resolveConceptId("notes/a", "/concepts/sub/index.md"), null);
  // A relative traversal that lands back on a reserved file at the resolved directory.
  assert.equal(resolveConceptId("a/b/c", "../../index.md"), null);
  // Anchors/queries on a reserved target still resolve to null (anchor stripped first).
  assert.equal(resolveConceptId("notes/a", "/log.md#section"), null);
  // A normal, non-reserved sibling target is unaffected by the guard.
  assert.equal(resolveConceptId("notes/a", "./sibling.md"), "notes/sibling");
  assert.equal(resolveConceptId("notes/a", "/concepts/sub/notindex.md"), "concepts/sub/notindex");
});

test("links: parseLinksFromDoc drops reserved-target links from the edge set entirely (not surfaced as broken either)", () => {
  const doc: OkfDocument = {
    id: "notes/a",
    frontmatter: { type: "Note" },
    body:
      "[home](index.md) [changelog](log.md) [nested](./sub/index.md) " +
      "[real](./sibling.md) [broken](./ghost.md)",
  };
  const links = parseLinksFromDoc(doc);
  assert.deepEqual(
    links.map((l) => l.to),
    ["notes/sibling", "notes/ghost"],
  );
});

test("links: URI paths resolve once per segment before applying document path rules", () => {
  for (const [href, target] of [
    ["/notes/caf%C3%A9%2Emd", "notes/café"],
    ["./literal%2520name.md", "notes/literal%20name"],
    ["./agenda%23notes%3F.md?view=doc#heading", "notes/agenda#notes?"],
    ["./100%.md", "notes/100%"],
    ["..%2Fother.md", null],
    ["folder%5Cother.md", null],
    ["../%2e%2e/outside.md", null],
    ["/%69ndex.md", null],
    ["//outside.example/notes/a.md", null],
  ] as const) {
    assert.equal(resolveConceptId("notes/a", href), target, href);
  }
});

test("links: relativeHref emits bundle-relative form (and passes external URLs through)", () => {
  // Same directory → bare basename.
  assert.equal(relativeHref("concepts/okf-alignment", "concepts/link-graph"), "link-graph.md");
  // Sibling directory → `../`.
  assert.equal(
    relativeHref("context-notes/cycle-x", "concepts/okf-alignment"),
    "../concepts/okf-alignment.md",
  );
  // Accepts an absolute-or-.md target and still emits relative.
  assert.equal(relativeHref("a/b/c", "a/x"), "../x.md");
  assert.equal(relativeHref("a/b/c", "a/x.md"), "../x.md.md");
  assert.equal(relativeHref("notes/a", "notes/release plan"), "release%20plan.md");
  const escaped = relativeHref("notes/a", "other/literal%20name");
  assert.equal(escaped, "../other/literal%2520name.md");
  assert.equal(resolveConceptId("notes/a", escaped), "other/literal%20name");
  // External URLs are not rewritten.
  assert.equal(relativeHref("a/b", "https://example.com/x"), "https://example.com/x");
  // A relative link round-trips through the resolver back to the full concept id.
  const href = relativeHref("context-notes/cycle-x", "concepts/okf-alignment");
  assert.equal(resolveConceptId("context-notes/cycle-x", href), "concepts/okf-alignment");
});

test("freshness: empty / fresh / stale-by-age / stale-by-dependency", () => {
  const now = new Date("2026-07-01T12:00:00Z");
  const mk = (ts?: string): OkfDocument => ({ id: "x", frontmatter: { type: "T", timestamp: ts }, body: "" });

  assert.equal(freshness(mk(undefined), { now }).verdict, "empty");
  assert.equal(parseTimestamp("not-a-date"), null);
  // Belt-and-suspenders: parseTimestamp tolerates a raw Date / epoch-ms number.
  assert.equal(parseTimestamp(new Date("2026-07-01T12:00:00Z")), Date.parse("2026-07-01T12:00:00Z"));
  assert.equal(parseTimestamp(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(parseTimestamp(new Date("invalid")), null);

  const recent = freshness(mk("2026-07-01T11:00:00Z"), { now, maxAgeMs: 2 * 3600_000 });
  assert.equal(recent.verdict, "fresh");
  assert.equal(recent.ageMs, 3600_000);

  const old = freshness(mk("2026-06-01T12:00:00Z"), { now, maxAgeMs: 24 * 3600_000 });
  assert.equal(old.verdict, "stale");

  const v02 = freshness({
    id: "x",
    frontmatter: {
      type: "T",
      timestamp: "2026-06-01T12:00:00Z",
      generated: { at: "2026-07-01T11:00:00Z", by: "producer/1" },
    },
    body: "",
  }, { now, maxAgeMs: 2 * 3600_000 });
  assert.equal(v02.verdict, "fresh");
  assert.equal(v02.ageMs, 3600_000);

  const dep = freshness(mk("2026-07-01T10:00:00Z"), {
    now,
    dependsOn: ["2026-07-01T11:00:00Z"], // dependency newer than the note
  });
  assert.equal(dep.verdict, "stale");
  assert.match(dep.reason ?? "", /dependency/);
});

test("freshness: v0.2 stale_after expires at the instant, even without a generation clock", () => {
  const doc: OkfDocument = { id: "x", frontmatter: { type: "T", stale_after: "2026-07-01T12:34:56.789Z" }, body: "" };
  const expiry = Date.parse(String(doc.frontmatter.stale_after));
  assert.equal(freshness(doc, { okfVersion: "0.2", now: new Date(expiry - 1) }).verdict, "empty");
  for (const now of [expiry, expiry + 1]) {
    const result = freshness(doc, { okfVersion: "0.2", now: new Date(now) });
    assert.equal(result.verdict, "stale");
    assert.equal(result.ageMs, undefined);
    assert.match(result.reason ?? "", /stale_after 2026-07-01T12:34:56.789Z/);
  }
  for (const okfVersion of [undefined, "0.1"]) {
    assert.equal(freshness(doc, { okfVersion, now: new Date(expiry + 1) }).verdict, "empty");
  }
  const recent: OkfDocument = { ...doc, frontmatter: { type: "T", generated: { at: "2026-07-01T12:00:00Z" } } };
  const options = { okfVersion: "0.2", now: new Date(expiry) };
  assert.equal(freshness(recent, options).verdict, "fresh");
  for (const invalid of ["2026-07-01", "2026-07-01T12:34:56", "2026-02-30T00:00:00Z", "", 123, null]) {
    const malformed = { ...recent, frontmatter: { ...recent.frontmatter, stale_after: invalid } };
    const result = freshness(malformed, options);
    assert.equal(result.verdict, "empty", String(invalid));
    assert.match(result.reason ?? "", /invalid stale_after/);
    assert.equal(result.ageMs, expiry - Date.parse("2026-07-01T12:00:00Z"));
    assert.match(freshness(malformed, { ...options, maxAgeMs: 1 }).reason ?? "", /exceeds/);
    assert.match(freshness(malformed, { ...options, dependsOn: ["2026-07-01T12:01:00Z"] }).reason ?? "", /dependency/);
  }
});

test("freshness: OKF 0.3 uses an explicit deadline, including a date at UTC midnight", () => {
  const doc: OkfDocument = { id: "x", frontmatter: { type: "T", stale_after: "2026-07-01" }, body: "" };
  const options = { okfVersion: "0.3", now: new Date("2026-07-01T00:00:00Z") };
  assert.equal(freshness(doc, options).verdict, "stale");
  assert.equal(freshness(doc, { ...options, now: new Date("2026-06-30T23:59:59.999Z") }).verdict, "fresh");

  doc.frontmatter.generated = { at: "2026-06-01T12:00:00Z" };
  doc.frontmatter.stale_after = "2026-07-01T00:00:00.000000001Z";
  assert.equal(freshness(doc, { ...options, maxAgeMs: 1 }).verdict, "fresh");
  assert.equal(freshness(doc, { ...options, now: new Date("2026-07-01T00:00:00.001Z") }).verdict, "stale");
  for (const value of [null, "", []]) {
    doc.frontmatter.stale_after = value;
    assert.equal(freshness(doc, options).verdict, "empty");
  }
  doc.frontmatter.stale_after = "2026-07-01T00:00:00";
  assert.match(freshness(doc, options).reason ?? "", /invalid stale_after/);
});

test("freshness: offset-equivalent stale_after instants are independent of the host timezone", () => {
  const previous = process.env.TZ;
  try {
    for (const zone of ["America/New_York", "Asia/Tokyo", "UTC"]) {
      process.env.TZ = zone;
      for (const stale_after of ["2026-07-01T00:30:00Z", "2026-06-30T20:30:00-04:00", "2026-07-01T06:00:00+0530"]) {
        const doc: OkfDocument = { id: "x", frontmatter: { type: "T", stale_after }, body: "" };
        assert.equal(freshness(doc, { okfVersion: "0.2", now: new Date("2026-07-01T00:29:59.999Z") }).verdict, "empty");
        assert.equal(freshness(doc, { okfVersion: "0.2", now: new Date("2026-07-01T00:30:00Z") }).verdict, "stale");
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("freshness: a future expiry does not override dependency or horizon staleness", () => {
  const doc: OkfDocument = { id: "x", frontmatter: {
    type: "T", generated: { at: "2026-07-01T00:00:00Z" }, stale_after: "2026-07-03T00:00:00Z",
  }, body: "" };
  const options = { okfVersion: "0.2", now: new Date("2026-07-02T00:00:00Z") };
  assert.equal(freshness(doc, options).verdict, "fresh");
  assert.match(freshness(doc, { ...options, maxAgeMs: 1 }).reason ?? "", /exceeds/);
  assert.match(freshness(doc, { ...options, dependsOn: ["2026-07-01T12:00:00Z"] }).reason ?? "", /dependency/);
  const expired = freshness(doc, { ...options, now: new Date("2026-07-03T00:00:00Z"), maxAgeMs: 1 });
  assert.match(expired.reason ?? "", /stale_after/);
  assert.equal(expired.ageMs, 2 * 86_400_000);
});

test("meaningful change time lookup prefers v0.2 generated.at and falls back to v0.1 timestamp", () => {
  const cases: Array<{ label: string; frontmatter: Record<string, unknown>; expected: unknown }> = [
    { label: "missing", frontmatter: { type: "T" }, expected: undefined },
    { label: "blank", frontmatter: { type: "T", timestamp: "   " }, expected: "   " },
    { label: "malformed", frontmatter: { type: "T", timestamp: "not-a-date" }, expected: "not-a-date" },
    { label: "valid", frontmatter: { type: "T", timestamp: "2026-07-01T12:00:00Z" }, expected: "2026-07-01T12:00:00Z" },
  ];
  for (const row of cases) {
    assert.equal(meaningfulChangeTimeValue(row.frontmatter), row.expected, row.label);
  }
  assert.equal(
    meaningfulChangeTimeValue({
      type: "T",
      timestamp: "2026-07-01T12:00:00Z",
      generated: { at: "2026-08-01T12:00:00Z", by: "producer/1" },
    }),
    "2026-08-01T12:00:00Z",
  );
  assert.equal(
    meaningfulChangeTimeValue({ type: "T", timestamp: "legacy", generated: { by: "producer/1" } }),
    "legacy",
  );
});

test("content-type: extension inference + warning policy", () => {
  assert.equal(extensionOfDocKey("a/b/c.HTML"), "html");
  assert.equal(extensionOfDocKey("a/b/.gitignore"), undefined);
  assert.equal(inferContentTypeFromDocKey("x.md"), "text/markdown; charset=utf-8");
  assert.equal(inferContentTypeFromDocKey("x.unknownext"), undefined);

  const promoted = inferContentTypeForNewBlob("page.html", "application/octet-stream");
  assert.equal(promoted.contentType, "text/html; charset=utf-8");
  assert.equal(promoted.inferred, true);
  assert.equal(promoted.warning?.code, "CONTENT_TYPE_INFERRED");

  const same = inferContentTypeForNewBlob("x.md", "text/markdown; charset=utf-8");
  assert.equal(same.warning, undefined); // no behavior change -> no warning

  const unknown = inferContentTypeForNewBlob("x.weird", "application/octet-stream");
  assert.equal(unknown.contentType, "application/octet-stream");
  assert.equal(unknown.warning?.code, "CONTENT_TYPE_INFER_FALLBACK");

  const noext = inferContentTypeForNewBlob("README", "text/plain");
  assert.equal(noext.warning, undefined);
});

// ── mutation-survivor pins (core-survivor-triage unit) ────────────────────────
// Red-proven pins for Stryker survivors from the first full core mutation report.

// kills: paths.ts:92:7 ConditionalExpression #2695
// kills: paths.ts:92:7 LogicalOperator #2696
// kills: paths.ts:92:7 ConditionalExpression #2697
// kills: paths.ts:92:34 ConditionalExpression #2700
// kills: paths.ts:92:34 MethodExpression #2702
// kills: paths.ts:92:49 StringLiteral #2703
// kills: paths.ts:92:53 BlockStatement #2704
test("pin: assertSafeBlobKey failures are typed InvalidInputError — empty, whitespace-only, and non-string keys", async () => {
  const { assertSafeBlobKey } = await import("../src/paths.js");
  const { InvalidInputError } = await import("../src/errors.js");
  for (const bad of ["", "   ", 42 as unknown as string]) {
    assert.throws(() => assertSafeBlobKey(bad), InvalidInputError, `key ${JSON.stringify(bad)}`);
  }
});

// kills: paths.ts:20:27 StringLiteral #2641
// kills: paths.ts:20:40 Regex #2642
// kills: paths.ts:20:51 StringLiteral #2643
// kills: paths.ts:37:41 Regex #2650
// kills: paths.ts:38:24 StringLiteral #2653
// kills: paths.ts:43:36 Regex #2658
// kills: paths.ts:43:46 StringLiteral #2659
// kills: paths.ts:43:58 Regex #2660
test("pin: id/path normalization edges — absolute strip, non-.md passthrough, duplicate separators, mid-name .md", () => {
  assert.equal(conceptIdFromPath("/abs/x.md"), "abs/x");
  assert.equal(conceptIdFromPath("notes.txt"), "notes.txt");
  assert.equal(conceptIdFromPath("a//b.md"), "a/b");
  assert.equal(conceptIdFromPath("a\\b.md"), "a/b");
  assert.equal(conceptIdFromPath("a/./b.md"), "a/b");
  assert.throws(() => pathFromConceptId("/a"), InvalidInputError);
  assert.equal(pathFromConceptId("x.md.y"), "x.md.y.md");
});

// kills: paths.ts:53:7 ConditionalExpression #2667
// kills: paths.ts:53:33 MethodExpression #2672
// kills: paths.ts:127:7 ConditionalExpression #2753
// kills: paths.ts:127:32 BlockStatement #2756
test("pin: concept-id and reserved-dir guard failures are typed InvalidInputError — whitespace-only and non-string inputs", async () => {
  const { InvalidInputError } = await import("../src/errors.js");
  assert.throws(() => assertSafeConceptId("   "), InvalidInputError);
  assert.throws(() => assertSafeConceptId(42 as unknown as string), InvalidInputError);
  assert.throws(() => assertSafeReservedDir(42 as unknown as string), InvalidInputError);
});

// kills: links.ts:42:13 MethodExpression #2254
// kills: links.ts:43:10 Regex #2260
// kills: links.ts:43:75 MethodExpression #2266
// kills: links.ts:78:31 Regex #2325
// kills: links.ts:78:31 Regex #2326
// kills: links.ts:84:27 Regex #2330
test("pin: isExternalHref anchors at the start and trims; resolver refuses paths outside the bundle and strips only the final .md", () => {
  assert.equal(isExternalHref("dir/https://example.com"), false);
  assert.equal(isExternalHref("   https://example.com/x   "), true);
  assert.equal(isExternalHref("#anchor"), true);
  assert.equal(resolveConceptId("a/b", "../../../x.md"), null);
  assert.equal(resolveConceptId("a/b", "b../c.md"), "a/b../c");
  assert.equal(resolveConceptId("r", "a.md-plan.md"), "a.md-plan");
});

// kills: links.ts:98:30 Regex #2337
// kills: links.ts:98:50 Regex #2339
// kills: links.ts:100:19 ConditionalExpression #2342
test("pin: relativeHref edges — multi-slash absolute targets, mid-name .md, and a root-level fromId", () => {
  assert.throws(() => relativeHref("a/b", "//x.md"), InvalidInputError);
  assert.equal(relativeHref("r", "a.md-plan.md"), "a.md-plan.md.md");
  assert.equal(relativeHref("readme", "x.md"), "x.md.md");
});

// kills: freshness.ts:57:11 ConditionalExpression #1257
// kills: freshness.ts:57:11 LogicalOperator #1259
// kills: freshness.ts:57:29 EqualityOperator #1263
// kills: freshness.ts:67:47 EqualityOperator #1276
test("pin: freshness boundary equality is FRESH (age == maxAgeMs, dep == ts) and an unusable dep never marks stale", () => {
  const doc: OkfDocument = { id: "d", frontmatter: { type: "Note", timestamp: "2026-07-16T00:00:00.000Z" }, body: "" };
  const now = new Date(Date.parse("2026-07-16T00:00:00.000Z") + 1000);
  assert.equal(freshness(doc, { now, maxAgeMs: 1000 }).verdict, "fresh");
  assert.equal(freshness(doc, { now, dependsOn: ["2026-07-16T00:00:00.000Z"] }).verdict, "fresh");
  assert.equal(freshness(doc, { now, dependsOn: ["not-a-date"] }).verdict, "fresh");
});

// kills: content-type.ts map StringLiterals #676 #678 #679 #680 #681 #682 #683 #684 #685 #686 #687 #688 #689 #690 #691 #692 #693 #694 #695 #696 #697 #698 #699 #700 #701 #702 #703 #704 #705 #706 #707 #708 #709
// kills: content-type.ts:84:10 ConditionalExpression #721
// kills: content-type.ts:84:10 EqualityOperator #723
// kills: content-type.ts:122:39 ConditionalExpression #737
// kills: content-type.ts:122:39 MethodExpression #739
// kills: content-type.ts:122:59 StringLiteral #740
// kills: content-type.ts:138:12 ObjectLiteral #747
// kills: content-type.ts:138:47 BooleanLiteral #748
// kills: content-type.ts:145:14 ObjectLiteral #756
// kills: content-type.ts:145:45 BooleanLiteral #757
// kills: content-type.ts:153:16 StringLiteral #763
// kills: content-type.ts:154:19 StringLiteral #764
// kills: content-type.ts:163:15 BooleanLiteral #766
// kills: content-type.ts:167:14 StringLiteral #770
// kills: content-type.ts:168:17 StringLiteral #771
test("pin: the extension→MIME table, inference flags, and override trimming are the served content-type contract", async () => {
  const { EXTENSION_CONTENT_TYPES, DEFAULT_BLOB_CONTENT_TYPE, resolveContentType } = await import("../src/content-type.js");
  assert.deepEqual({ ...EXTENSION_CONTENT_TYPES }, {
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    text: "text/plain; charset=utf-8",
    log: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    tsv: "text/tab-separated-values; charset=utf-8",
    json: "application/json; charset=utf-8",
    jsonl: "application/json; charset=utf-8",
    ndjson: "application/json; charset=utf-8",
    xml: "application/xml; charset=utf-8",
    yaml: "application/yaml; charset=utf-8",
    yml: "application/yaml; charset=utf-8",
    toml: "application/toml; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    cjs: "text/javascript; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    ico: "image/x-icon",
    svg: "image/svg+xml",
    pdf: "application/pdf",
    zip: "application/zip",
    gz: "application/gzip",
    tar: "application/x-tar",
    wasm: "application/wasm",
    woff: "font/woff",
    woff2: "font/woff2",
  });

  assert.equal(extensionOfDocKey("file."), undefined);
  assert.equal(resolveContentType("x.png", "   "), "image/png");
  assert.equal(resolveContentType("x.png", ""), "image/png");
  assert.equal(resolveContentType("x.unknownext"), DEFAULT_BLOB_CONTENT_TYPE);

  assert.deepEqual(inferContentTypeForNewBlob("noext", "fb/x"), { contentType: "fb/x", inferred: false });
  assert.deepEqual(inferContentTypeForNewBlob("a.png", "image/png"), { contentType: "image/png", inferred: true });
  const warned = inferContentTypeForNewBlob("a.png", "application/octet-stream");
  assert.equal(warned.warning?.field, "content_type");
  assert.equal(warned.warning?.severity, "info");
  const fallback = inferContentTypeForNewBlob("a.xyz", "fb/y");
  assert.equal(fallback.inferred, false);
  assert.equal(fallback.warning?.field, "content_type");
  assert.equal(fallback.warning?.severity, "info");
});


test("freshness: sub-millisecond deadlines do not expire a millisecond early", () => {
  for (const stale_after of ["2026-07-01T12:34:56.789000001Z", "2026-07-01T08:34:56.789999-04:00"]) {
    const doc: OkfDocument = { id: "x", frontmatter: { type: "T", stale_after }, body: "" };
    assert.equal(freshness(doc, { okfVersion: "0.2", now: new Date("2026-07-01T12:34:56.789Z") }).verdict, "empty");
    assert.equal(freshness(doc, { okfVersion: "0.2", now: new Date("2026-07-01T12:34:56.790Z") }).verdict, "stale");
  }
});

test("trimTrailingSlashes strips only trailing slashes and stays linear on long slash runs", async () => {
  const { trimTrailingSlashes } = await import("../src/paths.js");
  assert.equal(trimTrailingSlashes("a/b///"), "a/b");
  assert.equal(trimTrailingSlashes("///"), "");
  assert.equal(trimTrailingSlashes("a//b"), "a//b");
  const hostile = `${"/".repeat(200_000)}a`;
  const started = performance.now();
  assert.equal(trimTrailingSlashes(hostile), hostile);
  assert.ok(performance.now() - started < 1000, "must not backtrack on a long slash run");
});
