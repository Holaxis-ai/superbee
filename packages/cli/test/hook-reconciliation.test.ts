import test from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { lstat, mkdtemp, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildHookLaunchSpec,
  buildOpenCodePluginSource,
  computeHookUninstall,
  computeSessionStartHookInstall,
  hook,
  hookNeedsUpdate,
  inspectHookStatus,
  readHookCompatibilityStatus,
} from "../src/commands/hook.js";
import { CliError } from "../src/errors.js";
import type { PersistentInstallAuthority } from "../src/install-authority.js";
import {
  MISMATCHED_NPM_NODE_COMMAND,
  NONCANONICAL_MANAGED_PATH_CASES,
} from "./hook-shell-fixtures.js";

const mutableFs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

const FOREIGN = [
  { type: "command", command: "echo agentstate-lite", timeout: 10 },
  { type: "command", command: "agentstate-lite backup", timeout: 10 },
  { type: "command", command: "npx -y @holaxis/aslite session-start", timeout: 10 },
  { type: "command", command: "aslite\nsession-start", timeout: 10 },
  { type: "command", command: String.raw`"\u0061slite" session-start`, timeout: 10 },
  { type: "command", command: "node /tmp/agentstate-lite.mjs session-start", timeout: 10 },
  { type: "command", command: MISMATCHED_NPM_NODE_COMMAND, timeout: 10 },
];

function capture(): { out: () => string; stdout: (value: string) => void } {
  let value = "";
  return { out: () => value, stdout: (next) => void (value += next) };
}

test("setup-facing hook inspection distinguishes unreadable settings from safe foreign coexistence", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "superbee-hook-inspect-"));
  try {
    await mkdir(path.join(base, ".claude"), { recursive: true });
    await mkdir(path.join(base, ".codex"), { recursive: true });
    await writeFile(path.join(base, ".claude", "settings.json"), "{not-json", "utf8");
    await writeFile(path.join(base, ".codex", "hooks.json"), JSON.stringify({
      hooks: { SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo foreign" }] }] },
    }), "utf8");

    const inspection = inspectHookStatus("project", { base });
    assert.equal(inspection.hosts.claude_code.installSafe, false);
    assert.equal(inspection.hosts.claude_code.compatibility.state, "absent");
    assert.equal(inspection.hosts.codex.installSafe, true);
    assert.equal(inspection.hosts.codex.compatibility.state, "unmanaged");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("JSON reconciliation owns exact generated forms and preserves every near-match", () => {
  const settings = {
    hooks: {
      SessionStart: [
        { matcher: "", hooks: [...FOREIGN] },
        {
          matcher: "",
          hooks: [{ type: "command", command: "superbee", timeout: 10 }],
        },
      ],
    },
  };
  const [installed, changed] = computeSessionStartHookInstall(settings, { command: "superbee session-start" });
  assert.equal(changed, true);
  assert.deepEqual(installed.hooks!.SessionStart![0]!.hooks, FOREIGN);
  assert.equal(installed.hooks!.SessionStart![1]!.hooks![0]!.command, "superbee session-start");

  const foreignOnly = { hooks: { SessionStart: [{ matcher: "", hooks: [...FOREIGN] }] } };
  const [uninstalled, removed] = computeHookUninstall(foreignOnly);
  assert.equal(removed, false);
  assert.equal(uninstalled, foreignOnly);
});

test("mismatched npm Node/package prefixes remain foreign through pure status, install, and uninstall", () => {
  const foreign = { type: "command", command: MISMATCHED_NPM_NODE_COMMAND, timeout: 10 };
  const settings = { hooks: { SessionStart: [{ matcher: "", hooks: [foreign] }] } };

  const status = readHookCompatibilityStatus(settings);
  assert.equal(status.installed, false);
  assert.equal(status.compatibility.state, "unmanaged");

  const [installed, installedChanged] = computeSessionStartHookInstall(settings, {
    command: "superbee session-start",
  });
  assert.equal(installedChanged, true);
  assert.deepEqual(installed.hooks!.SessionStart, [
    { matcher: "", hooks: [foreign] },
    { matcher: "", hooks: [{ type: "command", command: "superbee session-start", timeout: 10 }] },
  ]);

  const [uninstalled, uninstalledChanged] = computeHookUninstall(settings);
  assert.equal(uninstalledChanged, false);
  assert.equal(uninstalled, settings);
});

test("noncanonical managed-path near-matches remain foreign through pure status, install, and uninstall", () => {
  const foreign = NONCANONICAL_MANAGED_PATH_CASES.map(({ command }) => ({
    type: "command",
    command,
    timeout: 10,
  }));
  for (const entry of foreign) {
    const status = readHookCompatibilityStatus({
      hooks: { SessionStart: [{ matcher: "", hooks: [entry] }] },
    });
    assert.equal(status.installed, false, entry.command);
    assert.equal(status.compatibility.state, "unmanaged", entry.command);
  }

  const settings = {
    hooks: {
      SessionStart: [
        { matcher: "", hooks: foreign },
        { matcher: "", hooks: [{ type: "command", command: "superbee session-start", timeout: 10 }] },
      ],
    },
  };
  const [installed, installedChanged] = computeSessionStartHookInstall(settings, {
    command: "superbee session-start",
  });
  assert.equal(installedChanged, false);
  assert.equal(installed, settings);

  const foreignOnly = { hooks: { SessionStart: [{ matcher: "", hooks: foreign }] } };
  const [uninstalled, uninstalledChanged] = computeHookUninstall(foreignOnly);
  assert.equal(uninstalledChanged, false);
  assert.equal(uninstalled, foreignOnly);
});

test("a familiar command under a non-generated matcher is preserved and a managed group is appended", () => {
  const foreign = { type: "command", command: "lint-session", timeout: 30 };
  const settings = {
    hooks: {
      SessionStart: [
        {
          matcher: "tool",
          hooks: [foreign, { type: "command", command: "superbee session-start", timeout: 10 }],
        },
      ],
    },
  };
  const [updated, changed] = computeSessionStartHookInstall(settings, { command: "superbee session-start" });
  assert.equal(changed, true);
  assert.deepEqual(updated.hooks!.SessionStart, [
    {
      matcher: "tool",
      hooks: [foreign, { type: "command", command: "superbee session-start", timeout: 10 }],
    },
    { matcher: "", hooks: [{ type: "command", command: "superbee session-start", timeout: 10 }] },
  ]);
});

test("unknown type and timeout variants remain byte-preserved through install and uninstall", () => {
  const settings = {
    hooks: {
      SessionStart: [
        {
          matcher: "",
          hooks: [
            { type: "prompt", command: "superbee session-start", timeout: 10 },
            { type: "command", command: "superbee session-start", timeout: 9 },
          ],
        },
      ],
    },
  };
  const [installed, changed] = computeSessionStartHookInstall(settings, { command: "superbee session-start" });
  assert.equal(changed, true);
  assert.deepEqual(installed.hooks!.SessionStart![0], settings.hooks.SessionStart[0]);
  assert.deepEqual(installed.hooks!.SessionStart![1], {
    matcher: "",
    hooks: [{ type: "command", command: "superbee session-start", timeout: 10 }],
  });

  const [uninstalled, removed] = computeHookUninstall(settings);
  assert.equal(removed, false);
  assert.equal(uninstalled, settings);
});

test("status reports duplicate generated entries as stale", () => {
  const status = readHookCompatibilityStatus({
    hooks: {
      SessionStart: [
        { matcher: "", hooks: [{ type: "command", command: "superbee session-start", timeout: 10 }] },
        { matcher: "", hooks: [{ type: "command", command: "superbee", timeout: 10 }] },
      ],
    },
  });
  assert.equal(status.installed, true);
  assert.equal(status.compatibility.state, "stale");
  assert.match(status.compatibility.reason, /2 generated hook entries/);
});

test("durable authority composes a stable npm-prefix Node launch", () => {
  const authority: PersistentInstallAuthority = {
    allowed: true,
    state: "durable_global",
    reason: "durable npm-global executable",
    evidence: {
      npm_prefix: "/opt/superbee",
      bin_path: "/opt/superbee/bin/superbee",
      runtime_path: "/opt/superbee/bin/node",
      executable_path: "/opt/superbee/lib/node_modules/superbee/dist/superbee.mjs",
    },
  };
  assert.deepEqual(buildHookLaunchSpec(authority, "linux"), {
    program: "/opt/superbee/bin/node",
    args: [
      "/opt/superbee/lib/node_modules/superbee/dist/superbee.mjs",
      "session-start",
    ],
    command:
      "/opt/superbee/bin/node /opt/superbee/lib/node_modules/superbee/dist/superbee.mjs session-start",
  });
});

test("hook install refuses missing persistent authority before creating target files", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "aslite-hook-authority-"));
  try {
    await assert.rejects(
      () =>
        hook(["install"], {
          base,
          installAuthority: () => ({
            allowed: false,
            state: "unknown",
            reason: "transient npm exec",
            evidence: { npm_prefix: null, bin_path: null, runtime_path: null, executable_path: null },
          }),
          stdout: () => {},
        }),
      (error: unknown) => {
        assert.ok(error instanceof CliError);
        assert.match(error.message, /durable npm-global CLI/);
        return true;
      },
    );
    assert.deepEqual(await readdir(base), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("OpenCode marker lookalikes are reported unmanaged and never overwritten or deleted", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "aslite-hook-opencode-foreign-"));
  const plugin = path.join(base, ".opencode", "plugins", "axi-superbee.js");
  const authored = "// axi-sdk-js managed opencode plugin: superbee\nexport default 'mine';\n";
  try {
    await mkdir(path.dirname(plugin), { recursive: true });
    await writeFile(plugin, authored);

    const statusCapture = capture();
    await hook(["status", "--json"], { base, stdout: statusCapture.stdout });
    const status = JSON.parse(statusCapture.out());
    assert.equal(status.hook.opencode, false);
    assert.equal(status.hook.hosts.opencode.state, "unmanaged");

    const uninstallCapture = capture();
    await hook(["uninstall", "--json"], { base, stdout: uninstallCapture.stdout });
    const uninstall = JSON.parse(uninstallCapture.out());
    assert.deepEqual(uninstall.hook.notes, [
      `preserved unmanaged OpenCode plugin: ${plugin}`,
    ]);
    assert.equal(await readFile(plugin, "utf8"), authored);

    await assert.rejects(() => hook(["install"], { base, commandBase: "superbee", stdout: () => {} }), CliError);
    assert.equal(await readFile(plugin, "utf8"), authored);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("OpenCode exact generated source remains managed", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "aslite-hook-opencode-owned-"));
  const plugin = path.join(base, ".opencode", "plugins", "axi-superbee.js");
  try {
    await mkdir(path.dirname(plugin), { recursive: true });
    await writeFile(plugin, buildOpenCodePluginSource("superbee"));
    await hook(["uninstall"], { base, stdout: () => {} });
    await assert.rejects(() => readFile(plugin, "utf8"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("OpenCode install refuses a canonical plugin that appears at publication", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "superbee-hook-opencode-appear-"));
  const canonical = path.join(base, ".opencode", "plugins", "axi-superbee.js");
  const foreign = "// concurrent user plugin\n";
  const originalLink = mutableFs.linkSync;
  try {
    await mkdir(path.dirname(canonical), { recursive: true });
    let injected = false;
    mutableFs.linkSync = ((existingPath, newPath) => {
      if (!injected && newPath === canonical) {
        injected = true;
        mutableFs.writeFileSync(canonical, foreign);
      }
      return originalLink(existingPath, newPath);
    }) as typeof mutableFs.linkSync;
    syncBuiltinESMExports();

    await assert.rejects(
      () => hook(["install", "--json"], {
        base,
        commandBase: "/workspace/superbee/packages/superbee/dist/superbee.mjs",
        stdout: () => {},
      }),
      /hook install failed/,
    );
    assert.equal(await readFile(canonical, "utf8"), foreign);
  } finally {
    mutableFs.linkSync = originalLink;
    syncBuiltinESMExports();
    await rm(base, { recursive: true, force: true });
  }
});

test("OpenCode install and uninstall preserve a replacement made at the ownership boundary", async () => {
  // An older generated plugin: owned, so install replaces it and uninstall removes it.
  const fixture = buildOpenCodePluginSource("superbee");
  const foreign = "// concurrent user replacement\n";
  for (const entry of ["canonical"] as const) {
    for (const action of ["install", "uninstall"] as const) {
      for (const replacement of ["file", "symlink"] as const) {
        const base = await mkdtemp(path.join(tmpdir(), `superbee-hook-opencode-claim-${entry}-${action}-${replacement}-`));
        const target = path.join(base, ".opencode", "plugins", "axi-superbee.js");
        const external = path.join(base, "user-plugin.js");
        const originalRename = mutableFs.renameSync;
        try {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, fixture);
          await writeFile(external, foreign);
          let injected = false;
          mutableFs.renameSync = ((oldPath, newPath) => {
            if (!injected && oldPath === target && String(newPath).includes(".claim-")) {
              injected = true;
              mutableFs.rmSync(target, { force: true });
              if (replacement === "symlink") mutableFs.symlinkSync(external, target);
              else mutableFs.writeFileSync(target, foreign);
            }
            return originalRename(oldPath, newPath);
          }) as typeof mutableFs.renameSync;
          syncBuiltinESMExports();

          await assert.rejects(
            () => hook([action, "--json"], {
              base,
              commandBase: "/workspace/superbee/packages/superbee/dist/superbee.mjs",
              stdout: () => {},
            }),
            /hook install failed|changed after inspection/,
          );
          if (replacement === "symlink") {
            assert.equal((await lstat(target)).isSymbolicLink(), true);
            assert.equal(await readlink(target), external);
          } else {
            assert.equal((await lstat(target)).isFile(), true);
          }
          assert.equal(await readFile(target, "utf8"), foreign);
          assert.equal((await readdir(path.dirname(target))).some((name) => name.includes(".claim-")), false);
        } finally {
          mutableFs.renameSync = originalRename;
          syncBuiltinESMExports();
          await rm(base, { recursive: true, force: true });
        }
      }
    }
  }
});

test("project install writes the OpenCode plugin where OpenCode loads it and clears only our retired copy", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "aslite-hook-opencode-project-"));
  const authority: PersistentInstallAuthority = {
    allowed: true,
    state: "durable_global",
    reason: "durable npm-global executable",
    evidence: {
      npm_prefix: "/opt/superbee",
      bin_path: "/opt/superbee/bin/superbee",
      runtime_path: "/opt/superbee/bin/node",
      executable_path: "/opt/superbee/lib/node_modules/superbee/dist/superbee.mjs",
    },
  };
  const launch = buildHookLaunchSpec(authority, process.platform);
  const loaded = path.join(base, ".opencode", "plugins", "axi-superbee.js");
  const retired = path.join(base, ".config", "opencode", "plugins", "axi-superbee.js");
  const exists = (file: string) => lstat(file).then(() => true, () => false);
  const install = () => hook(["install", "--json"], { base, installAuthority: () => authority, stdout: () => {} });
  try {
    // An earlier release left its generated plugin in the folder OpenCode never reads.
    await mkdir(path.dirname(retired), { recursive: true });
    await writeFile(retired, buildOpenCodePluginSource(launch.program, launch.args));
    assert.equal(hookNeedsUpdate([base]), true);

    await install();
    assert.equal(await readFile(loaded, "utf8"), buildOpenCodePluginSource(launch.program, launch.args));
    assert.equal(await exists(retired), false);
    assert.equal(hookNeedsUpdate([base]), false);

    // Someone else's file at the retired path is not ours to remove, on install or uninstall.
    const authored = "export default 'mine';\n";
    await writeFile(retired, authored);
    await install();
    assert.equal(await readFile(retired, "utf8"), authored);
    await hook(["uninstall", "--json"], { base, stdout: () => {} });
    assert.equal(await exists(loaded), false);
    assert.equal(await readFile(retired, "utf8"), authored);

    // Our own retired copy goes with an uninstall too.
    await writeFile(retired, buildOpenCodePluginSource(launch.program, launch.args));
    await hook(["uninstall", "--json"], { base, stdout: () => {} });
    assert.equal(await exists(retired), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the retired OpenCode folder is left alone when OpenCode loads from it", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "aslite-hook-opencode-home-"));
  const project = await mkdtemp(path.join(tmpdir(), "aslite-hook-opencode-linked-"));
  const authority: PersistentInstallAuthority = {
    allowed: true,
    state: "durable_global",
    reason: "durable npm-global executable",
    evidence: {
      npm_prefix: "/opt/superbee",
      bin_path: "/opt/superbee/bin/superbee",
      runtime_path: "/opt/superbee/bin/node",
      executable_path: "/opt/superbee/lib/node_modules/superbee/dist/superbee.mjs",
    },
  };
  const launch = buildHookLaunchSpec(authority, process.platform);
  const source = buildOpenCodePluginSource(launch.program, launch.args);
  const userPlugin = path.join(home, ".config", "opencode", "plugins", "axi-superbee.js");
  const env = { HOME: home };
  const quiet = { installAuthority: () => authority, stdout: () => {} };
  try {
    // In the home directory the retired project path IS the user-scope plugin.
    await hook(["install", "--scope", "user", "--json"], { cwd: home, home, env, ...quiet });
    assert.equal(await readFile(userPlugin, "utf8"), source);
    assert.equal(hookNeedsUpdate(undefined, { cwd: home, home, env }), false);
    await hook(["install", "--json"], { cwd: home, home, env, ...quiet });
    assert.equal(await readFile(userPlugin, "utf8"), source);
    await hook(["uninstall", "--json"], { cwd: home, home, env, stdout: () => {} });
    assert.equal(await readFile(userPlugin, "utf8"), source);

    // A project that links .opencode to .config/opencode keeps the plugin install just wrote.
    await mkdir(path.join(project, ".config", "opencode"), { recursive: true });
    await symlink(path.join(project, ".config", "opencode"), path.join(project, ".opencode"));
    await hook(["install", "--json"], { cwd: project, home, env, ...quiet });
    assert.equal(await readFile(path.join(project, ".opencode", "plugins", "axi-superbee.js"), "utf8"), source);
    assert.equal(hookNeedsUpdate(undefined, { cwd: project, home, env }), false);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});
