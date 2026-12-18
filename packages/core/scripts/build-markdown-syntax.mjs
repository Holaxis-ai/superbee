import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { collectThirdPartyNotices, metafileModulePaths, renderThirdPartyNotices } from "../../../scripts/third-party-notices.mjs";

// The grammar's browser export expects a DOM. Ship its portable implementation so a consumer's
// bundler does not take the DOM branch when it builds Core for a Worker.
const absWorkingDir = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("../dist/markdown-syntax.js", import.meta.url));
const result = await build({
  absWorkingDir,
  entryPoints: [entry],
  write: false,
  metafile: true,
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["worker"],
  external: ["./links.js", "./okf-authored-values.js", "./stack-exhaustion.js"],
});
const licenses = collectThirdPartyNotices(metafileModulePaths(result.metafile, absWorkingDir));
const comments = renderThirdPartyNotices(licenses, "@superbee/core").trimEnd().split("\n").map(line => `//! ${line}`).join("\n");
await writeFile(entry, `${comments}\n${result.outputFiles[0].text}`);
