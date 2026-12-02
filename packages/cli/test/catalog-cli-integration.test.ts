import test, { before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { initBundle } from "@superbee/core";
import { credentialsDir } from "../src/credentials.js";
import { isolatedUserEnv } from "./support/user-env.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPackageRoot = path.resolve(here, "../../superbee");
const cliBin = path.join(cliPackageRoot, "dist", "superbee.mjs");

before(() => {
  if (!existsSync(cliBin)) execFileSync("node", ["build.mjs", "local-dev"], { cwd: cliPackageRoot, stdio: "inherit" });
});

interface ChildResult {
  status: number;
  stdout: string;
  stderr: string;
}

function run(home: string, args: string[]): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [cliBin, ...args], {
      env: isolatedUserEnv(home, { SUPERBEE_NO_AUTOPULL: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code ?? -1, stdout, stderr }));
  });
}

/**
 * Each child takes two bounded locks before it changes anything: the private state root's
 * initialization lock, then the catalog lock. When either wait runs out the child changes nothing
 * and says to re-run (TRANSIENT "workspace catalog is busy" with `retryable: true`, or "timed out
 * waiting for filesystem mutation lock ... retry the mutation"). A real caller re-runs on those
 * answers, so the concurrency tests do too: what they prove is that every mutation lands exactly
 * once, not that a slow shared runner lets each child through inside one lock wait.
 */
async function runUntilNotBusy(home: string, args: string[], attempts = 10): Promise<ChildResult> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await run(home, args);
    const catalogBusy = /^\s*code: TRANSIENT$/m.test(result.stdout) &&
      /workspace catalog is busy/.test(result.stdout) &&
      /^\s*retryable: true$/m.test(result.stdout);
    const stateRootBusy = /timed out waiting for filesystem mutation lock .*retry the mutation/.test(result.stdout) &&
      /The lock guards '[^']*\.superbee-state'/.test(result.stdout);
    if (result.status !== 1 || !(catalogBusy || stateRootBusy) || attempt === attempts) return result;
  }
}

function childDiagnostics(results: readonly ChildResult[]): string {
  return results
    .map((result, index) => [
      `child ${index}: status=${result.status}`,
      `stdout:\n${result.stdout || "<empty>"}`,
      `stderr:\n${result.stderr || "<empty>"}`,
    ].join("\n"))
    .join("\n\n");
}

test("built CLI: concurrent catalog writers preserve every distinct registration", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "agentstate-lite-catalog-process-")));
  try {
    const home = path.join(root, "home");
    await mkdir(home);
    const bundles = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => {
        const bundle = path.join(root, `bundle-${index}`);
        await initBundle(bundle);
        return bundle;
      }),
    );
    const results = await Promise.all(
      bundles.map((bundle, index) => runUntilNotBusy(home, ["catalog", "add", `workspace-${index}`, "--dir", bundle, "--json"])),
    );
    assert.deepEqual(
      results.map((result) => result.status),
      Array(8).fill(0),
      childDiagnostics(results),
    );

    const listed = await run(home, ["catalog", "list", "--json"]);
    assert.equal(listed.status, 0, childDiagnostics([listed]));
    const receipt = JSON.parse(listed.stdout) as { count: number; entries: Array<{ label: string }> };
    assert.equal(receipt.count, 8);
    assert.deepEqual(
      receipt.entries.map((entry) => entry.label),
      Array.from({ length: 8 }, (_, index) => `workspace-${index}`),
    );
    const persisted = await readFile(path.join(credentialsDir(home), "catalog.json"), "utf8");
    assert.doesNotThrow(() => JSON.parse(persisted));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("built CLI: racing labels for one path produces one winner and one stable conflict", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "agentstate-lite-catalog-conflict-")));
  try {
    const home = path.join(root, "home");
    await mkdir(home);
    const bundle = path.join(root, "bundle");
    await initBundle(bundle);
    const results = await Promise.all([
      runUntilNotBusy(home, ["catalog", "add", "alpha", "--dir", bundle, "--json"]),
      runUntilNotBusy(home, ["catalog", "add", "beta", "--dir", bundle, "--json"]),
    ]);
    assert.deepEqual(
      results.map((result) => result.status).sort((a, b) => a - b),
      [0, 5],
      childDiagnostics(results),
    );
    const loser = results.find((result) => result.status === 5)!;
    assert.match(loser.stdout, /ALREADY_EXISTS/);

    const listed = await run(home, ["catalog", "list", "--json"]);
    assert.equal(JSON.parse(listed.stdout).count, 1, childDiagnostics([listed]));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("built CLI: concurrent catalog removes and adds lose no update and remove each entry once", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "agentstate-lite-catalog-remove-process-")));
  try {
    const home = path.join(root, "home");
    await mkdir(home);
    const bundles = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => {
        const bundle = path.join(root, `bundle-${index}`);
        await initBundle(bundle);
        return bundle;
      }),
    );
    for (const [index, bundle] of bundles.slice(0, 4).entries()) {
      const added = await run(home, ["catalog", "add", `old-${index}`, "--dir", bundle, "--json"]);
      assert.equal(added.status, 0, childDiagnostics([added]));
    }
    const results = await Promise.all([
      ...Array.from({ length: 4 }, (_, index) => runUntilNotBusy(home, ["catalog", "remove", `old-${index}`, "--json"])),
      ...Array.from({ length: 4 }, (_, index) => runUntilNotBusy(home, ["catalog", "remove", `old-${index}`, "--json"])),
      ...bundles.slice(4).map((bundle, index) => runUntilNotBusy(home, ["catalog", "add", `new-${index}`, "--dir", bundle, "--json"])),
    ]);
    assert.deepEqual(results.map((result) => result.status), Array(12).fill(0), childDiagnostics(results));
    const removals = results.slice(0, 8).map((result) => JSON.parse(result.stdout) as { removed: boolean });
    assert.equal(removals.filter((receipt) => receipt.removed).length, 4, childDiagnostics(results));

    const listed = await run(home, ["catalog", "list", "--local", "--json"]);
    assert.equal(listed.status, 0, childDiagnostics([listed]));
    const receipt = JSON.parse(listed.stdout) as { entries: Array<{ label: string }> };
    assert.deepEqual(receipt.entries.map((entry) => entry.label), ["new-0", "new-1", "new-2", "new-3"]);
    for (const bundle of bundles) assert.ok(existsSync(path.join(bundle, "index.md")), "no bundle file is touched");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("built CLI: explicit relocation of a renamed conventional project preserves its identity", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "superbee-relocate-cli-")));
  try {
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    await mkdir(home);
    await initBundle(path.join(project, ".superbee"));
    const added = await run(home, ["catalog", "add", "moved-project", "--dir", project, "--json"]);
    assert.equal(added.status, 0, childDiagnostics([added]));
    const original = JSON.parse(added.stdout);
    const moved = path.join(root, "moved-project");
    await rename(project, moved);
    const relocated = await run(home, ["catalog", "relocate", "moved-project", "--dir", moved, "--json"]);
    assert.equal(relocated.status, 0, childDiagnostics([relocated]));
    const receipt = JSON.parse(relocated.stdout);
    assert.equal(receipt.id, original.id);
    assert.equal(receipt.label, original.label);
    assert.equal(receipt.previous.available, false);
    assert.equal(receipt.locator.path, path.join(moved, ".superbee"));
    const resolved = await run(home, ["catalog", "resolve", original.id, "--field", "path"]);
    assert.equal(resolved.status, 0, childDiagnostics([resolved]));
    assert.equal(resolved.stdout, path.join(moved, ".superbee") + "\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
