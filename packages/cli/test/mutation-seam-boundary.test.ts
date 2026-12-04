/**
 * Write-path boundary: CLI commands write documents by running operations (`documents.*`,
 * `recipes.*`, `kinds.*` from `@superbee/operations`), the same operations hosted and the local app
 * run. Core's own document writers are called directly from one file only, `mutate.ts`, and only
 * for the named commands below; a new direct caller fails this test until it runs an operation or
 * is recorded here with its reason.
 * A text tripwire cannot see an aliased import or an indirect reference to the backend; that is
 * its limit.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

/** Files that call Core's document writers directly, each with the reason it does not run an operation. */
const DIRECT_CORE_WRITERS: Record<string, string> = {
  "mutate.ts": "runMutation/mutateDoc: Core's mutateDocument for Artifact create's supersede patch, which does not validate against a Kind; documents.update.v1 always does.",
};

/** Commands that write through `mutate.ts`'s `runMutation`/`mutateDoc` instead of an operation. */
const CORE_WRITE_COMMANDS: Record<string, string> = {
  "commands/artifact.ts": "Artifact create's --supersedes marks the prior superseded without Kind validation; its record create runs documents.create.v1.",
};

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
const CORE_WRITE_HELPER_CALL = /\b(runMutation|mutateDoc)\s*\(/;

test("only the recorded files call Core's document writers; every other CLI write runs an operation", () => {
  const direct = typeScriptFiles(SRC).filter((file) => DIRECT_WRITE_CALL.test(readFileSync(join(SRC, file), "utf8")));
  assert.deepEqual(
    direct,
    Object.keys(DIRECT_CORE_WRITERS).sort(),
    "the set of files calling Core's document writers changed. Run the write's operation "
      + "(see mutate.ts's runUpdate, runVerify, runWholeWrite and runDelete), or record the file in "
      + "DIRECT_CORE_WRITERS with its reason.",
  );
  const helpers = typeScriptFiles(SRC).filter(
    (file) => file !== "mutate.ts" && CORE_WRITE_HELPER_CALL.test(readFileSync(join(SRC, file), "utf8")),
  );
  assert.deepEqual(
    helpers,
    Object.keys(CORE_WRITE_COMMANDS).sort(),
    "the set of commands writing through runMutation/mutateDoc changed. Run the write's operation "
      + "instead, or record the command in CORE_WRITE_COMMANDS with its reason.",
  );
  for (const [file, reason] of Object.entries({ ...DIRECT_CORE_WRITERS, ...CORE_WRITE_COMMANDS })) {
    assert.ok(reason.trim().length > 0, `${file} needs a reason`);
  }
});
