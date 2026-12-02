// `@superbee/operations/contracts` is contracts only: a client that may not load Core (a browser
// bundle, a hosted service) imports every contract from it, and `@superbee/operations/tools` too.
// This runs the built entry in a process where resolving any `@superbee/core` module throws, then
// validates a write and advertises its schema there.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");

/** Every module specifier the emitted JavaScript of `file` and the local modules it reaches name. */
function graph(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      found.push(specifier);
      if (specifier.startsWith(".")) found.push(...graph(path.resolve(path.dirname(file), specifier), seen));
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) found.push("<dynamic import>");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("the contracts and tools entries' modules name only zod and each other", () => {
  for (const entry of ["contracts.js", "tools.js"]) {
    const outside = graph(path.join(DIST, entry)).filter((specifier) => !specifier.startsWith("."));
    assert.deepEqual([...new Set(outside)], ["zod"], entry);
  }
});

test("the contracts entry loads, validates and advertises with Core unresolvable", () => {
  const hooks = `
    export async function resolve(specifier, context, next) {
      if (specifier === "@superbee/core" || specifier.startsWith("@superbee/core/")) throw new Error("Core was resolved: " + specifier);
      return next(specifier, context);
    }`;
  const script = `
    import { register } from "node:module";
    register("data:text/javascript,${encodeURIComponent(hooks)}");
    const contracts = await import(${JSON.stringify(path.join(DIST, "contracts.js"))});
    const version = "sha256:" + "0".repeat(64);
    const checks = [
      contracts.documentsCreateContract.input.safeParse({ documentId: "notes/one", expectAbsent: true, frontmatter: { type: "Note" }, body: "" }).success,
      contracts.documentsUpdateContract.input.safeParse({ documentId: "notes/one", expectedVersion: version, setFields: { title: "x" } }).success,
      contracts.documentsReplaceContract.input.safeParse({ documentId: "notes/one", expectedVersion: version, frontmatter: { type: "Note" }, body: "" }).success,
      contracts.documentsDeleteContract.input.safeParse({ documentId: "notes/one", expectedVersion: version }).success,
      contracts.documentsReadContract.input.safeParse({ documentId: "notes/one" }).success,
      !contracts.documentsDeleteContract.input.safeParse({ documentId: "../up", expectedVersion: version }).success,
      contracts.documentsSearchContract.input.safeParse({ query: "bees" }).success,
      typeof contracts.jsonSchema(contracts.documentsUpdateContract.input) === "object",
      contracts.bundlesGraphContract.input.safeParse({ includeBodies: true }).success,
      contracts.documentsRelationshipsContract.input.safeParse({ documentId: "notes/one", cursor: { bundleId: "team", documentId: "notes/one", after: { direction: "incoming", documentId: "notes/two", labelKey: version } } }).success,
      !contracts.documentsRelationshipsContract.input.safeParse({ documentId: "notes/one", cursor: { bundleId: "Team", documentId: "notes/one", after: { direction: "incoming", documentId: "notes/two", labelKey: version } } }).success,
      contracts.bundlesInspectContract.input.safeParse({ operations: ["documents.read.v1"] }).success,
      contracts.bundlesListContract.input.safeParse({}).success,
      contracts.documentsVerifyContract.input.safeParse({ documentId: "notes/one", expectedVersion: version }).success,
      !contracts.documentsVerifyContract.input.safeParse({ documentId: "notes/one", by: "human:eve" }).success,
    ];
    console.log(JSON.stringify(checks));
  `;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), Array(15).fill(true));
});
