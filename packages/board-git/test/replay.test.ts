// The replay that brings local commits onto the shared board, below the sync command. What a person
// saves while it runs is in packages/cli/test/sync-live-edits.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { discardReplay, fetchBoard, isBoardGitError, rebaseResolving } from "../src/index.js";
import {
  commitBoard,
  divergeDifferentDoc,
  divergeSameDoc,
  git,
  makeTwoCloneTopology,
  pushBoard,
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

test("discardReplay: a person's own worktree of that name stays registered", async () => {
  await withTopo(async (topo) => {
    const own = path.join(topo.dir, "superbee-replay");
    git(topo.b.root, ["worktree", "add", "-q", "--detach", own]);
    discardReplay(path.join(topo.b.root, ".git"));
    assert.match(git(topo.b.root, ["worktree", "list"]), /superbee-replay/);
    assert.equal(git(own, ["status", "--porcelain"]), "");
  });
});
