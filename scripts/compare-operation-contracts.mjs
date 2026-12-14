// Offline maintainer report. Both package directories must contain trusted, built code.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

function snapshot(directory) {
  const file = resolve(directory, "package.json");
  const { name, version } = JSON.parse(readFileSync(file, "utf8"));
  if (name !== "@superbee/operations") throw new Error(`Expected @superbee/operations at ${directory}`);
  const load = createRequire(file);
  const api = load("@superbee/operations/contracts");
  const { operationTool } = load("@superbee/operations/tools");
  const rows = new Map();
  // Include contract-only operations such as bundles.list, independent of local availability.
  for (const [key, contract] of Object.entries(api)) {
    if (!key.endsWith("Contract") || typeof contract !== "object") continue;
    const { id, refusals, maximumInputBytes, maximumOutputBytes } = contract;
    if (!id || rows.has(id)) throw new Error(`Missing or duplicate operation ID for ${key}`);
    const tool = operationTool(id);
    rows.set(id, {
      export: key,
      toolName: tool?.toolName,
      annotations: tool?.annotations,
      writes: contract.writes === true,
      writeStates: contract.writes ? contract.writeStates ?? api.WRITE_STATES : [],
      maximumInputBytes,
      maximumOutputBytes,
      largeAnswer: contract.largeAnswer === true,
      refusals,
      retryable: refusals.filter((code) => api.retryableFor(contract, code)),
      input: api.jsonSchema(contract.input),
      data: api.jsonSchema(contract.data),
      envelope: api.jsonSchema(api.answerSchema(contract)),
      wording: {
        title: tool?.title,
        description: tool?.description,
        messages: Object.fromEntries(refusals.map((code) => [code, api.refusal(contract, code).error.message])),
      },
    });
  }
  if (!rows.size) throw new Error(`No operation contracts in ${directory}`);
  return { version, rows };
}

if (process.argv.length !== 4) {
  throw new Error("Usage: node scripts/compare-operation-contracts.mjs <previous-package-dir> <candidate-package-dir>");
}
const [before, after] = process.argv.slice(2).map(snapshot);
console.log(`@superbee/operations ${before.version} (${before.rows.size}) → ${after.version} (${after.rows.size})`);
const ids = new Set([...before.rows.keys(), ...after.rows.keys()]);
for (const id of [...ids].sort()) {
  const previous = before.rows.get(id);
  const current = after.rows.get(id);
  if (!previous || !current) {
    console.log(`${previous ? "-" : "+"} ${id}`);
    continue;
  }
  const changes = Object.keys(current).filter((key) => !isDeepStrictEqual(previous[key], current[key]));
  if (changes.length) console.log(`~ ${id}  ${changes.join(", ")}`);
}
