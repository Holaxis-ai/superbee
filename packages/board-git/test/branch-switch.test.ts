// Another process switches the board checkout and commits its own work there while a board step runs.
// The step writes to the board's branch or to nothing: what the other process did is never taken back.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { isBoardGitError, rebaseResolving, stageAndCommit } from "../src/index.js";
import {
  BOARD_BRANCH,
  PRIVATE_BRANCH,
  boardHead,
  commitBoard,
  divergeDifferentDoc,
  divergeSameDoc,
  git,
  gitTry,
  makeTwoCloneTopology,
  modifyBoardDoc,
  plantPrivateBranch,
  pushBoard,
  withBranchSwitch,
  withOtherProcess,
  type BoardRepo,
  type TwoCloneTopology,
} from "./git-harness.js";
import { pullBoard } from "./pull.js";

const posix = { skip: process.platform === "win32" };
const doc = (body: string): string => `---\ntype: Note\ntitle: mine\n---\n${body}\n`;
const has = (repo: string, ref: string, file: string): boolean => gitTry(repo, ["cat-file", "-e", `${ref}:${file}`]).status === 0;

// The commits made here need an identity, and nothing of the host's configuration.
for (const [key, value] of Object.entries({
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Board", GIT_AUTHOR_EMAIL: "board@example.invalid", GIT_COMMITTER_NAME: "Board", GIT_COMMITTER_EMAIL: "board@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
})) process.env[key] = value;

/** What a step did when it stopped, or its result. */
function attempt(step: () => unknown): unknown {
  try {
    return step();
  } catch (err) {
    if (isBoardGitError(err)) return err;
    throw err;
  }
}

async function withTopology(body: (topo: TwoCloneTopology, mine: BoardRepo, copies: string) => Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  const copies = await mkdtemp(path.join(tmpdir(), "board-git-copies-"));
  try {
    await body(topo, topo.b, copies);
  } finally {
    await rm(copies, { recursive: true, force: true });
    await topo.cleanup();
  }
}

const STEPS: Array<{ name: string; prepare: (topo: TwoCloneTopology) => Promise<unknown>; step: (board: string, copies: string) => unknown }> = [
  {
    name: "commit",
    prepare: async (topo) => writeFileSync(path.join(topo.b.board, "notes", "mine.md"), doc("mine")),
    step: (board) => stageAndCommit(board, { branch: BOARD_BRANCH }),
  },
  {
    name: "pull",
    prepare: async (topo) => {
      await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# pushed\n" });
      commitBoard(topo.a, "teammate");
      pushBoard(topo.a);
    },
    step: (board) => pullBoard(board, BOARD_BRANCH),
  },
  { name: "rebase", prepare: (topo) => divergeDifferentDoc(topo), step: (board, copies) => rebaseResolving(board, copies, undefined, BOARD_BRANCH) },
  {
    name: "conflict",
    // The commit that conflicts also adds a document, so Git continues the rebase instead of skipping it.
    prepare: async (topo) => {
      await divergeSameDoc(topo);
      writeFileSync(path.join(topo.b.board, "notes", "mine.md"), doc("mine"));
      git(topo.b.board, ["add", "-A"]);
      git(topo.b.board, ["commit", "-q", "--amend", "--no-edit"]);
    },
    step: (board, copies) => rebaseResolving(board, copies, undefined, BOARD_BRANCH),
  },
];

for (const { name, prepare, step } of STEPS) {
  test(`${name}: a commit another process makes on its own branch right after any git call stays there`, posix, async () => {
    let commits = 0;
    for (let nth = 1, more = true; more; nth += 1) {
      await withTopology(async (topo, mine, copies) => {
        const { board } = mine;
        plantPrivateBranch(board, { "private-note.md": "secret\n" });
        await prepare(topo);
        const { reached, theirs } = await withOtherProcess(board, { when: "before", call: " ", nth, afterwards: "commit" }, () => attempt(() => step(board, copies)));
        more = reached;
        if (theirs === undefined) return;
        commits += 1;
        const where = `at git call ${nth}`;
        assert.equal(gitTry(board, ["merge-base", "--is-ancestor", theirs, PRIVATE_BRANCH]).status, 0, `their commit is kept ${where}`);
        assert.ok(existsSync(path.join(board, "their-work.md")), `their file is on disk ${where}`);
        assert.ok(has(board, PRIVATE_BRANCH, "private-note.md"), `their earlier work is kept ${where}`);
        const onBoard = git(board, ["log", "--name-only", "--format=", `refs/heads/${BOARD_BRANCH}`]);
        assert.doesNotMatch(onBoard, /private-|their-work/, `the board has nothing of theirs ${where}`);
        if (name === "commit" || name === "conflict") assert.ok(has(board, BOARD_BRANCH, "notes/mine.md") || existsSync(path.join(board, "notes", "mine.md")), `the document is kept ${where}`);
      });
    }
    assert.ok(commits >= 5, `the other process committed at ${commits} calls`);
  });
}

test("commit: a switch away and back at any git call never puts the other branch's files on the board", posix, async () => {
  let stopped = 0;
  for (let nth = 1, more = true; more; nth += 1) {
    await withTopology(async (_topo, { board }) => {
      const before = git(board, ["rev-parse", BOARD_BRANCH]).trim();
      const other = plantPrivateBranch(board, { "private-note.md": "secret\n" });
      writeFileSync(path.join(board, "notes", "mine.md"), doc("mine"));
      const { result, reached, switched } = await withOtherProcess(board, { when: "before", call: " ", nth, afterwards: "return" }, () =>
        attempt(() => stageAndCommit(board, { branch: BOARD_BRANCH })));
      more = reached;
      if (!switched) return;
      assert.equal(git(board, ["rev-parse", PRIVATE_BRANCH]).trim(), other, `the other branch did not move at git call ${nth}`);
      assert.equal(has(board, BOARD_BRANCH, "private-note.md"), false, `the board has none of it at git call ${nth}`);
      if (isBoardGitError(result)) {
        stopped += 1;
        assert.equal(result.details?.state, "board-branch-moved");
        assert.equal(git(board, ["rev-parse", BOARD_BRANCH]).trim(), before);
      }
      assert.ok(existsSync(path.join(board, "notes", "mine.md")));
      attempt(() => stageAndCommit(board, { branch: BOARD_BRANCH }));
      assert.ok(has(board, BOARD_BRANCH, "notes/mine.md"), `the next sync commits the document, at git call ${nth}`);
    });
  }
  assert.ok(stopped >= 5, `stopped at ${stopped} calls`);
});

test("commit: a stop unstages only what it staged itself", posix, async () => {
  await withTopology(async (_topo, { board }) => {
    plantPrivateBranch(board, { "private-note.md": "secret\n" });
    writeFileSync(path.join(board, "notes", "mine.md"), doc("mine"));
    const at = { when: "before", call: " write-tree ", then: "add private-draft.md" } as const;
    const err = await withBranchSwitch(board, at, () => attempt(() => stageAndCommit(board, { branch: BOARD_BRANCH })));
    assert.ok(isBoardGitError(err));
    assert.equal(git(board, ["status", "--porcelain"]), "A  private-draft.md\n?? notes/mine.md\n");
  });
});

test("commit: the commit is byte for byte what git commit makes, signature and encoding included", posix, async () => {
  const configs: Array<Record<string, string>> = [{}, { "i18n.commitEncoding": "ISO-8859-1" }, { "commit.gpgSign": "yes" }];
  for (const config of configs) {
    await withTopology(async (_topo, { board }, scratch) => {
      const signer = path.join(scratch, "signer");
      writeFileSync(signer, "#!/bin/sh\ncat > /dev/null\nprintf '\\n[GNUPG:] SIG_CREATED \\n' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nstub\\n-----END PGP SIGNATURE-----\\n'\n", { mode: 0o755 });
      for (const [key, value] of Object.entries({ "gpg.program": signer, ...config })) git(board, ["config", key, value]);
      const parent = boardHead({ name: "b", root: board, board });
      // Git trims the space this id leaves at the end of a message line.
      writeFileSync(path.join(board, "notes", "café .md"), doc("mine"));
      const made = stageAndCommit(board, { branch: BOARD_BRANCH });
      assert.equal(made.committed, true);
      const raw = git(board, ["cat-file", "commit", made.sha!]);
      assert.equal(/^gpgsig /m.test(raw), "commit.gpgSign" in config);
      assert.match(git(board, ["log", "-g", "-1", "--format=%gs", "HEAD"]), /^commit: board: /);
      git(board, ["reset", "-q", "--soft", parent]);
      const message = `${made.subject}\n\n${made.docs.map((d) => `${d.verb} ${d.kind} ${d.docId}`).join("\n")}\n`;
      writeFileSync(path.join(scratch, "message"), message);
      git(board, ["commit", "-q", "--no-verify", "-F", path.join(scratch, "message")], {
        GIT_AUTHOR_NAME: "Board", GIT_AUTHOR_EMAIL: "board@example.invalid", GIT_COMMITTER_NAME: "Board", GIT_COMMITTER_EMAIL: "board@example.invalid",
      });
      assert.equal(git(board, ["rev-parse", "HEAD"]).trim(), made.sha, JSON.stringify(config));
    });
  }
});

test("commit: a merge, cherry-pick, revert or git am in progress stops it before anything is staged", posix, async () => {
  for (const command of ["merge", "cherry-pick", "revert", "am"] as const) {
    await withTopology(async (topo, { board }) => {
      await divergeSameDoc(topo);
      const tip = git(board, ["rev-parse", "HEAD"]).trim();
      // Two commits, of which the first conflicts: finishing has to take the second as well.
      writeFileSync(path.join(topo.a.board, "notes", "second.md"), doc("second"));
      if (command === "revert") git(topo.a.board, ["reset", "-q", "--hard", "HEAD~1"]);
      else commitBoard(topo.a, "second");
      git(board, ["fetch", "-q", topo.a.board, `+${BOARD_BRANCH}:refs/theirs`]);
      const patches = path.join(topo.dir, "patches");
      if (command === "am") writeFileSync(patches, git(board, ["format-patch", "-2", "--stdout", "refs/theirs"]));
      const start = { merge: ["merge", "refs/theirs"], "cherry-pick": ["cherry-pick", "refs/theirs~1", "refs/theirs"], revert: ["revert", `origin/${BOARD_BRANCH}`], am: ["am", "-3", patches] }[command];
      // Reverting the teammate's commit conflicts here as taking it does: this board changed the same lines.
      assert.notEqual(gitTry(board, start).status, 0);
      const status = git(board, ["status", "--porcelain"]);
      const err = attempt(() => stageAndCommit(board));
      assert.ok(isBoardGitError(err), "it stops");
      assert.equal(err.code, "CONFLICT");
      assert.equal(err.details?.reason, "unfinished_git_operation");
      assert.equal(err.message, `a git ${command} is unfinished in ${board}; sync committed nothing and left it as it is`);
      assert.equal(git(board, ["rev-parse", "HEAD"]).trim(), tip);
      assert.equal(git(board, ["status", "--porcelain"]), status, "the unfinished work is as it was");
      assert.match(err.help ?? "", /first copy any file you edited in the folder since it began to somewhere else, because an abort discards those edits/);
      // Each way out the help shows works as written.
      const [add, commit, abort] = [...err.help!.matchAll(/`(git [^`]+)`/g)].map((match) => match[1]!);
      const run = (command_: string) => execFileSync("sh", ["-c", command_], { stdio: "pipe", env: { ...process.env, GIT_EDITOR: "false" } });
      run(abort!);
      assert.equal(stageAndCommit(board).committed, false, "nothing is unfinished after the abort");
      assert.notEqual(gitTry(board, start).status, 0);
      writeFileSync(path.join(board, "tasks", "seed-one.md"), doc("resolved"));
      run(add!);
      run(commit!);
      assert.equal(stageAndCommit(board).committed, false, "nothing is unfinished after the commit");
      assert.match(git(board, ["show", "HEAD:tasks/seed-one.md"]), /resolved/);
      assert.equal(has(board, "HEAD", "notes/second.md"), command !== "revert", `all of the ${command}`);
    });
  }
});

test("commit: a merge that starts while it runs keeps both its parents", posix, async () => {
  await withTopology(async (topo, { board }) => {
    await divergeDifferentDoc(topo);
    writeFileSync(path.join(board, "notes", "mine.md"), doc("mine"));
    const tip = git(board, ["rev-parse", BOARD_BRANCH]).trim();
    const at = { when: "before", call: " add -A ", stay: true, then: `merge -q --no-commit --no-ff origin/${BOARD_BRANCH}` } as const;
    const err = await withBranchSwitch(board, at, () => attempt(() => stageAndCommit(board, { branch: BOARD_BRANCH })));
    assert.ok(isBoardGitError(err));
    assert.match(err.message, /^a git merge is unfinished in /);
    assert.equal(git(board, ["rev-parse", BOARD_BRANCH]).trim(), tip);
    git(board, ["commit", "-q", "-m", "finished by hand"]);
    assert.equal(git(board, ["log", "-1", "--format=%P"]).trim().split(" ").length, 2);
  });
});

test("commit: a commit someone makes on the board meanwhile is built on, not replaced", posix, async () => {
  for (const call of [" write-tree ", " commit-tree "]) {
    await withTopology(async (_topo, { board }) => {
      writeFileSync(path.join(board, "notes", "mine.md"), doc("mine"));
      const { theirs } = await withOtherProcess(board, { when: "before", call, stay: true, afterwards: "commit" }, () => stageAndCommit(board, { branch: BOARD_BRANCH }));
      assert.ok(theirs);
      git(board, ["merge-base", "--is-ancestor", theirs, BOARD_BRANCH]);
      assert.ok(has(board, BOARD_BRANCH, "notes/mine.md"));
      assert.equal(git(board, ["status", "--porcelain", "--untracked-files=no"]), "");
    });
  }
});
