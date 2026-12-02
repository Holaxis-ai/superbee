import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EdgeSource, EdgeWalkReadV1 } from "@superbee/core/edges";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { documentsConnected, runOperation, type OperationContext } from "../dist/index.js";
import { localPorts } from "../dist/local.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

async function folder(t: test.TestContext, files: Record<string, string>): Promise<FilesystemBackend> {
  const root = await mkdtemp(path.join(tmpdir(), "operations-connected-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return new FilesystemBackend(root);
}

const doc = (type: string, title: string, body = "") => `---\ntype: ${type}\ntitle: ${title}\n---\n${body}\n`;
const run = (input: unknown, store: FilesystemBackend) =>
  runOperation(documentsConnected, input, localPorts(store, { searchScope: "here" }), context());
const data = (answer: unknown) => {
  assert.equal((answer as { ok: boolean }).ok, true, JSON.stringify(answer));
  return (answer as { data: any }).data;
};
const out = (from: string, to: string, text: string) => ({ from, to, text, direction: "outgoing" });
const back = (from: string, to: string, text: string) => ({ from, to, text, direction: "incoming" });

/** A decision, what it links to and what links to it; a cycle, a self link, a missing target and a
 * link into another bundle. */
const ROOF = {
  "decisions/roof.md": doc(
    "Decision",
    "Roof replacement",
    "Funded by [budget](../budgets/2027.md). [missing](../ghost.md) [other](okf://other/x.md) [self](roof.md)",
  ),
  "budgets/2027.md": doc("Budget", "Budget 2027", "Quote from [vendor](../vendors/acme.md)."),
  "vendors/acme.md": doc("Vendor", "Acme Roofing", "Paid from [budget](../budgets/2027.md)."),
  "notes/inspection.md": doc("Note", "Inspection", "Leaks found; see [about](../decisions/roof.md)."),
  "people/pat.md": doc("Person", "Pat", "Wrote [inspected](../notes/inspection.md)."),
};

test("a search's matches, then what links connect to them both ways, each once with the links that reached it", async (t) => {
  const store = await folder(t, ROOF);
  const roof = { id: "decisions/roof", title: "Roof replacement", type: "Decision" };
  assert.deepEqual(data(await run({ query: "roof replacement" }, store)), {
    matches: [roof],
    connected: [
      { id: "budgets/2027", title: "Budget 2027", type: "Budget", hops: 1, path: [out("decisions/roof", "budgets/2027", "budget")] },
      { id: "notes/inspection", title: "Inspection", type: "Note", hops: 1, path: [back("notes/inspection", "decisions/roof", "about")] },
    ],
    more: false,
  });
  const two = data(await run({ query: "roof replacement", hops: 2 }, store));
  assert.deepEqual(two.connected.slice(2), [
    {
      id: "vendors/acme",
      title: "Acme Roofing",
      type: "Vendor",
      hops: 2,
      path: [out("decisions/roof", "budgets/2027", "budget"), out("budgets/2027", "vendors/acme", "vendor")],
    },
    {
      id: "people/pat",
      title: "Pat",
      type: "Person",
      hops: 2,
      path: [back("notes/inspection", "decisions/roof", "about"), back("people/pat", "notes/inspection", "inspected")],
    },
  ]);
  // The cycle back to the budget, the self link, the missing target and the other bundle add nothing.
  assert.deepEqual(data(await run({ query: "roof replacement", hops: 3 }, store)), two);
  // From a known document, the same walk.
  assert.deepEqual(data(await run({ documentId: "decisions/roof", hops: 2 }, store)), two);
});

test("a document reached two ways is listed once, by the shortest path, the earlier neighbor's at equal length", async (t) => {
  const store = await folder(t, {
    "start.md": doc("Note", "Start", "[x](x.md) [y](y.md) [z](z.md)"),
    "x.md": doc("Note", "X", "[to t](t.md)"),
    "y.md": doc("Note", "Y", "[to t](t.md)"),
    "z.md": doc("Note", "Z", "[to w](w.md)"),
    "w.md": doc("Note", "W", "[to t](t.md)"),
    "t.md": doc("Note", "T"),
  });
  const answer = data(await run({ documentId: "start", hops: 3 }, store));
  assert.deepEqual(
    answer.connected.map(({ id, hops }: { id: string; hops: number }) => [id, hops]),
    [["x", 1], ["y", 1], ["z", 1], ["t", 2], ["w", 2]],
  );
  assert.deepEqual(answer.connected[3].path, [out("start", "x", "x"), out("x", "t", "to t")]);
  // w is z's: t, in the same hop, is no way to it.
  assert.deepEqual(answer.connected[4].path, [out("start", "z", "z"), out("z", "w", "to w")]);
});

test("hops are 1 to 3, default 1: each hop adds the next ring, and no more", async (t) => {
  const store = await folder(t, {
    "c/0.md": doc("Note", "Zero", "[next](1.md)"),
    "c/1.md": doc("Note", "One", "[next](2.md)"),
    "c/2.md": doc("Note", "Two", "[next](3.md)"),
    "c/3.md": doc("Note", "Three", "[next](4.md)"),
    "c/4.md": doc("Note", "Four"),
  });
  const ids = async (hops?: number) =>
    data(await run({ documentId: "c/0", ...(hops === undefined ? {} : { hops }) }, store)).connected.map(({ id }: { id: string }) => id);
  assert.deepEqual(await ids(), ["c/1"]);
  assert.deepEqual(await ids(2), ["c/1", "c/2"]);
  assert.deepEqual(await ids(3), ["c/1", "c/2", "c/3"]);
  // Backlinks count the same: from the far end, the chain is walked backward.
  const backward = data(await run({ documentId: "c/4", hops: 3 }, store)).connected;
  assert.deepEqual(backward.map(({ id }: { id: string }) => id), ["c/3", "c/2", "c/1"]);
  assert.deepEqual(backward[2].path.map(({ direction }: { direction: string }) => direction), ["incoming", "incoming", "incoming"]);
  for (const input of [{ documentId: "c/0", hops: 0 }, { documentId: "c/0", hops: 4 }, { documentId: "c/0", hops: 1.5 }, {}, { query: "zero", documentId: "c/0" }])
    assert.equal((await run(input, store) as { error?: { code: string } }).error?.code, "invalid_input", JSON.stringify(input));
  assert.equal((await run({ documentId: "c/9" }, store) as { error?: { code: string } }).error?.code, "document_not_found");
});

test("a hub with thousands of backlinks fills the answer to 100 documents and says more", async (t) => {
  const files: Record<string, string> = {
    "start.md": doc("Note", "Start", "[hub](hub.md)"),
    "hub.md": doc("Hub", "Hub"),
  };
  for (let i = 0; i < 2_000; i++) files[`notes/n-${String(i).padStart(4, "0")}.md`] = doc("Note", `Note ${i}`, "[hub](../hub.md)");
  const store = await folder(t, files);
  const one = data(await run({ documentId: "start" }, store));
  assert.deepEqual(one.connected.map(({ id }: { id: string }) => id), ["hub"]);
  assert.equal(one.more, false);
  const two = data(await run({ documentId: "start", hops: 2 }, store));
  assert.equal(two.matches.length + two.connected.length, 100);
  assert.equal(two.more, true);
  assert.deepEqual(
    two.connected.slice(1).map(({ id }: { id: string }) => id),
    Array.from({ length: 98 }, (_, i) => `notes/n-${String(i).padStart(4, "0")}`),
  );
  assert.deepEqual(two.connected[98].path, [out("start", "hub", "hub"), back("notes/n-0097", "hub", "hub")]);
});

test("in OKF 0.3 an untyped match is listed but has no links, and a link to it is not followed", async (t) => {
  const store = await folder(t, {
    "index.md": '---\nokf_version: "0.3"\n---\n',
    "notes/plain.md": "---\ntitle: Gutters plan\n---\nAbout [the task](../tasks/t.md).\n",
    "tasks/t.md": doc("Task", "Fix gutters", "[plan](../notes/plain.md)"),
  });
  const answer = data(await run({ query: "gutters" }, store));
  assert.deepEqual(answer.matches.map(({ id }: { id: string }) => id).sort(), ["notes/plain", "tasks/t"]);
  assert.deepEqual(answer.connected, []);
  assert.equal((await run({ documentId: "notes/plain" }, store) as { error?: { code: string } }).error?.code, "document_not_found");
});

test("an edge source that is not ready refuses as the edge read does, never a partial answer", async (t) => {
  const store = await folder(t, ROOF);
  for (const [status, code, retryable] of [
    ["pending", "backend_unavailable", true],
    ["uninstalled", "links_unavailable", false],
  ] as const) {
    const walk: EdgeWalkReadV1 = { status };
    const edges: EdgeSource = {
      edges: async () => ({ status }),
      heads: async (ids) => ({ status: "ready", heads: new Map(ids.map((id) => [id, { id, title: null, type: null }])) }),
      walk: async () => walk,
    };
    const ports = { ...localPorts(store, { searchScope: "here" }), edges };
    for (const input of [{ query: "roof replacement" }, { documentId: "decisions/roof" }]) {
      const answer = (await runOperation(documentsConnected, input, ports, context())) as { error?: { code: string; retryable: boolean } };
      assert.deepEqual([answer.error?.code, answer.error?.retryable], [code, retryable], `${status} ${JSON.stringify(input)}`);
    }
    const heads: EdgeSource = { ...edges, heads: async () => ({ status }) };
    const refused = (await runOperation(documentsConnected, { documentId: "decisions/roof" }, { ...ports, edges: heads }, context())) as {
      error?: { code: string };
    };
    assert.equal(refused.error?.code, code);
  }
});

test("a search with no matches answers nothing connected, without walking", async (t) => {
  const store = await folder(t, ROOF);
  const edges: EdgeSource = {
    edges: async () => assert.fail("no walk"),
    heads: async () => assert.fail("no walk"),
    walk: async () => assert.fail("no walk"),
  };
  const answer = await runOperation(documentsConnected, { query: "zeppelin" }, { ...localPorts(store, { searchScope: "here" }), edges }, context());
  assert.deepEqual(data(answer), { matches: [], connected: [], more: false });
});
