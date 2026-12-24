// `sync --inspect` and `sync --resolve take|revise` on a Git board, over its converge-and-export
// flow. The converge itself is pinned in sync-conflict.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { settleAsPrinted } from "./support/printed-steps.js";
import { withIsolatedUserEnv } from "./support/user-env.js";

import { sync } from "../src/commands/sync.js";
import { shownCopy } from "./support/shown-copy.js";
import { doc } from "../src/commands/doc.js";
import { CliError } from "../src/errors.js";
import { bundleKey, syncExportsDir } from "../src/cursor.js";
import {
  deleteBoardDoc,
  git,
  makeTwoCloneTopology,
  modifyBoardDoc,
  readBoardFile,
  writeBoardDoc,
  type TwoCloneTopology,
} from "../../board-git/test/git-harness.js";

interface RunResult {
  out: string;
  err?: CliError;
}

async function runSync(home: string, argv: string[]): Promise<RunResult> {
  const out: string[] = [];
  try {
    await withIsolatedUserEnv(home, () => sync(argv, { stdout: (text: string) => void out.push(text) }));
    return { out: out.join("") };
  } catch (err) {
    if (err instanceof CliError) return { out: out.join(""), err };
    throw err;
  }
}

async function runDoc(home: string, argv: string[]): Promise<RunResult> {
  const out: string[] = [];
  try {
    await withIsolatedUserEnv(home, () => doc(argv, { stdout: (text: string) => void out.push(text) }));
    return { out: out.join("") };
  } catch (err) {
    if (err instanceof CliError) return { out: out.join(""), err };
    throw err;
  }
}

function exportPathFor(topo: TwoCloneTopology, home: string, relPath: string): string {
  return path.join(syncExportsDir(bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.b.board }), home), relPath);
}

/** Write a file again from its saved copy, making its folder when Git removed it. */
async function writeAgain(file: string, saved: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, await readFile(saved));
}

/** A converged conflict on tasks/seed-one: A's version on the board, B's saved aside. */
async function conflicted(options: { teammateRetitles?: boolean } = {}): Promise<{ topo: TwoCloneTopology; homeA: string; homeB: string; conflictHelp?: string; cleanup: () => Promise<void> }> {
  const topo = await makeTwoCloneTopology();
  const homeA = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-a-"));
  const homeB = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-b-"));
  await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Seed one\n\nA's half.\n", ...(options.teammateRetitles === false ? {} : { frontmatter: { title: "Seed one (A)" } }) });
  const aSync = await runSync(homeA, ["--dir", topo.a.root]);
  assert.equal(aSync.err, undefined, aSync.err?.message);
  await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB's half.\n" });
  const bSync = await runSync(homeB, ["--dir", topo.b.root]);
  assert.equal(bSync.err?.exitCode, 5, "the plain sync converges exactly as before");
  return {
    topo,
    homeA,
    homeB,
    conflictHelp: bSync.err?.help,
    cleanup: async () => {
      await topo.cleanup();
      await rm(homeA, { recursive: true, force: true });
      await rm(homeB, { recursive: true, force: true });
    },
  };
}

test("--inspect shows your saved version and the teammate's, and --inspect <id> is its alias", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const shown = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--dir", topo.b.root, "--json"]);
    assert.equal(shown.err, undefined, shown.err?.message);
    const record = JSON.parse(shown.out) as Record<string, any>;
    assert.equal(record.conflict, "tasks/seed-one");
    assert.equal(record.reason, "changed_remotely");
    assert.match(record.local.content, /B's half/);
    assert.equal(record.local.saved_at, exportPathFor(topo, homeB, "tasks/seed-one.md"));
    assert.match(record.remote.content, /A's half/);
    assert.deepEqual(record.frontmatter_differs, ["title"]);
    assert.deepEqual(Object.keys(record.choices), ["take", "revise"]);
    assert.equal(record.help.length, 3, "take, revise and the sync that shares it");

    const alias = await runSync(homeB, ["--inspect", "tasks/seed-one", "--dir", topo.b.root, "--json"]);
    assert.deepEqual(JSON.parse(alias.out), record);

    // TOON by default, like every other command.
    const toon = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--dir", topo.b.root]);
    assert.match(toon.out, /^conflict: tasks\/seed-one/m);

    // Inspecting changes nothing: the saved copy and the board stay put.
    assert.ok(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.md")));
    assert.equal(git(topo.b.board, ["status", "--porcelain"]), "");
  } finally {
    await cleanup();
  }
});

test("--inspect --out writes the teammate's version whole, and refuses a path inside the bundle", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const out = path.join(homeB, "theirs.md");
    const written = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--out", out, "--dir", topo.b.root, "--json"]);
    assert.equal(written.err, undefined, written.err?.message);
    assert.equal(await readFile(out, "utf8"), git(topo.b.board, ["show", "refs/remotes/origin/board:tasks/seed-one.md"]));

    const inside = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--out", path.join(topo.b.board, "theirs.md"), "--dir", topo.b.root]);
    assert.equal(inside.err?.code, "USAGE");
    assert.equal(existsSync(path.join(topo.b.board, "theirs.md")), false);
  } finally {
    await cleanup();
  }
});

test("--resolve take keeps the teammate's version, discards the saved copy, and has nothing to push", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const before = await readBoardFile(topo.b, "tasks/seed-one.md");
    const taken = await runSync(homeB, ["--resolve", "take", "--doc", "tasks/seed-one", "--copy", await shownCopy(runSync, homeB, "tasks/seed-one", topo.b.root), "--dir", topo.b.root, "--json"]);
    assert.equal(taken.err, undefined, taken.err?.message);
    const record = JSON.parse(taken.out) as Record<string, any>;
    assert.equal(record.choice, "take");
    assert.equal(record.file_state, "unchanged");
    assert.equal(record.sent, false);
    assert.deepEqual(record.help, []);
    assert.equal(await readBoardFile(topo.b, "tasks/seed-one.md"), before);
    assert.equal(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.md")), false);
    assert.equal(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.body.md")), false);

    // The conflict is settled: a second inspect has nothing to show.
    const again = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--dir", topo.b.root]);
    assert.equal(again.err?.code, "NOT_FOUND");
  } finally {
    await cleanup();
  }
});

test("editing the document as --inspect says, then its commands, puts your version in and shares it", async () => {
  const { topo, homeA, homeB, conflictHelp, cleanup } = await conflicted({ teammateRetitles: false });
  try {
    const shown = await settleAsPrinted(homeB, conflictHelp!, (record) => runDoc(homeB, ["update", "tasks/seed-one", "--body-file", record.local.saved_body, "--dir", topo.b.board]));
    assert.equal(shown.remote.file, path.join(topo.b.board, "tasks/seed-one.md"), "the teammate's version is the file in the folder");
    assert.equal(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.md")), false);
    assert.match(git(topo.origin, ["show", "board:tasks/seed-one.md"]), /B's half/);
    const pulled = await runSync(homeA, ["--dir", topo.a.root, "--pull-only"]);
    assert.equal(pulled.err, undefined, pulled.err?.message);
  } finally {
    await cleanup();
  }
});

test("--resolve revise records the document as it was edited, and the next sync pushes it", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const merged = path.join(homeB, "merged.md");
    await writeFile(merged, "# Seed one\n\nA's half.\n\nB's half.\n");
    const edited = await runDoc(homeB, ["update", "tasks/seed-one", "--body-file", merged, "--dir", topo.b.board]);
    assert.equal(edited.err, undefined, edited.err?.message);

    const revised = await runSync(homeB, ["--resolve", "revise", "--doc", "tasks/seed-one", "--copy", await shownCopy(runSync, homeB, "tasks/seed-one", topo.b.root), "--dir", topo.b.root, "--json"]);
    assert.equal(revised.err, undefined, revised.err?.message);
    const record = JSON.parse(revised.out) as Record<string, any>;
    assert.equal(record.choice, "revise");
    assert.equal(record.file_state, "unchanged");
    assert.equal(record.help.length, 1, "the edited document is waiting to push");

    const pushed = await runSync(homeB, ["--dir", topo.b.root]);
    assert.equal(pushed.err, undefined, pushed.err?.message);
    const origin = git(topo.origin, ["show", "board:tasks/seed-one.md"]);
    assert.match(origin, /A's half/);
    assert.match(origin, /B's half/);
  } finally {
    await cleanup();
  }
});

test("a document the teammate deleted is written again, recorded and shared", async () => {
  const topo = await makeTwoCloneTopology();
  const homeA = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-a-"));
  const homeB = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-b-"));
  try {
    await deleteBoardDoc(topo.a, "tasks/seed-one");
    assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB kept working.\n" });
    const conflict = await runSync(homeB, ["--dir", topo.b.root]);
    assert.equal(conflict.err?.exitCode, 5);

    const shown = await settleAsPrinted(homeB, conflict.err!.help!, (record) => writeAgain(path.join(topo.b.board, "tasks/seed-one.md"), record.local.saved_at));
    assert.equal(shown.reason, "deleted_remotely");
    assert.equal(shown.remote.deleted, true);
    assert.equal(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.md")), false);
    assert.match(git(topo.origin, ["show", "board:tasks/seed-one.md"]), /B kept working/);
  } finally {
    await topo.cleanup();
    await rm(homeA, { recursive: true, force: true });
    await rm(homeB, { recursive: true, force: true });
  }
});

test("conflict verbs refuse cleanly: no saved conflict, bad arguments, and hosted-only verbs", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const none = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-two", "--dir", topo.b.root]);
    assert.equal(none.err?.code, "NOT_FOUND");
    assert.ok(none.err?.help, "a refusal names the next step");

    for (const argv of [
      ["--inspect"],
      ["--resolve", "take"],
      ["--resolve", "merge", "--doc", "tasks/seed-one"],
      ["--doc", "tasks/seed-one"],
      ["--inspect", "--doc", "tasks/seed-one", "--resolve", "take"],
      ["--resolve", "take", "--doc", "tasks/seed-one", "--out", "x.md"],
      ["--inspect", "--doc", "tasks/seed-one", "--pull-only"],
      ["--inspect", "--doc", "log"],
    ]) {
      const refused = await runSync(homeB, [...argv, "--dir", topo.b.root]);
      assert.equal(refused.err?.code, "USAGE", argv.join(" "));
    }
    const hostedOnly = await runSync(homeB, ["--restore-deletes", "--dir", topo.b.root]);
    assert.equal(hostedOnly.err?.code, "USAGE");
    assert.match(hostedOnly.err!.message, /^--restore-deletes is not applicable in a git bundle/);
    assert.deepEqual(hostedOnly.err!.details, { reason: "not_applicable", home: "git", flags: ["--restore-deletes"] });
    assert.match(hostedOnly.err!.help ?? "", /sync --help$/);

    const id = "tasks/seed-one";
    for (const [input, argv] of Object.entries({
      "--show-incoming": ["--show-incoming", id, "--body-out", path.join(homeB, "body.md")],
      "--resolve keep": ["--resolve", "keep", "--doc", id],
    })) {
      const retired = await runSync(homeB, [...argv, "--dir", topo.b.root]);
      assert.equal(retired.err?.code, "USAGE", input);
      assert.deepEqual(retired.err?.details, { code: "RETIRED_FLAG", input });
      assert.match(retired.err?.help ?? "", /sync --inspect --doc <id>/, input);
    }

    // The saved copy survived every refusal.
    assert.ok(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.md")));
  } finally {
    await cleanup();
  }
});

test("a local-only bundle has no sync conflicts to inspect", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-local-"));
  try {
    const bundle = path.join(home, "bundle");
    await mkdir(bundle);
    assert.equal((await runDoc(home, ["write", "notes/one", "--type", "Note", "--title", "One", "--dir", bundle])).err, undefined);
    const refused = await runSync(home, ["--inspect", "--doc", "notes/one", "--dir", bundle]);
    assert.equal(refused.err?.code, "USAGE");
    assert.match(refused.err!.message, /neither/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("--resolve take restores the teammate's version over an edit made since the converge", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const theirs = git(topo.b.board, ["show", "refs/remotes/origin/board:tasks/seed-one.md"]);
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nAn edit after the conflict.\n" });
    const taken = await runSync(homeB, ["--resolve", "take", "--doc", "tasks/seed-one", "--copy", await shownCopy(runSync, homeB, "tasks/seed-one", topo.b.root), "--dir", topo.b.root, "--json"]);
    assert.equal(taken.err, undefined, taken.err?.message);
    const record = JSON.parse(taken.out) as Record<string, any>;
    assert.equal(record.file_state, "restored");
    assert.equal(record.help.length, 1, "nothing to push; the saved edit is what is left to look at");
    assert.match(record.help[0], /--inspect/);
    assert.match(await readFile(record.unsent_edit_saved_at, "utf8"), /An edit after the conflict/);
    assert.equal(await readBoardFile(topo.b, "tasks/seed-one.md"), theirs);
  } finally {
    await cleanup();
  }
});

test("--resolve take settles the named document only, whatever its name would match as a pattern", async () => {
  const topo = await makeTwoCloneTopology();
  const homes = await Promise.all(["a", "b"].map((who) => mkdtemp(path.join(tmpdir(), `sb-conflict-names-${who}-`))));
  const [homeA, homeB] = homes as [string, string];
  try {
    const pairs = [["notes/[x]", "notes/x"], ...(process.platform === "win32" ? [] : [["notes/plan*", "notes/plan-b"], ["notes/?", "notes/y"]])] as [string, string][];
    const file = (repo: typeof topo.a, id: string) => path.join(repo.board, `${id}.md`);
    const write = async (repo: typeof topo.a, id: string, text: string) => {
      await mkdir(path.dirname(file(repo, id)), { recursive: true });
      await writeFile(file(repo, id), `---\ntype: Note\ntitle: n\n---\n${text}\n`);
    };
    for (const id of pairs.flat()) await write(topo.a, id, "base");
    assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
    assert.equal((await runSync(homeB, ["--dir", topo.b.root])).err, undefined);
    for (const [id] of pairs) await write(topo.a, id, "theirs");
    assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
    for (const [id] of pairs) await write(topo.b, id, "mine");
    assert.equal((await runSync(homeB, ["--dir", topo.b.root])).err?.exitCode, 5);
    for (const [id, neighbour] of pairs) {
      await rm(file(topo.b, id));
      await write(topo.b, neighbour, "an unsent edit");
    }
    for (const [id] of pairs) {
      const taken = await runSync(homeB, ["--resolve", "take", "--doc", id, "--copy", await shownCopy(runSync, homeB, id, topo.b.root), "--dir", topo.b.root, "--json"]);
      assert.equal(JSON.parse(taken.out).file_state, "restored", taken.err?.message);
      assert.match(await readFile(file(topo.b, id), "utf8"), /theirs/);
    }
    for (const [, neighbour] of pairs) assert.match(await readFile(file(topo.b, neighbour), "utf8"), /an unsent edit/, neighbour);
  } finally {
    await topo.cleanup();
    await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })));
  }
});

test("--resolve revise refuses while a document the teammate deleted is still absent", async () => {
  const topo = await makeTwoCloneTopology();
  const homeA = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-a-"));
  const homeB = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-b-"));
  try {
    await deleteBoardDoc(topo.a, "tasks/seed-one");
    assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB kept working.\n" });
    assert.equal((await runSync(homeB, ["--dir", topo.b.root])).err?.exitCode, 5);
    const revised = await runSync(homeB, ["--resolve", "revise", "--doc", "tasks/seed-one", "--copy", await shownCopy(runSync, homeB, "tasks/seed-one", topo.b.root), "--dir", topo.b.root]);
    assert.equal(revised.err?.code, "CONFLICT");
    assert.ok(existsSync(exportPathFor(topo, homeB, "tasks/seed-one.md")), "the saved copy survives the refusal");
  } finally {
    await topo.cleanup();
    await rm(homeA, { recursive: true, force: true });
    await rm(homeB, { recursive: true, force: true });
  }
});

test("--dir may name any folder of the project, as it may for a plain sync", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const shown = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--dir", path.join(topo.b.root, "src"), "--json"]);
    assert.equal(shown.err, undefined, shown.err?.message);
    const board = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--dir", topo.b.board, "--json"]);
    assert.equal(board.err, undefined, board.err?.message);
  } finally {
    await cleanup();
  }
});

test("--inspect --out refuses a symbolic link, stdout and private state", async () => {
  const { topo, homeB, cleanup } = await conflicted();
  try {
    const link = path.join(homeB, "theirs.md");
    await symlink(path.join(topo.b.board, "tasks", "planted.md"), link);
    const linked = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--out", link, "--dir", topo.b.root]);
    assert.equal(linked.err?.code, "USAGE");
    assert.equal(existsSync(path.join(topo.b.board, "tasks", "planted.md")), false);
    const dash = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--out", "-", "--dir", topo.b.root]);
    assert.equal(dash.err?.code, "USAGE");
    const state = path.join(homeB, ".superbee-state", "theirs.md");
    const guarded = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--out", state, "--dir", topo.b.root]);
    assert.equal(guarded.err?.code, "CONFLICT", guarded.err?.message);
    assert.equal(existsSync(state), false);
  } finally {
    await cleanup();
  }
});

test("a lost claim is reported, never offered back: no owner field to re-apply", async () => {
  const topo = await makeTwoCloneTopology();
  const homeA = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-a-"));
  const homeB = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-b-"));
  try {
    await writeBoardDoc(topo.a, "conventions/task", {
      frontmatter: {
        type: "Convention",
        title: "Task",
        governs: "Task",
        fields: {
          required: ["title", "superbee_progress_status"],
          optional: ["assignee", "description"],
          values: { superbee_progress_status: ["todo", "in_progress", "done", "canceled"] },
        },
        claim: { owner_field: "assignee", state_field: "progress_status" },
      },
      body: "# Task\n\nA unit of work.\n",
    });
    await modifyBoardDoc(topo.a, "tasks/seed-one", { frontmatter: { superbee_progress_status: "todo" }, body: "# Seed one\n\nseed body\n" });
    assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
    assert.equal((await runSync(homeB, ["--dir", topo.b.root, "--pull-only"])).err, undefined);
    const claim = (owner: string) => ({ frontmatter: { assignee: owner, superbee_progress_status: "in_progress", superbee_updated_by: owner } });
    await modifyBoardDoc(topo.a, "tasks/seed-one", claim("agent-a"));
    assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
    await modifyBoardDoc(topo.b, "tasks/seed-one", claim("agent-b"));
    assert.equal((await runSync(homeB, ["--dir", topo.b.root])).err?.exitCode, 5);

    const shown = await runSync(homeB, ["--inspect", "--doc", "tasks/seed-one", "--dir", topo.b.root, "--json"]);
    assert.equal(shown.err, undefined, shown.err?.message);
    const record = JSON.parse(shown.out) as Record<string, any>;
    assert.match(record.claim_lost, /owner is agent-a as of origin\/board@/);
    assert.equal(record.frontmatter_differs, undefined);
    assert.deepEqual(Object.keys(record.choices), ["take", "revise"]);
    assert.doesNotMatch(JSON.stringify([record.help, record.choices]), /assignee/);
  } finally {
    await topo.cleanup();
    await rm(homeA, { recursive: true, force: true });
    await rm(homeB, { recursive: true, force: true });
  }
});

test("a kept version over the frontmatter limit: replacing the file and then the printed commands settle it", async () => {
  const topo = await makeTwoCloneTopology();
  const homeB = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-limit-"));
  try {
    await writeFile(path.join(topo.a.board, "tasks/seed-one.md"), `---\ntype: Task\ntitle: Big\nblob: ${"x".repeat(300 * 1024)}\n---\nA's half.\n`);
    git(topo.a.board, ["add", "-A"]);
    git(topo.a.board, ["commit", "-m", "update seed one"]);
    git(topo.a.board, ["push", "origin", "board"]);
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB's half.\n" });

    const conflict = await runSync(homeB, ["--dir", topo.b.root]);
    assert.equal(conflict.err?.exitCode, 5);
    const yours = exportPathFor(topo, homeB, "tasks/seed-one.md");

    // A body write is refused on this document.
    const offered = await runDoc(homeB, ["update", "tasks/seed-one", "--body-file", yours.replace(/\.md$/, ".body.md"), "--dir", topo.b.root]);
    assert.ok(offered.err, "doc update cannot read the kept version");

    await settleAsPrinted(homeB, conflict.err!.help!, (record) => writeAgain(path.join(topo.b.board, "tasks/seed-one.md"), record.local.saved_at));
    git(topo.a.board, ["pull", "origin", "board"]);
    assert.match(await readBoardFile(topo.a, "tasks/seed-one.md"), /B's half/);
  } finally {
    await topo.cleanup();
    await rm(homeB, { recursive: true, force: true });
  }
});

test("--resolve keep outside a Git board names the wrong folder, not a removed command", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "sb-conflict-verbs-nowhere-"));
  const folder = path.join(home, "work");
  await mkdir(folder);
  try {
    const { err } = await runSync(home, ["--resolve", "keep", "--doc", "notes/one", "--dir", folder]);
    assert.match(err?.message ?? "", /this bundle is neither/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
