// `@superbee/operations/tools`: one row per operation this package defines, so every door that
// offers operations as tools takes the same names and words from one place.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localOperations } from "../dist/local.js";
import { OPERATION_TOOLS, operationTool } from "../dist/tools.js";

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");

/** Operations this package defines as a contract only, with no local run. */
const CONTRACT_ONLY = ["bundles.list.v1"];

test("every operation has exactly one row, in operation id order", () => {
  const ids = [...localOperations.map(({ contract }) => contract.id), ...CONTRACT_ONLY].sort();
  assert.deepEqual(
    OPERATION_TOOLS.map(({ operationId }) => operationId),
    ids,
  );
  for (const id of ids) assert.equal(operationTool(id)?.operationId, id);
  assert.equal(operationTool("comments.read.v1"), undefined);
});

test("tool names are unique snake_case, and a description names only tools in the table", () => {
  const names = OPERATION_TOOLS.map(({ toolName }) => toolName);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.match(name, /^[a-z]+(?:_[a-z]+)+$/);
  const verbs = new Set(names.map((name) => name.split("_")[0]));
  for (const { toolName, description, title } of OPERATION_TOOLS) {
    assert.ok(title.length > 0 && description.length > 0, toolName);
    const named = [...description.matchAll(/\b([a-z]+)_[a-z_]+\b/g)].filter(([, verb]) => verbs.has(verb!)).map(([name]) => name);
    for (const name of named) assert.ok(names.includes(name), `${toolName} names ${name}, which is not in the table`);
  }
});

test("annotations follow the contract: a read is read-only and idempotent, a write is not read-only", () => {
  for (const { contract } of localOperations) {
    const { annotations, toolName } = operationTool(contract.id)!;
    assert.equal(annotations.openWorldHint, false, toolName);
    if (contract.writes) {
      assert.equal(annotations.readOnlyHint, false, toolName);
    } else {
      assert.deepEqual(annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, toolName);
    }
  }
});

test("the tools entry loads with Core unresolvable", () => {
  const hooks = `
    export async function resolve(specifier, context, next) {
      if (specifier === "@superbee/core" || specifier.startsWith("@superbee/core/")) throw new Error("Core was resolved: " + specifier);
      return next(specifier, context);
    }`;
  const script = `
    import { register } from "node:module";
    register("data:text/javascript,${encodeURIComponent(hooks)}");
    const { OPERATION_TOOLS, operationTool } = await import(${JSON.stringify(path.join(DIST, "tools.js"))});
    console.log(JSON.stringify([OPERATION_TOOLS.length, operationTool("documents.read.v1").toolName]));
  `;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [localOperations.length + CONTRACT_ONLY.length, "read_document"]);
});
