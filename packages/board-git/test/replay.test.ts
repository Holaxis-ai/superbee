// The replay that brings local commits onto the shared board, below the sync command. What a person
// saves while it runs is in packages/cli/test/sync-live-edits.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { discardReplay, fetchBoard, ignoredFileInTheWay, isBoardGitError, rebaseResolving } from "../src/index.js";
import {
  commitBoard,
  divergeDifferentDoc,
  divergeSameDoc,
  git,
  gitTry,
  makeTwoCloneTopology,
  pushBoard,
  withActionAtGitCall,
  type BoardRepo,
  type TwoCloneTopology,
} from "./git-harness.js";

async function withTopo(body: (topo: TwoCloneTopology, exportDir: string) => Promise<void>): Promise<void> {
  const topo = await makeTwoCloneTopology();
  try {
    await body(topo, path.join(topo.dir, "exports"));
  } finally {
    await topo.cleanup();
  }
}

const posix = { skip: process.platform === "win32" };
const head = (board: string): string => git(board, ["rev-parse", "HEAD"]).trim();

test("rebaseResolving: a merge rule in the board's .gitattributes still applies", async () => {
  await withTopo(async (topo, exportDir) => {
    writeFileSync(path.join(topo.a.board, ".gitattributes"), "journal.txt merge=union\n");
    writeFileSync(path.join(topo.a.board, "journal.txt"), "first\n");
    commitBoard(topo.a, "journal");
    pushBoard(topo.a);
    git(topo.b.board, ["pull", "-q", "--ff-only", "origin", "board"]);
    writeFileSync(path.join(topo.a.board, "journal.txt"), "first\ntheirs\n");
    commitBoard(topo.a, "theirs");
    pushBoard(topo.a);
    writeFileSync(path.join(topo.b.board, "journal.txt"), "first\nmine\n");
    commitBoard(topo.b, "mine");
    fetchBoard(topo.b.board);
    assert.deepEqual(rebaseResolving(topo.b.board, exportDir), { status: "clean" });
    assert.equal(readFileSync(path.join(topo.b.board, "journal.txt"), "utf8"), "first\ntheirs\nmine\n");
  });
});

test("rebaseResolving: a commit Git cannot replay fails the sync; it is not dropped as if it were empty", async () => {
  await withTopo(async (topo, exportDir) => {
    const { bHead } = await divergeDifferentDoc(topo);
    git(topo.b.board, ["config", "commit.gpgSign", "true"]);
    git(topo.b.board, ["config", "gpg.program", path.join(topo.dir, "no-such-signer")]);
    assert.throws(() => rebaseResolving(topo.b.board, exportDir), (err) => isBoardGitError(err) && err.details?.op === "rebase");
    assert.equal(head(topo.b.board), bHead);
    assert.equal(git(topo.b.board, ["status", "--porcelain"]), "");
    assert.equal(git(topo.b.board, ["worktree", "list"]).trim().split("\n").length, 2);
  });
});

test("rebaseResolving: the private checkout changes no configuration and needs no clean start", async () => {
  await withTopo(async (topo, exportDir) => {
    await divergeSameDoc(topo);
    const common = path.join(topo.b.root, ".git");
    // A sync killed while Git made the checkout: a folder, and a registration with no pointer in it.
    mkdirSync(path.join(common, "superbee-replay"), { recursive: true });
    writeFileSync(path.join(common, "superbee-replay", "junk"), "junk\n");
    mkdirSync(path.join(common, "worktrees", "superbee-replay"));
    writeFileSync(path.join(common, "worktrees", "superbee-replay", "locked"), "initializing\n");
    const config = readFileSync(path.join(common, "config"), "utf8");
    assert.equal(rebaseResolving(topo.b.board, exportDir).status, "resolved");
    assert.equal(readFileSync(path.join(common, "config"), "utf8"), config);
    assert.equal(existsSync(path.join(common, "superbee-replay")), false);
    assert.equal(existsSync(path.join(common, "worktrees", "superbee-replay")), false);
  });
});

test("rebaseResolving: a replay works where only the platform is Windows, and leaves nothing for the next one", async () => {
  await withTopo(async (topo, exportDir) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    await divergeDifferentDoc(topo);
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      assert.deepEqual(rebaseResolving(topo.b.board, exportDir, undefined, "board"), { status: "clean" });
      assert.equal(existsSync(path.join(topo.b.root, ".git", "worktrees", "superbee-replay")), false);
      discardReplay(path.join(topo.b.root, ".git"));
      assert.deepEqual(rebaseResolving(topo.b.board, exportDir, undefined, "board"), { status: "clean" });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});

test("rebaseResolving: a resolution Git recorded earlier does not settle a conflict unseen", async () => {
  await withTopo(async (topo, exportDir) => {
    const { bHead, docId, docPath } = await divergeSameDoc(topo);
    const { board } = topo.b;
    git(board, ["config", "rerere.enabled", "true"]);
    git(board, ["config", "rerere.autoUpdate", "true"]);
    // What an earlier, unfinished sync leaves: Git remembers that the shared version settled this conflict.
    assert.notEqual(gitTry(board, ["rebase", "origin/board"]).status, 0);
    git(board, ["checkout", "origin/board", "--", docPath]);
    git(board, ["rerere"]);
    git(board, ["rebase", "--abort"]);
    assert.equal(head(board), bHead);
    const outcome = rebaseResolving(board, exportDir);
    assert.equal(outcome.status, "resolved");
    assert.deepEqual(outcome.status === "resolved" && outcome.conflicts.map((row) => row.entry), [docId]);
  });
});

/** B merges the teammate's commit by hand, resolving the shared document and editing two more files in the merge. */
async function mergeByHand(topo: TwoCloneTopology): Promise<string> {
  const { board } = topo.b;
  const { docPath } = await divergeSameDoc(topo);
  assert.notEqual(gitTry(board, ["merge", "origin/board"]).status, 0);
  writeFileSync(path.join(board, docPath), "MERGED\n");
  writeFileSync(path.join(board, "tasks/seed-two.md"), "ONLY IN THE MERGE\n");
  writeFileSync(path.join(board, "new-in-merge.txt"), "NEW IN THE MERGE\n");
  git(board, ["add", "-A"]);
  git(board, ["commit", "-q", "-m", "merged"], { GIT_AUTHOR_NAME: "Merger", GIT_AUTHOR_EMAIL: "merger@example.invalid", GIT_AUTHOR_DATE: "@1700000000 +0530" });
  return docPath;
}

test("rebaseResolving: what only a hand-made merge holds survives the teammate's next push", async () => {
  await withTopo(async (topo, exportDir) => {
    const { board } = topo.b;
    const docPath = await mergeByHand(topo);
    writeFileSync(path.join(topo.a.board, "later.txt"), "LATER\n");
    commitBoard(topo.a, "later");
    pushBoard(topo.a);
    fetchBoard(board);
    const upstream = git(board, ["rev-parse", "origin/board"]).trim();
    assert.deepEqual(rebaseResolving(board, exportDir), { status: "clean" });
    const at = (file: string) => git(board, ["show", `HEAD:${file}`]);
    assert.deepEqual([docPath, "tasks/seed-two.md", "new-in-merge.txt", "later.txt"].map(at), ["MERGED\n", "ONLY IN THE MERGE\n", "NEW IN THE MERGE\n", "LATER\n"]);
    assert.equal(git(board, ["log", "-1", "--format=%P|%an <%ae>|%ad", "--date=raw"]).trim(), `${upstream}|Merger <merger@example.invalid>|1700000000 +0530`);
    assert.equal(git(board, ["log", "-1", "--format=%B"]).trim(), "board: local work that includes a merge\n\n- board: B edits tasks/seed-one");
    assert.equal(git(board, ["status", "--porcelain"]), "");
  });
});

test("rebaseResolving: a merge keeps its author when Git shows signatures in every log", posix, async () => {
  await withTopo(async (topo, exportDir) => {
    const { board } = topo.b;
    const signer = path.join(topo.dir, "signer");
    writeFileSync(signer, `#!/bin/sh
case "$*" in *--verify*) echo 'gpg: Good signature from "somebody"' >&2; echo '[GNUPG:] GOODSIG 1 somebody'; exit 0;; esac
cat > /dev/null; printf '\\n[GNUPG:] SIG_CREATED \\n' >&2; printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nstub\\n-----END PGP SIGNATURE-----\\n'
`, { mode: 0o755 });
    for (const [key, value] of Object.entries({ "gpg.program": signer, "commit.gpgSign": "true", "log.showSignature": "true" })) git(board, ["config", key, value]);
    await mergeByHand(topo);
    assert.match(git(board, ["log", "-1", "--format=%an"]), /Good signature/, "a plain git log is changed by these settings");
    writeFileSync(path.join(topo.a.board, "later.txt"), "LATER\n");
    commitBoard(topo.a, "later");
    pushBoard(topo.a);
    fetchBoard(board);
    assert.deepEqual(rebaseResolving(board, exportDir), { status: "clean" });
    const raw = git(board, ["cat-file", "commit", "HEAD"]);
    assert.match(raw, /^author Merger <merger@example\.invalid> 1700000000 \+0530$/m);
    assert.match(raw, /\n\nboard: local work that includes a merge\n\n- board: B edits tasks\/seed-one\n$/);
  });
});

test("ignoredFileInTheWay: many arriving files are asked about in batches", posix, async () => {
  await withTopo(async ({ b: { board } }) => {
    writeFileSync(path.join(board, ".git-exclude"), "*.local\n");
    git(board, ["config", "core.excludesFile", path.join(board, ".git-exclude")]);
    const moving = Array.from({ length: 250 }, (_, index) => ({ relPath: `f${index}${index === 240 ? ".local" : ""}`, added: true, mode: "100644", was: "0", blob: "0" }));
    for (const { relPath } of moving) writeFileSync(path.join(board, relPath), "x\n");
    const { result, calls } = await withActionAtGitCall(":", 0, () => ignoredFileInTheWay(board, moving));
    assert.equal(result, "f240.local");
    assert.deepEqual(calls.map((call) => call.split(":(").length - 1), [100, 100, 50]);
  });
});

test("rebaseResolving: a teammate's edit to a document a hand-made merge settled is a conflict like any other", async () => {
  await withTopo(async (topo, exportDir) => {
    const { board } = topo.b;
    const docPath = await mergeByHand(topo);
    writeFileSync(path.join(topo.a.board, docPath), "THEIRS AGAIN\n");
    commitBoard(topo.a, "again");
    pushBoard(topo.a);
    fetchBoard(board);
    const outcome = rebaseResolving(board, exportDir);
    assert.ok(outcome.status === "resolved" && outcome.conflicts.length === 1);
    assert.equal(readFileSync(outcome.conflicts[0]!.exportPath!, "utf8"), "MERGED\n");
    assert.equal(git(board, ["show", `HEAD:${docPath}`]), "THEIRS AGAIN\n");
    assert.equal(git(board, ["show", "HEAD:tasks/seed-two.md"]), "ONLY IN THE MERGE\n");
  });
});

test("rebaseResolving: when each side already merged the other, nothing the teammate took back returns", async () => {
  await withTopo(async (topo, exportDir) => {
    const [a, b] = [topo.a.board, topo.b.board];
    const save = (repo: BoardRepo, file: string, text: string) => {
      writeFileSync(path.join(repo.board, file), text);
      return commitBoard(repo, `${repo.name} ${file} ${text.trim()}`);
    };
    // Two best common ancestors: A's first commit and B's first commit, each merged by the other side.
    const aFirst = save(topo.a, "a.txt", "A1\n");
    const bFirst = save(topo.b, "b.txt", "B1\n");
    git(a, ["fetch", "-q", b, "board"]);
    git(b, ["fetch", "-q", a, "board"]);
    git(a, ["merge", "-q", "--no-edit", bFirst]);
    git(b, ["merge", "-q", "--no-edit", aFirst]);
    // The teammate then takes back both files' content; this side adds one of its own.
    git(a, ["rm", "-q", "a.txt", "b.txt"]);
    commitBoard(topo.a, "taken back");
    pushBoard(topo.a);
    save(topo.b, "mine.txt", "MINE\n");
    fetchBoard(b);
    assert.equal(git(b, ["merge-base", "--all", "HEAD", "origin/board"]).trim().split("\n").length, 2);
    assert.deepEqual(rebaseResolving(b, exportDir), { status: "clean" });
    assert.equal(git(b, ["diff", "--name-status", "origin/board", "HEAD"]), "A\tmine.txt\n");
  });
});

test("discardReplay: a person's own worktree of that name stays registered", async () => {
  await withTopo(async (topo) => {
    const own = path.join(topo.dir, "superbee-replay");
    git(topo.b.root, ["worktree", "add", "-q", "--detach", own]);
    discardReplay(path.join(topo.b.root, ".git"));
    assert.match(git(topo.b.root, ["worktree", "list"]), /superbee-replay/);
    assert.equal(git(own, ["status", "--porcelain"]), "");
  });
});

test("discardReplay: a registration a kill left without our note stops nothing, and Git clears it", async () => {
  await withTopo(async (topo, exportDir) => {
    await divergeSameDoc(topo);
    const common = path.join(topo.b.root, ".git");
    const registration = path.join(common, "worktrees", "superbee-replay");
    git(topo.b.root, ["worktree", "add", "-q", "--detach", "--no-checkout", path.join(common, "superbee-replay")]);
    discardReplay(common);
    assert.equal(existsSync(path.join(common, "superbee-replay")), false);
    assert.equal(existsSync(registration), true, "it could be somebody's own");
    git(topo.b.board, ["status"]);
    git(topo.b.root, ["worktree", "prune"]);
    assert.equal(existsSync(registration), false);

    // Not pruned, a replay takes its place.
    git(topo.b.root, ["worktree", "add", "-q", "--detach", "--no-checkout", path.join(common, "superbee-replay")]);
    assert.equal(rebaseResolving(topo.b.board, exportDir).status, "resolved");
    assert.equal(git(topo.b.root, ["worktree", "list"]).trim().split("\n").length, 2);
  });
});

test("rebaseResolving: a host that changes what pathspecs mean changes nothing here", async () => {
  await withTopo(async (topo, exportDir) => {
    const { docPath } = await divergeSameDoc(topo);
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      assert.equal(rebaseResolving(topo.b.board, exportDir).status, "resolved");
    } finally {
      delete process.env.GIT_LITERAL_PATHSPECS;
    }
    assert.match(readFileSync(path.join(topo.b.board, docPath), "utf8"), /changed by A/);
  });
});

test("discardReplay: a registration whose folder cannot be found is left, and stops no replay", async () => {
  await withTopo(async (topo, exportDir) => {
    await divergeSameDoc(topo);
    // Someone's own worktree of that name, on a disk that is not connected now.
    const disk = path.join(topo.dir, "disk");
    mkdirSync(disk);
    git(topo.b.root, ["worktree", "add", "-q", "--detach", path.join(disk, "superbee-replay")]);
    renameSync(disk, `${disk}-away`);
    assert.equal(rebaseResolving(topo.b.board, exportDir).status, "resolved");
    renameSync(`${disk}-away`, disk);
    assert.equal(git(path.join(disk, "superbee-replay"), ["status", "--porcelain"]), "");
  });
});
