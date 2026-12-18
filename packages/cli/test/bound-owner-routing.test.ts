import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withIsolatedUserEnv } from "./support/user-env.js";
import { fileURLToPath } from "node:url";

import { CONVENTION_TYPE, FilesystemBackend, initBundle, readDocVersioned, writeDoc } from "@superbee/core";
import { maybeAutoPull } from "../src/autopull.js";
import { assertResolvedLocalRouteIdentity, boardAttributionForRoute, resolveLocalBundleRoute } from "../src/bundle.js";
import { boardPostPersistHook } from "../src/board-attribution.js";
import { readCache, readMarker, readSyncState } from "../src/cursor.js";
import { docRead } from "../src/commands/doc/read.js";
import { docWrite } from "../src/commands/doc/write.js";
import { docDelete } from "../src/commands/doc/delete.js";
import { deleteCommand } from "../src/commands/delete.js";
import { init } from "../src/commands/init.js";
import { home } from "../src/commands/home.js";
import { list } from "../src/commands/list.js";
import { SEARCH_INDEX_DIR_NAME } from "../src/local-search.js";
import { status } from "../src/commands/status.js";
import { setup } from "../src/commands/setup.js";
import { bundleCommand } from "../src/commands/bundle.js";
import { sessionStart, sessionStartPull } from "../src/commands/session-start.js";
import { SYNC_LOCAL_ONLY_MESSAGE, sync } from "../src/commands/sync.js";
import { resolveBundleKey } from "@superbee/board-git";
import { canonicalUserStateDir, USER_STATE_MARKER_FILE_NAME } from "../src/user-state.js";
import {
  boardHead,
  git,
  gitTry,
  initPlainBundleDir,
  isMidRebase,
  makeCommittedFolderTopology,
  makeGreenfieldTopology,
  makeTwoCloneTopology,
  wedgeMidRebase,
} from "../../board-git/test/git-harness.js";

const BUILT_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../superbee/dist/superbee.mjs");

async function inDir<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(before);
  }
}

async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  return withIsolatedUserEnv(home, run);
}

/** The NOT_FOUND recovery the shared resolver gives read commands for the checkout's binding. */
async function absentBindingHelp(root: string): Promise<string> {
  let help: string | undefined;
  await assert.rejects(
    () => inDir(root, () => list(["--json"], { stdout: () => {} })),
    (err: unknown) => {
      const cliErr = err as { code?: string; help?: string };
      assert.equal(cliErr.code, "NOT_FOUND");
      help = cliErr.help;
      return true;
    },
  );
  assert.ok(help, "the resolver attaches a recovery to an absent binding target");
  return help;
}

/** Setup's project-bundle state and recovery row after explicitly selecting the checkout. */
async function setupBundleRow(root: string, homeDir: string): Promise<{ bundle: string; row: { state: string; reason: string; command?: string } }> {
  let out = "";
  await withHome(homeDir, () => inDir(root, () => setup(["--host", "claude-code", "--scope", "project", "--project", ".", "--json"], { stdout: (text) => (out += text) })));
  const plan = JSON.parse(out).setup as { workspace: { current_project_bundle: string }; capabilities: Array<{ id: string; state: string; reason: string; command?: string }> };
  const row = plan.capabilities.find((capability) => capability.id === "bundle");
  assert.ok(row, "setup reports a bundle capability");
  return { bundle: plan.workspace.current_project_bundle, row };
}

test("an unconfirmed checkout with a missing bound board asks for a project before joining or creating", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-unconfirmed-bound-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    const refsBefore = git(topo.a.root, ["show-ref"]);
    let output = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => setup(["--host", "claude-code", "--scope", "project", "--json"], {
      stdout: (text) => (output += text),
    })));
    const plan = JSON.parse(output).setup as {
      workspace: { project_selection: string };
      capabilities: Array<{ id: string; command?: string }>;
    };
    assert.equal(plan.workspace.project_selection, "unselected");
    assert.equal(plan.capabilities.find((row) => row.id === "bundle")?.command, undefined);
    assert.doesNotMatch(output, /<project-choice>/);
    assert.ok(!plan.capabilities.some((row) => /^superbee (?:init|sync)\b/.test(row.command ?? "")));
    assert.equal(existsSync(topo.a.board), false, "inspection never materializes or creates the unselected board");
    assert.equal(git(topo.a.root, ["show-ref"]), refsBefore);
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

/** Home's rendered orientation without the static command manual, which always lists `init`. */
function orientation(view: Record<string, unknown>): string {
  const { commands: _commands, commands_help: _help, kinds: _kinds, remote_env: _env, superbee: _id, ...rest } = view;
  return JSON.stringify(rest);
}

test("bound-owner route table classifies real Git and ordinary binding topologies without basename authority", async () => {
  const topo = await makeTwoCloneTopology();
  const committed = await makeCommittedFolderTopology();
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-route-"));
  try {
    const external = path.join(temp, ".superbee");
    await mkdir(external);
    await initBundle(external, { okfVersion: "0.2" });

    const rows: Array<{ name: string; target: string; kind: "bound-local" | "bound-board" }> = [
      { name: "plain external conventional", target: external, kind: "bound-local" },
      { name: "committed in-tree conventional", target: committed.b.board, kind: "bound-local" },
      { name: "linked private board", target: topo.b.board, kind: "bound-board" },
    ];
    for (const row of rows) {
      await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: row.target }));
      const route = await inDir(topo.a.root, () => resolveLocalBundleRoute(undefined));
      assert.equal(route.kind, row.kind, row.name);
      assert.equal(route.target.root, row.target, `${row.name}: selected target stays lexical`);
      if (route.kind === "bound-board") {
        assert.equal(route.owner.bundleRoot, topo.b.board);
        assert.equal(route.owner.ownerRoot, topo.b.root);
        assert.equal(boardAttributionForRoute(route).kind, "board");
      } else {
        assert.deepEqual(boardAttributionForRoute(route), { kind: "none" });
      }
    }
  } finally {
    await topo.cleanup();
    await committed.cleanup();
    await rm(temp, { recursive: true, force: true });
  }
});

test("lexical binding symlinks reject before a public board can be routed", async () => {
  const topo = await makeTwoCloneTopology();
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-symlink-"));
  try {
    const publicHead = boardHead(topo.a);
    const direct = path.join(temp, "direct-board");
    const ancestor = path.join(temp, "ancestor");
    const nestedInner = path.join(temp, "nested-inner");
    const nestedOuter = path.join(temp, "nested-outer");
    await symlink(topo.a.board, direct, "dir");
    await symlink(topo.a.root, ancestor, "dir");
    await symlink(topo.a.board, nestedInner, "dir");
    await symlink(nestedInner, nestedOuter, "dir");

    for (const target of [direct, path.join(ancestor, ".superbee"), nestedOuter]) {
      await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: target }));
      await assert.rejects(
        () => inDir(topo.a.root, () => resolveLocalBundleRoute(undefined)),
        /symlinked target has a conventional board-worktree signature/,
      );
      await assert.rejects(() => inDir(topo.a.root, () => sync([], { stdout: () => {} })), /board-worktree signature/);
      let homeAutoPull = false;
      let homeBoardStatus = false;
      await inDir(topo.a.root, () => home([], {
        stdout: () => {},
        autoPull: async () => {
          homeAutoPull = true;
          return "no-board" as const;
        },
        loadBoardStatus: async () => {
          homeBoardStatus = true;
          return null;
        },
        loadWorkspaces: async () => [],
      }));
      assert.equal(homeAutoPull, false, "a rejected binding cannot reach Home's autopull probe");
      assert.equal(homeBoardStatus, false, "a rejected binding cannot reach Home's board state probe");
      assert.equal(boardHead(topo.a), publicHead, "rejected binding never reaches public board Git");
    }
  } finally {
    await topo.cleanup();
    await rm(temp, { recursive: true, force: true });
  }
});

test("a descendant symlink that escapes to the public owner rejects before session-start Git or state", async () => {
  const topo = await makeTwoCloneTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-descendant-home-"));
  try {
    const escape = path.join(topo.a.root, "escape");
    const target = path.join(escape, path.basename(topo.a.root), ".superbee");
    await symlink(path.dirname(topo.a.root), escape, "dir");
    assert.equal(await realpath(target), topo.a.board, "the lexical descendant reaches the public board without the guard");
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: target }));

    await assert.rejects(
      () => inDir(topo.a.root, () => resolveLocalBundleRoute(undefined)),
      /symlinked target has a conventional board-worktree signature/,
    );

    const publicKey = resolveBundleKey(topo.a.board);
    const before = await withHome(homeDir, async () => ({
      head: boardHead(topo.a),
      marker: await readMarker(publicKey),
      cache: await readCache(publicKey),
      state: await readSyncState(publicKey),
    }));
    const recorderDir = path.join(homeDir, "git-recorder");
    const recorder = path.join(homeDir, "public-git-calls.log");
    await mkdir(recorderDir);
    await writeFile(
      path.join(recorderDir, "git"),
      "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$PR65_GIT_RECORDER\"\nPATH=\"$PR65_GIT_ORIGINAL_PATH\"\nexport PATH\nexec git \"$@\"\n",
    );
    await chmod(path.join(recorderDir, "git"), 0o755);
    const priorPath = process.env.PATH;
    const priorRecorder = process.env.PR65_GIT_RECORDER;
    const priorGitPath = process.env.PR65_GIT_ORIGINAL_PATH;
    let pull;
    try {
      process.env.PATH = `${recorderDir}${path.delimiter}${priorPath ?? ""}`;
      process.env.PR65_GIT_RECORDER = recorder;
      process.env.PR65_GIT_ORIGINAL_PATH = priorPath ?? "";
      pull = await withHome(homeDir, () => inDir(topo.a.root, () => sessionStartPull(undefined)));
    } finally {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      if (priorRecorder === undefined) delete process.env.PR65_GIT_RECORDER;
      else process.env.PR65_GIT_RECORDER = priorRecorder;
      if (priorGitPath === undefined) delete process.env.PR65_GIT_ORIGINAL_PATH;
      else process.env.PR65_GIT_ORIGINAL_PATH = priorGitPath;
    }
    assert.deepEqual(pull, { offline: true }, "the rejected binding is fail-soft rather than a public-board pull");
    assert.equal(existsSync(recorder), false, "session-start never invokes Git for the rejected binding");
    const after = await withHome(homeDir, async () => ({
      head: boardHead(topo.a),
      marker: await readMarker(publicKey),
      cache: await readCache(publicKey),
      state: await readSyncState(publicKey),
    }));
    assert.deepEqual(after, before, "session-start leaves the public board and its state recorder untouched");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("symlinked generic and committed conventional plain targets remain bound-local without Git or private board state", async () => {
  const topo = await makeTwoCloneTopology();
  const committed = await makeCommittedFolderTopology();
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-symlink-local-"));
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-symlink-local-home-"));
  try {
    const genericParent = path.join(temp, "generic-parent");
    const generic = path.join(genericParent, "ordinary-bundle");
    await mkdir(generic, { recursive: true });
    await initBundle(generic, { okfVersion: "0.2" });
    await writeDoc({ root: generic }, { id: "notes/generic", frontmatter: { type: "Note", title: "Generic" }, body: "plain" });
    const genericAlias = path.join(temp, "generic-alias");
    const committedAlias = path.join(temp, "committed-alias");
    await symlink(genericParent, genericAlias, "dir");
    await symlink(committed.b.root, committedAlias, "dir");

    const rows = [
      { name: "generic", target: path.join(genericAlias, "ordinary-bundle"), readId: "notes/generic" },
      { name: "committed conventional", target: path.join(committedAlias, ".superbee"), readId: "notes/welcome" },
    ];
    const priorPath = process.env.PATH;
    try {
      process.env.PATH = path.join(temp, "no-git-on-path");
      await withHome(homeDir, async () => {
        for (const row of rows) {
          await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: row.target }));
          const route = await inDir(topo.a.root, () => resolveLocalBundleRoute(undefined));
          assert.equal(route.kind, "bound-local", row.name);
          assert.equal(route.bundle.root, await realpath(row.target), `${row.name}: engine receives the canonical plain root`);

          let listOut = "";
          await inDir(topo.a.root, () => list(["--json"], { stdout: (line) => (listOut += line) }));
          assert.match(listOut, new RegExp(row.readId));
          let readOut = "";
          await inDir(topo.a.root, () => docRead([row.readId, "--json"], { stdout: (line) => (readOut += line) }));
          assert.match(readOut, new RegExp(row.readId));
          let homeOut = "";
          await inDir(topo.a.root, () => home(["--json"], { stdout: (line) => (homeOut += line) }));
          assert.equal((JSON.parse(homeOut) as { bundle?: { root?: string } }).bundle?.root, await realpath(row.target));
          await inDir(topo.a.root, () => docWrite([
            `notes/${row.name.replaceAll(" ", "-")}-write`,
            "--type", "Note",
            "--body", "safe local write",
            "--json",
          ], { stdout: () => {} }));
        }
      });
    } finally {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
    }
    await withHome(homeDir, async () => {
      const state = canonicalUserStateDir(homeDir);
      const entries = existsSync(state) ? await readdir(state) : [];
      const cache = [USER_STATE_MARKER_FILE_NAME, ".gitignore", SEARCH_INDEX_DIR_NAME];
      assert.deepEqual(entries.filter(name => !cache.includes(name)), [], "plain reads create no private board state");
    });
  } finally {
    await topo.cleanup();
    await committed.cleanup();
    await rm(temp, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a bound-local route fails closed when its lexical symlink is swapped after classification", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-symlink-swap-"));
  try {
    const project = path.join(temp, "project");
    const first = path.join(temp, "first");
    const second = path.join(temp, "second");
    const alias = path.join(temp, "alias");
    await mkdir(project);
    await mkdir(first);
    await mkdir(second);
    await initBundle(first, { okfVersion: "0.2" });
    await initBundle(second, { okfVersion: "0.2" });
    await symlink(first, alias, "dir");
    await writeFile(path.join(project, ".superbee.json"), JSON.stringify({ bundle: alias }));
    const route = await inDir(project, () => resolveLocalBundleRoute(undefined));
    assert.equal(route.kind, "bound-local");
    await rm(alias, { force: true });
    await symlink(second, alias, "dir");
    await assert.rejects(() => assertResolvedLocalRouteIdentity(route), /selected target changed after classification/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

for (const surface of ["doc delete", "delete --doc-key"] as const) {
  test(`${surface}: bound-local route swap during the actual edition read preserves both directories`, async t => {
    const temp = await mkdtemp(path.join(tmpdir(), "superbee-delete-route-swap-"));
    try {
      const project = path.join(temp, "project"), first = path.join(temp, "first"), second = path.join(temp, "second"), alias = path.join(temp, "alias");
      await mkdir(project);
      for (const root of [first, second]) {
        await mkdir(root);
        await initBundle(root, { okfVersion: "0.2" });
        await writeDoc({ root }, { id: "notes/keep", frontmatter: { type: "Note" }, body: `original bytes at ${root}` });
      }
      const files = [first, second].map(root => path.join(root, "notes/keep.md"));
      const before = await Promise.all(files.map(file => readFile(file)));
      await symlink(first, alias, "dir");
      await writeFile(path.join(project, ".superbee.json"), JSON.stringify({ bundle: alias }));
      let swapped = false;
      const original = FilesystemBackend.prototype.readReserved;
      t.mock.method(FilesystemBackend.prototype, "readReserved", async function(this: FilesystemBackend, ...args: Parameters<typeof original>) {
        const result = await original.apply(this, args);
        assert.deepEqual(args, ["", "index.md"]);
        assert.equal(swapped, false, "one post-classification edition read");
        swapped = true;
        await rm(alias);
        await symlink(second, alias, "dir");
        return result;
      });
      await assert.rejects(() => inDir(project, () => surface === "doc delete"
        ? docDelete(["notes/keep", "--actor", "process:deleter", "--json"], { stdout: () => assert.fail("refusal must not emit success") })
        : deleteCommand(["--doc-key", "notes/keep.md", "--actor", "process:deleter", "--json"], { stdout: () => assert.fail("refusal must not emit success") })),
      /selected target changed after classification/);
      assert.equal(swapped, true, "the command reached its post-classification read");
      assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before, "neither old nor replacement directory loses bytes");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
}

for (const posture of ["ready board", "recovery-pending board", "bound-local"] as const) {
  test(`document deletion attribution: both commands use only the frozen ${posture} decision`, async () => {
    const topo = await makeTwoCloneTopology();
    const temp = await mkdtemp(path.join(tmpdir(), "superbee-delete-attribution-"));
    try {
      if (posture === "recovery-pending board") await wedgeMidRebase(topo);
      const target = posture === "bound-local" ? path.join(temp, ".superbee") : topo.b.board;
      if (posture === "bound-local") { await mkdir(target); await initBundle(target, { okfVersion: "0.2" }); }
      await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: target }));
      const selected = await inDir(topo.a.root, () => resolveLocalBundleRoute(undefined));
      assert.equal(selected.kind, posture === "bound-local" ? "bound-local" : "bound-board");
      if (selected.kind === "bound-board") assert.equal(selected.readiness, posture === "ready board" ? "ready" : "recovery-pending");
      const attribution = boardAttributionForRoute(selected);
      assert.equal(attribution.kind, posture === "ready board" ? "board" : "none");
      const home = path.join(temp, "home");
      await mkdir(home);
      await withHome(home, async () => {
        const key = selected.kind === "bound-board" ? selected.owner.stateKey : resolveBundleKey(topo.a.board);
        const expected: string[] = [];
        for (const surface of ["doc delete", "delete --doc-key"] as const) {
          await writeDoc({ root: target }, { id: "notes/delete-me", frontmatter: { type: "Note" }, body: "base" });
          const stale = (await readDocVersioned({ root: target }, "notes/delete-me")).version;
          await writeDoc({ root: target }, { id: "notes/delete-me", frontmatter: { type: "Note" }, body: "newer" });
          const run = (actor: string, version?: string) => inDir(topo.a.root, () => surface === "doc delete"
            ? docDelete(["notes/delete-me", "--actor", actor, "--json", ...(version ? ["--expected-version", version] : [])], { stdout: () => {} })
            : deleteCommand(["--doc-key", "notes/delete-me.md", "--actor", actor, "--json", ...(version ? ["--expected-version", version] : [])], { stdout: () => {} }));
          await assert.rejects(() => run("human:stale", stale), (error: unknown) => (error as { code?: string }).code === "STALE_HEAD");
          assert.deepEqual((await readSyncState(key)).selfActors ?? [], expected);
          const actor = surface === "doc delete" ? "human:doc-deleter" : "human:key-deleter";
          await run(actor);
          if (posture === "ready board") expected.push(actor);
          assert.deepEqual((await readSyncState(key)).selfActors ?? [], expected);
          await run("human:absent", stale);
          assert.deepEqual((await readSyncState(key)).selfActors ?? [], expected, "absent-with-token never records an actor");
        }
        if (posture !== "ready board") assert.equal(existsSync(canonicalUserStateDir(home)), false, "ineligible routes do not create private board state");
      });
      if (posture === "recovery-pending board") assert.equal(isMidRebase(topo.b), true, "deletion never recovers or retargets the board");
    } finally {
      await topo.cleanup();
      await rm(temp, { recursive: true, force: true });
    }
  });
}

test("a binding symlink to private state rejects from its canonical target", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-private-symlink-"));
  const homeDir = path.join(temp, "home");
  try {
    const project = path.join(temp, "project");
    const privateTarget = path.join(canonicalUserStateDir(homeDir), "opaque");
    const alias = path.join(temp, "private-alias");
    await mkdir(project);
    await mkdir(privateTarget, { recursive: true });
    await symlink(privateTarget, alias, "dir");
    await writeFile(path.join(project, ".superbee.json"), JSON.stringify({ bundle: alias }));
    await withHome(homeDir, () => assert.rejects(
      () => inDir(project, () => resolveLocalBundleRoute(undefined)),
      /private user-state directory/,
    ));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Darwin accepts only the /var and /tmp lexical anchors strictly before a binding anchor", { skip: process.platform !== "darwin" }, async () => {
  const physicalTop = await mkdtemp("/private/tmp/superbee-bound-darwin-anchor-");
  try {
    const project = path.join(physicalTop, "project");
    const target = path.join(physicalTop, "plain-bundle");
    const lexicalTarget = path.join("/tmp", path.basename(physicalTop), "plain-bundle");
    await mkdir(project);
    await initBundle(target, { okfVersion: "0.2" });
    await writeFile(path.join(project, ".superbee.json"), JSON.stringify({ bundle: lexicalTarget }));
    const route = await inDir(project, () => resolveLocalBundleRoute(undefined));
    assert.equal(route.kind, "bound-local");
    if (route.kind !== "bound-local") assert.fail("fixture must remain a local route");
    assert.equal(route.bundle.root, lexicalTarget, "a symlink strictly before the lexical anchor remains outside the binding route");
    assert.equal(route.identity.canonicalRoot, await realpath(target));
  } finally {
    await rm(physicalTop, { recursive: true, force: true });
  }
});

test("built CLI new and doc write remain successful without Git when unbound conventional attribution is unavailable", async () => {
  assert.equal(existsSync(BUILT_CLI), true, "npm run build must produce the CLI before this integration proof");
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-git-free-"));
  const homeDir = path.join(temp, "home");
  const project = path.join(temp, "project");
  const bundle = path.join(project, ".superbee");
  try {
    await mkdir(homeDir);
    await initBundle(bundle, { okfVersion: "0.2" });
    await writeDoc({ root: bundle }, {
      id: "conventions/task",
      frontmatter: {
        type: CONVENTION_TYPE,
        governs: "Task",
        path: "tasks/",
        fields: { required: ["title"], optional: [] },
      },
      body: "",
    });
    const env = {
      ...process.env,
      HOME: homeDir,
      PATH: "",
      SUPERBEE_NO_UPDATE_CHECK: "1",
      SUPERBEE_NO_AUTOPULL: "1",
    };
    const created = spawnSync(process.execPath, [BUILT_CLI, "new", "Task", "git-free", "--title", "Git free", "--json"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(created.status, 0, `new stdout=${created.stdout} stderr=${created.stderr}`);
    const wrote = spawnSync(process.execPath, [BUILT_CLI, "doc", "write", "notes/git-free", "--type", "Note", "--body", "safe", "--json"], {
      cwd: project,
      env,
      encoding: "utf8",
    });
    assert.equal(wrote.status, 0, `write stdout=${wrote.stdout} stderr=${wrote.stderr}`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("owner proof records a board-origin rebase as recovery-pending without changing it", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: topo.b.board }));
    await wedgeMidRebase(topo);
    assert.equal(isMidRebase(topo.b), true, "fixture is a real interrupted board rebase");
    const before = {
      head: git(topo.b.board, ["rev-parse", "HEAD"]),
      status: git(topo.b.board, ["status", "--porcelain"]),
      rebaseHead: await readFile(path.join(topo.b.board, ".git"), "utf8"),
    };

    const route = await inDir(topo.a.root, () => resolveLocalBundleRoute(undefined));
    assert.equal(route.kind, "bound-board");
    if (route.kind !== "bound-board") assert.fail("fixture must classify as bound board");
    assert.equal(route.readiness, "recovery-pending");
    assert.deepEqual(boardAttributionForRoute(route), { kind: "none" });
    assert.equal(isMidRebase(topo.b), true, "route proof never aborts the rebase");
    assert.deepEqual(
      {
        head: git(topo.b.board, ["rev-parse", "HEAD"]),
        status: git(topo.b.board, ["status", "--porcelain"]),
        rebaseHead: await readFile(path.join(topo.b.board, ".git"), "utf8"),
      },
      before,
      "read-only proof leaves the worktree state untouched",
    );
  } finally {
    await topo.cleanup();
  }
});

test("a recovery-pending board route skips autopull, SessionStart, and Home board state", async () => {
  const topo = await makeTwoCloneTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-pending-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: topo.b.board }));
    await wedgeMidRebase(topo);
    const route = await inDir(topo.a.root, () => resolveLocalBundleRoute(undefined));
    assert.equal(route.kind, "bound-board");
    if (route.kind !== "bound-board") assert.fail("fixture must classify as bound board");
    assert.equal(route.readiness, "recovery-pending");
    const key = route.owner.stateKey;
    const before = await withHome(homeDir, async () => ({
      head: git(topo.b.board, ["rev-parse", "HEAD"]),
      refs: git(topo.b.root, ["show-ref"]),
      status: git(topo.b.board, ["status", "--porcelain"]),
      marker: await readMarker(key),
      cache: await readCache(key),
      state: await readSyncState(key),
    }));

    await withHome(homeDir, async () => {
      assert.equal(await maybeAutoPull(undefined, { route, env: {} }), "no-board");
      assert.equal(await inDir(topo.a.root, () => sessionStartPull(undefined)), undefined);
      let homeAutoPull = false;
      let homeBoardStatus = false;
      await inDir(topo.a.root, () => home([], {
        stdout: () => {},
        autoPull: async () => {
          homeAutoPull = true;
          return "no-board";
        },
        loadBoardStatus: async () => {
          homeBoardStatus = true;
          return null;
        },
        loadWorkspaces: async () => [],
      }));
      assert.equal(homeAutoPull, false, "Home skips autopull for a pending route");
      assert.equal(homeBoardStatus, false, "Home skips board status for a pending route");
    });

    const after = await withHome(homeDir, async () => ({
      head: git(topo.b.board, ["rev-parse", "HEAD"]),
      refs: git(topo.b.root, ["show-ref"]),
      status: git(topo.b.board, ["status", "--porcelain"]),
      marker: await readMarker(key),
      cache: await readCache(key),
      state: await readSyncState(key),
    }));
    assert.deepEqual(after, before, "read paths leave the pending board and private state untouched");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a non-board-origin rebase remains rejected and unchanged by owner proof", async () => {
  const topo = await makeTwoCloneTopology();
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: topo.b.board }));
    const doc = path.join(topo.b.board, "tasks", "seed-one.md");
    const original = await readFile(doc, "utf8");
    git(topo.b.board, ["checkout", "-b", "not-board-rebase"]);
    await writeFile(doc, `${original}\nlocal branch change\n`);
    git(topo.b.board, ["add", "--", "tasks/seed-one.md"]);
    git(topo.b.board, ["commit", "-m", "local non-board change"]);
    git(topo.b.board, ["checkout", "board"]);
    await writeFile(doc, `${original}\nboard branch change\n`);
    git(topo.b.board, ["add", "--", "tasks/seed-one.md"]);
    git(topo.b.board, ["commit", "-m", "board branch change"]);
    git(topo.b.board, ["checkout", "not-board-rebase"]);
    assert.notEqual(gitTry(topo.b.board, ["rebase", "board"]).status, 0, "fixture rebase must stop on a conflict");
    assert.equal(isMidRebase(topo.b), true);
    const before = {
      head: git(topo.b.board, ["rev-parse", "HEAD"]),
      status: git(topo.b.board, ["status", "--porcelain"]),
      rebaseHead: await readFile(path.join(topo.b.board, ".git"), "utf8"),
    };
    await assert.rejects(
      () => inDir(topo.a.root, () => resolveLocalBundleRoute(undefined)),
      /rebase not started from the board branch/,
    );
    assert.deepEqual(
      {
        head: git(topo.b.board, ["rev-parse", "HEAD"]),
        status: git(topo.b.board, ["status", "--porcelain"]),
        rebaseHead: await readFile(path.join(topo.b.board, ".git"), "utf8"),
      },
      before,
      "non-board rebase refusal never mutates the selected worktree",
    );
  } finally {
    await topo.cleanup();
  }
});

test("plain bindings keep sync, pull/view, autopull, home, session-start, and init away from the invoking board", async () => {
  const topo = await makeTwoCloneTopology();
  const temp = await mkdtemp(path.join(tmpdir(), "superbee-bound-plain-routes-"));
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-plain-home-"));
  try {
    const external = path.join(temp, ".superbee");
    await mkdir(external);
    await initBundle(external, { okfVersion: "0.2" });
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: external }));
    const publicHead = boardHead(topo.a);

    await withHome(homeDir, async () => {
      assert.equal(await inDir(topo.a.root, () => maybeAutoPull(undefined, { env: {} })), "no-board");

      let syncOut = "";
      await inDir(topo.a.root, () => sync([], { stdout: (line) => (syncOut += line) }));
      assert.match(syncOut, /nothing to sync/);

      let pullOut = "";
      await inDir(topo.a.root, () => sync(["--pull-only"], { stdout: (line) => (pullOut += line) }));
      assert.match(pullOut, /nothing to sync/);
      await assert.rejects(
        () => inDir(topo.a.root, () => sync(["--show-incoming", "tasks/seed-one"], { stdout: () => {} })),
        (err: unknown) => (err as { code?: string }).code === "NO_UPSTREAM",
      );

      let homeOut = "";
      await inDir(topo.a.root, () => home(["--json"], { stdout: (line) => (homeOut += line) }));
      assert.equal((JSON.parse(homeOut) as { bundle?: { root?: string } }).bundle?.root, external);

      let sessionOut = "";
      await inDir(topo.a.root, () => sessionStart(["--json", "--no-update-check"], { stdout: (line) => (sessionOut += line) }));
      assert.equal((JSON.parse(sessionOut) as { bundle?: { root?: string } }).bundle?.root, external);

      const newTarget = path.join(temp, "new-workspace");
      await mkdir(newTarget);
      await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: newTarget }));
      await inDir(topo.a.root, () => init(["--recipe", "none"], { stdout: () => {} }));
      assert.equal(existsSync(path.join(newTarget, "index.md")), true, "bare init writes the bound target");
      assert.equal(existsSync(path.join(topo.a.root, "index.md")), false, "bare init never writes the invoking checkout");
    });
    assert.equal(boardHead(topo.a), publicHead, "plain routes never touch the invoking board");
  } finally {
    await topo.cleanup();
    await rm(temp, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("bound-board establish remains idempotent and explicit sync recovers a pending board", async () => {
  const topo = await makeTwoCloneTopology();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-bound-establish-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: topo.b.board }));
    const publicHead = boardHead(topo.a);
    await withHome(home, async () => {
      let out = "";
      await inDir(topo.a.root, () => sync(["--establish", "--json"], { stdout: (line) => (out += line) }));
      assert.equal((JSON.parse(out) as { establish?: string }).establish, "already established");
      assert.equal(boardHead(topo.a), publicHead, "bound establish never touches the public board");

      await wedgeMidRebase(topo);
      const publicHeadAfterFixture = boardHead(topo.a);
      await assert.rejects(
        () => inDir(topo.a.root, () => sync([], { stdout: () => {} })),
        (err: unknown) => (err as { code?: string }).code === "CONFLICT",
      );
      assert.equal(isMidRebase(topo.b), false, "explicit bound sync cancels the unfinished board rebase before continuing");
      assert.equal(git(topo.b.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
      assert.equal(boardHead(topo.a), publicHeadAfterFixture, "bound recovery never uses the invoking public board");
    });
  } finally {
    await topo.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

test("post-persist attribution accepts only an explicit precomputed state key", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "superbee-bound-attribution-"));
  try {
    await withHome(home, async () => {
      const hook = boardPostPersistHook({ kind: "board", stateKey: "private-owner-key" }, "private-actor");
      assert.ok(hook);
      await hook();
      assert.deepEqual((await readSyncState("private-owner-key")).selfActors, ["private-actor"]);
      assert.equal(boardPostPersistHook({ kind: "none" }, "private-actor"), undefined);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Home closes summary, autopull, and board-status gates for a missing binding target", async () => {
  const topo = await makeTwoCloneTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-missing-home-"));
  try {
    const missing = path.join(topo.a.root, "missing-bound-bundle");
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: missing }));
    const publicKey = resolveBundleKey(topo.a.board);
    const before = await withHome(homeDir, async () => ({
      head: boardHead(topo.a),
      refs: git(topo.a.root, ["show-ref"]),
      docs: await readFile(path.join(topo.a.board, "tasks", "seed-one.md"), "utf8"),
      marker: await readMarker(publicKey),
      cache: await readCache(publicKey),
      state: await readSyncState(publicKey),
    }));
    let summaryCalled = false;
    let autopullCalled = false;
    let boardStatusCalled = false;
    let output = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => home(["--json"], {
      stdout: (line) => (output += line),
      summarizeBundle: async () => {
        summaryCalled = true;
        return null;
      },
      autoPull: async () => {
        autopullCalled = true;
        return "no-board";
      },
      loadBoardStatus: async () => {
        boardStatusCalled = true;
        return null;
      },
      loadWorkspaces: async () => [],
    })));
    assert.equal(summaryCalled, false, "missing binding target closes summary before cwd discovery");
    assert.equal(autopullCalled, false, "missing binding target closes Home autopull");
    assert.equal(boardStatusCalled, false, "missing binding target closes Home board status");
    const rendered = JSON.parse(output) as { getting_started?: string } & Record<string, unknown>;
    assert.match(rendered.getting_started ?? "", /project binding/);
    assert.match(rendered.getting_started ?? "", /missing-bound-bundle/);
    // An arbitrary missing directory is a genuinely new local-only target, not the checkout's
    // board path: Home renders the resolver's own recovery, the init scoped to exactly that path.
    const expected = await absentBindingHelp(topo.a.root);
    assert.ok((rendered.getting_started ?? "").endsWith(`recover with: ${expected}`), rendered.getting_started);
    assert.match(expected, /init --create-only --recipe none --dir .*missing-bound-bundle$/);
    const after = await withHome(homeDir, async () => ({
      head: boardHead(topo.a),
      refs: git(topo.a.root, ["show-ref"]),
      docs: await readFile(path.join(topo.a.board, "tasks", "seed-one.md"), "utf8"),
      marker: await readMarker(publicKey),
      cache: await readCache(publicKey),
      state: await readSyncState(publicKey),
    }));
    assert.deepEqual(after, before, "missing binding Home leaves the public board and state untouched");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

for (const boardRef of ["cached origin/board", "origin remote without a cached board ref"] as const) {
  test(`Home in a fresh bound clone (${boardRef}) recommends sync and keeps the missing-target gates closed`, async () => {
    const topo = await makeTwoCloneTopology({ provision: false });
    const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-fresh-home-"));
    try {
      await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
      if (boardRef === "origin remote without a cached board ref") {
        git(topo.a.root, ["update-ref", "-d", "refs/remotes/origin/board"]);
        assert.equal(gitTry(topo.a.root, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/board"]).status, 1);
      } else {
        git(topo.a.root, ["rev-parse", "--verify", "refs/remotes/origin/board"]);
      }
      const expected = await absentBindingHelp(topo.a.root);
      assert.match(expected, /\bsync$/, "fixture: the resolver's recovery for this state is sync");
      const refsBefore = git(topo.a.root, ["show-ref"]);

      let summaryCalled = false;
      let autopullCalled = false;
      let boardStatusCalled = false;
      let output = "";
      await withHome(homeDir, () => inDir(topo.a.root, () => home(["--json"], {
        stdout: (line) => (output += line),
        summarizeBundle: async () => {
          summaryCalled = true;
          return null;
        },
        autoPull: async () => {
          autopullCalled = true;
          return "no-board";
        },
        loadBoardStatus: async () => {
          boardStatusCalled = true;
          return null;
        },
        loadWorkspaces: async () => [],
      })));
      assert.equal(summaryCalled, false, "no bundle summary and no cwd fallback through an absent binding target");
      assert.equal(autopullCalled, false, "no autopull through an unproven binding");
      assert.equal(boardStatusCalled, false, "no Git board probe through an unproven binding");
      const rendered = JSON.parse(output) as { getting_started?: string; bundle?: unknown } & Record<string, unknown>;
      assert.equal(rendered.bundle, undefined);
      const gettingStarted = rendered.getting_started ?? "";
      assert.ok(gettingStarted.includes(topo.a.board), "names the bound target");
      assert.ok(gettingStarted.endsWith(`recover with: ${expected}`), gettingStarted);
      assert.doesNotMatch(orientation(rendered), /\binit\b/);
      assert.equal(existsSync(topo.a.board), false, "Home never provisions");
      assert.equal(git(topo.a.root, ["show-ref"]), refsBefore, "Home never fetches");
    } finally {
      await topo.cleanup();
      await rm(homeDir, { recursive: true, force: true });
    }
  });
}

test("Home in a fresh clone bound to the legacy board name recommends rebinding to the canonical path, then sync", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-legacy-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".agentstate-lite" }));
    const expected = await absentBindingHelp(topo.a.root);
    assert.match(expected, /set "bundle" in .*\.superbee\.json.* to "\.superbee", then run .*\bsync$/);
    let output = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => home(["--json"], {
      stdout: (line) => (output += line),
      loadWorkspaces: async () => [],
    })));
    const rendered = JSON.parse(output) as { getting_started?: string } & Record<string, unknown>;
    assert.ok((rendered.getting_started ?? "").endsWith(`recover with: ${expected}`), rendered.getting_started);
    assert.doesNotMatch(orientation(rendered), /\binit\b/);
    assert.equal(existsSync(path.join(topo.a.root, ".agentstate-lite")), false, "Home never creates the legacy target");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("session-start in a fresh bound clone renders sync recovery and never init advice", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-fresh-session-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    const expected = await absentBindingHelp(topo.a.root);
    let output = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => sessionStart(["--json", "--no-update-check"], {
      stdout: (line) => (output += line),
    })));
    const rendered = JSON.parse(output) as { getting_started?: string } & Record<string, unknown>;
    assert.ok((rendered.getting_started ?? "").endsWith(`recover with: ${expected}`), rendered.getting_started);
    assert.doesNotMatch(orientation(rendered), /\binit\b/);
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

/** The NOT_FOUND recovery a command gives, or undefined when it succeeds. */
async function recoveryOf(run: () => Promise<void>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (err) {
    const cliErr = err as { code?: string; help?: string };
    assert.equal(cliErr.code, "NOT_FOUND", String(err));
    return cliErr.help;
  }
}

/**
 * One agreement row per blocked bound-path state: every read, init, and orientation surface gives
 * the resolver's one recovery, and following it is exactly what sync can then complete.
 */
for (const state of ["empty directory", "regular file"] as const) {
  test(`a fresh clone whose own bound board path is ${state === "empty directory" ? "an" : "a"} ${state} gives one recovery on every surface`, async () => {
    const topo = await makeTwoCloneTopology({ provision: false });
    const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-blocked-home-"));
    try {
      await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
      if (state === "empty directory") await mkdir(topo.a.board);
      else await writeFile(topo.a.board, "not a bundle\n");
      const quiet = { stdout: () => {} };

      const expected = await recoveryOf(() => inDir(topo.a.root, () => status(["--json"], quiet)));
      assert.ok(expected, "status refuses instead of reporting an empty local bundle");
      if (state === "empty directory") {
        assert.match(expected, /^\S+(?: \S+)* sync$/, expected);
      } else {
        assert.match(expected, /\.superbee'? is not a directory — move it aside, then run \S+(?: \S+)* sync$/, expected);
      }
      assert.doesNotMatch(expected, /\binit\b/);
      for (const [name, run] of [
        ["bundle locate", () => bundleCommand(["locate", "--json"], quiet)],
        ["bare init", () => init(["--recipe", "none", "--json"], quiet)],
        ["list", () => list(["--json"], quiet)],
        ["doc write", () => docWrite(["notes/local", "--type", "Note", "--title", "Local", "--body", "x", "--actor", "test/a", "--json"], quiet)],
      ] as const) {
        assert.equal(await recoveryOf(() => inDir(topo.a.root, run)), expected, name);
      }

      for (const [name, run] of [
        ["home", (out: (s: string) => void) => home(["--json"], { stdout: out, loadWorkspaces: async () => [] })],
        ["session-start", (out: (s: string) => void) => sessionStart(["--json", "--no-update-check"], { stdout: out })],
      ] as const) {
        let output = "";
        await withHome(homeDir, () => inDir(topo.a.root, () => run((line) => (output += line))));
        const rendered = JSON.parse(output) as { getting_started?: string; bundle?: unknown } & Record<string, unknown>;
        assert.equal(rendered.bundle, undefined, `${name} does not present the blocked path as a bundle`);
        assert.ok((rendered.getting_started ?? "").endsWith(`recover with: ${expected}`), `${name}: ${rendered.getting_started}`);
        assert.doesNotMatch(orientation(rendered), /\binit\b|create the first doc/, name);
      }
      const setupView = await setupBundleRow(topo.a.root, homeDir);
      if (state === "empty directory") {
        // Nothing blocks the path: setup's board detection proposes the provisioning pull.
        assert.equal(setupView.bundle, "absent");
        assert.equal(setupView.row.command, "superbee sync --pull-only");
      } else {
        // The enum has no separate "blocked" value; a path that must move first reports unreadable.
        assert.equal(setupView.bundle, "unreadable");
        assert.equal(setupView.row.state, "blocked");
        assert.ok(setupView.row.reason.endsWith(`recover with: ${expected}`), setupView.row.reason);
      }
      assert.equal(existsSync(path.join(topo.a.board, "index.md")), false, "no surface created a divergent bundle");

      await withHome(homeDir, async () => {
        const runSync = async () => {
          let out = "";
          await inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true }));
          return JSON.parse(out) as { provisioned?: string };
        };
        if (state === "regular file") {
          // Sync reports the same recovery rather than recommending itself in a loop.
          assert.equal(await recoveryOf(async () => void (await runSync())), expected);
          await rm(topo.a.board);
        }
        const rec = await runSync();
        assert.match(rec.provisioned ?? "", /materialized from origin\/board/);
      });
      assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
      let statusOut = "";
      await inDir(topo.a.root, () => status(["--json"], { stdout: (line) => (statusOut += line) }));
      assert.ok((JSON.parse(statusOut) as { docs?: number }).docs! > 0, "status now reads the shared board");
    } finally {
      await topo.cleanup();
      await rm(homeDir, { recursive: true, force: true });
    }
  });
}

test("an empty bound directory in a checkout with no shared board stays a new local bundle", async () => {
  const topo = await makeGreenfieldTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-empty-unshared-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await mkdir(topo.a.board);
    // An origin exists but no board ref is known: nothing proves a shared board, so the empty
    // directory keeps its ordinary meaning instead of a sync that would report nothing to sync.
    let statusOut = "";
    await inDir(topo.a.root, () => status(["--json"], { stdout: (line) => (statusOut += line) }));
    assert.equal((JSON.parse(statusOut) as { docs?: number }).docs, 0);
    let output = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => home(["--json"], { stdout: (line) => (output += line), loadWorkspaces: async () => [] })));
    const rendered = JSON.parse(output) as { bundle?: { docs?: number; help?: string }; getting_started?: string };
    assert.equal(rendered.getting_started, undefined);
    assert.equal(rendered.bundle?.docs, 0);
    assert.match(rendered.bundle?.help ?? "", /create the first doc/);
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a regular file at an arbitrary bound path is moved aside before the scoped init", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    const target = path.join(topo.a.root, "kb");
    await writeFile(target, "not a bundle\n");
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: "kb" }));
    const help = await recoveryOf(() => inDir(topo.a.root, () => status(["--json"], { stdout: () => {} })));
    assert.match(help ?? "", /kb'? is not a directory — move it aside, then run \S+(?: \S+)* init --create-only --recipe none --dir \S*kb'?$/, help);
  } finally {
    await topo.cleanup();
  }
});

/** A provisioned clone committing a binding to its own board path, plus a linked worktree of it. */
async function makeLinkedWorktree(topo: Awaited<ReturnType<typeof makeTwoCloneTopology>>): Promise<{ root: string; board: string }> {
  await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
  git(topo.a.root, ["add", ".superbee.json"]);
  git(topo.a.root, ["commit", "-m", "bind the project board"]);
  const root = path.join(topo.dir, "linked");
  git(topo.a.root, ["worktree", "add", "-b", "feature", root]);
  return { root, board: path.join(root, ".superbee") };
}

for (const state of ["absent", "empty directory"] as const) {
  test(`a linked worktree whose bound board path is ${state} is unsupported on every surface, and sync creates nothing`, async () => {
    const topo = await makeTwoCloneTopology();
    const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-linked-worktree-home-"));
    try {
      const linked = await makeLinkedWorktree(topo);
      if (state === "empty directory") await mkdir(linked.board);
      const quiet = { stdout: () => {} };
      const refsBefore = git(topo.a.root, ["show-ref"]);

      const expected = await recoveryOf(() => inDir(linked.root, () => status(["--json"], quiet)));
      assert.ok(expected);
      assert.match(expected, /^run \S+(?: \S+)* from the main checkout at /, expected);
      assert.ok(expected.endsWith(`from the main checkout at ${topo.a.root}, or pass --dir ${topo.a.board}`), expected);
      for (const [name, run] of [
        ["bundle locate", () => bundleCommand(["locate", "--json"], quiet)],
        ["bare init", () => init(["--recipe", "none", "--json"], quiet)],
        ["list", () => list(["--json"], quiet)],
        ["doc write", () => docWrite(["notes/local", "--type", "Note", "--title", "Local", "--body", "x", "--actor", "test/a", "--json"], quiet)],
      ] as const) {
        assert.equal(await recoveryOf(() => inDir(linked.root, run)), expected, name);
      }
      let homeOut = "";
      await withHome(homeDir, () => inDir(linked.root, () => home(["--json"], { stdout: (line) => (homeOut += line), loadWorkspaces: async () => [] })));
      const rendered = JSON.parse(homeOut) as { getting_started?: string } & Record<string, unknown>;
      assert.ok((rendered.getting_started ?? "").endsWith(`recover with: ${expected}`), rendered.getting_started);
      assert.doesNotMatch(rendered.getting_started ?? "", / sync$/, "never a bare sync");
      assert.doesNotMatch(orientation(rendered), /create the first doc/);

      const setupView = await setupBundleRow(linked.root, homeDir);
      assert.equal(setupView.bundle, "unreadable");
      assert.ok(setupView.row.reason.endsWith(`recover with: ${expected}`), setupView.row.reason);

      // Sync gives the same recovery, twice, without creating anything or touching any ref.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const help = await withHome(homeDir, () => recoveryOf(() => inDir(linked.root, () => sync(["--json"], { stdout: () => {}, hookInstalled: () => true }))));
        assert.equal(help, expected, `sync attempt ${attempt + 1}`);
      }
      assert.equal(existsSync(linked.board), state === "empty directory");
      assert.equal(git(topo.a.root, ["show-ref"]), refsBefore);

      // Following the recovery reaches the shared board from the linked worktree.
      let statusOut = "";
      await inDir(linked.root, () => status(["--json", "--dir", topo.a.board], { stdout: (line) => (statusOut += line) }));
      assert.ok((JSON.parse(statusOut) as { docs?: number }).docs! > 0);
      let syncOut = "";
      await withHome(homeDir, () => inDir(linked.root, () => sync(["--json", "--dir", topo.a.board], { stdout: (line) => (syncOut += line), hookInstalled: () => true })));
      assert.ok(JSON.parse(syncOut), "sync through the named board checkout succeeds");
    } finally {
      await topo.cleanup();
      await rm(homeDir, { recursive: true, force: true });
    }
  });
}

test("sync --establish from a linked worktree refuses before pushing anything and leaves the bundle untouched", async () => {
  const topo = await makeGreenfieldTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-linked-establish-home-"));
  try {
    const linked = await makeLinkedWorktree(topo);
    const quiet = { stdout: () => {} };
    await inDir(linked.root, () => init(["--create-only", "--recipe", "none", "--dir", ".superbee", "--json"], quiet));
    await inDir(linked.root, () => docWrite(["notes/local", "--type", "Note", "--title", "Local", "--body", "x", "--actor", "test/a", "--json"], quiet));
    await withHome(homeDir, () => assert.rejects(
      () => inDir(linked.root, () => sync(["--establish", "--yes", "--json"], { stdout: () => {}, hookInstalled: () => true })),
      (err: unknown) => {
        const cliErr = err as { code?: string; message: string; help?: string };
        assert.equal(cliErr.code, "CONFLICT");
        assert.equal(cliErr.message, "Superbee boards are not supported inside a linked git worktree; nothing was published or moved");
        assert.ok((cliErr.help ?? "").endsWith(`from the main checkout at ${topo.a.root}, or pass --dir ${topo.a.board}`), cliErr.help);
        return true;
      },
    ));
    assert.equal(git(topo.a.root, ["ls-remote", "origin", "refs/heads/board"]).trim(), "", "nothing was pushed");
    assert.notEqual(gitTry(topo.a.root, ["rev-parse", "--verify", "--quiet", "refs/heads/board"]).status, 0, "no local board branch");
    assert.ok(existsSync(path.join(linked.board, "index.md")), "the plain bundle is untouched");
    assert.ok(existsSync(path.join(linked.board, "notes", "local.md")), "its doc is untouched");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a submodule is not a linked worktree: its bound board provisions normally", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-submodule-home-"));
  try {
    const superRoot = path.join(topo.dir, "super");
    git(topo.dir, ["init", "-b", "main", "super"]);
    git(superRoot, ["-c", "protocol.file.allow=always", "submodule", "add", topo.origin, "sub"]);
    const sub = path.join(superRoot, "sub");
    await writeFile(path.join(sub, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    const help = await recoveryOf(() => inDir(sub, () => status(["--json"], { stdout: () => {} })));
    assert.match(help ?? "", /^\S+(?: \S+)* sync$/, help);
    let out = "";
    await withHome(homeDir, () => inDir(sub, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true })));
    assert.match((JSON.parse(out) as { provisioned?: string }).provisioned ?? "", /materialized from origin\/board/);
    assert.equal(git(path.join(sub, ".superbee"), ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a primary checkout whose board directory was deleted is told to prune, and sync then re-provisions", async () => {
  const topo = await makeTwoCloneTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-primary-missing-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await rm(topo.a.board, { recursive: true, force: true });
    const quiet = { stdout: () => {} };
    const expected = await recoveryOf(() => inDir(topo.a.root, () => status(["--json"], quiet)));
    assert.match(expected ?? "", /registered to a worktree at \S+ that no longer exists — run git worktree prune, then \S+(?: \S+)* sync$/, expected);
    const syncHelp = await withHome(homeDir, () => recoveryOf(() => inDir(topo.a.root, () => sync(["--json"], { stdout: () => {}, hookInstalled: () => true }))));
    assert.equal(syncHelp, expected, "sync gives the same recovery instead of a raw rev-parse failure");
    git(topo.a.root, ["worktree", "prune"]);
    let out = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true })));
    assert.match((JSON.parse(out) as { provisioned?: string }).provisioned ?? "", /materialized/);
    assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a tracked placeholder at the bound board path gets one untrack recovery from the resolver, setup, and sync", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-tracked-placeholder-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await mkdir(topo.a.board);
    await writeFile(path.join(topo.a.board, ".gitkeep"), "");
    git(topo.a.root, ["add", "-f", ".superbee/.gitkeep"]);
    git(topo.a.root, ["commit", "-m", "track a placeholder"]);
    const expected = await recoveryOf(() => inDir(topo.a.root, () => status(["--json"], { stdout: () => {} })));
    assert.match(expected ?? "", /^git rm -r -- \.superbee && git commit -m '[^']+' -- \.superbee, then re-run sync$/, expected);
    const setupView = await setupBundleRow(topo.a.root, homeDir);
    assert.equal(setupView.bundle, "unreadable");
    assert.ok(setupView.row.reason.endsWith(`recover with: ${expected}`), setupView.row.reason);
    await withHome(homeDir, () => assert.rejects(
      () => inDir(topo.a.root, () => sync(["--json"], { stdout: () => {}, hookInstalled: () => true })),
      (err: unknown) => {
        const cliErr = err as { help?: string; message: string };
        assert.equal(cliErr.help, expected);
        assert.doesNotMatch(cliErr.message, /re-added|cleanup/);
        return true;
      },
    ));
    assert.ok(existsSync(path.join(topo.a.board, ".gitkeep")), "the tracked placeholder is untouched");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("an empty bound directory with only a local, unpublished board branch is not described as a shared board", async () => {
  const topo = await makeGreenfieldTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-local-board-home-"));
  try {
    git(topo.a.root, ["branch", "board"]);
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await mkdir(topo.a.board);
    let message = "";
    await assert.rejects(() => inDir(topo.a.root, () => status(["--json"], { stdout: () => {} })), (err: unknown) => {
      const cliErr = err as { code?: string; message: string; help?: string };
      assert.equal(cliErr.code, "NOT_FOUND");
      assert.match(cliErr.help ?? "", /^\S+(?: \S+)* sync$/);
      message = cliErr.message;
      return true;
    });
    assert.match(message, /has a local 'board' branch that is not checked out there yet/);
    assert.doesNotMatch(message, /shares a board/);
    // Sync owns the next step: explicit publication, not another sync.
    await withHome(homeDir, () => assert.rejects(
      () => inDir(topo.a.root, () => sync(["--json"], { stdout: () => {}, hookInstalled: () => true })),
      (err: unknown) => (err as { code?: string }).code === "NO_UPSTREAM" && /sync --establish/.test((err as { help?: string }).help ?? ""),
    ));
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a dangling symlink at the bound board path is moved aside, not handed to an init that refuses it", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-dangling-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await symlink(path.join(topo.dir, "nowhere"), topo.a.board);
    const expected = await recoveryOf(() => inDir(topo.a.root, () => status(["--json"], { stdout: () => {} })));
    assert.match(expected ?? "", /\.superbee'? is a symlink that does not resolve to a directory — move it aside, then run \S+(?: \S+)* sync$/, expected);
    assert.doesNotMatch(expected ?? "", /\binit\b/);
    const setupView = await setupBundleRow(topo.a.root, homeDir);
    assert.equal(setupView.bundle, "unreadable");
    assert.ok(setupView.row.reason.endsWith(`recover with: ${expected}`), setupView.row.reason);
    await rm(topo.a.board);
    let out = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true })));
    assert.match((JSON.parse(out) as { provisioned?: string }).provisioned ?? "", /materialized from origin\/board/);
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("an unreadable bound directory reports a permission recovery instead of a raw EACCES", { skip: process.getuid?.() === 0 }, async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await mkdir(topo.a.board);
    await chmod(topo.a.board, 0o000);
    await assert.rejects(() => inDir(topo.a.root, () => status(["--json"], { stdout: () => {} })), (err: unknown) => {
      const cliErr = err as { code?: string; message: string; help?: string };
      assert.equal(cliErr.code, "RUNTIME");
      assert.match(cliErr.message, /is not readable — from project binding/);
      assert.match(cliErr.help ?? "", /^restore read access to /);
      return true;
    });
  } finally {
    await chmod(topo.a.board, 0o755).catch(() => {});
    await topo.cleanup();
  }
});

test("a bound board directory holding only placeholder files is empty for every surface and sync alike", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-placeholder-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    await mkdir(topo.a.board);
    await writeFile(path.join(topo.a.board, ".DS_Store"), "");
    await writeFile(path.join(topo.a.board, ".gitkeep"), "");
    const expected = await recoveryOf(() => inDir(topo.a.root, () => status(["--json"], { stdout: () => {} })));
    assert.match(expected ?? "", /^\S+(?: \S+)* sync$/, "not opened as an empty local bundle");
    let out = "";
    await withHome(homeDir, () => inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true })));
    assert.match((JSON.parse(out) as { provisioned?: string }).provisioned ?? "", /materialized from origin\/board/);
    assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

for (const state of ["empty directory", "linked worktree"] as const) {
  test(`home runs no network Git command for a bound board path in the ${state} state`, async () => {
    const topo = await makeTwoCloneTopology({ provision: state === "linked worktree" });
    const temp = await mkdtemp(path.join(tmpdir(), "superbee-home-no-network-"));
    try {
      let cwd = topo.a.root;
      if (state === "linked worktree") {
        cwd = (await makeLinkedWorktree(topo)).root;
      } else {
        await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
        await mkdir(topo.a.board);
      }
      const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
      assert.ok(realGit, "git is on PATH");
      const shimDir = path.join(temp, "bin");
      const log = path.join(temp, "git.log");
      await mkdir(shimDir);
      await writeFile(path.join(shimDir, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
      await chmod(path.join(shimDir, "git"), 0o755);
      const homeDir = path.join(temp, "home");
      await mkdir(homeDir);
      const run = spawnSync(process.execPath, [BUILT_CLI, "home", "--json"], {
        cwd,
        env: {
          ...process.env,
          HOME: homeDir,
          PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
          SUPERBEE_NO_UPDATE_CHECK: "1",
        },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, `home stdout=${run.stdout} stderr=${run.stderr}`);
      assert.match((JSON.parse(run.stdout) as { getting_started?: string }).getting_started ?? "", /recover with:/);
      const calls = existsSync(log) ? (await readFile(log, "utf8")).split("\n").filter(Boolean) : [];
      assert.ok(calls.length > 0, "the shim observed home's local Git probes");
      const network = calls.filter((line) => /(?:^|\s)(?:fetch|ls-remote|pull|push|clone|remote update)(?:\s|$)/.test(line));
      assert.deepEqual(network, [], "home stays network-free");
    } finally {
      await topo.cleanup();
      await rm(temp, { recursive: true, force: true });
    }
  });
}

test("a fresh clone whose binding names its own conventional board provisions from origin/board through bare sync", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-fresh-clone-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));
    assert.equal(existsSync(topo.a.board), false, "fixture: the fresh clone has no local board yet");
    const originHead = git(topo.a.root, ["rev-parse", "origin/board"]).trim();

    // Before provisioning, the absent target's recovery points at sync — never at a replacement init.
    await assert.rejects(
      () => inDir(topo.a.root, () => list(["--json"], { stdout: () => {} })),
      (err: unknown) => {
        const cliErr = err as { code?: string; help?: string; message: string };
        assert.equal(cliErr.code, "NOT_FOUND");
        assert.match(cliErr.message, /from project binding/);
        assert.match(cliErr.help ?? "", /\bsync$/);
        assert.doesNotMatch(cliErr.help ?? "", /init --create-only/);
        return true;
      },
    );

    await withHome(homeDir, async () => {
      let out = "";
      await inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true }));
      const rec = JSON.parse(out) as { provisioned?: string; sync?: string; home?: string };
      assert.match(rec.provisioned ?? "", /materialized from origin\/board/);
      assert.equal(rec.home, "git", "the first sync, which provisions the board, reports a Git board");
      assert.equal(rec.provisioned?.startsWith(topo.a.board), true, "provisioned exactly the bound path");
      assert.equal(rec.sync, "already up to date");
      assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
      assert.equal(boardHead(topo.a), originHead);

      const route = await inDir(topo.a.root, () => resolveLocalBundleRoute(undefined));
      assert.equal(route.kind, "bound-board", "the provisioned target now routes through its proven owner");

      let again = "";
      await inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (again += line), hookInstalled: () => true }));
      assert.deepEqual(JSON.parse(again), { sync: "already up to date", schema_version: 2, home: "git", sent: 0, received: 0, conflicts: 0, held: 0, next: [] });
    });
    assert.equal(existsSync(topo.b.board), false, "the sibling clone is never touched");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("own-checkout symlink routes cannot provision an absent board or establish a plain bundle", async () => {
  for (const populated of [false, true]) {
    const topo = await makeTwoCloneTopology({ provision: false });
    const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-own-alias-home-"));
    try {
      const direct = path.join(topo.a.root, "alias");
      const ancestor = path.join(topo.a.root, "ancestor");
      await symlink(topo.a.root, direct, "dir");
      await symlink(path.dirname(topo.a.root), ancestor, "dir");
      if (populated) await initPlainBundleDir(topo.a);
      const before = git(topo.origin, ["rev-parse", "board"]).trim();
      const ignoreBefore = await readFile(path.join(topo.a.root, ".gitignore"), "utf8");
      for (const target of [path.join(direct, ".superbee"), path.join(ancestor, path.basename(topo.a.root), ".superbee")]) {
        await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: target }));
        await withHome(homeDir, async () => {
          for (const flags of [["--json"], ["--establish", "--json"]]) {
            let out = "";
            const run = () => inDir(topo.a.root, () => sync(flags, { stdout: (line) => (out += line), hookInstalled: () => true }));
            if (populated) {
              await run();
              assert.deepEqual(JSON.parse(out), { sync: "nothing to sync", schema_version: 2, home: "local", sent: 0, received: 0, conflicts: 0, held: 0, next: [] });
            } else {
              await assert.rejects(run, (err: unknown) => (err as { code?: string }).code === "NOT_FOUND");
            }
          }
        });
        assert.equal(existsSync(topo.a.board), populated, "no board directory was created");
        assert.equal(existsSync(path.join(topo.a.board, ".git")), false, "no worktree was created");
        assert.equal(gitTry(topo.a.root, ["rev-parse", "--verify", "refs/heads/board"]).status, 128);
        assert.equal(git(topo.origin, ["rev-parse", "board"]).trim(), before);
        assert.equal(await readFile(path.join(topo.a.root, ".gitignore"), "utf8"), ignoreBefore);
      }
    } finally {
      await topo.cleanup();
      await rm(homeDir, { recursive: true, force: true });
    }
  }
});

test("an absent legacy binding to a shared board explains canonical rebinding without creating a replacement", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-legacy-clone-home-"));
  try {
    const bindingFile = path.join(topo.a.root, ".superbee.json");
    const bindingBytes = JSON.stringify({ bundle: ".agentstate-lite" });
    await writeFile(bindingFile, bindingBytes);
    const originHead = git(topo.origin, ["rev-parse", "board"]).trim();
    await withHome(homeDir, async () => {
      for (const command of [list, sync]) {
        await assert.rejects(
          () => inDir(topo.a.root, () => command(["--json"], { stdout: () => {} })),
          (err: unknown) => {
            const cliErr = err as { code?: string; help?: string };
            assert.equal(cliErr.code, "NOT_FOUND");
            assert.match(cliErr.help ?? "", /set.*bundle.*\.superbee/);
            assert.match(cliErr.help ?? "", /then run .*sync$/);
            assert.doesNotMatch(cliErr.help ?? "", /init --create-only/);
            return true;
          },
        );
      }
      assert.equal(await readFile(bindingFile, "utf8"), bindingBytes, "guidance never rewrites the binding");
      assert.equal(existsSync(topo.a.board), false);
      assert.equal(existsSync(path.join(topo.a.root, ".agentstate-lite")), false);
      // Follow the described recovery explicitly, then check the same shared content is joined.
      await writeFile(bindingFile, JSON.stringify({ bundle: ".superbee" }));
      await inDir(topo.a.root, () => sync(["--json"], { stdout: () => {}, hookInstalled: () => true }));
      assert.equal(boardHead(topo.a), originHead);
      assert.equal(existsSync(path.join(topo.a.root, ".agentstate-lite")), false);
    });
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("an existing legacy bound board syncs without moving to the canonical directory", async () => {
  const topo = await makeTwoCloneTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-existing-legacy-home-"));
  try {
    const legacy = path.join(topo.a.root, ".agentstate-lite");
    git(topo.a.root, ["worktree", "move", topo.a.board, legacy]);
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".agentstate-lite" }));
    await withHome(homeDir, async () => {
      let out = "";
      await inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true }));
      assert.deepEqual(JSON.parse(out), { sync: "already up to date", schema_version: 2, home: "git", sent: 0, received: 0, conflicts: 0, held: 0, next: [] });
    });
    assert.equal(existsSync(topo.a.board), false);
    assert.equal(existsSync(path.join(legacy, ".git")), true);
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("absent own bindings with an origin but no cached board ref recommend checking sharing before init", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  try {
    git(topo.a.root, ["update-ref", "-d", "refs/remotes/origin/board"]);
    git(topo.a.root, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    for (const remote of [topo.origin, path.join(topo.dir, "unavailable-origin.git")]) {
      git(topo.a.root, ["remote", "set-url", "origin", remote]);
      for (const bundle of [".superbee", ".agentstate-lite"]) {
        await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle }));
        await assert.rejects(
          () => inDir(topo.a.root, () => list(["--json"], { stdout: () => {} })),
          (err: unknown) => {
            const cliErr = err as { code?: string; help?: string };
            assert.equal(cliErr.code, "NOT_FOUND");
            assert.match(cliErr.help ?? "", /\bsync$/);
            assert.doesNotMatch(cliErr.help ?? "", /init --create-only/);
            if (bundle === ".agentstate-lite") assert.match(cliErr.help ?? "", /set.*bundle.*\.superbee/);
            return true;
          },
        );
        assert.notEqual(gitTry(topo.a.root, ["rev-parse", "--verify", "refs/remotes/origin/board"]).status, 0, "read-side help never fetches");
        assert.equal(existsSync(topo.a.board), false);
        assert.equal(existsSync(path.join(topo.a.root, ".agentstate-lite")), false);
      }
    }
  } finally {
    await topo.cleanup();
  }
});

test("a local-only bundle at its own conventional bound path is routed to establishment, not 'nothing to sync'", async () => {
  const topo = await makeGreenfieldTopology();
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-greenfield-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: ".superbee" }));

    // No origin, no board and no folder: the absent-target recovery may recommend local creation.
    git(topo.a.root, ["remote", "remove", "origin"]);
    await assert.rejects(
      () => inDir(topo.a.root, () => list(["--json"], { stdout: () => {} })),
      (err: unknown) => {
        const cliErr = err as { code?: string; help?: string };
        assert.equal(cliErr.code, "NOT_FOUND");
        assert.match(cliErr.help ?? "", /init --create-only --recipe none --dir/);
        return true;
      },
    );

    git(topo.a.root, ["remote", "add", "origin", topo.origin]);
    await initPlainBundleDir(topo.a);
    await withHome(homeDir, async () => {
      let out = "";
      await inDir(topo.a.root, () => sync(["--json"], { stdout: (line) => (out += line), hookInstalled: () => true }));
      const rec = JSON.parse(out) as { sync?: string; note?: string };
      assert.equal(rec.sync, SYNC_LOCAL_ONLY_MESSAGE);
      assert.match(rec.note ?? "", /--establish/);

      let established = "";
      await inDir(topo.a.root, () => sync(["--establish", "--json"], { stdout: (line) => (established += line), hookInstalled: () => true }));
      assert.match(established, /establish/);
      assert.equal(gitTry(topo.a.root, ["rev-parse", "--verify", "--quiet", "origin/board"]).status, 0, "origin received the board");
      assert.equal(git(topo.a.board, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "board");
    });
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("a binding naming another project's conventional path never provisions the invoking checkout", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const homeDir = await mkdtemp(path.join(tmpdir(), "superbee-bound-foreign-home-"));
  try {
    await writeFile(path.join(topo.a.root, ".superbee.json"), JSON.stringify({ bundle: topo.b.board }));
    await withHome(homeDir, async () => {
      await assert.rejects(
        () => inDir(topo.a.root, () => sync(["--json"], { stdout: () => {}, hookInstalled: () => true })),
        (err: unknown) => (err as { code?: string }).code === "NOT_FOUND",
      );
    });
    assert.equal(existsSync(topo.a.board), false, "the invoking checkout's board was not provisioned");
    assert.equal(existsSync(topo.b.board), false, "the foreign target was not provisioned either");
  } finally {
    await topo.cleanup();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("architecture keeps validation read-only and recovery explicit-sync-only", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const [bundle, owner, recovery, attribution, autopull, sessionStart, home, syncSource] = await Promise.all([
    readFile(path.join(root, "src", "bundle.ts"), "utf8"),
    readFile(path.join(root, "src", "bound-board-owner.ts"), "utf8"),
    readFile(path.join(root, "src", "bound-board-recovery.ts"), "utf8"),
    readFile(path.join(root, "src", "board-attribution.ts"), "utf8"),
    readFile(path.join(root, "src", "autopull.ts"), "utf8"),
    readFile(path.join(root, "src", "commands", "session-start.ts"), "utf8"),
    readFile(path.join(root, "src", "commands", "home.ts"), "utf8"),
    readFile(path.join(root, "src", "commands", "sync", "orchestrate.ts"), "utf8"),
  ]);
  assert.match(bundle, /validateBoundBoardOwner/);
  for (const source of [autopull, sessionStart, home, syncSource]) assert.doesNotMatch(source, /validateBoundBoardOwner/);
  assert.doesNotMatch(owner, /WeakMap/);
  assert.doesNotMatch(owner, /abortStaleRebase/);
  assert.match(recovery, /abortStaleRebase/);
  for (const source of [bundle, attribution, autopull, sessionStart, home]) {
    assert.doesNotMatch(source, /bound-board-recovery|recoverBoundBoardOwner/);
  }
  assert.match(syncSource, /recoverBoundBoardOwner/);
  assert.doesNotMatch(attribution, /import .*resolveBundleKey|process\.cwd\(/);
  assert.match(attribution, /stateKey/);
  assert.equal(existsSync(path.join(root, "src", "bound-board-owner.ts")), true);
});
