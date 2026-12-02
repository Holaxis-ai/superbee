/**
 * The folder every edge source is tested over, as file paths and their exact text. One set of
 * documents is read under each OKF edition: OKF 0.1 and 0.2 count every body link, OKF 0.3 counts
 * only links between typed documents, reads reference-style links, and adds path fields.
 */
export type EdgeEdition = "0.1" | "0.2" | "0.3";

const DOCUMENTS: Readonly<Record<string, string>> = {
  // Repeated links, a self link, a link to a missing document, links across bundles, text that is
  // not a link (a wikilink, code), and a target whose code point and code unit orders differ.
  "tasks/a.md": [
    "---",
    "type: Task",
    "title: A",
    "---",
    "[b](b.md) [dangling](../ghost.md) [self](a.md) [b](b.md) [other b](/tasks/b.md)",
    "",
    "[x](okf://other/x.md) [bad](okf:b.md) [[b]] `[code](b.md)` [Ünïcödé](../people/～.md)",
    "",
  ].join("\n"),
  "tasks/b.md": '---\ntype: Task\ntitle: "  B  "\n---\n[also a](a.md) [a](./a.md "Title") [Ünïcödé](../people/\u{1D49C}.md)\n',
  // No title.
  "people/～.md": "---\ntype: Person\n---\n[t](../tasks/a.md) [t](../tasks/a.md)\n",
  // No type: a node before OKF 0.3, not one in it.
  "people/\u{1D49C}.md": "---\ntitle: Script A\n---\n[t](../tasks/a.md) [contains](～.md)\n",
  // A path field, which counts only in OKF 0.3.
  "roadmap-items/x.md": "---\ntype: Roadmap Item\ntitle: X\nresource: /tasks/b.md\n---\n[contains](/tasks/a.md) [supersedes](/tasks/b.md)\n",
  // Path fields, one to an untyped document, and a reference-style link.
  "metrics/m.md": [
    "---",
    "type: Metric",
    "title: M",
    "resource: ../tasks/a.md",
    "sources: [{ resource: /tasks/b.md }]",
    "status: deprecated",
    "superseded_by: /people/\u{1D49C}.md",
    "---",
    "[ref][r] [z](/tasks/a.md)",
    "",
    "[r]: /tasks/b.md",
    "",
  ].join("\n"),
  // More than nine links, so written order is not text order of a position. Link texts that differ
  // only by case, a trailing space, or NFC against NFD. Targets whose ids an SQL `LIKE` would
  // confuse: `_` is a wildcard there, and its ASCII matching ignores case. Ids that differ only by
  // case cannot both be files on a case-insensitive host, so that pair is link targets only.
  "notes/long.md": [
    "---",
    "type: Note",
    "title: Long",
    "---",
    "[contains](../tasks/b.md) [Contains](../tasks/b.md) [contains ](../tasks/b.md) [\u00e9](../tasks/a.md)",
    "[e\u0301](../tasks/a.md) [k](../my_notes/a.md) [j](../myXnotes/b.md) [i](../MY_NOTES/a.md)",
    "[h](../tasks/a.md) [g](../tasks/b.md) [f](../tasks/a.md) [contains](../tasks/b.md) [b](../tasks/a.md)",
    "",
  ].join("\n"),
  "my_notes/a.md": "---\ntype: Note\ntitle: Under score\n---\n[n](../notes/long.md)\n",
  "myXnotes/b.md": "---\ntype: Note\ntitle: Not under score\n---\n[n](../notes/long.md)\n",
};

/** The folder's files under `edition`, root `index.md` included. */
export function edgeCorpus(edition: EdgeEdition): Readonly<Record<string, string>> {
  return { "index.md": `---\nokf_version: "${edition}"\ntitle: Edges\n---\n# Edges\n`, ...DOCUMENTS };
}
