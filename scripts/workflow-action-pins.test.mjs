import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Workflows run third-party actions with this repository's token, and release.yml publishes with
// them, so every remote action is pinned to a full commit SHA. Dependabot proposes renewals.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const github = path.join(root, ".github");

// Workflow files, plus any local composite action (.github/actions/<name>/action.yml).
function actionFiles() {
  const found = [];
  for (const entry of readdirSync(github, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const inWorkflows = entry.parentPath === path.join(github, "workflows") && /\.ya?ml$/.test(entry.name);
    if (inWorkflows || /^action\.ya?ml$/.test(entry.name)) found.push(file);
  }
  return found;
}

test("every workflow pins every remote action to a full commit SHA with its version comment", () => {
  const files = actionFiles();
  assert.ok(files.length > 0);
  let seen = 0;
  for (const file of files) {
    const name = path.relative(root, file);
    for (const [, use] of readFileSync(file, "utf8").matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)) {
      seen++;
      if (use.startsWith("./")) continue;
      assert.match(use, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${name}: ${use}`);
    }
  }
  assert.ok(seen > 0, "the scan found the workflows' actions");
});
