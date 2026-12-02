import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractJobs } from "./workflow-step-test-helper.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const release = read(".github/workflows/release-view-host.yml");
const operations = read(".github/workflows/release-operations.yml");

function runBody(text, stepName) {
  const start = text.indexOf(`- name: ${stepName}`);
  assert.notEqual(start, -1, `${stepName} must exist`);
  const run = text.indexOf("run: |", start);
  assert.notEqual(run, -1, `${stepName} must have a run block`);
  const body = [];
  for (const line of text.slice(text.indexOf("\n", run) + 1).split("\n")) {
    if (line !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

function literal(step, { env = {}, prefix = "", cwd } = {}) {
  const dir = cwd ?? mkdtempSync(path.join(os.tmpdir(), "view-host-workflow-step-"));
  const script = path.join(dir, "step.sh");
  writeFileSync(script, runBody(release, step));
  const result = spawnSync("bash", ["-c", `${prefix}\nsource "$SOURCE_STEP"`], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, SOURCE_STEP: script, GITHUB_OUTPUT: path.join(dir, "output"), GITHUB_STEP_SUMMARY: path.join(dir, "summary"), ...env },
  });
  const output = (() => { try { return readFileSync(path.join(dir, "output"), "utf8"); } catch { return ""; } })();
  if (!cwd) rmSync(dir, { recursive: true, force: true });
  return { ...result, output };
}

test("payload code runs only in the credential-free build; publish moves the retained bytes", () => {
  const found = extractJobs(release);
  assert.deepEqual(Object.keys(found), ["build", "publish"]);
  const { build, publish } = found;
  assert.match(release, /^permissions: \{\}$/m);
  assert.match(release, /tags: \["view-host\/v\*"\]/);
  assert.match(release, /group: view-host-release\n  cancel-in-progress: false/);
  assert.doesNotMatch(release, /secrets\.|NODE_AUTH_TOKEN|continue-on-error|attestations:|gh workflow run|bootstrap/);
  // Same pinned actions as the operations workflow the repository already trusts.
  const pins = (text) => new Set([...text.matchAll(/uses: (\S+ # v\S+)/g)].map((m) => m[1]));
  for (const pin of pins(release)) assert.ok(pins(operations).has(pin), `${pin} must reuse an established pin`);
  assert.match(build, /^ {4}permissions:\n {6}contents: read\n {6}checks: read$/m);
  assert.doesNotMatch(build, /id-token|environment:|npm publish|npm stage|registry-url/);
  assert.match(build, /persist-credentials: false/);
  assert.match(build, /run: npm ci --ignore-scripts/);
  assert.equal((build.match(/run: npm run build -w @superbee\/core -w @superbee\/markdown-renderer -w @superbee\/operations -w @superbee\/view-host\n/g) ?? []).length, 1);
  assert.equal((build.match(/run: npm test -w @superbee\/view-host\n/g) ?? []).length, 1);
  assert.equal((build.match(/run: npm exec -- node --test scripts\/package-view-host-external-proof\.test\.mjs\n/g) ?? []).length, 1);
  assert.equal((build.match(/npm pack -w @superbee\/view-host --ignore-scripts/g) ?? []).length, 1);
  // Tests and the external proof run before the one pack that becomes the release artifact.
  assert.ok(build.indexOf("npm test -w") < build.indexOf("external-proof") && build.indexOf("external-proof") < build.indexOf("Pack once"));
  assert.match(build, /path: out\/superbee-view-host.tgz\n {10}if-no-files-found: error\n {10}retention-days: 90/);
  assert.doesNotMatch(publish, /actions\/checkout|npm ci|npm run|npm pack|npm test|npm exec|node .*scripts\//);
  assert.match(publish, /^ {4}needs: build$/m);
  assert.doesNotMatch(publish, /^ {4}if:/m);
  assert.match(publish, /environment: release/);
  assert.match(publish, /^ {4}permissions:\n {6}id-token: write\n {6}contents: read$/m);
  assert.match(publish, /registry-url: "https:\/\/registry.npmjs.org"/);
  assert.match(publish, /npm install --global npm@11\.15\.0 --ignore-scripts/);
  assert.match(publish, /- name: Print the human npm gate\n {8}if: steps\.publish\.outputs\.mode == 'staged'/);
  assert.match(JSON.parse(read("package.json")).scripts["test:scripts"], /workflow-view-host-release-topology\.test\.mjs/);
});

test("the workspace refuses a direct publish and names this workflow", () => {
  const { scripts } = JSON.parse(read("packages/view-host/package.json"));
  assert.match(scripts.prepublishOnly, /process\.exit\(1\)/);
  assert.match(scripts.prepublishOnly, /release-view-host\.yml/);
});

test("CI verdict block is byte-identical to the established release workflows", () => {
  const name = "Require the CI verdict already recorded on this exact commit";
  for (const established of [operations, read(".github/workflows/release-libraries.yml")]) {
    assert.equal(runBody(release, name), runBody(established, name));
  }
});

function resolve({ version = "0.1.1-pre.2", ref = version, mainMatches = true, registry }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "view-host-meta-"));
  try {
    mkdirSync(path.join(dir, "scripts"));
    mkdirSync(path.join(dir, "packages", "view-host"), { recursive: true });
    for (const file of ["scripts/strict-semver.mjs", "scripts/package-version-policy.mjs"]) writeFileSync(path.join(dir, file), read(file));
    writeFileSync(path.join(dir, "packages/view-host/package.json"), JSON.stringify({ version }));
    // registry: a dist-tags JSON object, "E404", or "down".
    const npm = 'npm() { printf "%s\\n" "$*" > npm-args; case "$REGISTRY" in E404) echo "npm error code E404" >&2; return 1 ;; down) echo "npm error code ECONNRESET" >&2; return 1 ;; *) printf "%s" "$REGISTRY" ;; esac; }';
    const result = literal("Resolve the view-host version from the tag", {
      cwd: dir,
      env: { GITHUB_REPOSITORY: "fixture/repo", GITHUB_SHA: "a".repeat(40), GITHUB_REF_NAME: `view-host/v${ref}`, MAIN: mainMatches ? "a".repeat(40) : "b".repeat(40), REGISTRY: registry },
      prefix: `gh() { printf "%s\\n" "$MAIN"; }\n${npm}`,
    });
    const npmArgs = (() => { try { return readFileSync(path.join(dir, "npm-args"), "utf8").trim(); } catch { return ""; } })();
    return { ...result, npmArgs };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("the version guard: current main, matching tag, readable registry, no dist-tag regression", () => {
  const first = resolve({ version: "0.1.1-pre.1", registry: '{"latest":"0.1.0"}' });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.output, "version=0.1.1-pre.1\ndist_tag=next\n");
  assert.equal(first.npmArgs, "view @superbee/view-host dist-tags --json --registry https://registry.npmjs.org/");

  const advance = resolve({ registry: '{"latest":"0.1.0","next":"0.1.1-pre.1"}' });
  assert.equal(advance.status, 0, advance.stderr);
  assert.equal(advance.output, "version=0.1.1-pre.2\ndist_tag=next\n");

  const stable = resolve({ version: "0.1.1", registry: '{"latest":"0.1.0","next":"0.1.1-pre.2"}' });
  assert.equal(stable.status, 0, stable.stderr);
  assert.equal(stable.output, "version=0.1.1\ndist_tag=latest\n");

  const rerun = resolve({ registry: '{"next":"0.1.1-pre.2"}' });
  assert.equal(rerun.status, 0, "an equal version is a re-run; publish checks the bytes");

  const backwards = resolve({ registry: '{"next":"0.1.1-pre.3"}' });
  assert.notEqual(backwards.status, 0);
  assert.match(backwards.stdout + backwards.stderr, /would move the npm next tag backwards/);

  const stableBackwards = resolve({ version: "0.1.0", registry: '{"latest":"0.1.1"}' });
  assert.notEqual(stableBackwards.status, 0);
  assert.match(stableBackwards.stdout + stableBackwards.stderr, /would move the npm latest tag backwards/);

  // npm already serves the package: not-found is a failed read, never a skipped publish.
  for (const registry of ["E404", "down"]) {
    const unreadable = resolve({ registry });
    assert.notEqual(unreadable.status, 0);
    assert.match(unreadable.stdout + unreadable.stderr, /cannot read npm dist-tags/);
    assert.equal(unreadable.output, "");
  }

  const oldMain = resolve({ registry: "{}", mainMatches: false });
  assert.notEqual(oldMain.status, 0);
  assert.match(oldMain.stdout + oldMain.stderr, /must be tagged from current main/);

  const wrongTag = resolve({ registry: "{}", ref: "0.1.1-pre.3" });
  assert.notEqual(wrongTag.status, 0);
  assert.match(wrongTag.stdout + wrongTag.stderr, /does not match view-host version/);

  assert.notEqual(resolve({ version: "0.1.1+build", registry: "{}" }).status, 0, "package policy excludes build metadata");
});

test("publish puts prereleases on next, stages stable versions, and never republishes different bytes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "view-host-publish-"));
  try {
    mkdirSync(path.join(dir, "out"));
    writeFileSync(path.join(dir, "out/superbee-view-host.tgz"), "retained");
    const integrity = `sha512-${createHash("sha512").update("retained").digest("base64")}`;
    const publish = ({ served = "", publishStatus = 0, tag = "next", version = "0.1.1-pre.2" } = {}) => {
      writeFileSync(path.join(dir, "args"), "");
      writeFileSync(path.join(dir, "output"), "");
      writeFileSync(path.join(dir, "summary"), "");
      const r = literal("Publish the exact view-host tarball", {
        cwd: dir,
        env: { PKG: "@superbee/view-host", V: version, TGZ: "superbee-view-host.tgz", DIST_TAG: tag, SHA256: "digest", SERVED: served, PUBLISH_STATUS: String(publishStatus), ARGS_OUT: path.join(dir, "args"), npm_config_tag: "wrong", npm_config_access: "restricted" },
        prefix: 'npm() { printf "%s\\n" "$*" >> "$ARGS_OUT"; case "$1" in view) printf "%s" "$SERVED" ;; publish) return "$PUBLISH_STATUS" ;; stage) printf \'{"stageId":"test-stage"}\\n\' ;; esac; }',
      });
      return { status: r.status, stderr: r.stderr, output: r.output, summary: readFileSync(path.join(dir, "summary"), "utf8"), calls: readFileSync(path.join(dir, "args"), "utf8").trim().split("\n") };
    };
    let run = publish();
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.calls, [
      "view @superbee/view-host@0.1.1-pre.2 dist.integrity --registry https://registry.npmjs.org/",
      "publish ./out/superbee-view-host.tgz --tag next --access public --provenance --registry https://registry.npmjs.org/ --ignore-scripts --loglevel verbose",
    ]);
    assert.equal(run.output, "mode=published\n");
    assert.match(run.summary, /@superbee\/view-host@0\.1\.1-pre\.2 on npm \(dist-tag `next`\)/);

    run = publish({ served: integrity });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.calls.length, 1, "identical served bytes are never republished");
    assert.equal(run.output, "mode=published\n");

    run = publish({ served: "sha512-other" });
    assert.notEqual(run.status, 0);
    assert.equal(run.calls.length, 1);
    assert.equal(run.output, "");

    run = publish({ publishStatus: 1 });
    assert.notEqual(run.status, 0, "a failed prerelease publish fails the run; there is no staged fallback");
    assert.equal(run.output, "");

    run = publish({ tag: "latest", version: "0.1.1" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.calls, [
      "view @superbee/view-host@0.1.1 dist.integrity --registry https://registry.npmjs.org/",
      "stage publish ./out/superbee-view-host.tgz --tag latest --access public --provenance=false --registry https://registry.npmjs.org/ --ignore-scripts --json --loglevel verbose",
    ]);
    assert.equal(run.output, "mode=staged\nstage_id=test-stage\n");
    assert.equal(run.summary, "", "a staged version is not reported as on npm");

    run = publish({ tag: "beta" });
    assert.notEqual(run.status, 0);
    assert.equal(run.calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a staged stable version prints the human approval command", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "view-host-gate-"));
  try {
    const result = literal("Print the human npm gate", { cwd: dir, env: { V: "0.1.1", STAGE_ID: "test-stage" } });
    assert.equal(result.status, 0, result.stderr);
    const summary = readFileSync(path.join(dir, "summary"), "utf8");
    assert.match(summary, /@superbee\/view-host@0\.1\.1 is staged on latest/);
    assert.match(summary, /npm stage approve test-stage --registry https:\/\/registry\.npmjs\.org\//);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
