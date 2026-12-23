// The merge that brings local commits onto the shared board, below the sync command. What a person
// saves while it runs is in packages/cli/test/sync-live-edits.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { fetchBoard, ignoredFileInTheWay, isBoardGitError, mergeResolving } from "../src/index.js";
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

test("mergeResolving: a merge rule in the board's .gitattributes still applies", async () => {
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
    assert.deepEqual(mergeResolving(topo.b.board, exportDir), { status: "clean" });
    assert.equal(readFileSync(path.join(topo.b.board, "journal.txt"), "utf8"), "first\ntheirs\nmine\n");
  });
});

test("mergeResolving: a commit Git cannot write fails the sync; it is not dropped as if it were empty", async () => {
  await withTopo(async (topo, exportDir) => {
    const { bHead } = await divergeDifferentDoc(topo);
    git(topo.b.board, ["config", "commit.gpgSign", "true"]);
    git(topo.b.board, ["config", "gpg.program", path.join(topo.dir, "no-such-signer")]);
    assert.throws(() => mergeResolving(topo.b.board, exportDir), (err) => isBoardGitError(err) && err.details?.op === "commit-tree");
    assert.equal(head(topo.b.board), bHead);
    assert.equal(git(topo.b.board, ["status", "--porcelain"]), "");
    assert.equal(git(topo.b.board, ["worktree", "list"]).trim().split("\n").length, 2);
  });
});

test("mergeResolving: a private checkout an older version was killed in stops nothing and is left alone", async () => {
  for (const whole of [true, false]) {
    await withTopo(async (topo, exportDir) => {
      await divergeSameDoc(topo);
      const common = path.join(topo.b.root, ".git");
      const checkout = path.join(common, "superbee-replay");
      const registration = path.join(common, "worktrees", "superbee-replay");
      if (whole) {
        git(topo.b.root, ["worktree", "add", "-q", "--detach", checkout, "board"]);
        assert.notEqual(gitTry(checkout, ["rebase", "origin/board"]).status, 0, "killed at a conflict");
      } else {
        // Killed while Git made the checkout: a folder, and a registration with no pointer in it.
        mkdirSync(checkout);
        mkdirSync(registration, { recursive: true });
        writeFileSync(path.join(registration, "locked"), "initializing\n");
      }
      const left = readdirSync(registration);
      const config = readFileSync(path.join(common, "config"), "utf8");
      assert.equal(mergeResolving(topo.b.board, exportDir).status, "resolved");
      assert.equal(readFileSync(path.join(common, "config"), "utf8"), config);
      assert.deepEqual(readdirSync(registration), left);
      assert.equal(git(topo.b.board, ["status", "--porcelain"]), "");
    });
  }
});

test("mergeResolving: a resolution Git recorded earlier does not settle a conflict unseen", async () => {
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
    const outcome = mergeResolving(board, exportDir);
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

test("mergeResolving: what only a hand-made merge holds survives the teammate's next push", async () => {
  await withTopo(async (topo, exportDir) => {
    const { board } = topo.b;
    const docPath = await mergeByHand(topo);
    writeFileSync(path.join(topo.a.board, "later.txt"), "LATER\n");
    commitBoard(topo.a, "later");
    pushBoard(topo.a);
    fetchBoard(board);
    const upstream = git(board, ["rev-parse", "origin/board"]).trim();
    assert.deepEqual(mergeResolving(board, exportDir), { status: "clean" });
    const at = (file: string) => git(board, ["show", `HEAD:${file}`]);
    assert.deepEqual([docPath, "tasks/seed-two.md", "new-in-merge.txt", "later.txt"].map(at), ["MERGED\n", "ONLY IN THE MERGE\n", "NEW IN THE MERGE\n", "LATER\n"]);
    assert.equal(git(board, ["log", "-1", "--format=%P|%an <%ae>|%ad", "--date=raw"]).trim(), `${upstream}|Merger <merger@example.invalid>|1700000000 +0530`);
    assert.equal(git(board, ["log", "-1", "--format=%B"]).trim(), "board: local work that includes a merge\n\n- board: B edits tasks/seed-one");
    assert.equal(git(board, ["status", "--porcelain"]), "");
  });
});

test("mergeResolving: a merge keeps its author when Git shows signatures in every log", posix, async () => {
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
    assert.deepEqual(mergeResolving(board, exportDir), { status: "clean" });
    const raw = git(board, ["cat-file", "commit", "HEAD"]);
    assert.match(raw, /^author Merger <merger@example\.invalid> 1700000000 \+0530$/m);
    assert.match(raw, /^gpgsig /m);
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

test("mergeResolving: a teammate's edit to a document a hand-made merge settled is a conflict like any other", async () => {
  await withTopo(async (topo, exportDir) => {
    const { board } = topo.b;
    const docPath = await mergeByHand(topo);
    writeFileSync(path.join(topo.a.board, docPath), "THEIRS AGAIN\n");
    commitBoard(topo.a, "again");
    pushBoard(topo.a);
    fetchBoard(board);
    const outcome = mergeResolving(board, exportDir);
    assert.ok(outcome.status === "resolved" && outcome.conflicts.length === 1);
    assert.equal(readFileSync(outcome.conflicts[0]!.exportPath!, "utf8"), "MERGED\n");
    assert.equal(git(board, ["show", `HEAD:${docPath}`]), "THEIRS AGAIN\n");
    assert.equal(git(board, ["show", "HEAD:tasks/seed-two.md"]), "ONLY IN THE MERGE\n");
  });
});

test("mergeResolving: when each side already merged the other, nothing the teammate took back returns", async () => {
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
    assert.deepEqual(mergeResolving(b, exportDir), { status: "clean" });
    assert.equal(git(b, ["diff", "--name-status", "origin/board", "HEAD"]), "A\tmine.txt\n");
  });
});

test("mergeResolving: a host that changes what pathspecs mean changes nothing here", async () => {
  await withTopo(async (topo, exportDir) => {
    const { docPath } = await divergeSameDoc(topo);
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      assert.equal(mergeResolving(topo.b.board, exportDir).status, "resolved");
    } finally {
      delete process.env.GIT_LITERAL_PATHSPECS;
    }
    assert.match(readFileSync(path.join(topo.b.board, docPath), "utf8"), /changed by A/);
  });
});

/** Files by path; null removes one, and a file or folder in the way of another goes first. */
type Files = Record<string, string | null>;

function commit(repo: BoardRepo, message: string, files: Files): string {
  for (const [file, text] of Object.entries(files)) if (text === null) rmSync(path.join(repo.board, file), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    if (text === null) continue;
    mkdirSync(path.dirname(path.join(repo.board, file)), { recursive: true });
    writeFileSync(path.join(repo.board, file), text);
  }
  return commitBoard(repo, message);
}

/** The clones share `base`; then the teammate commits and pushes each of `theirs`, and I commit each of `mine`. */
function diverge(topo: TwoCloneTopology, base: Files, theirs: Files[], mine: Files[]): void {
  if (Object.keys(base).length > 0) commit(topo.a, "base", base);
  pushBoard(topo.a);
  git(topo.b.board, ["pull", "-q", "--ff-only", "origin", "board"]);
  theirs.forEach((files, index) => commit(topo.a, `theirs ${index + 1}`, files));
  pushBoard(topo.a);
  mine.forEach((files, index) => commit(topo.b, `mine ${index + 1}`, files));
  fetchBoard(topo.b.board);
}

/** Merge, and give each conflict as `[path, saved text]`. The folder must end as the commit has it. */
function saved(topo: TwoCloneTopology, exportDir: string): [string, string | null][] {
  const outcome = mergeResolving(topo.b.board, exportDir);
  assert.ok(outcome.status === "clean" || outcome.status === "resolved");
  assert.equal(git(topo.b.board, ["status", "--porcelain"]), "");
  return outcome.status === "clean" ? [] : outcome.conflicts.map(({ relPath, exportPath }) => [relPath, exportPath && readFileSync(exportPath, "utf8")]);
}

const shows = (topo: TwoCloneTopology, file: string): string | null => {
  const shown = gitTry(topo.b.board, ["show", `HEAD:${file}`]);
  return shown.status === 0 && !shown.stdout.startsWith("tree ") ? shown.stdout : null;
};

test("mergeResolving: a teammate's edit that my commits took in and then reverted stays on the board", async () => {
  await withTopo(async (topo, exportDir) => {
    diverge(topo, { "a.txt": "one\n" }, [{ "a.txt": "two\n" }], [{ "a.txt": "two\n", "mine.txt": "MINE\n" }, { "a.txt": "one\n" }]);
    assert.deepEqual(saved(topo, exportDir), []);
    assert.equal(shows(topo, "a.txt"), "two\n");
    assert.equal(shows(topo, "mine.txt"), "MINE\n");
  });
});

test("mergeResolving: my edit stays when it equals one a teammate made and took back", async () => {
  await withTopo(async (topo, exportDir) => {
    diverge(topo, { "a.txt": "one\n" }, [{ "a.txt": "two\n" }, { "a.txt": "one\n" }], [{ "a.txt": "two\n" }]);
    assert.deepEqual(saved(topo, exportDir), []);
    assert.equal(shows(topo, "a.txt"), "two\n");
  });
});

const CLASHES: { name: string; base?: Files; theirs: Files; mine: Files; board: Files; copies: [string, string | null][] }[] = [
  {
    name: "a folder became their file while I edited in it",
    base: { "area/b.md": "b\n", "area/c.md": "c\n" },
    theirs: { area: null }, mine: { "area/b.md": "MINE\n" },
    board: { "area/b.md": null, "area/c.md": null, area: "THEIRS\n" }, copies: [["area/b.md", "MINE\n"]],
  },
  { name: "their new file, my new folder", theirs: { plan: "THEIRS\n" }, mine: { "plan/x.md": "MINE\n", "plan/deep/y.md": "DEEP\n" },
    board: { plan: "THEIRS\n", "plan/x.md": null }, copies: [["plan/deep/y.md", "DEEP\n"], ["plan/x.md", "MINE\n"]] },
  { name: "their new folder, my new file", theirs: { "plan/x.md": "THEIRS\n" }, mine: { plan: "MINE\n" },
    board: { "plan/x.md": "THEIRS\n" }, copies: [["plan", "MINE\n"]] },
  { name: "a folder became my file while they edited in it", base: { "area/b.md": "b\n", "area/c.md": "c\n" },
    theirs: { "area/b.md": "THEIRS\n" }, mine: { area: null }, board: { "area/b.md": "THEIRS\n", "area/c.md": "c\n" }, copies: [["area", "MINE\n"], ["area/b.md", null]] },
  { name: "a file named like one Git makes up", theirs: { plan: "THEIRS\n" }, mine: { "plan/x.md": "MINE\n", "plan~HEAD": "REAL\n" },
    board: { plan: "THEIRS\n", "plan~HEAD": "REAL\n" }, copies: [["plan/x.md", "MINE\n"]] },
];
for (const { name, base = {}, theirs, mine: own, board, copies } of CLASHES) {
  test(`mergeResolving: where a file and a folder want one name, the shared one stays and mine is saved: ${name}`, async () => {
    await withTopo(async (topo, exportDir) => {
      // A folder that turns into a file needs two steps on disk.
      const steps = (files: Files, text: string): Files[] => (files.area === null ? [{ area: null }, { area: text }] : [files]);
      diverge(topo, base, steps(theirs, "THEIRS\n"), steps(own, "MINE\n"));
      const made = git(topo.b.board, ["ls-tree", "-r", "--name-only", "HEAD"]) + git(topo.b.board, ["ls-tree", "-r", "--name-only", "origin/board"]);
      const mine = saved(topo, exportDir).sort();
      for (const [file, text] of Object.entries(board)) assert.equal(shows(topo, file), text, `${name}: ${file}`);
      assert.deepEqual(mine, copies, name);
      for (const file of git(topo.b.board, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n")) assert.ok(made.includes(file), `${name}: ${file} is nobody's`);
    });
  });
}

const LATER: { name: string; theirs: Files[]; mine: Files[]; copies: [string, string | null][] }[] = [
  // What a commit made while an earlier try was moving the folder leaves behind.
  { name: "the shared version", theirs: [{ "a.txt": "T\n" }], mine: [{ "a.txt": "MINE\n" }, { "a.txt": "T\n" }], copies: [["a.txt", "MINE\n"]] },
  { name: "the shared version of then, changed since", theirs: [{ "a.txt": "T\n" }, { "a.txt": "T\nmore\n" }], mine: [{ "a.txt": "MINE\n" }, { "a.txt": "T\n" }], copies: [["a.txt", "MINE\n"]] },
  { name: "their removal", theirs: [{ "a.txt": null }], mine: [{ "a.txt": "MINE\n" }, { "a.txt": null }], copies: [["a.txt", "MINE\n"]] },
  { name: "their file, where I had a folder", theirs: [{ plan: "T\n" }], mine: [{ "plan/x.md": "MINE\n" }, { plan: null }, { plan: "T\n" }], copies: [["plan/x.md", "MINE\n"]] },
  { name: "their folder, where I had a file", theirs: [{ "plan/x.md": "T\n" }], mine: [{ plan: "MINE\n" }, { plan: null }, { "plan/x.md": "T\n" }], copies: [["plan", "MINE\n"]] },
  { name: "my newest text before it", theirs: [{ "a.txt": "T\n" }], mine: [{ "a.txt": "DRAFT\n" }, { "a.txt": "MINE\n" }, { "a.txt": "T\n" }], copies: [["a.txt", "MINE\n"]] },
  // What I took back myself is no conflict.
  { name: "my own removal of a new file", theirs: [{ "a.txt": "T\n" }], mine: [{ "n.txt": "DRAFT\n" }, { "n.txt": null }], copies: [] },
  { name: "my own return to the old text", theirs: [{ "a.txt": "T\n" }], mine: [{ "a.txt": "DRAFT\n" }, { "a.txt": "base\n" }], copies: [] },
];
for (const { name, theirs, mine, copies } of LATER) {
  test(`mergeResolving: my text is saved when a later commit of mine holds the shared version instead: ${name}`, async () => {
    await withTopo(async (topo, exportDir) => {
      diverge(topo, { "a.txt": "base\n" }, theirs, mine);
      assert.deepEqual(saved(topo, exportDir), copies);
      assert.equal(git(topo.b.board, ["diff", "--name-only", "origin/board", "HEAD"]), "");
    });
  });
}

test("mergeResolving: one commit keeps its message, author and date; several become one that lists them", async () => {
  for (const count of [1, 3]) {
    await withTopo(async (topo, exportDir) => {
      const { board } = topo.b;
      diverge(topo, {}, [{ "theirs.txt": "T\n" }], []);
      for (let n = 1; n <= count; n += 1) {
        writeFileSync(path.join(board, `mine-${n}.txt`), "M\n");
        git(board, ["add", "-A"]);
        git(board, ["commit", "-q", "-m", `mine ${n}`, "-m", "why: caf\u00e9"], { GIT_AUTHOR_NAME: `Me ${n}`, GIT_AUTHOR_EMAIL: `me${n}@example.invalid`, GIT_AUTHOR_DATE: `@${1700000000 + n} +0530` });
      }
      assert.deepEqual(saved(topo, exportDir), []);
      assert.equal(git(board, ["log", "-1", "--format=%an <%ae> %ad", "--date=raw"]).trim(), `Me ${count} <me${count}@example.invalid> ${1700000000 + count} +0530`);
      assert.equal(git(board, ["log", "-1", "--format=%B"]).trim(), count === 1 ? "mine 1\n\nwhy: caf\u00e9" : "board: 3 local commits\n\n- mine 3\n- mine 2\n- mine 1");
      assert.equal(git(board, ["rev-parse", "HEAD^@"]), git(board, ["rev-parse", "origin/board"]), "the shared board is the only parent");
    });
  }
});

test("mergeResolving: the shared board's merge rules count, not mine", async (t) => {
  await withTopo(async (topo, exportDir) => {
    const [major, minor] = git(topo.b.board, ["version"]).match(/(\d+)\.(\d+)/)!.slice(1).map(Number) as [number, number];
    if (major === 2 && minor < 43) return t.skip("Git reads the rules in the folder before 2.43");
    diverge(topo, { "notes/.gitattributes": "j.txt merge=union\n", "notes/j.txt": "one\n", "k.txt": "one\n" },
      [{ "notes/j.txt": "one\ntheirs\n", "k.txt": "one\ntheirs\n" }], [{ "notes/.gitattributes": null, "notes/j.txt": "one\nmine\n", ".gitattributes": "k.txt merge=union\n", "k.txt": "one\nmine\n" }]);
    assert.deepEqual(saved(topo, exportDir), [["k.txt", "one\nmine\n"]]);
    assert.equal(shows(topo, "notes/j.txt"), "one\ntheirs\nmine\n");
  });
});

test("mergeResolving: a host's settings change nothing", posix, async () => {
  await withTopo(async (topo, exportDir) => {
    const ten = Array.from({ length: 10 }, (_, line) => `line ${line}\n`).join("");
    diverge(topo, { "a.txt": ten, "old.txt": ten, "c.txt": "c\n" },
      [{ "a.txt": `THEIRS\n${ten}`, "old.txt": null, "new.txt": ten, "c.txt": "THEIRS\n", plan: "THEIRS\n" }],
      [{ "a.txt": `${ten}MINE\n`, "old.txt": `${ten}MINE\n`, "c.txt": "MINE\n", "plan/x.md": "MINE\n" }]);
    const { board } = topo.b;
    const hooks = path.join(topo.dir, "hooks");
    mkdirSync(hooks);
    for (const hook of ["pre-merge-commit", "pre-commit", "commit-msg", "post-merge", "post-checkout", "post-index-change"]) {
      writeFileSync(path.join(hooks, hook), `#!/bin/sh\necho ${hook} >> '${topo.dir}/ran'\nexit 1\n`, { mode: 0o755 });
    }
    const signer = path.join(topo.dir, "signer");
    writeFileSync(signer, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const [key, value] of Object.entries({
      "core.hooksPath": hooks, "rerere.enabled": "true", "rerere.autoUpdate": "true", "merge.ff": "only", "merge.renames": "true", "merge.directoryRenames": "true",
      "merge.verbosity": "0", "merge.conflictStyle": "zdiff3", "merge.renormalize": "true", "merge.verifySignatures": "true", "log.showSignature": "true", "log.date": "relative", "gpg.program": signer,
      "diff.renames": "copies", "diff.noprefix": "true", "core.quotePath": "true", "core.splitIndex": "true",
    })) git(board, ["config", key, value]);
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      assert.deepEqual(saved(topo, exportDir), [["c.txt", "MINE\n"], ["old.txt", `${ten}MINE\n`], ["plan/x.md", "MINE\n"]]);
    } finally {
      delete process.env.GIT_LITERAL_PATHSPECS;
    }
    assert.deepEqual(["a.txt", "old.txt", "new.txt", "c.txt", "plan"].map((file) => shows(topo, file)), [`THEIRS\n${ten}MINE\n`, null, ten, "THEIRS\n", "THEIRS\n"]);
    // `git status` in this test is what runs a hook, if any.
    assert.doesNotMatch(existsSync(path.join(topo.dir, "ran")) ? readFileSync(path.join(topo.dir, "ran"), "utf8") : "", /commit|merge|checkout/);
  });
});

test("mergeResolving: names with odd characters, binary files, links and modes", posix, async () => {
  await withTopo(async (topo, exportDir) => {
    const odd = "notes/a\tb\nc \"d\" 'e' *?[x] :(top) \u00e9~HEAD.txt";
    const [a, b] = [topo.a.board, topo.b.board];
    const link = (board: string, to: string) => { rmSync(path.join(board, "link"), { force: true }); symlinkSync(to, path.join(board, "link")); };
    link(a, "base");
    writeFileSync(path.join(a, "run.sh"), "one\ntwo\nthree\n");
    diverge(topo, { [odd]: "base\n", "bin": "x\0base", "kept.bin": "k\0base" }, [], []);
    link(a, "theirs");
    chmodSync(path.join(a, "run.sh"), 0o755);
    writeFileSync(path.join(a, "typ"), "THEIRS\n");
    link(b, "mine");
    symlinkSync("mine", path.join(b, "typ"));
    commit(topo.a, "theirs", { [odd]: "THEIRS\n", bin: "x\0theirs" });
    pushBoard(topo.a);
    commit(topo.b, "mine", { [odd]: "MINE\n", bin: "x\0mine", "kept.bin": "k\0mine", "run.sh": "one\ntwo\nthree\nMINE\n" });
    fetchBoard(b);
    assert.deepEqual(saved(topo, exportDir), [["bin", "x\0mine"], ["link", "mine"], [odd, "MINE\n"], ["typ", "mine"]]);
    assert.equal(readFileSync(path.join(b, odd), "utf8"), "THEIRS\n");
    assert.deepEqual([shows(topo, "bin"), shows(topo, "kept.bin")], ["x\0theirs", "k\0mine"]);
    assert.equal(readlinkSync(path.join(b, "link")), "theirs");
    assert.equal(readFileSync(path.join(b, "typ"), "utf8"), "THEIRS\n");
    assert.match(git(b, ["ls-tree", "HEAD", "run.sh"]), /^100755 /, "their mode");
    assert.equal(shows(topo, "run.sh"), "one\ntwo\nthree\nMINE\n", "and my text");
  });
});

test("mergeResolving: a conflict when each side already merged the other", async () => {
  await withTopo(async (topo, exportDir) => {
    const [a, b] = [topo.a.board, topo.b.board];
    diverge(topo, { "x.txt": "x\n", "y.txt": "y\n" }, [], []);
    const [aFirst, bFirst] = [commit(topo.a, "a first", { "x.txt": "A1\n" }), commit(topo.b, "b first", { "y.txt": "B1\n" })];
    git(a, ["fetch", "-q", b, "board"]);
    git(b, ["fetch", "-q", a, "board"]);
    git(a, ["merge", "-q", "--no-edit", bFirst]);
    git(b, ["merge", "-q", "--no-edit", aFirst]);
    commit(topo.a, "theirs", { "x.txt": "A2\n", "y.txt": "A2\n" });
    pushBoard(topo.a);
    commit(topo.b, "mine", { "x.txt": "B2\n", "mine.txt": "MINE\n" });
    fetchBoard(b);
    assert.equal(git(b, ["merge-base", "--all", "HEAD", "origin/board"]).trim().split("\n").length, 2);
    assert.deepEqual(saved(topo, exportDir), [["x.txt", "B2\n"]]);
    assert.deepEqual(["x.txt", "y.txt", "mine.txt"].map((file) => shows(topo, file)), ["A2\n", "A2\n", "MINE\n"]);
  });
});

test("mergeResolving: more conflicts than one command line could name", async () => {
  await withTopo(async (topo, exportDir) => {
    const names = Array.from({ length: 1200 }, (_, index) => `many/${"long-name-".repeat(18)}${index}.txt`).sort();
    const all = (text: string | null): Files => Object.fromEntries(names.map((name) => [name, text]));
    // I delete all but one of the files they edit: a removal needs no saved copy, which would take most of the time.
    diverge(topo, all("base\n"), [all("THEIRS\n")], [{ ...all(null), [names[0]!]: "MINE\n", "own.txt": "OWN\n" }]);
    assert.deepEqual(saved(topo, exportDir), names.map((name, index) => [name, index === 0 ? "MINE\n" : null]));
    assert.equal(git(topo.b.board, ["diff", "--name-only", "origin/board", "HEAD"]), "own.txt\n");
  });
});

test("mergeResolving: a Git without this merge is refused, and only when both sides have commits", posix, async () => {
  await withTopo(async (topo, exportDir) => {
    const { board } = topo.b;
    const shim = path.join(topo.dir, "old-git");
    mkdirSync(shim);
    const PATH = process.env.PATH!;
    writeFileSync(path.join(shim, "git"), `#!/bin/sh\nPATH='${PATH}'\ncase " $* " in *" merge-tree "*) echo 'usage: git merge-tree <base-tree> <branch1> <branch2>' >&2; exit 129;; esac\nexec git "$@"\n`, { mode: 0o755 });
    const withOldGit = <T>(step: () => T): T => {
      process.env.PATH = `${shim}${path.delimiter}${PATH}`;
      try { return step(); } finally { process.env.PATH = PATH; }
    };
    diverge(topo, {}, [{ "theirs.txt": "T\n" }], []);
    assert.deepEqual(withOldGit(() => mergeResolving(board, exportDir)), { status: "clean" }, "only theirs");
    commit(topo.b, "mine", { "mine.txt": "MINE\n" });
    assert.deepEqual(withOldGit(() => mergeResolving(board, exportDir)), { status: "clean" }, "only mine");
    commit(topo.a, "again", { "theirs.txt": "AGAIN\n" });
    pushBoard(topo.a);
    fetchBoard(board);
    const before = head(board);
    assert.throws(() => withOldGit(() => mergeResolving(board, exportDir)), (err) => isBoardGitError(err) && err.details?.reason === "git_too_old" && /^sync needs Git 2\.38 or newer .* your work is saved in the local board/.test(err.message));
    assert.equal(head(board), before);
    assert.deepEqual(saved(topo, exportDir), []);
  });
});

test("mergeResolving: boards with no commit in common are merged like any other", async () => {
  await withTopo(async (topo, exportDir) => {
    diverge(topo, {}, [{ "a.txt": "THEIRS\n" }], [{ "a.txt": "MINE\n", "mine.txt": "MINE\n" }]);
    const { board } = topo.b;
    git(board, ["reset", "-q", "--hard", git(board, ["commit-tree", "-m", "a root of its own", "HEAD^{tree}"]).trim()]);
    assert.notEqual(gitTry(board, ["merge-base", "HEAD", "origin/board"]).status, 0);
    assert.deepEqual(saved(topo, exportDir), [["a.txt", "MINE\n"]]);
    assert.equal(git(board, ["diff", "--name-status", "origin/board", "HEAD"]), "A\tmine.txt\n");
  });
});

test("mergeResolving: a conflict in a file whose name is not UTF-8 stops the sync before anything is written", posix, async () => {
  await withTopo(async (topo, exportDir) => {
    diverge(topo, {}, [], []);
    const { board } = topo.b;
    const before = head(board);
    // Built from objects: not every disk takes such a name.
    const [mine, theirs] = ["MINE\n", "THEIRS\n"].map((text) => {
      writeFileSync(path.join(topo.dir, "text"), text);
      const blob = git(board, ["hash-object", "-w", path.join(topo.dir, "text")]).trim();
      const tree = execFileSync("git", ["-C", board, "mktree"], { input: Buffer.concat([Buffer.from(`100644 blob ${blob}\tcaf`), Buffer.from([0xe9]), Buffer.from("\n")]), encoding: "utf8" }).trim();
      return git(board, ["commit-tree", "-p", before, "-m", "odd", tree]).trim();
    }) as [string, string];
    git(board, ["update-ref", "refs/heads/board", mine]);
    git(board, ["update-ref", "refs/remotes/origin/board", theirs]);
    assert.throws(() => mergeResolving(board, exportDir), (err) => isBoardGitError(err) && err.details?.reason === "unreadable_name");
    assert.equal(head(board), mine);
    assert.equal(existsSync(exportDir), false);
  });
});
