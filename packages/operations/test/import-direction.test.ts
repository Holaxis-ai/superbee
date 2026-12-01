import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Dependencies point one way: operations import Core's public entry points and zod; Core imports
// nothing from operations; nothing here imports a door or a hosted package.
const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(here, "..");
const SOURCE_ROOT = path.join(PACKAGE_ROOT, "src");
const CORE_ROOT = path.resolve(PACKAGE_ROOT, "../core");

const coreManifest = JSON.parse(readFileSync(path.join(CORE_ROOT, "package.json"), "utf8")) as {
  exports: Record<string, unknown>;
};
/** Core's door-client modules (a door's client of a remote service) are a door's code, not the
 * engine's: operations never import them. */
const DOOR_CLIENT_ENTRIES = /^@superbee\/core\/(?:hosted-client|hosted-transport)(?:\/|$)/;
const CORE_ENTRY_POINTS = new Set(
  Object.keys(coreManifest.exports)
    .map((entry) => (entry === "." ? "@superbee/core" : `@superbee/core/${entry.slice(2)}`))
    .filter((entry) => !DOOR_CLIENT_ENTRIES.test(entry)),
);

test("Core's door-client modules are not among the entry points operations may import", () => {
  const all = Object.keys(coreManifest.exports).map((entry) => `@superbee/core/${entry.slice(2)}`);
  const clients = all.filter((entry) => DOOR_CLIENT_ENTRIES.test(entry));
  assert.ok(clients.length >= 2, `expected Core's door-client entries, found ${clients.join(", ")}`);
  for (const entry of clients) assert.equal(CORE_ENTRY_POINTS.has(entry), false, entry);
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(?:[cm]?[jt]s)$/.test(entry.name) ? [full] : [];
  });
}

/** Every module specifier a file names, including dynamic imports and require channels; with
 * `runtimeOnly`, leaving out `import type` and `export type` declarations, which emit nothing. */
function specifiers(file: string, runtimeOnly = false): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const typeOnly =
      (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) || (ts.isExportDeclaration(node) && node.isTypeOnly);
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && !(runtimeOnly && typeOnly)) {
      found.push(ts.isStringLiteralLike(node.moduleSpecifier) ? node.moduleSpecifier.text : "<non-literal>");
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0];
      found.push(first && ts.isStringLiteralLike(first) ? first.text : "<non-literal>");
    }
    if (ts.isImportEqualsDeclaration(node)) found.push("<import-equals>");
    if (ts.isIdentifier(node) && (node.text === "require" || node.text === "createRequire")) found.push("<require>");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("operations import only zod, Core's public entry points and their own modules", () => {
  const files = sources(SOURCE_ROOT);
  assert.ok(files.length >= 3, `expected operations source modules, found ${files.length}`);
  const violations: string[] = [];
  for (const file of files) {
    for (const specifier of specifiers(file)) {
      if (specifier === "zod" || CORE_ENTRY_POINTS.has(specifier)) continue;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const resolved = path.resolve(path.dirname(file), specifier);
        if (resolved.startsWith(`${SOURCE_ROOT}${path.sep}`)) continue;
      }
      violations.push(`${path.relative(PACKAGE_ROOT, file)}: "${specifier}"`);
    }
  }
  assert.deepEqual(violations, []);
});

test("Core imports nothing from operations", () => {
  const violations = sources(path.join(CORE_ROOT, "src")).flatMap((file) =>
    specifiers(file)
      .filter((specifier) => specifier.startsWith("@superbee/operations") || specifier.includes("/operations/src"))
      .map((specifier) => `${path.relative(CORE_ROOT, file)}: "${specifier}"`),
  );
  assert.deepEqual(violations, []);
});

test("runtime dependencies are peers only: Core and zod, one copy each, shared with the door", () => {
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as Record<string, any>;
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.optionalDependencies, undefined);
  assert.deepEqual(Object.keys(manifest.peerDependencies).sort(), ["@superbee/core", "zod"]);
  assert.equal(manifest.peerDependencies.zod, "~4.6.7");
});

/** Every bare specifier an entry reaches through its own relative imports (with `runtimeOnly`, the
 * ones its emitted JavaScript loads). */
function reached(entry: string, runtimeOnly = false): Set<string> {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of specifiers(file, runtimeOnly)) {
      if (specifier.startsWith(".")) walk(path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
      else bare.add(specifier);
    }
  };
  walk(path.join(SOURCE_ROOT, entry));
  return bare;
}

test("the contract entries carry no engine code, so a browser client can validate and advertise", () => {
  assert.deepEqual([...reached("json-schema.ts")], ["zod"]);
  assert.deepEqual([...reached("canonical-json.ts")], []);
  // No Core at all when it runs: the rules it needs are copied in `contract-rules.ts`, pinned to
  // Core's by `contract-rules.test.ts`. Only a type names Core (`StorePorts`).
  assert.deepEqual([...reached("contracts.ts", true)], ["zod"]);
  assert.deepEqual([...reached("contracts.ts")].sort(), ["@superbee/core/storage", "zod"]);
});
