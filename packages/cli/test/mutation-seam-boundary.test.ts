/**
 * Write-path boundary: CLI commands write documents by running operations (`documents.*`,
 * `recipes.*`, `kinds.*` from `@superbee/operations`), the same operations hosted and the local app
 * run. No CLI file calls Core's own document writers; a new direct caller fails this test until it
 * runs an operation.
 * A text tripwire cannot see an aliased import or an indirect reference to the backend; that is
 * its limit.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

function typeScriptFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return typeScriptFiles(path);
      return entry.name.endsWith(".ts") ? [relative(SRC, path).split("\\").join("/")] : [];
    })
    .sort();
}

/**
 * Core's direct document-mutation entry points, including delete, and the raw backend seam that
 * needs no import at all (`backend` is a public field on `Bundle`).
 */
const DIRECT_WRITE_CALL = /\b(mutateDocument|writeDoc|writeDocVersioned|writeDocVersionedForEdition|deleteDoc)\s*\(|\bbackend\.(write|delete)\s*\(/;

test("no CLI file calls Core's document writers; every CLI write runs an operation", () => {
  const direct = typeScriptFiles(SRC).filter((file) => DIRECT_WRITE_CALL.test(readFileSync(join(SRC, file), "utf8")));
  assert.deepEqual(
    direct,
    [],
    "a CLI file calls Core's document writers. Run the write's operation instead "
      + "(see mutate.ts's runUpdate, runVerify, runWholeWrite and runDelete).",
  );
});
