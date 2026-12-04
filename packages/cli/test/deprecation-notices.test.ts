import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RETIRED_PROJECT_BINDING_FILE_NAME, SUPERBEE_PROJECT_BINDING_FILE_NAME } from "../src/bundle.js";
import { RETIRED_ENV, RETIRED_REMOTE_ENV } from "../src/deprecation-notices.js";
import { canonicalUserStateDir, legacyUserStateDir } from "../src/user-state.js";
import { isolatedUserEnv } from "./support/user-env.js";

const CLI = fileURLToPath(new URL("../../superbee/dist/superbee.mjs", import.meta.url));

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Without a retired name in the inherited environment, so each case controls its own trigger. */
function cleanEnv(home: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = isolatedUserEnv(home, { SUPERBEE_NO_UPDATE_CHECK: "1", SUPERBEE_NO_AUTOPULL: "1" });
  for (const [retired] of RETIRED_ENV) delete env[retired];
  delete env[RETIRED_REMOTE_ENV];
  // Fixes below really install, so no inherited override may point them at a real host config.
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR"]) delete env[name];
  env.XDG_CONFIG_HOME = join(home, ".config");
  return { ...env, ...overrides };
}

/** {@link cleanEnv} with each given retired name set and its replacement absent. */
function retiredOnly(home: string, retired: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = cleanEnv(home, retired);
  for (const [name, replacement] of RETIRED_ENV) if (name in retired) delete env[replacement];
  return env;
}

/** `until` ends a foreground server once its stdout shows it is up. */
function run(args: string[], cwd: string, env: NodeJS.ProcessEnv, until?: RegExp): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (until?.test(stdout)) child.kill("SIGTERM");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

interface Fixture {
  base: string;
  home: string;
  project: string;
}

async function withFixture(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "deprecation-notices-"));
  const home = join(base, "home");
  const project = join(base, "project");
  await mkdir(home);
  await mkdir(project);
  try {
    const init = await run(["init", "--dir", "bundle"], project, cleanEnv(home));
    assert.equal(init.code, 0, init.stdout + init.stderr);
    await body({ base, home, project });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `${JSON.stringify(value)}\n`);
}

test("session-start with --remote writes nothing to stderr", () => withFixture(async ({ home, project }) => {
  const result = await run(["session-start", "--remote", "http://127.0.0.1:9"], project, cleanEnv(home));
  assert.equal(result.stderr, "");
}));

for (const [label, args] of [
  ["catalog resolve --field path", ["catalog", "resolve", "absent", "--field", "path"]],
  ["catalog resolve --field=path", ["catalog", "resolve", "absent", "--field=path"]],
  ["doc read --field", ["doc", "read", "absent/doc", "--dir", "bundle", "--field", "head_version"]],
  ["doc read --out -", ["doc", "read", "absent/doc", "--dir", "bundle", "--out", "-"]],
  ["pull --out -", ["pull", "--doc-key", "absent/doc", "--dir", "bundle", "--out", "-"]],
] as const) {
  test(`${label} refuses a retired variable on its stderr error channel, leaving stdout empty`, () => withFixture(async ({ home, project }) => {
    const clean = await run([...args], project, cleanEnv(home));
    assert.ok(clean.stderr.length > 0, "the command routes its own errors to stderr");
    const refused = await run([...args], project, cleanEnv(home, { AGENTSTATE_LITE_ACTOR: "process:tester" }));
    assert.equal(refused.code, 2);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /code: RETIRED_ENV/);
    assert.match(refused.stderr, /rename AGENTSTATE_LITE_ACTOR to SUPERBEE_ACTOR/);
  }));
}

const LOCAL = ["list", "--dir", "bundle", "--json"];

test("a clean run writes nothing to stderr", () => withFixture(async ({ home, project }) => {
  const result = await run(LOCAL, project, cleanEnv(home));
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stderr, "");
}));

test("hook commands never refuse: session-start exits 0 with an empty stderr and names each fix", () => withFixture(async ({ home, project }) => {
  await writeJson(join(project, RETIRED_PROJECT_BINDING_FILE_NAME), { bundle: "./bundle" });
  const result = await run(["session-start"], project, retiredOnly(home, { AGENTSTATE_LITE_NO_AUTOPULL: "1" }));
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /retired_env: .*AGENTSTATE_LITE_NO_AUTOPULL is no longer read.*rename AGENTSTATE_LITE_NO_AUTOPULL to SUPERBEE_NO_AUTOPULL/);
  assert.match(result.stdout, /skips the update check and automatic pull/);
  assert.match(result.stdout, /project_binding_error: .*retired name \.agentstate\.json, which is no longer read; rename it to \.superbee\.json \(same contents\)/);
}));

test("a byte channel works with a retired name beside its replacement", () => withFixture(async ({ home, project }) => {
  const env = cleanEnv(home, { AGENTSTATE_LITE_ACTOR: "process:tester", SUPERBEE_ACTOR: "process:tester" });
  const write = await run(["doc", "write", "notes/raw", "--dir", "bundle", "--type", "Note", "--body", "payload", "--actor", "process:tester"], project, cleanEnv(home));
  assert.equal(write.code, 0, write.stdout);
  const result = await run(["doc", "read", "notes/raw", "--dir", "bundle", "--out", "-", "--json"], project, env);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes("payload"));
  assert.equal(typeof JSON.parse(result.stderr), "object");
}));

test("setup stops on an older release's private state and names the last release that copies it", () => withFixture(async ({ home, project }) => {
  await rm(canonicalUserStateDir(home), { recursive: true, force: true });
  const older = legacyUserStateDir(home);
  await mkdir(older, { recursive: true, mode: 0o700 });
  await writeFile(join(older, "catalog.json"), `${JSON.stringify({ schema_version: 1, entries: [] })}\n`, { mode: 0o600 });
  const result = await run(["setup", "--host", "claude-code", "--json"], project, cleanEnv(home));
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");
  const setup = JSON.parse(result.stdout).setup;
  assert.equal(setup.status, "blocked");
  assert.deepEqual(setup.next.command, ["npx", "superbee@0.4.10", "setup", "migrate-state"]);
  assert.equal(setup.next.action, "inspect");
  assert.match(setup.next.description, /^~\/\.agentstate holds private state from an older release, which this version does not copy/);
  // Moving the old folder aside is the other way out.
  await rename(older, `${older}.old`);
  const after = JSON.parse((await run(["setup", "--host", "claude-code", "--json"], project, cleanEnv(home))).stdout).setup;
  assert.notDeepEqual(after.next?.command, ["npx", "superbee@0.4.10", "setup", "migrate-state"]);
}));

test("SUPERBEE_API_KEY is ignored silently: nothing reads it and nothing refuses it", () => withFixture(async ({ home, project }) => {
  const result = await run(LOCAL, project, cleanEnv(home, { SUPERBEE_API_KEY: "k" }));
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stderr, "");
}));

for (const [retired, replacement] of RETIRED_ENV) {
  test(`${retired} alone is refused before any work, naming the rename and never the value`, () => withFixture(async ({ home, project }) => {
    const result = await run(LOCAL, project, retiredOnly(home, { [retired]: "secret-value" }));
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, /code: USAGE/);
    assert.match(result.stdout, /code: RETIRED_ENV/);
    assert.ok(result.stdout.includes(`${retired} is no longer read; Superbee reads only ${replacement}.`), result.stdout);
    assert.ok(result.stdout.includes(`rename ${retired} to ${replacement} wherever it is set`), result.stdout);
    assert.ok(result.stdout.includes("then run the command again."), result.stdout);
    assert.ok(!(result.stdout + result.stderr).includes("secret-value"), "a refusal never prints a value");
    // An empty value is still a setting the person meant.
    assert.equal((await run(LOCAL, project, retiredOnly(home, { [retired]: "" }))).code, 2);
  }));

  test(`${retired} beside ${replacement} is ignored quietly, whatever its value`, () => withFixture(async ({ home, project }) => {
    const clean = await run(LOCAL, project, cleanEnv(home, { [replacement]: "1" }));
    for (const value of ["", "different"]) {
      const result = await run(LOCAL, project, cleanEnv(home, { [replacement]: "1", [retired]: value }));
      assert.equal(result.code, 0, result.stdout);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, clean.stdout);
    }
  }));
}

test("several retired names give one refusal listing each", () => withFixture(async ({ home, project }) => {
  const result = await run(LOCAL, project, retiredOnly(home, { AGENTSTATE_LITE_ACTOR: "a", ASLITE_NO_UPDATE_CHECK: "1" }));
  assert.equal(result.code, 2);
  assert.ok(result.stdout.includes("AGENTSTATE_LITE_ACTOR and ASLITE_NO_UPDATE_CHECK are no longer read"), result.stdout);
  assert.match(result.stdout, /retired_env\[2\]: AGENTSTATE_LITE_ACTOR,ASLITE_NO_UPDATE_CHECK/);
}));

test("help and version still answer with a retired name set", () => withFixture(async ({ home, project }) => {
  const env = cleanEnv(home, { AGENTSTATE_LITE_ACTOR: "a" });
  assert.equal((await run(["--help"], project, env)).code, 0);
  assert.equal((await run(["--version"], project, env)).code, 0);
}));

test("a .agentstate.json binding is refused with the rename, and doing the rename works", () => withFixture(async ({ home, project }) => {
  const retired = join(project, RETIRED_PROJECT_BINDING_FILE_NAME);
  await writeJson(retired, { bundle: "./bundle" });
  const refused = await run(["list", "--json"], project, cleanEnv(home));
  assert.equal(refused.code, 2, refused.stdout);
  assert.match(refused.stdout, /code: RETIRED_PROJECT_BINDING/);
  assert.match(refused.stdout, /project binding .*\/project\/\.agentstate\.json uses the retired name \.agentstate\.json, which is no longer read; rename it to \.superbee\.json/);
  assert.match(refused.stdout, /rename it to \.superbee\.json \(same contents\): mv .*\.agentstate\.json.* .*\.superbee\.json/);
  // --dir never consults a binding.
  assert.equal((await run(LOCAL, project, cleanEnv(home))).code, 0);
  await rename(retired, join(project, SUPERBEE_PROJECT_BINDING_FILE_NAME));
  const fixed = await run(["list", "--json"], project, cleanEnv(home));
  assert.equal(fixed.code, 0, fixed.stdout);
  assert.equal(fixed.stderr, "");
}));

test("both binding names at one level refuse with the delete fix", () => withFixture(async ({ home, project }) => {
  await writeJson(join(project, RETIRED_PROJECT_BINDING_FILE_NAME), { bundle: "./bundle" });
  await writeJson(join(project, SUPERBEE_PROJECT_BINDING_FILE_NAME), { bundle: "./bundle" });
  const result = await run(["list", "--json"], project, cleanEnv(home));
  assert.equal(result.code, 2, result.stdout);
  assert.match(result.stdout, /code: RETIRED_PROJECT_BINDING/);
  assert.match(result.stdout, /has both \.superbee\.json and the retired \.agentstate\.json, which is no longer read/);
  assert.match(result.stdout, /delete .*\.agentstate\.json after checking that .*\.superbee\.json points at the bundle you want/);
}));

test("a nearer .agentstate.json refuses rather than falling through to a farther .superbee.json", () => withFixture(async ({ home, project }) => {
  const nested = join(project, "nested");
  await writeJson(join(project, SUPERBEE_PROJECT_BINDING_FILE_NAME), { bundle: "./bundle" });
  await writeJson(join(nested, RETIRED_PROJECT_BINDING_FILE_NAME), { bundle: "../bundle" });
  const result = await run(["list", "--json"], nested, cleanEnv(home));
  assert.equal(result.code, 2, result.stdout);
  assert.ok(result.stdout.includes(join(nested, RETIRED_PROJECT_BINDING_FILE_NAME)), result.stdout);
}));
