// Build the single, self-contained, publishable CLI bundle.
//
// esbuild bundles src/index.ts together with its workspace source packages
// (@superbee/core, @superbee/ui-server) and every npm dependency into ONE ESM file with a
// `#!/usr/bin/env node` shebang. The published `superbee` package therefore has NO runtime
// dependencies and NO unresolved `workspace:*` links — `npx -y superbee …` runs with zero
// workspace resolution.
//
// The workspace deps are aliased to their SOURCE entry points so this build is self-contained:
// it does NOT require core/server to be pre-compiled to dist first (esbuild transpiles the .ts and
// resolves their NodeNext `.js`-extension imports to the sibling `.ts` files). That keeps
// the release build a single step.
//
// A createRequire shim is injected in the banner because bundled CommonJS dependencies
// may call require() at runtime; ESM output has no ambient `require`, so we provide one.
//
// This explicitly flavored dev/npm build writes only dist/ plus gitignored generated inputs.
import { rm, chmod, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { isMainModule } from "../../scripts/is-main-module.mjs";
import { BUNDLE_WORKING_DIR, buildBundleDescriptorBundle, buildCliBundle, buildPublicationBundle, buildPortableExportBundle } from "./scripts/build-bundle.mjs";
import { metafileModulePaths, writeThirdPartyNotices } from "../../scripts/third-party-notices.mjs";
import { prepareCliBundleInputs } from "../cli/scripts/prepare-bundle-inputs.mjs";
import { FUNCTIONAL_VERSION_FLOOR } from "./scripts/functional-version-floor.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const r = (p) => resolve(here, p);
const outfile = r("dist/superbee.mjs");
const publicationOutfile = r("dist/publication.mjs");
const publicationBridgeOutfile = r("dist/publication-bridge.mjs");
const publicationSiteOutfile = r("dist/publication-site-manifest.mjs");
const bundleDescriptorOutfile = r("dist/bundle-descriptor.mjs");
const thirdPartyNoticesOutfile = r("dist/THIRD-PARTY-NOTICES.txt");
const execFileAsync = promisify(execFile);

async function copyDeclarationTree(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = resolve(source, entry.name);
    const to = resolve(destination, entry.name);
    if (entry.isDirectory()) await copyDeclarationTree(from, to);
    else if (entry.name.endsWith(".d.ts")) await cp(from, to);
  }
}

export const DISTRIBUTION_TYPE_WORKSPACES = Object.freeze([
  "core", "markdown-renderer", "view-host", "operations", "view-runtime", "publication", "bundle-descriptor",
]);

async function compileDeclarations(workspace) {
  await execFileAsync(process.execPath, [r("../../node_modules/typescript/bin/tsc"), "--project", r(`../${workspace}/tsconfig.json`)], {
    cwd: r("../.."),
    maxBuffer: 20 * 1024 * 1024,
  });
  // tsc rewrites Core's markdown syntax module; Core's own build bundles it again right after tsc.
  if (workspace === "core") {
    await execFileAsync(process.execPath, [r("../core/scripts/build-markdown-syntax.mjs")], { cwd: r("../core"), maxBuffer: 20 * 1024 * 1024 });
  }
}

export async function prepareDistributionTypes(compiledWorkspaces = [], compile = compileDeclarations) {
  for (const workspace of DISTRIBUTION_TYPE_WORKSPACES) {
    if (!compiledWorkspaces.includes(workspace)) await compile(workspace);
  }
}

// Keep publication declarations self-contained without duplicating the owning types.
async function bundlePublicationType(specifier, source, localName, consumers) {
  await cp(r(source), r(`dist/publication/${localName}.d.ts`));
  for (const consumer of consumers) {
    const file = r(`dist/publication/${consumer}.d.ts`);
    const types = await readFile(file, "utf8");
    await writeFile(file, types.replaceAll(`"${specifier}"`, `"./${localName}.js"`));
  }
}

async function buildPublicationTypes() {
  await copyDeclarationTree(r("../publication/dist"), r("dist/publication"));
  // This private adapter depends on Core and is not part of the public type graph.
  await rm(r("dist/publication/snapshot-backend.d.ts"), { force: true });
  await bundlePublicationType("@superbee/view-runtime/bridge", "../view-runtime/dist/bridge-host-kind.d.ts", "bridge-host-kind", ["bridge"]);
  await bundlePublicationType("@superbee/markdown-renderer", "../markdown-renderer/dist/external-link-policy.d.ts", "external-link-policy", ["types"]);
  await bundlePublicationType("@superbee/core/filesystem", "../core/dist/filesystem-host.d.ts", "filesystem-host", ["capture"]);
  await bundlePublicationType("@superbee/core/site-manifest", "../core/dist/site-manifest.d.ts", "site-manifest-core", [
    "index", "site-manifest", "site-manifest-entry",
  ]);
  await mkdir(r("dist/publication/schema"), { recursive: true });
  await cp(
    r("../publication/schema/publication-snapshot-v1.schema.json"),
    r("dist/publication/schema/publication-snapshot-v1.schema.json"),
  );
}

// The standalone distribution does not compile the full CLI. Emit just the stream reader's
// declarations beside the Core types it imports, without a consumer dependency on either package.
async function buildPortableExportTypes() {
  const { transpileDeclaration } = await import("typescript");
  const source = await readFile(r("../cli/src/hosted-client/download.ts"), "utf8");
  const { outputText, diagnostics } = transpileDeclaration(source, { fileName: "download.ts" });
  if (diagnostics?.length) throw new Error(diagnostics.map(d => d.messageText).join("\n"));
  const core = await readFile(r("../core/dist/portable-export.d.ts"), "utf8");
  const reader = outputText.replace(/^import .* from "@superbee\/core\/portable-export";$/m, "");
  await writeFile(r("dist/portable-export.d.ts"), core + "\n" + reader);
}

async function buildBundleDescriptorTypes() {
  await copyDeclarationTree(r("../bundle-descriptor/dist"), r("dist/bundle-descriptor"));
  await mkdir(r("dist/bundle-descriptor/schema"), { recursive: true });
  await cp(
    r("../bundle-descriptor/schema/bundle-descriptor-v1.schema.json"),
    r("dist/bundle-descriptor/schema/bundle-descriptor-v1.schema.json"),
  );
}

/** The embedded-input modules a prepared-inputs record carries; absent means a stale producer. */
export function requireBundledModules(prepared) {
  if (!Array.isArray(prepared?.bundledModules)) {
    throw new Error("prepared CLI bundle inputs must carry bundledModules for the third-party notices");
  }
  return prepared.bundledModules;
}

/**
 * The ONE dev/npm build entrypoint used by `npm run build`, `verify-npm-package.mjs`, and the
 * release workflow. It cleans dist, regenerates the
 * embedded inputs, bundles, and marks the bin executable. The root coordinator can supply fresh
 * prepared inputs and completed declaration projects from this same invocation.
 *
 * `source` and `packageIdentity` are OPTIONAL injections for tests; when omitted, build-bundle
 * derives the source facts itself (the ordinary dev, verify, and release path).
 */
export async function buildCli(artifactChannel, { source, packageIdentity, updatePolicy, preparedInputs, compiledWorkspaces = [] } = {}) {
  if (artifactChannel !== "local-dev" && artifactChannel !== "npm-package") {
    throw new Error("usage: buildCli(local-dev|npm-package)");
  }
  // Clean dist so the packed tarball never carries stale files (files: ["dist"]).
  await rm(r("dist"), { recursive: true, force: true });
  // FIRST: generate every embedded input (the local UI assets and fixed MCP App shell) through the
  // same preparation helper used by release verification. The esbuild
  // bundle below imports those generated modules transitively, so none may be missing or stale.
  const prepared = preparedInputs ?? await prepareCliBundleInputs({ compiledWorkspaces });
  const metafile = { metafile: true };
  const cliBuild = await buildCliBundle(outfile, {
    artifactChannel,
    functionalVersionFloor: FUNCTIONAL_VERSION_FLOOR,
    updatePolicy: updatePolicy ?? { enabled: false },
    ...metafile,
    ...(source === undefined ? {} : { source }),
    ...(packageIdentity === undefined ? {} : { packageIdentity }),
  });
  await prepareDistributionTypes(compiledWorkspaces);
  const [publicationBuild, bridgeBuild, descriptorBuild, , portableBuild, , , , siteBuild] = await Promise.all([
    buildPublicationBundle(publicationOutfile, "full", metafile),
    buildPublicationBundle(publicationBridgeOutfile, "bridge", metafile),
    buildBundleDescriptorBundle(bundleDescriptorOutfile, metafile),
    buildPublicationTypes(),
    buildPortableExportBundle(r("dist/portable-export.mjs"), metafile),
    buildPortableExportTypes(),
    // The declarations above re-export the export contract's from this sibling file.
    cp(r("../core/dist/portable-export-contract.d.ts"), r("dist/portable-export-contract.d.ts")),
    buildBundleDescriptorTypes(),
    buildPublicationBundle(publicationSiteOutfile, "site-manifest", metafile),
  ]);
  // Every third-party module inlined into a shipped file: the six esbuild bundles plus the UI and
  // MCP App code embedded into the CLI bundle as prepared bytes.
  writeThirdPartyNotices([
    ...[cliBuild, publicationBuild, bridgeBuild, descriptorBuild, portableBuild, siteBuild]
      .flatMap((result) => metafileModulePaths(result.metafile, BUNDLE_WORKING_DIR)),
    ...requireBundledModules(prepared),
  ], thirdPartyNoticesOutfile);
  // The bin must be directly executable via its shebang (npm sets +x on install, but keep it correct
  // in the tarball and for direct `./dist/superbee.mjs` runs).
  await chmod(outfile, 0o755);
  return outfile;
}

async function main(argv = process.argv.slice(2)) {
  const built = await buildCli(argv[0]);
  console.log(`built ${built}`);
}

// Direct CLI invocation: `node build.mjs local-dev|npm-package`.
if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
