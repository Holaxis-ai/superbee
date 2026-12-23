import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  MAX_BLOCK_EMPHASIS,
  MAX_LINE_MARKERS,
  MAX_LINE_NESTING,
  MAX_LINE_PREFIX,
  MAX_MARKDOWN_CHARS,
  MAX_PIPES,
  MAX_TABLES,
  isCallStackExhausted,
  parseWithinLimits,
} from "@superbee/core/markdown-syntax";

test("the portable parser preserves GFM structure and offsets at the character limit", () => {
  const section = [
    "> *Quoted* [note](../notes/a.md) and café 漢字",
    "- [x] ~~done~~\r\n  - <https://example.org>",
    "| Name | Value |\r\n| --- | ---: |\r\n| α | [one][a] |",
    "[a]: ../one.md",
    "See [^1].\r\n\r\n[^1]: detail",
  ].join("\r\n\r\n");
  const body = ("\r\n\r\n" + section).padStart(MAX_MARKDOWN_CHARS, "x");
  const expected = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  assert.ok(isDeepStrictEqual(parseWithinLimits(body), expected), "portable tree differs from native GFM");
});

// Compare the decision so a missed limit never formats the entire tree in a failure report.
function admitted(body: string): boolean {
  return parseWithinLimits(body) !== null;
}

test("emphasis blocks share the document budget", () => {
  // Thematic breaks spend the same marker budget without building nested emphasis.
  const block = "*".repeat(MAX_BLOCK_EMPHASIS) + "\n\n";
  assert.equal(admitted(block.repeat(5)), true);
  assert.equal(admitted(block.repeat(6)), false);
});

test("a CRLF document counts each line end once", () => {
  const body = "a|b\n-|-\n" + "c\n".repeat(1_000);
  assert.equal(admitted(body), true);
  assert.deepEqual(parseWithinLimits(body.replace(/\n/g, "\r\n")).children.map((node) => node.type), ["table"]);
  const over = "|a|\r\n|-|\r\n" + "|c|\r\n".repeat(MAX_PIPES / 2);
  assert.equal(admitted(over), false);
});

test("each document total stops at its limit, sharing the limit with block scores", () => {
  assert.equal(admitted("a".repeat(MAX_MARKDOWN_CHARS + 1)), false);
  // Group markers into short quotes. A delimiter row spends table budget even without a header.
  const quote = "> ".repeat(MAX_LINE_NESTING) + "x\n\n";
  assert.equal(admitted(quote.repeat(Math.floor(MAX_LINE_MARKERS * 0.98 / MAX_LINE_NESTING))), true);
  assert.equal(admitted(quote.repeat(Math.ceil((MAX_LINE_MARKERS + 1) / MAX_LINE_NESTING))), false);
  assert.equal(admitted("-|\n\n".repeat(Math.floor(MAX_TABLES * 0.98))), true);
  assert.equal(admitted("-|\n\n".repeat(MAX_TABLES + 1)), false);
  assert.equal(admitted(("|".repeat(100) + "\n\n").repeat(Math.ceil(MAX_PIPES / 100) + 1)), false);
});

test("each nesting limit stops one marker past it", () => {
  assert.equal(admitted("> ".repeat(MAX_LINE_NESTING) + "x"), true);
  assert.equal(admitted("> ".repeat(MAX_LINE_NESTING + 1) + "x"), false);
  assert.equal(admitted(`${" ".repeat(MAX_LINE_PREFIX - 1)}- x`), true);
  assert.equal(admitted(`${" ".repeat(MAX_LINE_PREFIX)}- x`), false);
  assert.equal(admitted("*".repeat(MAX_BLOCK_EMPHASIS)), true);
  assert.equal(admitted("*".repeat(MAX_BLOCK_EMPHASIS + 1)), false);
});

test("only an exhausted call stack counts as a parse limit", () => {
  assert.equal(isCallStackExhausted(new RangeError("Maximum call stack size exceeded")), true);
  const internal = new Error("too much recursion");
  internal.name = "InternalError";
  assert.equal(isCallStackExhausted(internal), true);
  assert.equal(isCallStackExhausted(new RangeError("Invalid array length")), false);
  assert.equal(isCallStackExhausted(new TypeError("call stack")), false);
  assert.equal(isCallStackExhausted("Maximum call stack size exceeded"), false);
});

test("an error from the parser that is not a resource limit still surfaces", () => {
  assert.throws(() => parseWithinLimits({ length: 0 }), TypeError);
});
