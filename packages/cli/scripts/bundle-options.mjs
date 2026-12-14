import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const r = (p) => resolve(root, p);

const core = JSON.parse(readFileSync(r("../core/package.json"), "utf8"));
const coreSources = new Map();
for (const [key, entry] of Object.entries(core.exports).sort(([a], [b]) => b.length - a.length)) {
  const target = /^\.\/dist\/([\w-]+(?:\/[\w-]+)*)\.js$/.exec(entry?.default);
  if (!/^\.(\/[\w-]+)*$/.test(key) || !target ||
      Object.keys(entry).some(condition => condition !== "types" && condition !== "default")) {
    throw new Error(`Unsupported Core export: ${key}`);
  }
  const source = r(`../core/src/${target[1]}.ts`);
  if (!statSync(source).isFile()) throw new Error(`Missing Core source: ${source}`);
  coreSources.set(core.name + key.slice(1), source);
}

// esbuild aliases match prefixes (even "kinds/"). Reject undeclared specifiers,
// then let esbuild resolve the alias so it preserves tsconfig and sideEffects.
const coreExportGuard = {
  name: "core-source",
  setup(build) {
    build.onResolve({ filter: /^@superbee\/core(\/|$)/ }, ({ path }) => {
      if (!coreSources.has(path)) throw new Error(`Unknown Core export: ${path}`);
    });
  },
};

const workspaceAliases = {
  ...Object.fromEntries(coreSources),
  // jsonc-parser's package "main" points at a UMD build whose relative require() calls cannot
  // survive inside our one-file ESM artifact. Pin its published ESM entry for bundling while
  // ordinary TypeScript/tests continue to consume the package's declared typings.
  "jsonc-parser": r("../../node_modules/jsonc-parser/lib/esm/main.js"),
  "@superbee/operations/local": r("../operations/src/local.ts"),
  "@superbee/operations/tools": r("../operations/src/tools.ts"),
  "@superbee/operations": r("../operations/src/index.ts"),
  "@superbee/workspace-access": r("../workspace-access/src/index.ts"),
  "@superbee/browser-local": r("../browser-local/src/index.ts"),
  // The git tier lives in its own workspace package (board-git A1); alias to source so the
  // npm artifact stays ONE self-contained file with no dist pre-build.
  "@superbee/board-git": r("../board-git/src/index.ts"),
  "@superbee/markdown-renderer/static": r("../markdown-renderer/src/static.tsx"),
  "@superbee/markdown-renderer": r("../markdown-renderer/src/index.tsx"),
  "@superbee/view-host/action-bridge": r("../view-host/src/action-bridge.ts"),
  "@superbee/view-host/action-preparation": r("../view-host/src/action-preparation.ts"),
  "@superbee/view-host/query-pages": r("../view-host/src/query-pages.ts"),
  "@superbee/view-host/edges-page": r("../view-host/src/edges-page.ts"),
  "@superbee/view-host/view-requests": r("../view-host/src/view-requests.ts"),
  "@superbee/view-runtime/view-host": r("../view-runtime/src/view-host.ts"),
  "@superbee/view-runtime": r("../view-runtime/src/index.ts"),
  // The loopback UI runtime is a private workspace package; source-alias it so the npm CLI
  // remains one self-contained artifact with no workspace dependency at install time.
  "@superbee/ui-server": r("../ui-server/src/index.ts"),
};

export function workspaceBundleOptions(extraAliases) {
  return { alias: { ...workspaceAliases, ...extraAliases }, plugins: [coreExportGuard] };
}

export const runtimeBanner = { js: "import { createRequire as ___createRequire } from 'node:module';\nconst require = ___createRequire(import.meta.url);" };
