// The package carries fixed browser assets. Site authors do not need a bundler.
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { operationTool } from "@superbee/operations/tools";
import { jsonSchema } from "@superbee/operations/json-schema";
import { answerSchema, documentsRead, documentsSearch } from "@superbee/operations";

const tools = [documentsRead, documentsSearch].map((operation) => {
  const { id, input } = operation;
  const { toolName: name, title, description, annotations } = operationTool(id);
  const output = answerSchema(operation, { refusals: [...operation.refusals, "backend_unavailable"] });
  return {
    name,
    title,
    description,
    implementationId: id,
    inputSchema: jsonSchema(input),
    outputSchema: { type: "object", ...jsonSchema(output) },
    annotations: { readOnlyHint: annotations.readOnlyHint, untrustedContentHint: true },
  };
});
const options = {
  absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
  bundle: true,
  minify: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  legalComments: "inline",
  outdir: "dist",
};
await build({ ...options, entryPoints: { registration: "browser/webmcp.mjs", discovery: "browser/discovery.ts", verify: "browser/verify.ts" } });
// Ship one startup module per site, including only the requested features.
async function asset(name, entry, define) {
  const { outputFiles } = await build({
    ...options,
    write: false,
    banner: { js: "/*! See NOTICE.txt in this directory for licenses. */" },
    entryPoints: ["browser/" + entry + ".mjs"],
    define,
  });
  return "export const " + name + "=" + JSON.stringify(outputFiles[0].text) + ";\n";
}
const source = await Promise.all([
  asset("engine", "engine"),
  asset("indexed", "indexed"),
  asset("start", "start", { TOOLS: JSON.stringify(tools), SEARCH: "false" }),
  asset("reader", "start", { TOOLS: "null", SEARCH: "true" }),
  asset("both", "start", { TOOLS: JSON.stringify(tools), SEARCH: "true" }),
]);
// Keep notices with the deployed code even when only static files are copied.
const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const notices = new Map([[read("LICENSE"), ["Superbee"]]]);
// Workspace packages resolve to siblings. Third-party packages may be hoisted.
for (const name of ["@superbee/core", "@superbee/operations", "zod"]) {
  const root = dirname(fileURLToPath(import.meta.resolve(name)));
  const license = readFileSync(join(root, name === "zod" ? "." : "..", "LICENSE"), "utf8");
  if (!notices.has(license)) notices.set(license, []);
  notices.get(license).push(name);
}
const text = [
  read("NOTICE"),
  ...Array.from(notices, ([license, names]) => names.join(", ") + "\n" + license),
].join("\n");
source.push("export const notices=" + JSON.stringify(text) + ";");
writeFileSync(new URL("../dist/assets.js", import.meta.url), source.join(""));
