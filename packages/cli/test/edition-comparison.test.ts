import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EDITION_BUNDLES } from "./support/edition-corpus.js";
import { BASELINE_DIR, RECORD_COMMAND, describeDifference, recordEditionCorpus } from "./support/edition-comparison.js";

// Behavior preservation across format editions: a fixed operation list runs against one fresh copy
// of each sample bundle and everything observable (stdout, stderr, exit code, resulting files) is
// compared byte for byte with the committed record. An intended change is re-recorded with
// RECORD_COMMAND so the pull request diff shows exactly what moved.
const recording = process.env.SUPERBEE_RECORD_EDITION_BASELINE === "1";
const records = recordEditionCorpus();
records.catch(() => undefined); // each test awaits it and reports the failure itself

for (const { name } of EDITION_BUNDLES) {
  test(`edition comparison: ${name}`, async () => {
    const actual = (await records).get(name);
    assert.ok(actual !== undefined);
    const file = path.join(BASELINE_DIR, `${name}.txt`);
    if (recording) {
      mkdirSync(BASELINE_DIR, { recursive: true });
      writeFileSync(file, actual);
      return;
    }
    assert.ok(existsSync(file), `no recorded baseline for ${name}; record it with: ${RECORD_COMMAND}`);
    const difference = describeDifference(name, readFileSync(file, "utf8"), actual);
    if (difference !== undefined) assert.fail(difference);
  });
}
