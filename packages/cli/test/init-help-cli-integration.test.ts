/**
 * The `init` receipt's follow-up commands must retain an explicit `--dir` target. This test runs
 * the built CLI with its preferred `superbee` bin on PATH, then executes the emitted shell commands
 * from a different bundle. That catches both failure-to-find and, more importantly, wrong-bundle
 * reads/writes. A target containing spaces and an apostrophe also proves the emitted target is
 * safely shell-quoted.
 */
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPackageRoot = path.resolve(here, "../../superbee");
const cliBin = path.join(cliPackageRoot, "dist", "superbee.mjs");

before(() => {
  if (!existsSync(cliBin)) {
    execFileSync("node", ["build.mjs", "local-dev"], { cwd: cliPackageRoot, stdio: "inherit" });
  }
});

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

async function makeBinOnPath(): Promise<{ binDir: string; env: NodeJS.ProcessEnv }> {
  const binDir = await tempDir("superbee-init-help-bin-");
  await symlink(cliBin, path.join(binDir, "superbee"));
  return {
    binDir,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
  };
}

function run(
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): { status: number | null; stdout: string; stderr: string } {
  // Invoke the JS entry directly to preserve argv while keeping the managed symlink on PATH.
  // The child still proves cliInvocation() resolves the bare `superbee` name.
  const result = spawnSync(process.execPath, [cliBin, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runEmitted(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    "sh",
    ["-c", command],
    {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    },
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("built CLI: init --dir follow-ups execute from another bundle without losing their target", async () => {
  const sandbox = await tempDir("aslite-init-help-");
  const unrelated = path.join(sandbox, "unrelated-bundle");
  const taskTarget = path.join(sandbox, "target's task bundle");
  const noteTarget = path.join(sandbox, "target's note bundle");
  const { binDir, env } = await makeBinOnPath();

  try {
    await Promise.all([mkdir(unrelated), mkdir(taskTarget), mkdir(noteTarget)]);
    const unrelatedInit = run(["init", "--recipe", "none", "--json"], { cwd: unrelated, env });
    assert.equal(unrelatedInit.status, 0, unrelatedInit.stdout + unrelatedInit.stderr);

    const taskInit = run(
      ["init", "--dir", taskTarget, "--recipe", "work-tracking", "--json"],
      { cwd: unrelated, env },
    );
    assert.equal(taskInit.status, 0, taskInit.stdout + taskInit.stderr);
    const taskReceipt = JSON.parse(taskInit.stdout) as { help: string[] };
    assert.equal(taskReceipt.help.length, 2);

    const kinds = runEmitted(taskReceipt.help[0]!, { cwd: unrelated, env });
    assert.equal(kinds.status, 0, kinds.stdout + kinds.stderr);
    assert.match(kinds.stdout, /Task/, "the emitted kinds command must inspect the selected target");

    const recipes = runEmitted(taskReceipt.help[1]!, { cwd: unrelated, env });
    assert.equal(recipes.status, 0, recipes.stdout + recipes.stderr);
    assert.match(recipes.stdout, /work-tracking/);
    assert.match(recipes.stdout, /applied: true/, "the emitted recipes command must inspect the selected target");

    const noteInit = run(["init", "--dir", noteTarget, "--json"], { cwd: unrelated, env });
    assert.equal(noteInit.status, 0, noteInit.stdout + noteInit.stderr);
    const noteReceipt = JSON.parse(noteInit.stdout) as { help: string[] };
    const createNote = noteReceipt.help[0]!
      .replace("<id>", "followup-note")
      .replace("<title>", "Followup");
    const created = runEmitted(createNote, { cwd: unrelated, env });
    assert.equal(created.status, 0, created.stdout + created.stderr);
    assert.ok(existsSync(path.join(noteTarget, "context-notes", "followup-note.md")));
    assert.ok(
      !existsSync(path.join(unrelated, "context-notes", "followup-note.md")),
      "the emitted mutation must not write to the invocation cwd's bundle",
    );
  } finally {
    await rm(sandbox, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("built CLI: init accepts its supported authoring version and rejects false claims before creation", async () => {
  const sandbox = await tempDir("aslite-init-version-guard-");
  const { binDir, env } = await makeBinOnPath();

  try {
    for (const [name, versionArgs, expectedVersion] of [
      ["default", [], "0.3"],
      ["explicit-v01", ["--okf-version", "0.1"], "0.1"],
      ["explicit-v02", ["--okf-version", "0.2"], "0.2"],
      ["explicit-v03", ["--okf-version", "0.3"], "0.3"],
    ] as const) {
      const target = path.join(sandbox, name);
      const result = run(["init", "--dir", target, "--recipe", "none", ...versionArgs, "--json"], {
        cwd: sandbox,
        env,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(
        await readFile(path.join(target, "index.md"), "utf8"),
        new RegExp(`okf_version: ['"]?${expectedVersion.replace(".", "\\.")}['"]?`),
      );
      if (expectedVersion === "0.2") {
        const index = await readFile(path.join(target, "index.md"), "utf8");
        const reopened = run(["init", "--dir", target, "--recipe", "none", "--json"], { cwd: sandbox, env });
        assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
        assert.equal(await readFile(path.join(target, "index.md"), "utf8"), index);
      }
    }

    for (const [name, requested, extraArgs] of [
      ["future", "9.4", ["--create-only"]],
      ["blank", "", ["--create-only"]],
    ] as const) {
      const target = path.join(sandbox, name);
      const result = run(
        ["init", "--dir", target, "--recipe", "none", "--okf-version", requested, ...extraArgs],
        { cwd: sandbox, env },
      );
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stdout, /code: USAGE/);
      assert.match(result.stdout, /author 0\.1 and 0\.2 and 0\.3/);
      assert.match(result.stdout, /read or transported/);
      assert.equal(existsSync(target), false, `unsupported version ${JSON.stringify(requested)} must not create its target`);
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});

test("built CLI: default init keeps recipe-based creation and document authoring on 0.3", async () => {
  const sandbox = await tempDir("superbee-init-v03-journey-");
  const target = path.join(sandbox, "bundle");
  const { binDir, env } = await makeBinOnPath();

  try {
    const initialized = run(["init", "--dir", target, "--recipe", "work-tracking", "--json"], {
      cwd: sandbox,
      env,
    });
    assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
    assert.match(await readFile(path.join(target, "index.md"), "utf8"), /okf_version: ['"]?0\.3['"]?/);

    const taskConvention = await readFile(path.join(target, "conventions", "task.md"), "utf8");
    assert.match(taskConvention, /superbee_progress_status/);
    assert.doesNotMatch(taskConvention, /^\s*status:/m);
    assert.doesNotMatch(taskConvention, /^timestamp:/m);

    const created = run(
      ["new", "Task", "first", "--title", "First", "--progress_status", "todo", "--dir", target, "--json"],
      { cwd: sandbox, env },
    );
    assert.equal(created.status, 0, created.stdout + created.stderr);
    const task = await readFile(path.join(target, "tasks", "first.md"), "utf8");
    assert.match(task, /^superbee_progress_status: todo$/m);
    assert.doesNotMatch(task, /^status:/m);
    assert.doesNotMatch(task, /^timestamp:/m);

    const updated = run(
      ["doc", "update", "tasks/first", "--progress_status", "done", "--dir", target, "--json"],
      { cwd: sandbox, env },
    );
    assert.equal(updated.status, 0, updated.stdout + updated.stderr);

    const write = [
      "doc", "write", "notes/guide", "--type", "Note", "--title", "Guide", "--body", "First draft",
      "--dir", target, "--json",
    ];
    const firstWrite = run(write, { cwd: sandbox, env });
    assert.equal(firstWrite.status, 0, firstWrite.stdout + firstWrite.stderr);
    const firstRevision = await readFile(path.join(target, "notes", "guide.md"), "utf8");
    const duplicateWrite = run(write.map(value => value === "First draft" ? "Replacement" : value), { cwd: sandbox, env });
    assert.match(duplicateWrite.stdout, /code: ALREADY_EXISTS/);
    assert.equal(await readFile(path.join(target, "notes", "guide.md"), "utf8"), firstRevision);

    const listed = run(
      ["list", "--type", "Task", "--field", "progress_status=done", "--dir", target, "--json"],
      { cwd: sandbox, env },
    );
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    assert.equal((JSON.parse(listed.stdout) as { count: number }).count, 1);

    const roadmap = run(["recipe", "add", "roadmap", "--dir", target, "--json"], { cwd: sandbox, env });
    assert.equal(roadmap.status, 0, roadmap.stdout + roadmap.stderr);
    const roadmapItem = await readFile(path.join(target, "conventions", "roadmap-item.md"), "utf8");
    assert.match(roadmapItem, /superbee_progress_status/);
    assert.doesNotMatch(roadmapItem, /^\s*status:/m);

    const health = run(["status", "--dir", target, "--json"], { cwd: sandbox, env });
    assert.equal(health.status, 0, health.stdout + health.stderr);
    assert.equal("okf_upgrade" in JSON.parse(health.stdout), false);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  }
});
