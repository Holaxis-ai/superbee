import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// The grammar's browser export expects a DOM. Ship its portable implementation so a consumer's
// bundler does not take the DOM branch when it builds Core for a Worker.
const entry = fileURLToPath(new URL("../dist/markdown-syntax.js", import.meta.url));
await build({
  entryPoints: [entry],
  outfile: entry,
  allowOverwrite: true,
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["worker"],
  external: ["./links.js", "./okf-authored-values.js"],
});
