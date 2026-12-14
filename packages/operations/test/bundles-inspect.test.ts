import test from "node:test";
import assert from "node:assert/strict";
import {
  INSPECT_OPERATION_IDS,
  LIST_MAX_BUNDLES,
  answerSchema,
  bundlesInspect,
  bundlesInspectContract,
  bundlesListContract,
  jsonSchema,
  runOperation,
  type InspectPorts,
  type OperationContext,
} from "../dist/index.js";
import { localToolLister } from "../dist/local.js";
import { operationTool } from "../dist/tools.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});
const BUNDLE = { bundleId: "team", name: "Team", purpose: "Work", domains: ["ops"], lifecycle: "active", sensitivity: "internal" };
const CAPABILITIES = { history: true, enforcedCas: false, blobs: false, projections: false, backlinks: true };

test("an inspection asks for the tools first, then the capabilities, then the bundle, and answers them in wire order", async () => {
  const asked: string[] = [];
  const ports: InspectPorts = {
    offeredTools: async (operations) => (asked.push(`tools:${JSON.stringify(operations)}`), ["read_document", "inspect_bundle"]),
    capabilities: async () => (asked.push("capabilities"), CAPABILITIES),
    describeBundle: async () => (asked.push("bundle"), BUNDLE),
  };
  const answer = await runOperation(bundlesInspect, {}, ports, context());
  assert.equal(
    JSON.stringify(answer),
    JSON.stringify({ ok: true, operationId: "bundles.inspect.v1", data: { bundle: BUNDLE, operations: ["read_document", "inspect_bundle"], capabilities: CAPABILITIES } }),
  );
  await runOperation(bundlesInspect, { operations: ["documents.read.v1"] }, ports, context());
  assert.deepEqual(asked, ["tools:undefined", "capabilities", "bundle", 'tools:["documents.read.v1"]', "capabilities", "bundle"]);
});

test("inspection guides callers to available tools outside the v1 filter without offering unavailable ones", async () => {
  const ports: InspectPorts = {
    offeredTools: localToolLister(["documents.read.v1", "documents.search.v1"]),
    capabilities: async () => CAPABILITIES,
    describeBundle: async () => BUNDLE,
  };
  const inspect = (input: object) => runOperation(bundlesInspect, input, ports, context());
  const refused = await inspect({ operations: ["documents.search.v1"] });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "invalid_input");
  const schema = jsonSchema(bundlesInspectContract.input) as { properties: { operations: { description: string } } };
  for (const help of [refused.error.message, schema.properties.operations.description, operationTool(bundlesInspect.id)!.description])
    assert.match(help, /omit operations/i);

  for (const [input, tools] of [
    [{}, ["read_document", "search_documents"]],
    [{ operations: ["documents.read.v1"] }, ["read_document"]],
    [{ operations: ["documents.update.v1"] }, []],
    [{ operations: [] }, []],
  ] as const) {
    const answer = await inspect(input);
    assert.equal(answer.ok, true);
    assert.deepEqual(answer.data.operations, tools);
  }
});

test("the selection names only the fixed operation ids; a door's answer outside the schema is internal_error", async () => {
  const ports: InspectPorts = { offeredTools: async () => [], capabilities: async () => CAPABILITIES, describeBundle: async () => BUNDLE };
  assert.equal(INSPECT_OPERATION_IDS.length, 15);
  for (const input of [{ operations: ["bundles.folder.v1"] }, { operations: [...INSPECT_OPERATION_IDS, "bundles.list.v1"] }, { other: 1 }])
    assert.equal((await runOperation(bundlesInspect, input, ports, context()) as { error: { code: string } }).error.code, "invalid_input");
  const wrong = { ...ports, capabilities: async () => ({ ...CAPABILITIES, extra: true }) };
  assert.equal((await runOperation(bundlesInspect, {}, wrong, context()) as { error: { code: string } }).error.code, "internal_error");
  assert.deepEqual(bundlesInspectContract.refusals, ["invalid_input", "result_too_large", "cancelled", "deadline_exceeded", "internal_error"]);
  assert.equal(bundlesInspectContract.maximumOutputBytes, 32 * 1024);
});

test("bundles.list.v1 is a contract a door seals its listing with: at most 100 bundles", () => {
  const schema = answerSchema(bundlesListContract);
  const answer = (count: number) => ({ ok: true, operationId: "bundles.list.v1", data: { bundles: Array(count).fill(BUNDLE) } });
  assert.equal(schema.safeParse(answer(LIST_MAX_BUNDLES)).success, true);
  assert.equal(schema.safeParse(answer(LIST_MAX_BUNDLES + 1)).success, false);
  assert.equal(bundlesListContract.input.safeParse({}).success, true);
  assert.equal(bundlesListContract.input.safeParse({ bundleId: "team" }).success, false);
  assert.equal(bundlesListContract.maximumOutputBytes, 128 * 1024);
});
