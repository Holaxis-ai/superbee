import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Workflows run third-party actions with this repository's token, and release.yml publishes with
// them, so every remote action is pinned to a full commit SHA. Dependabot proposes renewals.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, ".github", "workflows");

test("every workflow pins every remote action to a full commit SHA with its version comment", () => {
  const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length > 0);
  let seen = 0;
  for (const name of files) {
    for (const [, use] of readFileSync(path.join(dir, name), "utf8").matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)) {
      seen++;
      if (use.startsWith("./")) continue;
      assert.match(use, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${name}: ${use}`);
    }
  }
  assert.ok(seen > 0, "the scan found the workflows' actions");
});
