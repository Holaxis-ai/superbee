/**
 * `@superbee/core/edge-harness`: the rows every edge source passes, for any source to run against
 * itself. Core's in-memory source and its folder and memory-store sources run these same rows; a
 * disk index or a hosted table runs them to prove it answers what they answer.
 *
 * {@link registerEdgeSourceContract} builds the source under test over one folder (see
 * {@link edgeCorpus}) in each OKF edition and checks every row it seeks, the nodes it names, and the
 * relationship page Core reads through it.
 *
 * Node-only: rows register through `node:test` by default and assert with `node:assert`.
 */
import assert from "node:assert/strict";
import nodeTest from "node:test";
import type { EdgeHeadV1, EdgePositionV1, EdgeSelectionV1, EdgeSource } from "../edges/source.js";
import { compareCodePoints } from "../code-point-order.js";
import { relationshipPage, type RelationshipPosition } from "../relationships.js";
import { edgeCorpus, type EdgeEdition } from "./corpus.js";

export { edgeCorpus, type EdgeEdition } from "./corpus.js";

/** Registers one row. `node:test`'s `test` has this shape. */
export interface EdgeContractTest {
  (name: string, fn: () => Promise<void>): unknown;
}

export interface EdgeSourceFixture {
  readonly source: EdgeSource;
  cleanup?(): Promise<void> | void;
}

export interface EdgeSourceContractOptions {
  readonly name: string;
  readonly test?: EdgeContractTest;
  /** The source over a folder holding exactly `files` (relative path to text, the root `index.md`
   * declaring `edition` included). */
  create(files: Readonly<Record<string, string>>, edition: EdgeEdition): Promise<EdgeSourceFixture> | EdgeSourceFixture;
}

type Row = readonly [from: string, to: string, text: string, href: string];

const LEGACY_ROWS: readonly Row[] = [
  ["metrics/m", "tasks/a", "z", "/tasks/a.md"],
  ["myXnotes/b", "notes/long", "n", "../notes/long.md"],
  ["my_notes/a", "notes/long", "n", "../notes/long.md"],
  ["notes/long", "tasks/b", "contains", "../tasks/b.md"],
  ["notes/long", "tasks/b", "Contains", "../tasks/b.md"],
  ["notes/long", "tasks/b", "contains ", "../tasks/b.md"],
  ["notes/long", "tasks/a", "\u{E9}", "../tasks/a.md"],
  ["notes/long", "tasks/a", "e\u{301}", "../tasks/a.md"],
  ["notes/long", "my_notes/a", "k", "../my_notes/a.md"],
  ["notes/long", "myXnotes/b", "j", "../myXnotes/b.md"],
  ["notes/long", "MY_NOTES/a", "i", "../MY_NOTES/a.md"],
  ["notes/long", "tasks/a", "h", "../tasks/a.md"],
  ["notes/long", "tasks/b", "g", "../tasks/b.md"],
  ["notes/long", "tasks/a", "f", "../tasks/a.md"],
  ["notes/long", "tasks/b", "contains", "../tasks/b.md"],
  ["notes/long", "tasks/a", "b", "../tasks/a.md"],
  ["people/\u{FF5E}", "tasks/a", "t", "../tasks/a.md"],
  ["people/\u{FF5E}", "tasks/a", "t", "../tasks/a.md"],
  ["people/\u{1D49C}", "tasks/a", "t", "../tasks/a.md"],
  ["people/\u{1D49C}", "people/\u{FF5E}", "contains", "\u{FF5E}.md"],
  ["roadmap-items/x", "tasks/a", "contains", "/tasks/a.md"],
  ["roadmap-items/x", "tasks/b", "supersedes", "/tasks/b.md"],
  ["tasks/a", "tasks/b", "b", "b.md"],
  ["tasks/a", "ghost", "dangling", "../ghost.md"],
  ["tasks/a", "tasks/a", "self", "a.md"],
  ["tasks/a", "tasks/b", "b", "b.md"],
  ["tasks/a", "tasks/b", "other b", "/tasks/b.md"],
  ["tasks/a", "tasks/okf:b", "bad", "okf:b.md"],
  ["tasks/a", "tasks/b", "code", "b.md"],
  ["tasks/a", "people/\u{FF5E}", "\u{DC}n\u{EF}c\u{F6}d\u{E9}", "../people/\u{FF5E}.md"],
  ["tasks/b", "tasks/a", "also a", "a.md"],
  ["tasks/b", "people/\u{1D49C}", "\u{DC}n\u{EF}c\u{F6}d\u{E9}", "../people/\u{1D49C}.md"],
];

/** Every row each edition answers, in the order a source answers them: by source in code point
 * order, then as written (reference links and path fields after inline links in OKF 0.3). */
const ROWS: Readonly<Record<EdgeEdition, readonly Row[]>> = {
  "0.1": LEGACY_ROWS,
  "0.2": LEGACY_ROWS,
  "0.3": [
    ["metrics/m", "tasks/b", "ref", "/tasks/b.md"],
    ["metrics/m", "tasks/a", "z", "/tasks/a.md"],
    ["metrics/m", "tasks/a", "resource", "../tasks/a.md"],
    ["metrics/m", "tasks/b", "sources.resource", "/tasks/b.md"],
    ["myXnotes/b", "notes/long", "n", "../notes/long.md"],
    ["my_notes/a", "notes/long", "n", "../notes/long.md"],
    ["notes/long", "tasks/b", "contains", "../tasks/b.md"],
    ["notes/long", "tasks/b", "Contains", "../tasks/b.md"],
    ["notes/long", "tasks/b", "contains ", "../tasks/b.md"],
    ["notes/long", "tasks/a", "\u{E9}", "../tasks/a.md"],
    ["notes/long", "tasks/a", "e\u{301}", "../tasks/a.md"],
    ["notes/long", "my_notes/a", "k", "../my_notes/a.md"],
    ["notes/long", "myXnotes/b", "j", "../myXnotes/b.md"],
    ["notes/long", "tasks/a", "h", "../tasks/a.md"],
    ["notes/long", "tasks/b", "g", "../tasks/b.md"],
    ["notes/long", "tasks/a", "f", "../tasks/a.md"],
    ["notes/long", "tasks/b", "contains", "../tasks/b.md"],
    ["notes/long", "tasks/a", "b", "../tasks/a.md"],
    ["people/\u{FF5E}", "tasks/a", "t", "../tasks/a.md"],
    ["people/\u{FF5E}", "tasks/a", "t", "../tasks/a.md"],
    ["roadmap-items/x", "tasks/a", "contains", "/tasks/a.md"],
    ["roadmap-items/x", "tasks/b", "supersedes", "/tasks/b.md"],
    ["roadmap-items/x", "tasks/b", "resource", "/tasks/b.md"],
    ["tasks/a", "tasks/b", "b", "b.md"],
    ["tasks/a", "tasks/a", "self", "a.md"],
    ["tasks/a", "tasks/b", "b", "b.md"],
    ["tasks/a", "tasks/b", "other b", "/tasks/b.md"],
    ["tasks/b", "tasks/a", "also a", "a.md"],
    ["tasks/b", "tasks/a", "a", "./a.md"],
  ],
};

type Head = readonly [title: string | null, type: string | null];
const LEGACY_HEADS: Readonly<Record<string, Head>> = {
  "tasks/a": ["A", "Task"],
  "tasks/b": ["B", "Task"],
  "people/\u{FF5E}": [null, "Person"],
  "people/\u{1D49C}": ["Script A", null],
  "roadmap-items/x": ["X", "Roadmap Item"],
  "metrics/m": ["M", "Metric"],
  "notes/long": ["Long", "Note"],
  "my_notes/a": ["Under score", "Note"],
  "myXnotes/b": ["Not under score", "Note"],
};
/** The nodes with their trimmed titles and types; in OKF 0.3 the untyped document is none. */
const HEADS: Readonly<Record<EdgeEdition, Readonly<Record<string, Head>>>> = {
  "0.1": LEGACY_HEADS,
  "0.2": LEGACY_HEADS,
  "0.3": {
    "tasks/a": ["A", "Task"],
    "tasks/b": ["B", "Task"],
    "people/\u{FF5E}": [null, "Person"],
    "roadmap-items/x": ["X", "Roadmap Item"],
    "metrics/m": ["M", "Metric"],
    "notes/long": ["Long", "Note"],
    "my_notes/a": ["Under score", "Note"],
    "myXnotes/b": ["Not under score", "Note"],
  },
};

const facet = (...values: string[]) => ({
  ids: values.filter((value) => !value.endsWith("/")),
  prefixes: values.filter((value) => value.endsWith("/")),
});

/** Selections with what they mean, checked against every row of the edition. */
const SELECTIONS: readonly EdgeSelectionV1[] = [
  {},
  { from: facet("tasks/a") },
  { from: facet("tasks/", "tasks/a", "tasks/") },
  { to: facet("tasks/a") },
  { to: facet("people/", "ghost") },
  { text: "Ünïcödé" },
  { from: facet("tasks/"), to: facet("people/") },
  { from: facet() },
  { to: facet() },
  { to: facet("tasks/a"), text: "t" },
  { from: facet("metrics/m") },
  { from: facet("roadmap-items/x"), text: "resource" },
  { to: facet("people/\u{1D49C}") },
  { to: facet("tasks/okf:b") },
  { from: facet("people/") },
  { from: facet("tasks/a"), to: facet("tasks/a") },
  { to: facet("nope/") },
  { from: facet("task") },
  { text: "" },
  // `_` and ASCII case are literal: an SQL `LIKE` would match each of these more widely.
  { from: facet("my_notes/") },
  { to: facet("my_notes/") },
  { to: facet("MY_NOTES/") },
  { to: facet("my_notes/a") },
  // Text is exact: no case folding, no trimming, no Unicode normalization.
  { text: "contains" },
  { text: "Contains" },
  { text: "contains " },
  { text: "\u00E9" },
  { text: "e\u0301" },
  { from: facet("notes/long") },
];

function selects(selection: EdgeSelectionV1, [from, to, text]: Row): boolean {
  const matches = (value: string, f: EdgeSelectionV1["from"]) =>
    f === undefined || f.ids.includes(value) || f.prefixes.some((prefix) => value.startsWith(prefix));
  return matches(from, selection.from) && matches(to, selection.to) && (selection.text === undefined || text === selection.text);
}

type PageRow = readonly [direction: "incoming" | "outgoing", documentId: string, label: string, title: string | null];
const LEGACY_PAGES: Readonly<Record<string, readonly PageRow[] | "not_found">> = {
  "tasks/a": [
    ["incoming", "metrics/m", "z", "M"],
    ["incoming", "notes/long", "f", "Long"],
    ["incoming", "notes/long", "b", "Long"],
    ["incoming", "notes/long", "\u{E9}", "Long"],
    ["incoming", "notes/long", "h", "Long"],
    ["incoming", "notes/long", "e\u{301}", "Long"],
    ["incoming", "people/\u{FF5E}", "t", null],
    ["incoming", "people/\u{1D49C}", "t", "Script A"],
    ["incoming", "roadmap-items/x", "contains", "X"],
    ["incoming", "tasks/b", "also a", "B"],
    ["outgoing", "people/\u{FF5E}", "\u{DC}n\u{EF}c\u{F6}d\u{E9}", null],
    ["outgoing", "tasks/b", "b", "B"],
    ["outgoing", "tasks/b", "code", "B"],
    ["outgoing", "tasks/b", "other b", "B"],
  ],
  "tasks/b": [
    ["incoming", "notes/long", "Contains", "Long"],
    ["incoming", "notes/long", "contains ", "Long"],
    ["incoming", "notes/long", "contains", "Long"],
    ["incoming", "notes/long", "g", "Long"],
    ["incoming", "roadmap-items/x", "supersedes", "X"],
    ["incoming", "tasks/a", "b", "A"],
    ["incoming", "tasks/a", "code", "A"],
    ["incoming", "tasks/a", "other b", "A"],
    ["outgoing", "people/\u{1D49C}", "\u{DC}n\u{EF}c\u{F6}d\u{E9}", "Script A"],
    ["outgoing", "tasks/a", "also a", "A"],
  ],
  "people/\u{FF5E}": [
    ["incoming", "people/\u{1D49C}", "contains", "Script A"],
    ["incoming", "tasks/a", "\u{DC}n\u{EF}c\u{F6}d\u{E9}", "A"],
    ["outgoing", "tasks/a", "t", "A"],
  ],
  "people/\u{1D49C}": [
    ["incoming", "tasks/b", "\u{DC}n\u{EF}c\u{F6}d\u{E9}", "B"],
    ["outgoing", "people/\u{FF5E}", "contains", null],
    ["outgoing", "tasks/a", "t", "A"],
  ],
  "roadmap-items/x": [
    ["outgoing", "tasks/a", "contains", "A"],
    ["outgoing", "tasks/b", "supersedes", "B"],
  ],
  "metrics/m": [
    ["outgoing", "tasks/a", "z", "A"],
  ],
  "notes/long": [
    ["incoming", "myXnotes/b", "n", "Not under score"],
    ["incoming", "my_notes/a", "n", "Under score"],
    ["outgoing", "myXnotes/b", "j", "Not under score"],
    ["outgoing", "my_notes/a", "k", "Under score"],
    ["outgoing", "tasks/a", "f", "A"],
    ["outgoing", "tasks/a", "b", "A"],
    ["outgoing", "tasks/a", "\u{E9}", "A"],
    ["outgoing", "tasks/a", "h", "A"],
    ["outgoing", "tasks/a", "e\u{301}", "A"],
    ["outgoing", "tasks/b", "Contains", "B"],
    ["outgoing", "tasks/b", "contains ", "B"],
    ["outgoing", "tasks/b", "contains", "B"],
    ["outgoing", "tasks/b", "g", "B"],
  ],
  "my_notes/a": [
    ["incoming", "notes/long", "k", "Long"],
    ["outgoing", "notes/long", "n", "Long"],
  ],
  "myXnotes/b": [
    ["incoming", "notes/long", "j", "Long"],
    ["outgoing", "notes/long", "n", "Long"],
  ],
  "MY_NOTES/a": "not_found",
  "ghost": "not_found",
};
/** Each document's whole relationship page: one row per direction, neighbor and label, sorted by
 * direction, neighbor in code points, then the label's key; no self links, no non-nodes. */
const PAGES: Readonly<Record<EdgeEdition, Readonly<Record<string, readonly PageRow[] | "not_found">>>> = {
  "0.1": LEGACY_PAGES,
  "0.2": LEGACY_PAGES,
  "0.3": {
    "tasks/a": [
      ["incoming", "metrics/m", "z", "M"],
      ["incoming", "metrics/m", "resource", "M"],
      ["incoming", "notes/long", "f", "Long"],
      ["incoming", "notes/long", "b", "Long"],
      ["incoming", "notes/long", "\u{E9}", "Long"],
      ["incoming", "notes/long", "h", "Long"],
      ["incoming", "notes/long", "e\u{301}", "Long"],
      ["incoming", "people/\u{FF5E}", "t", null],
      ["incoming", "roadmap-items/x", "contains", "X"],
      ["incoming", "tasks/b", "also a", "B"],
      ["incoming", "tasks/b", "a", "B"],
      ["outgoing", "tasks/b", "b", "B"],
      ["outgoing", "tasks/b", "other b", "B"],
    ],
    "tasks/b": [
      ["incoming", "metrics/m", "ref", "M"],
      ["incoming", "metrics/m", "sources.resource", "M"],
      ["incoming", "notes/long", "Contains", "Long"],
      ["incoming", "notes/long", "contains ", "Long"],
      ["incoming", "notes/long", "contains", "Long"],
      ["incoming", "notes/long", "g", "Long"],
      ["incoming", "roadmap-items/x", "resource", "X"],
      ["incoming", "roadmap-items/x", "supersedes", "X"],
      ["incoming", "tasks/a", "b", "A"],
      ["incoming", "tasks/a", "other b", "A"],
      ["outgoing", "tasks/a", "also a", "A"],
      ["outgoing", "tasks/a", "a", "A"],
    ],
    "people/\u{FF5E}": [
      ["outgoing", "tasks/a", "t", "A"],
    ],
    "people/\u{1D49C}": "not_found",
    "roadmap-items/x": [
      ["outgoing", "tasks/a", "contains", "A"],
      ["outgoing", "tasks/b", "resource", "B"],
      ["outgoing", "tasks/b", "supersedes", "B"],
    ],
    "metrics/m": [
      ["outgoing", "tasks/a", "z", "A"],
      ["outgoing", "tasks/a", "resource", "A"],
      ["outgoing", "tasks/b", "ref", "B"],
      ["outgoing", "tasks/b", "sources.resource", "B"],
    ],
    "notes/long": [
      ["incoming", "myXnotes/b", "n", "Not under score"],
      ["incoming", "my_notes/a", "n", "Under score"],
      ["outgoing", "myXnotes/b", "j", "Not under score"],
      ["outgoing", "my_notes/a", "k", "Under score"],
      ["outgoing", "tasks/a", "f", "A"],
      ["outgoing", "tasks/a", "b", "A"],
      ["outgoing", "tasks/a", "\u{E9}", "A"],
      ["outgoing", "tasks/a", "h", "A"],
      ["outgoing", "tasks/a", "e\u{301}", "A"],
      ["outgoing", "tasks/b", "Contains", "B"],
      ["outgoing", "tasks/b", "contains ", "B"],
      ["outgoing", "tasks/b", "contains", "B"],
      ["outgoing", "tasks/b", "g", "B"],
    ],
    "my_notes/a": [
      ["incoming", "notes/long", "k", "Long"],
      ["outgoing", "notes/long", "n", "Long"],
    ],
    "myXnotes/b": [
      ["incoming", "notes/long", "j", "Long"],
      ["outgoing", "notes/long", "n", "Long"],
    ],
    "MY_NOTES/a": "not_found",
    "ghost": "not_found",
  },
};

type StepRow = readonly [id: string, hop: number, direction: "outgoing" | "incoming", link: Row];

/**
 * The walk read straight from its definition over an edition's rows: every candidate of a hop
 * sorted by (rank of the node it comes from, outgoing first, the reached id, written position),
 * the first of each id kept. A row's written position is its place among its source's rows.
 */
function expectedWalk(edition: EdgeEdition, start: readonly string[], hops: number, limit: number) {
  const rows = ROWS[edition];
  const heads = HEADS[edition];
  const position = rows.map((row, index) => index - rows.findIndex(([from]) => from === row[0]));
  const reached = new Set<string>();
  let frontier: string[] = [];
  for (const id of start) if (id in heads && !reached.has(id)) (reached.add(id), frontier.push(id));
  const steps: StepRow[] = [];
  for (let hop = 1; hop <= hops && frontier.length > 0; hop++) {
    const candidates: [number, number, string, number, Row][] = [];
    for (const [index, row] of rows.entries()) {
      const [from, to] = row;
      if (frontier.includes(from) && to in heads && !reached.has(to)) candidates.push([frontier.indexOf(from), 0, to, position[index]!, row]);
      if (frontier.includes(to) && from in heads && !reached.has(from)) candidates.push([frontier.indexOf(to), 1, from, position[index]!, row]);
    }
    candidates.sort((a, b) => a[0] - b[0] || a[1] - b[1] || compareCodePoints(a[2], b[2]) || a[3] - b[3]);
    frontier = [];
    for (const [, direction, id, , row] of candidates) {
      if (reached.has(id)) continue;
      reached.add(id);
      frontier.push(id);
      steps.push([id, hop, direction === 0 ? "outgoing" : "incoming", row]);
    }
  }
  return { steps: steps.slice(0, limit), more: steps.length > limit };
}

/** Walks checked against {@link expectedWalk}: starts, hops and limits. */
const WALKS: readonly (readonly [start: readonly string[], hops: number, limit: number])[] = [
  [["tasks/a"], 0, 100],
  [["tasks/a"], 1, 100],
  [["tasks/a"], 2, 100],
  [["tasks/a"], 3, 100],
  [["tasks/a"], 3, 0],
  [["tasks/a"], 3, 1],
  [["tasks/a"], 3, 5],
  [["tasks/a"], 3, 6],
  [["tasks/a"], 1, 5],
  [["ghost", "tasks/b", "tasks/a", "tasks/b"], 2, 100],
  [["notes/long"], 3, 100],
  [["my_notes/a", "people/\u{FF5E}"], 3, 100],
  [["people/\u{1D49C}"], 2, 100],
  [["metrics/m", "roadmap-items/x"], 1, 100],
  [["MY_NOTES/a", "ghost", "tasks/okf:b"], 3, 100],
  [[], 3, 100],
];

async function stepsOf(source: EdgeSource, start: readonly string[], hops: number, limit: number) {
  const read = await source.walk(start, hops, limit);
  assert.equal(read.status, "ready");
  if (read.status !== "ready") throw new Error("unreachable");
  const heads = await source.heads(read.steps.map(({ id }) => id));
  assert.equal(heads.status, "ready");
  for (const step of read.steps) {
    const head: EdgeHeadV1 | undefined = heads.status === "ready" ? heads.heads.get(step.id) : undefined;
    assert.deepEqual([step.title, step.type], [head?.title, head?.type], `${step.id}'s head`);
  }
  return {
    steps: read.steps.map(({ id, hop, direction, link: { from, to, text, href } }): StepRow => [id, hop, direction, [from, to, text, href]]),
    more: read.more,
  };
}

async function rowsOf(source: EdgeSource, selection: EdgeSelectionV1, limit?: number, after?: EdgePositionV1) {
  const read = await source.edges(selection, limit, after);
  assert.equal(read.status, "ready");
  if (read.status !== "ready") throw new Error("unreachable");
  return { rows: read.edges.map(({ from, to, text, href }): Row => [from, to, text, href]), more: read.more };
}

/** Every row `selection` matches, read `limit` at a time, each page from the last one's `next`. */
async function pagedRowsOf(source: EdgeSource, selection: EdgeSelectionV1, limit: number) {
  const rows: Row[] = [];
  let after: EdgePositionV1 | undefined;
  for (let page = 0; ; page++) {
    const read = await source.edges(selection, limit, after);
    assert.equal(read.status, "ready");
    if (read.status !== "ready") throw new Error("unreachable");
    assert.ok(read.edges.length <= limit, "a page holds at most limit rows");
    rows.push(...read.edges.map(({ from, to, text, href }): Row => [from, to, text, href]));
    if (!read.more) {
      assert.equal(read.next, undefined, "no next without more");
      return rows;
    }
    assert.equal(read.edges.length, limit, "a page with more is full");
    const last = read.edges.at(-1)!;
    assert.ok(read.next !== undefined, "more answers next");
    assert.equal(read.next.from, last.from, "next names the last row's document");
    assert.ok(Number.isSafeInteger(read.next.ordinal) && read.next.ordinal >= 0, "next's ordinal is a non-negative integer");
    after = read.next;
    assert.ok(page < 1000, "paging ends");
  }
}

/** Registers every row of the contract for one source, in each edition. */
export function registerEdgeSourceContract(options: EdgeSourceContractOptions): void {
  const test = options.test ?? (nodeTest as EdgeContractTest);
  for (const edition of ["0.1", "0.2", "0.3"] as const) {
    const withSource = async (body: (source: EdgeSource) => Promise<void>) => {
      const fixture = await options.create(edgeCorpus(edition), edition);
      try {
        await body(fixture.source);
      } finally {
        await fixture.cleanup?.();
      }
    };
    const all = ROWS[edition];

    test(`${options.name}, OKF ${edition}: every occurrence is a row, by source in code points, then as written`, () =>
      withSource(async (source) => {
        assert.deepEqual(await rowsOf(source, {}), { rows: all, more: false });
      }));

    test(`${options.name}, OKF ${edition}: a selection answers exactly the rows it selects, each once, in the same order`, () =>
      withSource(async (source) => {
        for (const selection of SELECTIONS)
          assert.deepEqual(
            await rowsOf(source, selection),
            { rows: all.filter((row) => selects(selection, row)), more: false },
            JSON.stringify(selection),
          );
      }));

    test(`${options.name}, OKF ${edition}: over the limit is more, with exactly the first rows in order`, () =>
      withSource(async (source) => {
        for (const limit of [0, 1, 11, all.length - 1, all.length, all.length + 1])
          assert.deepEqual(
            await rowsOf(source, {}, limit),
            { rows: all.slice(0, limit), more: all.length > limit },
            `limit ${limit}`,
          );
        for (const selection of SELECTIONS) {
          const selected = all.filter((row) => selects(selection, row));
          for (const limit of [1, 2, 10])
            assert.deepEqual(
              await rowsOf(source, selection, limit),
              { rows: selected.slice(0, limit), more: selected.length > limit },
              `${JSON.stringify(selection)}, limit ${limit}`,
            );
        }
      }));

    test(`${options.name}, OKF ${edition}: paging with next as after reads every row once, in order`, () =>
      withSource(async (source) => {
        for (const limit of [1, 2, 3, 10])
          assert.deepEqual(await pagedRowsOf(source, {}, limit), all, `limit ${limit}`);
        for (const selection of SELECTIONS) {
          const selected = all.filter((row) => selects(selection, row));
          for (const limit of [1, 2, 5])
            assert.deepEqual(await pagedRowsOf(source, selection, limit), selected, `${JSON.stringify(selection)}, limit ${limit}`);
        }
        // A whole read answers no next; a page of zero rows names no position.
        const whole = await source.edges({}, all.length);
        assert.ok(whole.status === "ready" && !whole.more && whole.next === undefined);
        const empty = await source.edges({}, 0);
        assert.ok(empty.status === "ready" && empty.more && empty.next === undefined);
      }));

    test(`${options.name}, OKF ${edition}: after a position whose document holds no row, the next document's rows follow`, () =>
      withSource(async (source) => {
        const later = (from: string) => all.filter((row) => compareCodePoints(row[0], from) > 0);
        // Between documents, before every one, and past every one.
        for (const from of ["o", "notes/long0", "", "tasks/b0", "zzz"])
          assert.deepEqual(await rowsOf(source, {}, undefined, { from, ordinal: 0 }), { rows: later(from), more: false }, from);
        // A position past a document's last row: the documents after it in code points, so
        // U+1D49C (a surrogate pair, below U+FF5E in UTF-16) follows U+FF5E.
        const past = { from: "people/\u{FF5E}", ordinal: Number.MAX_SAFE_INTEGER };
        assert.deepEqual(await rowsOf(source, {}, undefined, past), { rows: later(past.from), more: false });
        assert.deepEqual(
          await rowsOf(source, { from: facet("people/") }, undefined, past),
          { rows: later(past.from).filter((row) => row[0].startsWith("people/")), more: false },
        );
        for (const after of [{ from: "tasks/a", ordinal: -1 }, { from: "tasks/a", ordinal: 1.5 }, { from: 1, ordinal: 0 }, null])
          await assert.rejects(source.edges({}, 1, after as unknown as EdgePositionV1), TypeError, JSON.stringify(after));
      }));

    test(`${options.name}, OKF ${edition}: heads name the nodes with their trimmed titles and types, nothing else`, () =>
      withSource(async (source) => {
        const asked = [...Object.keys(LEGACY_HEADS), "MY_NOTES/a", "ghost", "tasks/okf:b", "tasks/", ""];
        const read = await source.heads(asked);
        assert.equal(read.status, "ready");
        if (read.status !== "ready") return;
        const named = Object.fromEntries(
          [...read.heads].map(([id, head]) => (assert.equal(head.id, id), [id, [head.title, head.type]])),
        );
        assert.deepEqual(named, HEADS[edition]);
      }));

    test(`${options.name}, OKF ${edition}: Core's relationship page reads the same neighbors through it`, () =>
      withSource(async (source) => {
        for (const [documentId, expected] of Object.entries(PAGES[edition])) {
          const page = await relationshipPage(source, documentId, 30);
          if (expected === "not_found") {
            assert.deepEqual(page, { status: "not_found" }, documentId);
            continue;
          }
          assert.equal(page.status, "ready", documentId);
          if (page.status !== "ready") continue;
          assert.deepEqual(page.rows.map(({ direction, documentId: id, label, title }) => [direction, id, label, title]), expected, documentId);
          assert.equal(page.more, false);
          // Two at a time, each page strictly after the last row of the one before.
          const paged: PageRow[] = [];
          let after: RelationshipPosition | undefined;
          for (;;) {
            const next = await relationshipPage(source, documentId, 2, after);
            assert.equal(next.status, "ready");
            if (next.status !== "ready") break;
            paged.push(...next.rows.map(({ direction, documentId: id, label, title }): PageRow => [direction, id, label, title]));
            const last = next.rows.at(-1);
            if (!next.more || last === undefined) break;
            after = { direction: last.direction, documentId: last.documentId, labelKey: last.labelKey };
          }
          assert.deepEqual(paged, expected, `${documentId}, paged`);
        }
      }));

    test(`${options.name}, OKF ${edition}: a walk reaches each node once, by its least link, hop by hop, in order`, () =>
      withSource(async (source) => {
        for (const [start, hops, limit] of WALKS)
          assert.deepEqual(
            await stepsOf(source, start, hops, limit),
            expectedWalk(edition, start, hops, limit),
            JSON.stringify({ start, hops, limit }),
          );
        for (const [hops, limit] of [[-1, 1], [1, -1], [1.5, 1], [1, Number.NaN], [1, Infinity]] as const)
          await assert.rejects(source.walk(["tasks/a"], hops, limit), TypeError, `${hops}, ${limit}`);
      }));
  }
  // One walk written out, so the definition above is checked against a reading by hand.
  test(`${options.name}, OKF 0.3: two hops from tasks/a, as written out`, async () => {
    const fixture = await options.create(edgeCorpus("0.3"), "0.3");
    try {
      const read = await fixture.source.walk(["tasks/a"], 2, 100);
      assert.deepEqual(read, {
        status: "ready",
        more: false,
        steps: [
          step("tasks/b", "B", "Task", 1, "outgoing", ["tasks/a", "tasks/b", "b", "b.md"]),
          step("metrics/m", "M", "Metric", 1, "incoming", ["metrics/m", "tasks/a", "z", "/tasks/a.md"]),
          step("notes/long", "Long", "Note", 1, "incoming", ["notes/long", "tasks/a", "\u{E9}", "../tasks/a.md"]),
          step("people/\u{FF5E}", null, "Person", 1, "incoming", ["people/\u{FF5E}", "tasks/a", "t", "../tasks/a.md"]),
          step("roadmap-items/x", "X", "Roadmap Item", 1, "incoming", ["roadmap-items/x", "tasks/a", "contains", "/tasks/a.md"]),
          step("myXnotes/b", "Not under score", "Note", 2, "outgoing", ["notes/long", "myXnotes/b", "j", "../myXnotes/b.md"]),
          step("my_notes/a", "Under score", "Note", 2, "outgoing", ["notes/long", "my_notes/a", "k", "../my_notes/a.md"]),
        ],
      });
    } finally {
      await fixture.cleanup?.();
    }
  });
}

function step(id: string, title: string | null, type: string, hop: number, direction: "outgoing" | "incoming", [from, to, text, href]: Row) {
  return { id, title, type, hop, direction, link: { from, to, text, href } };
}
