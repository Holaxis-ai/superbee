import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const r = (p) => resolve(root, p);
export const workspaceAliases = {
      // jsonc-parser's package "main" points at a UMD build whose relative require() calls cannot
      // survive inside our one-file ESM artifact. Pin its published ESM entry for bundling while
      // ordinary TypeScript/tests continue to consume the package's declared typings.
      "jsonc-parser": r("../../node_modules/jsonc-parser/lib/esm/main.js"),
      // List browser-safe core subpaths before the package root so esbuild does not append the
      // subpath to `index.ts` (which would resolve as the impossible `index.ts/page`).
      "@superbee/core/artifact-contract": r("../core/src/artifact-contract.ts"),
      "@superbee/core/bundle-health": r("../core/src/bundle-health/index.ts"),
      "@superbee/core/bundle-ops": r("../core/src/bundle-ops.ts"),
      "@superbee/core/filesystem": r("../core/src/filesystem.ts"),
      "@superbee/core/engine": r("../core/src/engine.ts"),
      "@superbee/core/okf-authoring": r("../core/src/okf-authoring.ts"),
      "@superbee/core/document-codec": r("../core/src/document-codec.ts"),
      "@superbee/core/builtin-recipes": r("../core/src/builtin-recipes.ts"),
      "@superbee/core/kind-authoring": r("../core/src/kind-authoring.ts"),
      "@superbee/core/recipes": r("../core/src/recipes.ts"),
      "@superbee/core/recipe-lifecycle": r("../core/src/recipe-lifecycle/index.ts"),
      "@superbee/core/recipe-sources": r("../core/src/recipe-sources.ts"),
      "@superbee/core/storage": r("../core/src/storage.ts"),
      "@superbee/core/view-admission": r("../core/src/view-admission.ts"),
      "@superbee/core/page": r("../core/src/page.ts"),
      "@superbee/core/links": r("../core/src/links.ts"),
      "@superbee/core/markdown-syntax": r("../core/src/markdown-syntax.ts"),
      "@superbee/core/meaningful-change-time": r("../core/src/meaningful-change-time.ts"),
      "@superbee/core/mutation-attribution": r("../core/src/mutation-attribution.ts"),
      "@superbee/core/portable-export": r("../core/src/portable-export.ts"),
      "@superbee/core/publication-filesystem": r("../core/src/publication-filesystem.ts"),
      // The hosted checkout (`src/hosted/**`) runs the shared working-copy engine
      // (`@superbee/browser-local`) over core's Node log store, push role and hosted transport.
      // These are that closure's core subpaths, source-aliased like the ones above.
      "@superbee/core/document-field-actions": r("../core/src/document-field-actions.ts"),
      "@superbee/core/document-mutation": r("../core/src/document-mutation.ts"),
      "@superbee/core/file-journaled-backend": r("../core/src/file-journaled-backend.ts"),
      "@superbee/core/filesystem-push-role": r("../core/src/filesystem-push-role.ts"),
      "@superbee/core/governed-body-write": r("../core/src/governed-body-write.ts"),
      // The Node-only subpath needs its own entry, or the `hosted-client` alias would read it as
      // that file with `/node` appended. esbuild matches the longest alias, so order is irrelevant.
      "@superbee/core/hosted-client/node": r("../core/src/hosted-client/node.ts"),
      "@superbee/core/hosted-client": r("../core/src/hosted-client/index.ts"),
      "@superbee/core/hosted-transport": r("../core/src/hosted-transport/index.ts"),
      "@superbee/core/indexeddb-backend": r("../core/src/indexeddb-backend.ts"),
      "@superbee/core/journaled-backend": r("../core/src/journaled-backend.ts"),
      "@superbee/core/kinds": r("../core/src/kinds.ts"),
      "@superbee/core/platform": r("../core/src/platform.ts"),
      "@superbee/core/query-filter": r("../core/src/query-filter.ts"),
      "@superbee/core/query-order": r("../core/src/query-order.ts"),
      "@superbee/core/remote": r("../core/src/remote.ts"),
      "@superbee/core/uncertain-write": r("../core/src/uncertain-write.ts"),
      "@superbee/core/verification": r("../core/src/verification.ts"),
      "@superbee/core/versioning": r("../core/src/versioning.ts"),
      "@superbee/core/connectors": r("../core/src/connectors.ts"),
      "@superbee/core/record-overlay": r("../core/src/record-overlay/index.ts"),
      "@superbee/core/source-engine": r("../core/src/source-engine/index.ts"),
      "@superbee/core/source-harness": r("../core/src/source-harness/index.ts"),
      "@superbee/core/site-capabilities": r("../core/src/site-capabilities.ts"),
      "@superbee/core/source-profiles": r("../core/src/source-profiles/index.ts"),
      "@superbee/core/search": r("../core/src/search/index.ts"),
      "@superbee/core/search-index": r("../core/src/search-index.ts"),
      // The operations package and the Core subpaths only it reaches, source-aliased like the rest
      // so the artifact carries one copy of Core.
      "@superbee/core/code-unit-order": r("../core/src/code-unit-order.ts"),
      "@superbee/core/edges": r("../core/src/edges/index.ts"),
      "@superbee/core/relationships": r("../core/src/relationships.ts"),
      "@superbee/core/dependencies": r("../core/src/dependencies.ts"),
      "@superbee/core/document-replace-rules": r("../core/src/document-replace-rules.ts"),
      "@superbee/core/domain-model": r("../core/src/domain-model.ts"),
      "@superbee/core/kind-changes": r("../core/src/kind-changes.ts"),
      "@superbee/core/kinds-load": r("../core/src/kinds-load.ts"),
      "@superbee/core/kind-undeclared-fields": r("../core/src/kind-undeclared-fields.ts"),
      "@superbee/core/link-add": r("../core/src/link-add.ts"),
      "@superbee/core/link-findings": r("../core/src/link-findings.ts"),
      "@superbee/core/okf-actor": r("../core/src/okf-actor.ts"),
      "@superbee/core/path-fold": r("../core/src/path-fold.ts"),
      "@superbee/core/qualified-links": r("../core/src/qualified-links.ts"),
      "@superbee/core/query-selection": r("../core/src/query-selection.ts"),
      "@superbee/core/system-documents": r("../core/src/system-documents.ts"),
      "@superbee/operations/local": r("../operations/src/local.ts"),
      "@superbee/operations/tools": r("../operations/src/tools.ts"),
      "@superbee/operations": r("../operations/src/index.ts"),
      "@superbee/core": r("../core/src/index.ts"),
      "@superbee/workspace-access": r("../workspace-access/src/index.ts"),
      "@superbee/browser-local": r("../browser-local/src/index.ts"),
      // The git tier lives in its own workspace package (board-git A1); alias to source so the
      // npm artifact stays ONE self-contained file with no dist pre-build.
      "@superbee/board-git": r("../board-git/src/index.ts"),
      // The server package is guard-free source over core (the router, its route table and the
      // in-memory outcome store); aliasing to source keeps the esbuild bundle ONE self-contained file.
      "@superbee/server/router": r("../server/src/router.ts"),
      "@superbee/server/operation-outcomes": r("../server/src/operation-outcomes.ts"),
      "@superbee/server": r("../server/src/index.ts"),
      // The experimental conversational View adapter is private workspace source. It is bundled
      // into the npm CLI exactly like the other internal packages, leaving no runtime workspace
      // dependency for users to install or resolve.
      // Shared human-surface primitives are private workspace source too. Alias them explicitly
      // so a clean npm build never depends on sibling dist/ directories existing.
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

export const runtimeBanner = { js: "import { createRequire as ___createRequire } from 'node:module';\nconst require = ___createRequire(import.meta.url);" };
