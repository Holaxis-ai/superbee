import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { releasePackages } from "./package-version-policy.mjs";

// The release workflows are deliberately small; these invariants are the reasons they are safe.
// Everything else about releasing is a GitHub or npm feature, not repository code.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => readFileSync(path.join(root, ".github", "workflows", name), "utf8");
const release = read("release.yml");
const finalize = read("release-finalize.yml");

function jobs(text) {
  const lines = text.split("\n");
  const at = lines.indexOf("jobs:");
  assert.notEqual(at, -1, "workflow must declare jobs");
  const out = {};
  let current = null;
  for (const line of lines.slice(at + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) { current = header[1]; out[current] = []; continue; }
    if (current) out[current].push(line);
  }
  return Object.fromEntries(Object.entries(out).map(([name, body]) => [name, body.join("\n")]));
}

test("release workflows hold no ambient permissions and pin every action by commit SHA", () => {
  for (const [name, text] of [["release.yml", release], ["release-finalize.yml", finalize]]) {
    assert.match(text, /^permissions: \{\}$/m, `${name} must start from zero permissions`);
    assert.match(text, /^concurrency:\n {2}group: release\n {2}cancel-in-progress: false$/m, `${name} must serialize releases`);
    assert.doesNotMatch(text, /continue-on-error/, `${name} cannot mask a failing step`);
    for (const use of text.matchAll(/^\s+- uses: (.+)$/gm)) {
      assert.match(use[1], /@[0-9a-f]{40} # v\d/, `${name} action ${use[1]} must be pinned to a full SHA with its version comment`);
    }
    assert.doesNotMatch(text, /\bnpm dist-tag\b|\bnpx\b[^\n]*\bnpm\b/, `${name} must never move a dist-tag directly`);
  }
  assert.doesNotMatch(finalize, /\bnpm (publish|stage)\b/, "the finalizer performs no npm write");
});

// Any job on main can write the Actions cache, so a release that restores one would trust bytes
// no reviewed commit produced. Releases are rare enough to pay for a cold install.
test("no release workflow restores a dependency cache", () => {
  const names = readdirSync(path.join(root, ".github", "workflows")).filter((name) => /^release.*\.ya?ml$/.test(name));
  assert.equal(names.length, 2, `expected release.yml and release-finalize.yml, found ${names.join(", ")}`);
  for (const name of names) {
    const text = read(name);
    assert.doesNotMatch(text, /actions\/cache(\/restore)?@/, `${name} must not restore an Actions cache`);
    // setup-node also caches on its own when package.json declares an npm packageManager.
    const setups = text.match(/- uses: actions\/setup-node@[^\n]*\n {8}with:\n(?: {10}[^\n]*\n)*/g) ?? [];
    assert.equal(setups.length, (text.match(/actions\/setup-node@/g) ?? []).length, `${name} must write every setup-node step in the checked shape`);
    for (const setup of setups) {
      assert.doesNotMatch(setup, /^\s+cache(-dependency-path)?:/m, `${name} setup-node must not restore a package-manager cache`);
      assert.match(setup, /^ {10}package-manager-cache: false$/m, `${name} setup-node must disable automatic package-manager caching`);
    }
  }
});

const workflowOrder = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);
const stepBody = (text, name) => {
  const start = text.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `step ${name} exists`);
  const body = [];
  for (const line of text.slice(text.indexOf("\n", text.indexOf("run: |", start)) + 1).split("\n")) {
    if (line !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
};

test("one tag releases every package in dependency order, the same list everywhere", () => {
  const names = releasePackages.map(([, name]) => name);
  assert.deepEqual(names, ["@superbee/core", "@superbee/server", "@superbee/operations", "@superbee/view-host", "@superbee/markdown-renderer", "@superbee/browser-local", "@superbee/cli", "superbee"]);
  assert.match(release, /^on:\n {2}push:\n {4}tags: \["v\*"\]$/m, "only a v<version> tag starts a release");
  const published = workflowOrder(stepBody(release, "Publish every package in dependency order"), /(?:^|\s)[a-z-]+:((?:@superbee\/)?[a-z-]+)(?=\s|;)/g);
  assert.deepEqual(published, names, "publish order is the policy's release order");
  const packed = stepBody(release, "Pack every library once and prove the packed bytes").match(/for DIR in ([^;]+);/)[1].split(" ");
  assert.deepEqual(packed.map((dir) => `@superbee/${dir}`), names.slice(0, -1), "build packs every library");
  const proved = stepBody(finalize, "Prove every library on npm, attested by release.yml at this tag").match(/for PKG in ([^;]+);/)[1].split(" ");
  assert.deepEqual(proved, names.slice(0, -1), "finalize proves every library; the executable has its own steps");
  const workflows = readdirSync(path.join(root, ".github", "workflows")).filter((name) => /^release.*\.ya?ml$/.test(name)).sort();
  assert.deepEqual(workflows, ["release-finalize.yml", "release.yml"], "one release workflow and its finalizer");
});

test("payload code runs only in the credential-free build job; only the release environment can mint OIDC", () => {
  const all = jobs(release);
  const { build, publish: stage, finalize: dispatch } = all;
  assert.deepEqual(Object.keys(all), ["build", "publish", "finalize"]);
  assert.match(build, /^ {4}permissions:\n {6}contents: read\n {6}checks: read$/m, "build holds only contents: read plus checks: read for the CI verdict");
  assert.doesNotMatch(build, /id-token|environment:|secrets\./, "build must not mint OIDC tokens or see environment secrets");
  assert.match(build, /npm ci --ignore-scripts/, "dependency lifecycle scripts stay off in the release build");
  assert.match(build, /persist-credentials: false/, "the checkout keeps no push credential");
  assert.match(build, /run: npm run build\n/, "every package is built once");
  assert.match(build, /npm pack -w "@superbee\/\$DIR" --ignore-scripts --json --pack-destination out/);
  for (const proof of ["npm run verify:runtime-libraries", "npm run verify:cli-library", "npm exec -- node --test scripts/package-view-host-external-proof.test.mjs", "npm run verify:npm-package:tarball -- \"out/superbee-$V.tgz\"", "npm test -w @superbee/operations", "npm test -w @superbee/view-host"])
    assert.ok(build.includes(proof), `build proves the packed bytes: ${proof}`);
  assert.match(build, /npm run build:npm-package -w superbee/, "the executable build runs through npm (npm_execpath)");
  assert.ok(build.indexOf("npm pack -w") < build.indexOf("npm run build:npm-package"), "libraries are packed before the executable build recompiles Core");
  assert.match(build, /sha256sum superbee-\*\.tgz > SHA256SUMS\n\s+test "\$\(wc -l < SHA256SUMS\)" -eq 8/, "build records one digest per package");
  for (const [name, job] of Object.entries(all)) {
    if (name === "publish") continue;
    assert.doesNotMatch(job, /id-token|attestations: write|environment:/, `${name} cannot mint an OIDC token or attest`);
  }
  assert.match(stage, /^ {4}environment: release$/m, "publish runs in the environment the npm trusted publishers are bound to");
  assert.match(stage, /^ {4}permissions:\n {6}id-token: write\n {6}attestations: write\n {6}contents: read$/m, "publish exchanges OIDC with npm and attests, nothing more");
  assert.doesNotMatch(stage, /actions\/checkout|npm ci|npm run|npm test|node --test|scripts\//, "publish must not check out or execute repository code");
  assert.match(stage, /registry-url: "https:\/\/registry.npmjs.org"/, "registry-url is load-bearing for the OIDC exchange");
  assert.match(stage, /SUMS: \$\{\{ needs\.build\.outputs\.sums \}\}[\s\S]*sha256sum --check --strict \.\.\/SHA256SUMS/, "publish re-hashes every tarball against the digests build recorded");
  assert.ok(stage.indexOf("sha256sum --check") < stage.indexOf("actions/attest-build-provenance"), "the bytes are re-hashed before they are attested");
  assert.ok(stage.indexOf("actions/attest-build-provenance") < stage.indexOf("npm publish"), "the bytes are attested before npm sees them");
  assert.match(stage, /subject-path: out\/\*\.tgz/, "one attestation covers all eight tarballs");
  assert.doesNotMatch(release, /secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN/, "no token: trusted publishing only");
  assert.doesNotMatch(release, /npm publish[^\n]*latest|--tag "\$DIST_TAG"/, "nothing is ever published directly to latest");
  assert.match(stage, /npm publish "\.\/out\/\$TGZ" --tag next --access public --provenance --ignore-scripts --loglevel verbose/, "prereleases publish on next with provenance");
  assert.match(stage, /npm stage publish "\.\/out\/\$TGZ" --tag latest --access public --provenance --ignore-scripts --json/, "stable versions are staged with provenance");
  assert.doesNotMatch(release, /TRANSITIONAL|falling back/, "there is no fallback path");
  assert.match(stage, /- name: Tell the approver a failed stable run must not be approved\n {8}if: failure\(\) && needs\.build\.outputs\.dist_tag == 'latest'\n[\s\S]*approve nothing[\s\S]*npm stage reject/, "a failed stable run says to approve nothing and reject its stages");
  assert.match(finalize, /\[\[ "\$V" =~ \^\(0\|\[1-9\]\[0-9\]\*\)/, "the dispatched version is checked strictly before any npm call");
  assert.match(dispatch, /^ {4}needs: \[build, publish\]\n {4}if: needs\.build\.outputs\.dist_tag == 'next'$/m, "only a prerelease dispatches the finalizer");
  assert.match(dispatch, /^ {4}permissions:\n {6}actions: write$/m, "dispatch holds only actions: write");
  assert.doesNotMatch(dispatch, /uses:|npm /, "dispatch runs no action and no npm");
  assert.match(dispatch, /gh workflow run release-finalize\.yml -R "\$GITHUB_REPOSITORY" --ref main -f version="\$V"/);
  assert.match(finalize, /^on:\n {2}workflow_dispatch:/m, "the finalizer stays manually dispatchable");
});

// Execute the committed version step against stubbed gh and npm from the repository root.
test("the committed version step requires main's tip, the one version and a forward move on every channel", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-meta-"));
  writeFileSync(path.join(dir, "step.sh"), stepBody(release, "Resolve the one version and refuse any channel that would not move forward"));
  const version = JSON.parse(readFileSync(path.join(root, "packages", "superbee", "package.json"), "utf8")).version;
  const below = (version.includes("-") ? "0.0.1-pre.1" : "0.0.1");
  const run = ({ main = "a".repeat(40), tag = `v${version}`, tags = {}, unreadable = "", policy = 0 } = {}) => {
    const output = path.join(dir, `output-${Math.random()}`);
    writeFileSync(output, "");
    const stub = [
      'gh() { printf "%s" "$MAIN"; }',
      'npm() { case "$1" in',
      '  run) return "$POLICY" ;;',
      '  view) [ "$2" = "$UNREADABLE" ] && return 1; node -e "const t=JSON.parse(process.env.FIXTURE_TAGS); process.stdout.write(JSON.stringify(t[process.argv[1]] ?? { next: process.argv[2], latest: process.argv[2] }))" "$2" "$BELOW" ;;',
      'esac; }',
      `source ${JSON.stringify(path.join(dir, "step.sh"))}`,
    ].join("\n");
    const result = spawnSync("bash", ["-c", stub], { cwd: root, encoding: "utf8", env: { ...process.env, MAIN: main, GITHUB_SHA: "a".repeat(40), GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: "example/repo", GITHUB_OUTPUT: output, FIXTURE_TAGS: JSON.stringify(tags), UNREADABLE: unreadable, POLICY: String(policy), BELOW: below } });
    return { status: result.status, output: readFileSync(output, "utf8"), stderr: result.stderr };
  };
  const channel = version.includes("-") ? "next" : "latest";
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.output, `version=${version}\ndist_tag=${channel}\n`);
  assert.notEqual(run({ main: "b".repeat(40) }).status, 0, "a tag that is not main's tip refuses");
  assert.notEqual(run({ tag: "v9.9.9" }).status, 0, "a tag that is not the one version refuses");
  assert.notEqual(run({ policy: 1 }).status, 0, "a package that disagrees with the one version refuses");
  assert.notEqual(run({ unreadable: "@superbee/view-host" }).status, 0, "an unreadable registry refuses");
  assert.notEqual(run({ tags: { "@superbee/markdown-renderer": { [channel]: version } } }).status, 0, "a channel already at the version refuses");
  assert.notEqual(run({ tags: { "@superbee/cli": { [channel]: "99.0.0" } } }).status, 0, "a channel above the version refuses");
  assert.equal(run({ tags: { "@superbee/browser-local": {} } }).status, 0, "a channel that does not exist yet is allowed");
});

// Execute the committed publish step against a stubbed npm: ordered publish, idempotent re-run,
// mismatched bytes, replaced tarballs, and stable staging.
test("the committed publish step publishes in order, skips identical re-runs, refuses other bytes and stages stable versions", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-publish-"));
  writeFileSync(path.join(dir, "step.sh"), stepBody(release, "Publish every package in dependency order"));
  const files = (version) => releasePackages.map(([folder]) => folder === "superbee" ? `superbee-${version}.tgz` : `superbee-${folder}.tgz`);
  const sha512 = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const run = ({ version = "1.0.0-pre.1", served = {}, tamper = null, failStage = 0 } = {}) => {
    const cwd = mkdtempSync(path.join(dir, "case-"));
    mkdirSync(path.join(cwd, "out"));
    for (const file of files(version)) writeFileSync(path.join(cwd, "out", file), `bytes of ${file}`);
    writeFileSync(path.join(cwd, "SHA256SUMS"), spawnSync("sha256sum", files(version), { cwd: path.join(cwd, "out"), encoding: "utf8" }).stdout);
    if (tamper) writeFileSync(path.join(cwd, "out", tamper), "replaced");
    const summary = path.join(cwd, "summary");
    const calls = path.join(cwd, "calls");
    writeFileSync(summary, "");
    writeFileSync(calls, "");
    const stub = [
      'npm() { echo "$*" >> "$CALLS"; case "$1" in',
      '  view) node -e "process.stdout.write(JSON.parse(process.env.FIXTURE_SERVED)[process.argv[1]] ?? \'\')" "${2%@*}" ;;',
      '  publish) ;;',
      '  stage) [ "$(grep -c "^stage" "$CALLS")" = "$FAIL_STAGE" ] && return 1; printf \'{"stageId":"stage-%s"}\\n\' "$(grep -c "^stage" "$CALLS")" ;;',
      'esac; }',
      "source ./step.sh",
    ].join("\n");
    writeFileSync(path.join(cwd, "step.sh"), readFileSync(path.join(dir, "step.sh")));
    const result = spawnSync("bash", ["-c", stub], { cwd, encoding: "utf8", env: { ...process.env, V: version, DIST_TAG: version.includes("-") ? "next" : "latest", FIXTURE_SERVED: JSON.stringify(served), FAIL_STAGE: String(failStage), CALLS: calls, GITHUB_STEP_SUMMARY: summary } });
    return { status: result.status, calls: readFileSync(calls, "utf8"), summary: readFileSync(summary, "utf8"), stderr: result.stderr, integrity: (file) => sha512(`bytes of ${file}`) };
  };
  const hasSha256sum = spawnSync("sha256sum", ["--version"]).status === 0;
  if (!hasSha256sum && !process.env.CI) return;
  const pre = run();
  assert.equal(pre.status, 0, pre.stderr);
  const publishes = pre.calls.split("\n").filter((line) => line.startsWith("publish "));
  assert.deepEqual(publishes, files("1.0.0-pre.1").map((file) => `publish ./out/${file} --tag next --access public --provenance --ignore-scripts --loglevel verbose`), "every package publishes on next, in order");
  assert.doesNotMatch(pre.calls, /^stage/m);
  const first = run();
  const partial = run({ served: { "@superbee/core": first.integrity("superbee-core.tgz"), "@superbee/server": first.integrity("superbee-server.tgz") } });
  assert.equal(partial.status, 0, partial.stderr);
  assert.doesNotMatch(partial.calls, /^publish \.\/out\/superbee-(core|server)\.tgz/m, "a re-run skips what npm already serves with identical bytes");
  assert.match(partial.calls, /^publish \.\/out\/superbee-operations\.tgz/m, "a re-run publishes what npm does not serve yet");
  assert.match(partial.summary, /@superbee\/core@1\.0\.0-pre\.1` is already on npm with these exact bytes; skipped/);
  const other = run({ served: { "@superbee/operations": "sha512-other" } });
  assert.notEqual(other.status, 0, "served bytes that differ from the retained tarball must refuse");
  assert.deepEqual(other.calls.split("\n").filter((line) => line.startsWith("publish ")).map((line) => line.split(" ")[1]), ["./out/superbee-core.tgz", "./out/superbee-server.tgz"], "nothing after the refusal is published");
  const replaced = run({ tamper: "superbee-view-host.tgz" });
  assert.notEqual(replaced.status, 0, "a tarball that is not the recorded one refuses before npm sees it");
  assert.doesNotMatch(replaced.calls, /superbee-view-host/);
  const stable = run({ version: "1.0.0" });
  assert.equal(stable.status, 0, stable.stderr);
  assert.doesNotMatch(stable.calls, /^publish/m, "a stable version is never published directly");
  const stages = stable.calls.split("\n").filter((line) => line.startsWith("stage "));
  assert.deepEqual(stages, files("1.0.0").map((file) => `stage publish ./out/${file} --tag latest --access public --provenance --ignore-scripts --json --loglevel verbose`), "every stable package is staged with provenance, in order");
  const approvals = [...stable.summary.matchAll(/npm stage approve (stage-\d+)` for `([^`]+)`/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(approvals, releasePackages.map(([, name], index) => [`stage-${index + 1}`, `${name}@1.0.0`]), "the summary lists every stage in approval order");
  assert.match(stable.summary, /gh workflow run release-finalize\.yml -f version=1\.0\.0/);
  assert.ok(stable.summary.lastIndexOf("- staged `") < stable.summary.indexOf("then approve in this order".replace("then", "Then")), "the approval list follows the last stage");
  assert.match(stable.summary, /npm stage list <pkg>/, "the approver checks for stages from other runs first");
  const failed = run({ version: "1.0.0", failStage: 3 });
  assert.notEqual(failed.status, 0);
  assert.equal([...failed.summary.matchAll(/- staged `stage-\d+`/g)].length, 2, "stages made before the failure are listed for rejection");
  assert.doesNotMatch(failed.summary, /npm stage approve|approve in this order/i, "a failed stable run lists nothing to approve");
});

test("the build consumes the exact-source CI verdict and refuses to build without it", () => {
  // The newest recorded 'CI required lanes' verdict on the exact tagged commit is the
  // release-source validation. The gate consumes it instead of rerunning CI, so the release path
  // never pays for a duplicate full run and can never stage bytes whose source CI failed. These
  // assertions pin the decision mechanics, not just the step's spelling; the fixture test below
  // executes the committed step verbatim.
  const { build } = jobs(release);
  assert.match(
    build,
    /commits\/\$GITHUB_SHA\/check-runs\?check_name=CI%20required%20lanes&filter=latest&per_page=100/,
    "the gate must ask for the canonical required context on the exact tagged commit, unpaginated",
  );
  assert.match(build, /select\(\.app\.slug == "github-actions"\)/, "only repository-workflow check runs may vouch for the source");
  assert.match(build, /sort_by\(\.started_at\) \| last/, "the newest run decides; an older success must never outvote a newer failure");
  assert.match(build, /\$r\.conclusion == "success" then "success"/, "only a success conclusion may allow; cancelled/skipped/neutral are refusals");
  assert.match(build, /refusing to build without the CI verdict"; exit 1; \}/, "an unqueryable verdict must refuse with exit 1, not warn");
  assert.match(build, /fix CI on \$SOURCE_REF before tagging"; exit 1 ;;/, "a non-success conclusion must refuse with exit 1 immediately");
  assert.match(
    build,
    /test "\$VERDICT" = "success" \|\| \{ [^\n]*exit 1; \}/,
    "the post-loop backstop must require success with exit 1 — without it a poll exhaustion falls through to the build",
  );
  assert.match(build, /wait for or dispatch CI on \$SOURCE_REF, then re-push the tag/, "the missing-verdict recovery must name the selected source ref");
  const gate = build.indexOf("check-runs?check_name");
  assert.ok(gate !== -1 && gate < build.indexOf("npm run build\n"), "the verdict gate must precede the package build");
  assert.ok(build.indexOf("git/ref/heads/main") < gate, "tag source is established before its verdict is consulted");
  assert.doesNotMatch(release, /workflow_dispatch|ci-tests\.yml/, "release.yml must consume the recorded verdict, never trigger CI itself");
  assert.deepEqual([...new Set([...release.matchAll(/gh workflow run (\S+)/g)].map((m) => m[1]))], ["release-finalize.yml"], "release.yml dispatches only its finalizer");
});

// Execute the committed gate step verbatim against synthetic check-run fixtures: `gh` is stubbed
// to apply the step's OWN embedded --jq program to the fixture and `sleep` is neutered, so the
// decision under test is the exact shell+jq the workflow will run, not a re-implementation.
const hasJq = spawnSync("jq", ["--version"]).status === 0;
// Under CI a missing jq must fail loudly (the string assertions alone are provably evadable);
// locally it degrades to a visible skip.
test("the committed verdict gate allows only a newest genuine success", { skip: hasJq || process.env.CI ? false : "jq unavailable on this host" }, () => {
  const start = release.indexOf("- name: Require the CI verdict already recorded on this exact commit");
  assert.notEqual(start, -1, "release.yml declares the verdict gate step");
  const runAt = release.indexOf("run: |", start);
  assert.notEqual(runAt, -1, "the verdict gate step has a run block");
  const body = [];
  for (const line of release.slice(release.indexOf("\n", runAt) + 1).split("\n")) {
    if (line !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-gate-"));
  const stepPath = path.join(dir, "gate-step.sh");
  writeFileSync(stepPath, body.join("\n"));
  const run = (slug, status, conclusion, started_at) => ({ app: { slug }, status, conclusion, started_at });
  const ga = (status, conclusion, started_at) => run("github-actions", status, conclusion, started_at);
  const fixtures = {
    "success": { allow: true, body: { check_runs: [ga("completed", "success", "2026-08-29T10:00:00Z")] } },
    "old-failure-new-success": { allow: true, body: { check_runs: [ga("completed", "failure", "2026-08-29T09:00:00Z"), ga("completed", "success", "2026-08-29T10:00:00Z")] } },
    "old-success-new-failure": { allow: false, body: { check_runs: [ga("completed", "success", "2026-08-29T09:00:00Z"), ga("completed", "failure", "2026-08-29T10:00:00Z")] } },
    "empty": { allow: false, body: { check_runs: [] } },
    "pending-exhausts-poll": { allow: false, body: { check_runs: [ga("in_progress", null, "2026-08-29T10:00:00Z")] } },
    "failure": { allow: false, body: { check_runs: [ga("completed", "failure", "2026-08-29T10:00:00Z")] } },
    "cancelled": { allow: false, body: { check_runs: [ga("completed", "cancelled", "2026-08-29T10:00:00Z")] } },
    "third-party-success-only": { allow: false, body: { check_runs: [run("name-squatting-app", "completed", "success", "2026-08-29T10:00:00Z")] } },
    "api-unqueryable": { allow: false, body: null },
  };
  const wrapper = [
    "gh() { if [ -z \"${GATE_FIXTURE:-}\" ]; then return 1; fi; jq -r \"${@: -1}\" \"$GATE_FIXTURE\"; }",
    "sleep() { :; }",
    "source \"$GATE_STEP\"",
  ].join("\n");
  for (const [name, { allow, body: fixtureBody }] of Object.entries(fixtures)) {
    const env = { ...process.env, GITHUB_REPOSITORY: "example/repo", GITHUB_SHA: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", GATE_STEP: stepPath };
    if (fixtureBody !== null) {
      const fixturePath = path.join(dir, `${name}.json`);
      writeFileSync(fixturePath, JSON.stringify(fixtureBody));
      env.GATE_FIXTURE = fixturePath;
    }
    const result = spawnSync("bash", ["-c", wrapper], { env, encoding: "utf8" });
    const decision = result.status === 0 ? "allow" : "refuse";
    assert.equal(decision, allow ? "allow" : "refuse", `${name}: gate decided ${decision} (output: ${(result.stderr + result.stdout).trim().split("\n").at(-1)})`);
  }
});

test("finalizer waits for the exact package, channel and tarball to converge", () => {
  const start = finalize.indexOf("T=\"$T\" node --input-type=module <<'NODE'");
  assert.notEqual(start, -1);
  const scriptStart = finalize.indexOf("\n", start) + 1;
  const scriptEnd = finalize.indexOf("\n          NODE", scriptStart);
  const script = finalize.slice(scriptStart, scriptEnd).split("\n").map((line) => line.slice(10)).join("\n");
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-registry-"));
  const step = path.join(dir, "step.mjs");
  const mock = path.join(dir, "mock.mjs");
  writeFileSync(step, script);
  writeFileSync(mock, `
    import assert from "node:assert/strict";
    import { appendFileSync, readFileSync } from "node:fs";
    import childProcess from "node:child_process";
    import timers from "node:timers/promises";
    import { syncBuiltinESMExports } from "node:module";
    timers.setTimeout = async (ms) => { appendFileSync("waits", String(ms) + "\\n"); };
    syncBuiltinESMExports();
    const rows = JSON.parse(readFileSync(process.env.ROWS, "utf8"));
    let attempt = 0;
    childProcess.execFileSync = (command, args) => {
      assert.equal(command, "npm");
      assert.deepEqual(args, ["pack", "superbee@" + process.env.V, "--ignore-scripts", "--pack-destination", "out"]);
      if (rows[Math.min(attempt - 1, rows.length - 1)].archiveUnavailable) throw new Error("fixture archive 404");
    };
    syncBuiltinESMExports();
    const urls = new Set();
    globalThis.fetch = async (url, options) => {
      assert.equal(url.origin, "https://registry.npmjs.org");
      assert.equal(url.pathname, "/superbee");
      assert.ok(url.searchParams.get("observation"));
      assert.ok(!urls.has(url.href)); urls.add(url.href);
      assert.equal(options.headers["cache-control"], "no-cache");
      assert.equal(options.headers.accept, "application/json");
      assert.equal(options.cache, "no-store");
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.headers.authorization, undefined);
      appendFileSync("calls", "fetch\\n");
      const row = rows[Math.min(attempt++, rows.length - 1)];
      if (row.networkError) throw new Error(row.error ?? "fixture network failure");
      if (row.oversized) {
        let chunks = 0;
        const stream = new ReadableStream({
          pull(controller) { if (chunks++ < 10) controller.enqueue(new Uint8Array(1024 * 1024)); else controller.close(); },
          cancel() { appendFileSync("cancelled", "cancelled\\n"); },
        });
        return new Response(stream);
      }
      const response = new Response(row.invalidJson ? "{" : JSON.stringify(row.body), {
        status: row.status ?? 200, headers: { "cf-cache-status": "REVALIDATED", "set-cookie": "do-not-log" },
      });
      return { ok: response.ok, status: response.status, body: response.body,
        headers: { get: (key) => row.header ?? response.headers.get(key) } };
    };
  `);
  const version = "1.0.0-pre.1";
  const good = { versions: { [version]: { name: "superbee", version, engines: { node: ">=20" } } }, "dist-tags": { next: version } };
  const hostile = "provider\r\nfixture-command\u001b[31m" + "x".repeat(1000);
  const rows = [
    { name: "immediate", observations: [{ body: good }], allow: true, calls: 1 },
    { name: "delayed", observations: [{ body: { versions: {}, "dist-tags": { next: "old" } } }, { body: good }], allow: true, calls: 2 },
    { name: "archive-after-metadata", observations: [...Array(13).fill({ body: good, archiveUnavailable: true }), { body: good }], allow: true, calls: 14 },
    { name: "missing-archive", observations: [{ body: good, archiveUnavailable: true }], allow: false },
    { name: "stable", version: "1.0.0", tag: "latest", observations: [{ body: { versions: { "1.0.0": { name: "superbee", version: "1.0.0" } }, "dist-tags": { latest: "1.0.0" } } }], allow: true, calls: 1 },
    { name: "missing", observations: [{ body: { versions: {}, "dist-tags": { next: version } } }], allow: false },
    { name: "split-observations", observations: [{ body: { ...good, "dist-tags": { next: "old" } } }, { body: { versions: {}, "dist-tags": { next: version } } }], allow: false },
    { name: "wrong-channel", observations: [{ body: { ...good, "dist-tags": { next: "1.0.0-pre.2" } } }], allow: false },
    { name: "wrong-version", observations: [{ body: { ...good, versions: { [version]: { name: "superbee", version: "other" } } } }], allow: false },
    { name: "wrong-package", observations: [{ body: { ...good, versions: { [version]: { name: "other", version } } } }], allow: false },
    { name: "http-unavailable", observations: [{ status: 503 }], allow: false },
    { name: "network-unavailable", observations: [{ networkError: true }], allow: false },
    { name: "hostile-version", observations: [{ body: { ...good, versions: { [version]: { name: "superbee", version: hostile } } } }], allow: false },
    { name: "hostile-channel", observations: [{ body: { ...good, "dist-tags": { next: hostile } } }], allow: false },
    { name: "hostile-input", version: hostile, observations: [{ body: good }], allow: false },
    { name: "hostile-header", observations: [{ body: good, header: hostile }], allow: true, calls: 1 },
    { name: "hostile-error", observations: [{ networkError: true, error: hostile }], allow: false },
    { name: "oversized-stream", observations: [{ oversized: true }], allow: false, cancelled: true },
    { name: "malformed", observations: [{ invalidJson: true }], allow: false },
  ];
  for (const row of rows) {
    const cwd = path.join(dir, row.name);
    mkdirSync(path.join(cwd, "out"), { recursive: true });
    const fixture = path.join(cwd, "rows.json");
    writeFileSync(fixture, JSON.stringify(row.observations));
    const result = spawnSync(process.execPath, ["--import", mock, step], {
      cwd, env: { ...process.env, V: row.version ?? version, T: row.tag ?? "next", ROWS: fixture }, encoding: "utf8",
    });
    assert.equal(result.status, row.allow ? 0 : 1, `${row.name}: ${result.stderr}`);
    const observations = row.calls ?? 14;
    assert.equal(readFileSync(path.join(cwd, "calls"), "utf8").trim().split("\n").length, observations, row.name);
    if (observations > 1) {
      const delays = readFileSync(path.join(cwd, "waits"), "utf8").trim().split("\n").map(Number);
      assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000, ...Array(9).fill(60_000)].slice(0, observations - 1), row.name);
    }
    assert.doesNotMatch(result.stdout + result.stderr, /do-not-log|[\r\u001b]/);
    for (const line of result.stdout.trim().split("\n")) {
      assert.match(line, /^registry observation \d+(?::| unavailable:)/, `${row.name}: standalone provider line`);
      assert.ok(line.length < 4200, `${row.name}: bounded diagnostic line`);
    }
    assert.ok(result.stderr.length < 1200, `${row.name}: bounded refusal diagnostic`);
    if (row.cancelled) {
      assert.equal(readFileSync(path.join(cwd, "cancelled"), "utf8").trim().split("\n").length, 14);
      assert.match(result.stdout, /8 MiB decoded-byte limit/);
    }
    if (row.allow) {
      assert.deepEqual(JSON.parse(readFileSync(path.join(cwd, "out/registry-package.json"))), row.observations.at(-1).body.versions[row.version ?? version]);
      assert.deepEqual(JSON.parse(readFileSync(path.join(cwd, "out/registry-tags.json"))), row.observations.at(-1).body["dist-tags"]);
    } else {
      assert.match(result.stderr, /No release was created/);
      assert.throws(() => readFileSync(path.join(cwd, "out/registry-package.json")), { code: "ENOENT" });
    }
  }
});

test("finalize holds no npm credential, verifies provider state, and creates the release once", () => {
  const { finalize: job } = jobs(finalize);
  assert.ok(job, "release-finalize.yml declares the finalize job");
  assert.match(job, /^ {4}permissions:\n {6}contents: write$/m, "finalize needs only contents: write");
  assert.doesNotMatch(job, /id-token|registry-url|NODE_AUTH_TOKEN/, "finalize must not be able to authenticate to npm");
  assert.match(job, /registry\?\.version === version && tags\?\.\[tag\] === version/, "one registry observation must prove exact version and channel");
  assert.doesNotMatch(stepBody(finalize, "Prove the installed README and npm platform metadata"), /npm view/, "later metadata proof reuses the accepted observation");
  assert.match(job, /gh attestation verify "\$TGZ"[\s\S]*--signer-workflow "\$GITHUB_REPOSITORY\/\.github\/workflows\/release\.yml" --source-ref "refs\/tags\/v\$V"/, "every library on npm is bound to the release.yml attestation at the tag");
  assert.match(job, /must pin \$\{version\} exactly/, "finalize checks every published internal pin is exact");
  assert.ok(job.indexOf("Prove every library on npm") < job.indexOf("gh release create"), "every package is proved before the GitHub release exists");
  assert.doesNotMatch(job, /assert\.(?:equal|deepEqual)\(registry\.readme\s*,/, "staged publishing does not populate registry readme bytes");
  assert.match(job, /manifest\.readme, readme/, "finalize proves the attested tarball carries the installed README bytes");
  assert.match(job, /registry\.engines, manifest\.engines/, "finalize proves npm exposes the installed Node requirement");
  assert.match(job, /registry\.os, manifest\.os/, "finalize proves npm exposes the installed platform metadata");
  assert.match(job, /your agent can install the Agent Skill/, "finalize proves setup is routed through the agent");
  assert.match(job, /Run `superbee setup` and follow its instructions/, "finalize dogfoods the agent-run setup instruction");
  assert.doesNotMatch(job, /Windows\[\\s\\S\]\{0,240\}/, "stable documentation cannot use a bounded proximity guard");
  const relocatedStaleCommand = `Windows\n${"x".repeat(321)}\nnpm install -g superbee@next\n`;
  const stableNextGuard = /npm install -g superbee@next/;
  assert.match(relocatedStaleCommand, stableNextGuard, "the finalizer's whole-document guard catches the QA relocation mutant");
  assert.match(job, /assert\.doesNotMatch\(readme, \/npm install -g superbee@next\/\)/, "finalizer must apply the whole-document stale-next guard");
  assert.match(job, /gh attestation verify "out\/superbee-\$V\.tgz"[\s\S]*--source-ref "refs\/tags\/v\$V"/, "published bytes are bound to the build attestation and the tag ref");
  assert.match(job, /gh release view "\$TAG"[\s\S]*gh release create "\$TAG"/, "look before create so re-runs are idempotent");
  assert.match(job, /--verify-tag/, "the release must be created against the existing tag");
  assert.match(job, /--generate-notes \$\{START:\+--notes-start-tag "\$START"\}/, "generated notes start at the tag the script chose, never GitHub's guess");
  assert.match(job, /node source\/scripts\/release-notes-start-tag\.mjs "\$V"/, "the start tag comes from the shared semver selection");
  assert.match(job, /persist-credentials: false\n {10}sparse-checkout: scripts\n {10}path: source\n/, "the scripts-only checkout carries no push credential");
  const notesStep = [
    "      - name: Choose where the generated release notes start",
    "        id: notes",
    "        env:",
    "          V: ${{ inputs.version }}",
    "          GH_TOKEN: ${{ github.token }}",
    "        run: |",
    "          set -euo pipefail",
    "          START=\"$(gh api --paginate \"repos/$GITHUB_REPOSITORY/git/matching-refs/tags/v\" --jq '.[].ref | ltrimstr(\"refs/tags/\")' \\",
    "            | node source/scripts/release-notes-start-tag.mjs \"$V\")\"",
    "          [ -n \"$START\" ] || echo \"::warning::no earlier release tag below v$V; GitHub chooses the notes start\"",
    "          echo \"start=$START\" >> \"$GITHUB_OUTPUT\"",
    "      - name: Create the GitHub release",
  ].join("\n");
  assert.ok(job.includes(notesStep), "the start tag is exactly the selection script's output, with no fallback or override");
  assert.match(job, /START: \$\{\{ steps\.notes\.outputs\.start \}\}\n/, "the create step uses the selection step's output");
  // The checkout is used twice: its path, and the one selection script. Any other use runs checkout code.
  const uses = [...job.matchAll(/(?<![-\w])source(?![-\w])/g)].map((m) => job.slice(m.index - 6, m.index + 40));
  assert.equal(uses.length, 2, `the checkout is used only by the selection script: ${JSON.stringify(uses)}`);
  assert.match(job, /gh release download "\$TAG"[\s\S]*differs from the bytes npm serves/, "every finalize path verifies the release asset against the npm bytes");
});

test("finalize accepts staged and direct-publish README metadata while retaining packed identity checks", () => {
  const start = finalize.indexOf("- name: Prove the installed README and npm platform metadata");
  assert.notEqual(start, -1, "release-finalize.yml declares the installed metadata proof");
  const heredoc = finalize.indexOf("node --input-type=module <<'NODE'", start);
  assert.notEqual(heredoc, -1, "the metadata proof executes a Node assertion block");
  const scriptStart = finalize.indexOf("\n", heredoc) + 1;
  const scriptEnd = finalize.indexOf("\n          NODE", scriptStart);
  assert.notEqual(scriptEnd, -1, "the metadata proof closes its Node assertion block");
  const script = finalize.slice(scriptStart, scriptEnd).split("\n").map((line) => line.slice(10)).join("\n");

  const dir = mkdtempSync(path.join(os.tmpdir(), "release-finalize-metadata-"));
  const out = path.join(dir, "out");
  mkdirSync(out);
  const packageRoot = path.join(root, "packages/superbee");
  const readme = readFileSync(path.join(packageRoot, "README.md"), "utf8");
  const { version } = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const tag = version.includes("-") ? "next" : "latest";
  const platform = { engines: { node: "^22.14.0 || ^24.0.0 || ^26.0.0" }, os: ["darwin", "linux", "win32"] };
  writeFileSync(path.join(out, "registry-package.json"), JSON.stringify({ version, readmeFilename: "README.md", readme: "", ...platform }));
  writeFileSync(path.join(out, "registry-tags.json"), JSON.stringify({ [tag]: version }));
  writeFileSync(path.join(out, "tarball-package.json"), JSON.stringify({ version, readmeFilename: "README.md", readme, ...platform }));
  writeFileSync(path.join(out, "tarball-readme.md"), readme);

  const result = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: dir,
    env: { ...process.env, V: version, T: tag },
    input: script,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `metadata proof rejected supported staged-publish state: ${result.stderr}`);
  const prove = (registryPatch = {}, manifestPatch = {}, publishedReadme = readme) => {
    writeFileSync(path.join(out, "tarball-readme.md"), publishedReadme);
    writeFileSync(path.join(out, "registry-package.json"), JSON.stringify({ version, readmeFilename: "", readme: "", ...platform, ...registryPatch }));
    writeFileSync(path.join(out, "tarball-package.json"), JSON.stringify({ version, readmeFilename: "README.md", readme: publishedReadme, ...platform, ...manifestPatch }));
    return spawnSync(process.execPath, ["--input-type=module"], {
      cwd: dir, env: { ...process.env, V: version, T: tag }, input: script, encoding: "utf8",
    });
  };
  assert.equal(prove().status, 0, "empty registry README filename must defer to the attested tarball");
  assert.notEqual(prove({}, {}, readme.replace("### Native Windows Git boards", "### Missing platform guidance")).status, 0);
  assert.equal(prove({ readmeFilename: undefined }).status, 0, "the registry moves README metadata to the document level for the latest version");
  assert.equal(prove({ readmeFilename: "README.md", readme: "document-level README of another version" }).status, 0, "direct-publish README metadata is accepted without comparing the document-level readme");
  for (const [registryPatch, manifestPatch] of [
    [{ readmeFilename: "OTHER.md" }, {}],
    [{ readmeFilename: null }, {}],
    [{}, { readmeFilename: "OTHER.md" }],
    [{}, { readme: "different bytes" }],
    [{ engines: { node: ">=20" } }, {}],
    [{ os: ["win32"] }, {}],
  ]) {
    assert.notEqual(prove(registryPatch, manifestPatch).status, 0, "contradictory metadata or packed README must still fail");
  }

});

test("an ordinary npm publish from the package directory trips before it can publish", () => {
  // Ergonomics only: npm's "require 2FA and disallow tokens" setting is the real boundary, and
  // --ignore-scripts bypasses this hook. It exists so a maintainer cannot publish by reflex.
  const pkg = JSON.parse(readFileSync(path.join(root, "packages", "superbee", "package.json"), "utf8"));
  assert.match(pkg.scripts.prepublishOnly ?? "", /process\.exit\(1\)/, "prepublishOnly must refuse");
  assert.doesNotMatch(pkg.scripts.prepublishOnly, /\.\.\/|scripts\//, "the tripwire must not depend on files outside the package");
});
