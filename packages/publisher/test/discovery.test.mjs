import assert from "node:assert/strict";
import test from "node:test";
import {
  renderAgentDiscoveryLinksV1,
  renderLlmsTxtV1,
  renderPageDirectory,
} from "@superbee/publisher/discovery";
const decoder = new TextDecoder();
const llms = (input, options) => decoder.decode(renderLlmsTxtV1(input, options));

test("llms.txt has one layout: title, summary, as-of, details, then non-empty sections", () => {
  assert.equal(
    llms({
      title: "Town guide",
      summary: "Places, events,\nand updates.",
      asOf: "2026-10-03T12:00:00-04:00",
      details: ["Every link points at published Markdown."],
      sections: [
        { title: "How to answer", markdown: "Use the calendar for events.\n\n- Places: `/places`" },
        {
          title: "Places",
          items: [
            { title: "Farmers market", url: "/bundle/places/market.md", description: "Saturdays." },
            { title: "Library", url: "https://example.org/library" },
          ],
        },
      ],
    }),
    [
      "# Town guide",
      "",
      "> Places, events, and updates.",
      "",
      "As of 2026-10-03T12:00:00-04:00.",
      "",
      "Every link points at published Markdown.",
      "",
      "## How to answer",
      "",
      "Use the calendar for events.",
      "",
      "- Places: `/places`",
      "",
      "## Places",
      "",
      "- [Farmers market](/bundle/places/market.md): Saturdays.",
      "- [Library](https://example.org/library)",
      "",
    ].join("\n"),
  );
  assert.equal(llms({ title: "Only", sections: [] }), "# Only\n");
  assert.equal(llms({ title: "Date", asOf: "2026-10-03", sections: [] }), "# Date\n\nAs of 2026-10-03.\n");
});

test("display text is collapsed and link text is escaped so no value can restructure the file", () => {
  const out = llms({
    title: "A\n# not a heading",
    summary: "one\r\ntwo\tthree",
    details: [
      "# looks like a heading",
      "> looks like a quote",
      "- a list",
      "1. ordered",
      "2) ordered",
      "```",
      "~~~",
      "<!-- comment",
      "<script>",
      "---",
      "=== underline",
      "| table |",
      "_ rule",
      "[r]: /x",
      "[Docs](https://example.org/d) explain it",
    ],
    sections: [
      {
        title: "S\n## injected",
        items: [
          {
            title: "Back\\slash [x](https://evil.example)",
            url: "https://example.org/a b(c)<d>",
            description: "line\n- not a row",
          },
        ],
      },
    ],
  });
  assert.equal(
    out,
    [
      "# A # not a heading",
      "",
      "> one two three",
      "",
      "\\# looks like a heading",
      "",
      "\\> looks like a quote",
      "",
      "\\- a list",
      "",
      "1\\. ordered",
      "",
      "2\\) ordered",
      "",
      "\\```",
      "",
      "\\~~~",
      "",
      "\\<!-- comment",
      "",
      "\\<script>",
      "",
      "\\---",
      "",
      "\\=== underline",
      "",
      "\\| table |",
      "",
      "\\_ rule",
      "",
      "\\[r]: /x",
      "",
      "[Docs](https://example.org/d) explain it",
      "",
      "## S ## injected",
      "",
      "- [Back\\\\slash \\[x\\](https://evil.example)](https://example.org/a%20b%28c%29%3Cd%3E): line - not a row",
      "",
    ].join("\n"),
  );
  assert.equal(out.split("\n").filter((line) => line.startsWith("- ")).length, 1);
  assert.equal(out.split("\n").filter((line) => line.startsWith("#")).length, 2);
});

test("empty sections, empty descriptions, and empty summaries are omitted rather than emitted blank", () => {
  assert.equal(
    llms({
      title: "T",
      summary: "  \n ",
      sections: [
        { title: "No items" },
        { title: "Empty items", items: [] },
        { title: "Blank markdown", markdown: "\n  \n" },
        { title: "Kept", items: [{ title: "x", url: "/x", description: " \t " }] },
      ],
    }),
    "# T\n\n## Kept\n\n- [x](/x)\n",
  );
});

test("llms-full.txt is the same document with the fullOnly sections included", () => {
  const input = {
    title: "Guide",
    sections: [
      { title: "Sections", items: [{ title: "Now", url: "/now/" }] },
      { title: "Places", fullOnly: true, items: [{ title: "Market", url: "/bundle/places/market.md" }] },
      {
        title: "Optional",
        items: [{ title: "Full index", url: "/llms-full.txt", description: "Every place." }],
      },
    ],
  };
  const index = llms(input);
  const full = llms(input, { full: true });
  assert.doesNotMatch(index, /## Places|Market/);
  assert.match(index, /## Optional\n\n- \[Full index\]\(\/llms-full\.txt\): Every place\.\n$/);
  assert.equal(
    full,
    index.replace("## Optional", "## Places\n\n- [Market](/bundle/places/market.md)\n\n## Optional"),
  );
  assert.throws(
    () =>
      llms({
        title: "x",
        sections: [{ title: "s", fullOnly: true, items: [{ title: "a", url: "http://x" }] }],
      }),
    TypeError,
    "a full-only section is validated even when the index omits it",
  );
});

test("links accept only https URLs and same-origin paths", () => {
  const row = (url) => llms({ title: "T", sections: [{ title: "S", items: [{ title: "x", url }] }] });
  for (const url of ["https://example.org", "HTTPS://example.org/a?b=c#d", "/", "/bundle/a.md", "/a//b"]) {
    assert.match(row(url), /- \[x\]\(/, url);
  }
  for (const url of [
    "",
    "http://example.org",
    "javascript:alert(1)",
    "data:text/plain,x",
    "mailto:a@example.org",
    "ftp://example.org",
    "//evil.example/x",
    "/\\evil.example",
    "relative/path",
    "./x",
    "../x",
    "?q",
    "#frag",
    "https://",
    "https://user:pw@example.org",
    "https://example.org/\n# injected",
    "/a\u0000b",
    "/a\u0085b",
    42,
    null,
    undefined,
    // Markdown reads `\` as an escape while URL reads it as `/`: the host would differ.
    "https://good.example\\@evil.example/",
    "/a\\b",
    "/\\/evil.example",
  ]) {
    assert.throws(() => row(url), TypeError, JSON.stringify(url));
  }
});

test("a link destination cannot decode into a different URL than the one validated", () => {
  const row = (url) =>
    llms({ title: "T", sections: [{ title: "S", items: [{ title: "x", url }] }] })
      .split("\n")
      .find((line) => line.startsWith("- "));
  // Markdown decodes entity references in a destination, so entity-shaped sequences are refused.
  for (const url of [
    "/&#47;evil.example/x",
    "https://good.example&#64;evil.example/",
    "https://good.example&#x40;evil.example/",
    "/&sol;evil.example/x",
    "/a&amp;b",
    "https://example.org/?a=1&#38;b=2",
    "https://good.example&#X40;other.example/",
    // A browser decodes numeric references in an attribute without the `;`.
    "https://good.example&#64evil.example/",
    "/&#47evil.example/x",
    "/&#47/evil.example/x",
    "/&#x2F/evil.example",
    "/&#X2F/other.example",
    "/&#92evil.example",
    "/&#0047evil",
  ]) {
    assert.throws(() => row(url), TypeError, url);
    assert.throws(() => renderAgentDiscoveryLinksV1({ markdownHref: url }), TypeError, url);
  }
  // A bare `&` is not decoded by Markdown, so query strings stay exactly as written for agents.
  assert.equal(row("https://example.org/?a=1&b=2"), "- [x](https://example.org/?a=1&b=2)");
  assert.equal(
    row("https://github.com/o/r?tab=readme-ov-file&plain=1"),
    "- [x](https://github.com/o/r?tab=readme-ov-file&plain=1)",
  );
  assert.equal(row("/search?q=a&lang=en&x"), "- [x](/search?q=a&lang=en&x)");
  assert.equal(row("/a?x=1&lt=2"), "- [x](/a?x=1&lt=2)", "a named reference without `;` is left as written");
  // Head links are attribute-escaped, which writes `&` as `&amp;` for HTML.
  assert.equal(
    renderAgentDiscoveryLinksV1({ llmsTxtHref: "/llms.txt?a=1&b=2" }),
    '<link rel="describedby" href="/llms.txt?a=1&amp;b=2">',
  );
  assert.throws(
    () => renderAgentDiscoveryLinksV1({ markdownHref: "https://good.example\\@evil.example/x.md" }),
    TypeError,
  );
});

test("asOf is a real RFC 3339 date or date-time", () => {
  for (const asOf of [
    "2024-02-29",
    "2026-12-31T23:59:60Z",
    "2026-10-03T00:00:00.123+14:00",
    "2026-10-03T12:00:00-04:00",
  ]) {
    assert.match(
      llms({ title: "T", asOf, sections: [] }),
      new RegExp(`As of ${asOf.replaceAll(".", "\\.").replaceAll("+", "\\+")}\\.`),
      asOf,
    );
  }
  for (const asOf of [
    "2026-13-45T25:99Z",
    "2026-10-03T12:00Z",
    "2026-02-29",
    "2026-04-31",
    "2026-10-03T24:00:00Z",
    "2026-10-03T12:00:61Z",
    "2026-10-03T12:00:00+24:00",
    "2026-10-03T12:00:00",
    "2026-00-10",
    "26-10-03",
  ]) {
    assert.throws(() => llms({ title: "T", asOf, sections: [] }), TypeError, asOf);
  }
});

test("invalid llms.txt input fails instead of rendering a guess", () => {
  const ok = { title: "T", sections: [] };
  for (const [input, options] of [
    [null],
    [{ sections: [] }],
    [{ title: "  ", sections: [] }],
    [{ title: "T" }],
    [{ title: "T", sections: {} }],
    [{ title: "T\u0001", sections: [] }],
    [{ ...ok, summary: 3 }],
    [{ ...ok, details: "x" }],
    [{ ...ok, details: [" "] }],
    [{ ...ok, asOf: "yesterday" }],
    [{ ...ok, asOf: "2026-10-03T12:00:00" }],
    [{ ...ok, sections: [null] }],
    [{ ...ok, sections: [{ items: [] }] }],
    [{ ...ok, sections: [{ title: "s", items: [{ url: "/x" }] }] }],
    [{ ...ok, sections: [{ title: "s", items: [{ title: "x", url: "/x", description: 1 }] }] }],
    [{ ...ok, sections: [{ title: "s", fullOnly: "yes", items: [] }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "intro\n## Heading" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "   # Heading" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "a\r\nb" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "Injected\n===" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "Injected\n---" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "a\n\n***" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "a\n\n* * *" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "a\n\n___" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "a\n\n- - -" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "```\nx" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "~~~\nx\n~~~" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "<!--" }] }],
    [{ ...ok, sections: [{ title: "s", markdown: "text\n<script>x</script>" }] }],
    [ok, { full: "yes" }],
    [ok, null],
  ]) {
    assert.throws(() => renderLlmsTxtV1(input, options), TypeError, JSON.stringify([input, options]));
  }
});

test("page head links advertise the Markdown and site directory independently", () => {
  assert.equal(
    renderAgentDiscoveryLinksV1({ markdownHref: "/bundle/learn/start-here.md", llmsTxtHref: "/llms.txt" }),
    '<link rel="alternate" type="text/markdown" href="/bundle/learn/start-here.md"><link rel="describedby" href="/llms.txt">',
  );
  assert.equal(
    renderAgentDiscoveryLinksV1({ llmsTxtHref: "https://example.org/guide/llms.txt" }),
    '<link rel="describedby" href="https://example.org/guide/llms.txt">',
  );
  assert.equal(
    renderAgentDiscoveryLinksV1({ markdownHref: "/bundle/a.md" }),
    '<link rel="alternate" type="text/markdown" href="/bundle/a.md">',
  );
  assert.equal(renderAgentDiscoveryLinksV1({}), "");
  assert.equal(
    renderAgentDiscoveryLinksV1({ markdownHref: `/a&b"c'd<e>.md` }),
    '<link rel="alternate" type="text/markdown" href="/a&amp;b&quot;c&#39;d&lt;e&gt;.md">',
  );
  for (const links of [
    null,
    "x",
    { markdownHref: "javascript:alert(1)" },
    { llmsTxtHref: "//evil.example/llms.txt" },
    { llmsTxtHref: "http://example.org/llms.txt" },
    { markdownHref: "" },
    { markdownHref: "/a\nb" },
    { llmsTxtHref: "llms.txt" },
  ]) {
    assert.throws(() => renderAgentDiscoveryLinksV1(links), TypeError, JSON.stringify(links));
  }
});

test("a site advertises only the reviewed directory under its configured base", async () => {
  const { build, fingerprint } = await import("@superbee/publisher");
  const site = {
    title: "A [guide]",
    edition: "0.3",
    base: "/books/",
    pages: [{ id: "start", title: "Use <code> [here]", body: "Hi", private: "draft" }],
  };
  const files = build(site, fingerprint(site));
  assert.equal(
    files.get("llms.txt"),
    "# A \\[guide\\]\n\n- [Use \\<code\\> \\[here\\]](/books/text/start.md)\n",
  );
  for (const file of ["index.html", "pages/start/index.html"]) {
    assert.ok(files.get(file).includes('<link rel="describedby" href="/books/llms.txt">'));
  }
  assert.ok(files.get("pages/start/index.html").includes('type="text/markdown" href="/books/text/start.md"'));
  assert.throws(() => renderPageDirectory("Guide", [{ title: "Other", url: "//other.example" }]), TypeError);
  assert.equal(
    llms({ title: "A [guide]", sections: [{ title: "Chapter", items: [{ title: "A <3", url: "/a" }] }] }),
    "# A [guide]\n\n## Chapter\n\n- [A <3](/a)\n",
  );
});

test("portable directories opt into explicit links relative to llms.txt", () => {
  const render = (url, relativePaths = true) =>
    llms({ title: "Kit", sections: [{ title: "Pages", items: [{ title: "Open", url }] }] }, { relativePaths });
  assert.ok(render("./assets/a b").includes("](./assets/a%20b)"));
  assert.ok(render("./").includes("](./)"));
  assert.throws(() => render("./asset", false), TypeError);
  for (const url of ["//example.org", "http://example.org", "javascript:alert(1)", "./a&#47;b", "./a\nb", "./a\\b"]) {
    assert.throws(() => render(url), TypeError);
  }
  const markdown = "\n  \n  keep indentation" + "\t".repeat(65536) + "end\t\n";
  assert.ok(llms({ title: "Kit", sections: [{ title: "Pages", markdown }] }).endsWith("  keep indentation" + "\t".repeat(65536) + "end\n"));
});
