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
const release = read(".github/workflows/release-operations.yml");
const cliLibrary = read(".github/workflows/release-cli-library.yml");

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
  const dir = cwd ?? mkdtempSync(path.join(os.tmpdir(), "operations-workflow-step-"));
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
  assert.match(release, /tags: \["operations\/v\*"\]/);
  assert.match(release, /group: operations-release\n  cancel-in-progress: false/);
  assert.doesNotMatch(release, /secrets\.|NODE_AUTH_TOKEN|continue-on-error|npm stage|attestations:|gh workflow run/);
  // Same pinned actions as the CLI library workflow the repository already trusts.
  const pins = (text) => new Set([...text.matchAll(/uses: (\S+ # v\S+)/g)].map((m) => m[1]));
  for (const pin of pins(release)) assert.ok(pins(cliLibrary).has(pin), `${pin} must reuse an established pin`);
  assert.match(build, /^ {4}permissions:\n {6}contents: read\n {6}checks: read$/m);
  assert.doesNotMatch(build, /id-token|environment:|npm publish "\$|registry-url/);
  assert.match(build, /persist-credentials: false/);
  assert.match(build, /run: npm ci --ignore-scripts/);
  assert.equal((build.match(/run: npm run build -w @superbee\/core -w @superbee\/operations\n/g) ?? []).length, 1);
  assert.equal((build.match(/run: npm test -w @superbee\/operations\n/g) ?? []).length, 1);
  assert.equal((build.match(/npm pack -w @superbee\/operations --ignore-scripts/g) ?? []).length, 1);
  assert.match(build, /path: out\/superbee-operations.tgz\n {10}if-no-files-found: error\n {10}retention-days: 90/);
  assert.doesNotMatch(publish, /actions\/checkout|npm ci|npm run|npm pack|npm test|node .*scripts\//);
  assert.match(publish, /^ {4}if: needs\.build\.outputs\.bootstrap != 'true'\n {4}needs: build$/m);
  assert.match(publish, /environment: release/);
  assert.match(publish, /^ {4}permissions:\n {6}id-token: write\n {6}contents: read$/m);
  assert.match(publish, /registry-url: "https:\/\/registry.npmjs.org"/);
  assert.match(publish, /npm install --global npm@11\.15\.0 --ignore-scripts/);
  assert.match(JSON.parse(read("package.json")).scripts["test:scripts"], /workflow-operations-release-topology\.test\.mjs/);
});

test("CI verdict block is byte-identical to the established release workflows", () => {
  const name = "Require the CI verdict already recorded on this exact commit";
  for (const established of [cliLibrary, read(".github/workflows/release.yml"), read(".github/workflows/release-libraries.yml")]) {
    assert.equal(runBody(release, name), runBody(established, name));
  }
});

function resolve({ version = "0.1.0-pre.2", ref = version, mainMatches = true, registry }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "operations-meta-"));
  try {
    mkdirSync(path.join(dir, "scripts"));
    mkdirSync(path.join(dir, "packages", "operations"), { recursive: true });
    for (const file of ["scripts/strict-semver.mjs", "scripts/package-version-policy.mjs"]) writeFileSync(path.join(dir, file), read(file));
    writeFileSync(path.join(dir, "packages/operations/package.json"), JSON.stringify({ version }));
    // registry: a dist-tags JSON object, "E404", or "down".
    const npm = 'npm() { printf "%s\\n" "$*" > npm-args; case "$REGISTRY" in E404) echo "npm error code E404" >&2; return 1 ;; down) echo "npm error code ECONNRESET" >&2; return 1 ;; *) printf "%s" "$REGISTRY" ;; esac; }';
    const result = literal("Resolve the operations version from the tag", {
      cwd: dir,
      env: { GITHUB_REPOSITORY: "fixture/repo", GITHUB_SHA: "a".repeat(40), GITHUB_REF_NAME: `operations/v${ref}`, MAIN: mainMatches ? "a".repeat(40) : "b".repeat(40), REGISTRY: registry },
      prefix: `gh() { printf "%s\\n" "$MAIN"; }\n${npm}`,
    });
    const npmArgs = (() => { try { return readFileSync(path.join(dir, "npm-args"), "utf8").trim(); } catch { return ""; } })();
    return { ...result, npmArgs };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("the version guard: current main, matching tag, registry-decided bootstrap, no dist-tag regression", () => {
  const first = resolve({ version: "0.1.0-pre.1", registry: "E404" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.output, "version=0.1.0-pre.1\ndist_tag=next\nbootstrap=true\n");
  assert.equal(first.npmArgs, "view @superbee/operations dist-tags --json --registry https://registry.npmjs.org/");

  // Only the first version may be a bootstrap: a later E404 (a cached or failing registry read)
  // must fail red rather than end green with nothing published.
  const lateNotFound = resolve({ version: "0.1.0-pre.2", registry: "E404" });
  assert.notEqual(lateNotFound.status, 0);
  assert.match(lateNotFound.stdout + lateNotFound.stderr, /is not the bootstrap version/);
  assert.equal(lateNotFound.output, "");

  const advance = resolve({ registry: '{"next":"0.1.0-pre.1"}' });
  assert.equal(advance.status, 0, advance.stderr);
  assert.equal(advance.output, "version=0.1.0-pre.2\ndist_tag=next\nbootstrap=false\n");

  const stable = resolve({ version: "0.1.0", registry: '{"next":"0.1.0-pre.2"}' });
  assert.equal(stable.status, 0, stable.stderr);
  assert.match(stable.output, /dist_tag=latest\nbootstrap=false/);

  const rerun = resolve({ registry: '{"next":"0.1.0-pre.2"}' });
  assert.equal(rerun.status, 0, "an equal version is a re-run; publish checks the bytes");

  const backwards = resolve({ registry: '{"next":"0.1.0-pre.3"}' });
  assert.notEqual(backwards.status, 0);
  assert.match(backwards.stdout + backwards.stderr, /would move the npm next tag backwards/);

  const unreadable = resolve({ registry: "down" });
  assert.notEqual(unreadable.status, 0);
  assert.match(unreadable.stdout + unreadable.stderr, /cannot read npm dist-tags/);

  const oldMain = resolve({ registry: "E404", mainMatches: false });
  assert.notEqual(oldMain.status, 0);
  assert.match(oldMain.stdout + oldMain.stderr, /must be tagged from current main/);

  const wrongTag = resolve({ registry: "E404", ref: "0.1.0-pre.3" });
  assert.notEqual(wrongTag.status, 0);
  assert.match(wrongTag.stdout + wrongTag.stderr, /does not match operations version/);

  assert.notEqual(resolve({ version: "0.1.0+build", registry: "E404" }).status, 0, "package policy excludes build metadata");
});

test("bootstrap prints the human publish of the retained bytes and the trusted publisher values", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "operations-bootstrap-"));
  try {
    const result = literal("Print the one-time bootstrap gate", {
      cwd: dir,
      env: { V: "0.1.0-pre.1", DIST_TAG: "next", TGZ: "superbee-operations.tgz", SHA: "digest", RUN_ID: "123", GITHUB_REPOSITORY: "Holaxis-ai/superbee" },
    });
    assert.equal(result.status, 0, result.stderr);
    const summary = readFileSync(path.join(dir, "summary"), "utf8");
    assert.match(summary, /gh run download 123 -R Holaxis-ai\/superbee -n operations-0\.1\.0-pre\.1/);
    assert.match(summary, /shasum -a 256 superbee-operations\.tgz {3}# must print digest/);
    assert.match(summary, /npm publish "\.\/superbee-operations\.tgz" --access public --tag next --ignore-scripts --registry https:\/\/registry\.npmjs\.org\//);
    assert.match(summary, /Organization or user: `Holaxis-ai`\n- Repository: `superbee`\n- Workflow filename: `release-operations\.yml`\n- Environment name: `release`/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.match(release, /- name: Print the one-time bootstrap gate\n {8}if: steps\.meta\.outputs\.bootstrap == 'true'/);
});

test("publish submits the literal bytes once and never republishes different bytes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "operations-publish-"));
  try {
    mkdirSync(path.join(dir, "out"));
    writeFileSync(path.join(dir, "out/superbee-operations.tgz"), "retained");
    const integrity = `sha512-${createHash("sha512").update("retained").digest("base64")}`;
    const publish = (served, publishStatus) => {
      writeFileSync(path.join(dir, "args"), "");
      const r = literal("Publish the exact operations tarball", {
        cwd: dir,
        env: { PKG: "@superbee/operations", V: "0.1.0-pre.2", TGZ: "superbee-operations.tgz", DIST_TAG: "next", SHA256: "digest", SERVED: served, PUBLISH_STATUS: String(publishStatus), ARGS_OUT: path.join(dir, "args"), npm_config_tag: "wrong", npm_config_access: "restricted" },
        prefix: 'npm() { printf "%s\\n" "$*" >> "$ARGS_OUT"; case "$1" in view) printf "%s" "$SERVED" ;; publish) return "$PUBLISH_STATUS" ;; esac; }',
      });
      return { status: r.status, stderr: r.stderr, calls: readFileSync(path.join(dir, "args"), "utf8").trim().split("\n") };
    };
    let run = publish("", 0);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.calls, [
      "view @superbee/operations@0.1.0-pre.2 dist.integrity --registry https://registry.npmjs.org/",
      "publish ./out/superbee-operations.tgz --tag next --access public --provenance --registry https://registry.npmjs.org/ --ignore-scripts --loglevel verbose",
    ]);
    run = publish(integrity, 0);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.calls.length, 1, "identical served bytes are never republished");
    run = publish("sha512-other", 0);
    assert.notEqual(run.status, 0);
    assert.equal(run.calls.length, 1);
    run = publish("", 1);
    assert.notEqual(run.status, 0, "a failed publish fails the run; there is no staged fallback");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
