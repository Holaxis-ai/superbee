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
import type { EdgeSelectionV1, EdgeSource } from "../edges/source.js";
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

const A = "people/\u{1D49C}";
const FW = "people/～";

const LEGACY_ROWS: readonly Row[] = [
  ["metrics/m", "tasks/a", "z", "/tasks/a.md"],
  [FW, "tasks/a", "t", "../tasks/a.md"],
  [FW, "tasks/a", "t", "../tasks/a.md"],
  [A, "tasks/a", "t", "../tasks/a.md"],
  [A, FW, "contains", "～.md"],
  ["roadmap-items/x", "tasks/a", "contains", "/tasks/a.md"],
  ["roadmap-items/x", "tasks/b", "supersedes", "/tasks/b.md"],
  ["tasks/a", "tasks/b", "b", "b.md"],
  ["tasks/a", "ghost", "dangling", "../ghost.md"],
  ["tasks/a", "tasks/a", "self", "a.md"],
  ["tasks/a", "tasks/b", "b", "b.md"],
  ["tasks/a", "tasks/b", "other b", "/tasks/b.md"],
  ["tasks/a", "tasks/okf:b", "bad", "okf:b.md"],
  ["tasks/a", "tasks/b", "code", "b.md"],
  ["tasks/a", FW, "Ünïcödé", "../people/～.md"],
  ["tasks/b", "tasks/a", "also a", "a.md"],
  ["tasks/b", A, "Ünïcödé", "../people/\u{1D49C}.md"],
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
    [FW, "tasks/a", "t", "../tasks/a.md"],
    [FW, "tasks/a", "t", "../tasks/a.md"],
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

const LEGACY_HEADS = { "tasks/a": "A", "tasks/b": "B", [FW]: null, [A]: "Script A", "roadmap-items/x": "X", "metrics/m": "M" };
/** The nodes and their titles; in OKF 0.3 the untyped document is none. */
const HEADS: Readonly<Record<EdgeEdition, Readonly<Record<string, string | null>>>> = {
  "0.1": LEGACY_HEADS,
  "0.2": LEGACY_HEADS,
  "0.3": { "tasks/a": "A", "tasks/b": "B", [FW]: null, "roadmap-items/x": "X", "metrics/m": "M" },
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
  { to: facet(A) },
  { to: facet("tasks/okf:b") },
  { from: facet("people/") },
  { from: facet("tasks/a"), to: facet("tasks/a") },
  { to: facet("nope/") },
  { from: facet("task") },
  { text: "" },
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
    ["incoming", FW, "t", null],
    ["incoming", A, "t", "Script A"],
    ["incoming", "roadmap-items/x", "contains", "X"],
    ["incoming", "tasks/b", "also a", "B"],
    ["outgoing", FW, "Ünïcödé", null],
    ["outgoing", "tasks/b", "b", "B"],
    ["outgoing", "tasks/b", "code", "B"],
    ["outgoing", "tasks/b", "other b", "B"],
  ],
  "tasks/b": [
    ["incoming", "roadmap-items/x", "supersedes", "X"],
    ["incoming", "tasks/a", "b", "A"],
    ["incoming", "tasks/a", "code", "A"],
    ["incoming", "tasks/a", "other b", "A"],
    ["outgoing", A, "Ünïcödé", "Script A"],
    ["outgoing", "tasks/a", "also a", "A"],
  ],
  [FW]: [
    ["incoming", A, "contains", "Script A"],
    ["incoming", "tasks/a", "Ünïcödé", "A"],
    ["outgoing", "tasks/a", "t", "A"],
  ],
  [A]: [
    ["incoming", "tasks/b", "Ünïcödé", "B"],
    ["outgoing", FW, "contains", null],
    ["outgoing", "tasks/a", "t", "A"],
  ],
  ghost: "not_found",
  "metrics/m": [["outgoing", "tasks/a", "z", "A"]],
  "roadmap-items/x": [
    ["outgoing", "tasks/a", "contains", "A"],
    ["outgoing", "tasks/b", "supersedes", "B"],
  ],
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
      ["incoming", FW, "t", null],
      ["incoming", "roadmap-items/x", "contains", "X"],
      ["incoming", "tasks/b", "also a", "B"],
      ["incoming", "tasks/b", "a", "B"],
      ["outgoing", "tasks/b", "b", "B"],
      ["outgoing", "tasks/b", "other b", "B"],
    ],
    "tasks/b": [
      ["incoming", "metrics/m", "ref", "M"],
      ["incoming", "metrics/m", "sources.resource", "M"],
      ["incoming", "roadmap-items/x", "resource", "X"],
      ["incoming", "roadmap-items/x", "supersedes", "X"],
      ["incoming", "tasks/a", "b", "A"],
      ["incoming", "tasks/a", "other b", "A"],
      ["outgoing", "tasks/a", "also a", "A"],
      ["outgoing", "tasks/a", "a", "A"],
    ],
    [FW]: [["outgoing", "tasks/a", "t", "A"]],
    [A]: "not_found",
    ghost: "not_found",
    "metrics/m": [
      ["outgoing", "tasks/a", "z", "A"],
      ["outgoing", "tasks/a", "resource", "A"],
      ["outgoing", "tasks/b", "ref", "B"],
      ["outgoing", "tasks/b", "sources.resource", "B"],
    ],
    "roadmap-items/x": [
      ["outgoing", "tasks/a", "contains", "A"],
      ["outgoing", "tasks/b", "resource", "B"],
      ["outgoing", "tasks/b", "supersedes", "B"],
    ],
  },
};

async function rowsOf(source: EdgeSource, selection: EdgeSelectionV1, limit?: number) {
  const read = await source.edges(selection, limit);
  assert.equal(read.status, "ready");
  if (read.status !== "ready") throw new Error("unreachable");
  return { rows: read.edges.map(({ from, to, text, href }): Row => [from, to, text, href]), more: read.more };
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

    test(`${options.name}, OKF ${edition}: over the limit is more, never a longer answer`, () =>
      withSource(async (source) => {
        for (const limit of [0, 1, all.length - 1, all.length, all.length + 1]) {
          const { rows, more } = await rowsOf(source, {}, limit);
          assert.equal(more, all.length > limit, `limit ${limit}`);
          assert.ok(rows.length <= limit, `limit ${limit}`);
          if (!more) assert.deepEqual(rows, all, `limit ${limit}`);
        }
        const { rows, more } = await rowsOf(source, { to: facet("tasks/b") }, 2);
        assert.equal(more, true);
        assert.ok(rows.length <= 2);
      }));

    test(`${options.name}, OKF ${edition}: heads name the nodes and their trimmed titles, nothing else`, () =>
      withSource(async (source) => {
        const asked = [...Object.keys(LEGACY_HEADS), "ghost", "tasks/okf:b", "tasks/", ""];
        const read = await source.heads(asked);
        assert.equal(read.status, "ready");
        if (read.status !== "ready") return;
        const named = Object.fromEntries([...read.heads].map(([id, head]) => (assert.equal(head.id, id), [id, head.title])));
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
  }
}
