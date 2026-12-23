// Exercise path identity, links, modes and timestamps on both native filesystems.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { moveBoard, settleStoppedMove } from "../src/index.js";
import { beforeChange } from "./before-change.mjs";
import { BOARD_BRANCH, git, pushBoard, withActionAtGitCall, type TwoCloneTopology } from "./git-harness.js";
import { pullBoard } from "./pull.js";
import { LONG, kept, posix, read, status, withScene, withStoppedMove } from "./move-scene.js";

test("settleStoppedMove: a file that cannot be read, and any name, slow nothing down and keep nothing from going back", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withScene(async ({ theirs, board, gitDir, push }) => {
    const names = ['"quoted".txt', "two\nlines.txt", " space .txt", "caf\u00e9.txt", ...Array.from({ length: 60 }, (_, index) => `f${index}.txt`)];
    for (const name of names) writeFileSync(path.join(theirs, name), LONG("OLD"));
    const from = push("old");
    assert.equal(pullBoard(board).updated, true);
    for (const name of names) writeFileSync(path.join(theirs, name), LONG("NEW"));
    const to = push("new");
    git(board, ["fetch", "-q", "origin"]);
    writeFileSync(path.join(gitDir, "superbee-move"), `${BOARD_BRANCH} ${from} ${to}\n`);
    for (const name of names) writeFileSync(path.join(board, name), LONG("NEW"));
    chmodSync(path.join(board, "f0.txt"), 0o000);
    const { calls } = await withActionAtGitCall(":", 0, () => settleStoppedMove(board));
    chmodSync(path.join(board, "f0.txt"), 0o644);
    assert.ok(calls.length < 12, `${calls.length} Git calls for ${names.length} files`);
    assert.deepEqual(names.filter((name) => read(board, name) !== LONG("OLD")), ["f0.txt"]);
  });
});

test("pull: a save of the same length in the same second as the last commit is seen", posix, async () => {
  await withStoppedMove(({ board, record }) => {
    rmSync(record, { force: true });
    const file = path.join(board, "old.txt");
    const second = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, second, second);
    git(board, ["update-index", "--refresh"]);
    utimesSync(path.join(path.dirname(record), "index"), second, second);
    writeFileSync(file, LONG("0LD old.txt"));
    utimesSync(file, second, second);
    // The stamp Git keeps for the file also has the time it was last changed in any way, in seconds.
    git(board, ["config", "core.trustctime", "false"]);
    assert.equal(pullBoard(board).swallowed, "dirty");
    assert.equal(read(board, "old.txt"), LONG("0LD old.txt"));
  });
});

test("move: a file only touched is not called changed, however often", posix, async () => {
  await withStoppedMove(async ({ board, record }) => {
    rmSync(record, { force: true });
    const touch = `touch -t 2001010000.$(printf '%02d' $(( $(cat '${board}/../n' 2>/dev/null || echo 0) % 60 ))) '${board}/old.txt'; echo $(( $(cat '${board}/../n' 2>/dev/null || echo 0) + 1 )) > '${board}/../n'`;
    const [from, to] = git(board, ["rev-parse", "HEAD", `origin/${BOARD_BRANCH}`]).split("\n") as [string, string];
    const once = await withActionAtGitCall(`[ -e '${board}/../n' ] || { ${touch}; }`, " read-tree -n ", () => moveBoard(board, BOARD_BRANCH, from, to));
    assert.equal(once.result, null, "one touch does not stop it");
    git(board, ["reset", "-q", "--hard", from]);
    const always = await withActionAtGitCall(touch, " read-tree -n ", () => moveBoard(board, BOARD_BRANCH, from, to));
    assert.deepEqual(always.result, { status: "edited" }, "the caller says that the file is still being edited");
  });
});

test("pull: files arrive as Git itself checks them out", posix, async () => {
  await withScene(({ theirs, board, topo, push }) => {
    const at = (file: string) => path.join(theirs, file);
    for (const file of ["Name.txt", "run.sh", "was-link", "tree/deep/a.txt"]) {
      mkdirSync(path.dirname(at(file)), { recursive: true });
      writeFileSync(at(file), `${file}\n`);
    }
    symlinkSync("run.sh", at("link"));
    push("first");
    assert.equal(pullBoard(board).updated, true);
    // An empty folder is no obstacle, as it is none for Git.
    mkdirSync(path.join(board, "empty/inner"), { recursive: true });
    git(topo.b.root, ["config", "filter.up.smudge", "tr a-z A-Z"]);
    git(topo.b.root, ["config", "filter.up.clean", "tr A-Z a-z"]);

    git(theirs, ["mv", "Name.txt", "name.txt"]);
    chmodSync(at("run.sh"), 0o755);
    rmSync(at("link"));
    writeFileSync(at("link"), "a file now\n");
    rmSync(at("was-link"));
    symlinkSync("run.sh", at("was-link"));
    rmSync(at("tree"), { recursive: true });
    writeFileSync(at("tree"), "a file where a folder was\n");
    writeFileSync(at("empty"), "a file where an empty folder is\n");
    // Arrives together with the file it is about.
    writeFileSync(at(".gitattributes"), "*.up filter=up\n");
    writeFileSync(at("loud.up"), "loud\n");
    const sub = path.join(topo.dir, "sub");
    git(topo.dir, ["init", "-q", sub]);
    git(sub, ["commit", "-q", "--allow-empty", "-m", "sub"]);
    git(theirs, ["update-index", "--add", "--cacheinfo", `160000,${git(sub, ["rev-parse", "HEAD"]).trim()},module`]);
    mkdirSync(at("module"));
    git(theirs, ["add", "--", "name.txt", "run.sh", "link", "was-link", "tree", "empty", ".gitattributes", "loud.up"]);
    git(theirs, ["commit", "-q", "-m", "second"]);
    pushBoard(topo.a);
    assert.equal(pullBoard(board).updated, true);

    assert.equal(status(board), "");
    assert.ok(readdirSync(board).includes("name.txt") && !readdirSync(board).includes("Name.txt"));
    assert.equal(lstatSync(path.join(board, "run.sh")).mode & 0o111, 0o111);
    assert.equal(read(board, "link"), "a file now\n");
    assert.equal(readlinkSync(path.join(board, "was-link")), "run.sh");
    assert.equal(read(board, "tree"), "a file where a folder was\n");
    assert.equal(read(board, "empty"), "a file where an empty folder is\n");
    assert.equal(read(board, "loud.up"), "LOUD\n");
    assert.ok(lstatSync(path.join(board, "module")).isDirectory());
  });
});

test("pull: a teammate's file whose name differs from one here only in letter case replaces nothing", posix, async (t) => {
  await withScene(({ theirs, board, push }) => {
    writeFileSync(path.join(board, "probe"), "");
    const ignoresCase = existsSync(path.join(board, "PROBE"));
    rmSync(path.join(board, "probe"));
    if (!ignoresCase) return t.skip("this disk tells the two names apart");
    writeFileSync(path.join(theirs, "readme.txt"), "ONE\n");
    push("one");
    assert.equal(pullBoard(board).updated, true);
    const other = git(theirs, ["hash-object", "-w", path.join(theirs, "tasks/seed-one.md")]).trim();
    git(theirs, ["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", `100644,${other},README.txt`]);
    git(theirs, ["commit", "-q", "-m", "two"]);
    git(theirs, ["push", "-q", "origin", BOARD_BRANCH]);
    git(board, ["fetch", "-q", "origin"]);
    const [from, to] = git(board, ["rev-parse", "HEAD", `origin/${BOARD_BRANCH}`]).split("\n") as [string, string];
    const shared = moveBoard(board, BOARD_BRANCH, from, to)?.refusal;
    assert.deepEqual(shared?.details, { reason: "path_taken", path: "README.txt" });
    assert.equal(shared?.help, "rename one of the two files, on either side, then re-run sync", "moved out, it would be deleted for everyone");
    git(board, ["rm", "-q", "--cached", "readme.txt"]);
    git(board, ["commit", "-q", "-m", "not on the board"]);
    const own = moveBoard(board, BOARD_BRANCH, git(board, ["rev-parse", "HEAD"]).trim(), to)?.refusal;
    assert.match(own?.help ?? "", /^move README\.txt out of the board folder, or, if Git does not ignore it, run a full sync/);
    git(board, ["reset", "-q", "--hard", from]);
    assert.equal(pullBoard(board).failure?.details?.reason, "path_taken");
    assert.equal(read(board, "readme.txt"), "ONE\n");
    assert.equal(status(board), "");
  });
});

/** A folder outside the board, holding `x.txt` and an empty folder, and the check that it is still exactly so. */
function outsideOf(topo: TwoCloneTopology): { outside: string; untouched(what: string): void } {
  const outside = path.join(topo.dir, "outside");
  mkdirSync(path.join(outside, "empty"), { recursive: true });
  writeFileSync(path.join(outside, "x.txt"), "SAME\n");
  const listed = () => (readdirSync(outside, { recursive: true }) as string[]).sort().map((name) => `${name} ${lstatSync(path.join(outside, name)).ino}`);
  const before = listed();
  return { outside, untouched: (what) => assert.deepEqual(listed(), before, what) };
}

test("move: nothing is created, replaced or removed through a link", posix, async () => {
  // Each: what is on the board first, where the link then is, and what the teammate does.
  type Files = Record<string, string | null>;
  const cases: Record<string, { first?: Files; link: string; then: Files }> = {
    "a new file in it": { link: "box", then: { "box/new.txt": "NEW\n" } },
    "a new file further down": { link: "a/box", then: { "a/box/deep/new.txt": "NEW\n" } },
    "a changed file in a folder that became it": { first: { "box/x.txt": "SAME\n" }, link: "box", then: { "box/x.txt": "NEW\n" } },
    "a deleted file in a folder that became it": { first: { "box/x.txt": "SAME\n" }, link: "box", then: { "box/x.txt": null } },
    "a file where a folder holding it is": { link: "box/empty", then: { box: "NEW\n" } },
  };
  for (const [what, { first = {}, link, then }] of Object.entries(cases)) {
    await withScene(({ topo, theirs, board, gitDir, push }) => {
      const { outside, untouched } = outsideOf(topo);
      const save = (files: Files): void => {
        for (const [file, text] of Object.entries(files)) {
          if (text !== null) mkdirSync(path.dirname(path.join(theirs, file)), { recursive: true });
          if (text === null) rmSync(path.join(theirs, file));
          else writeFileSync(path.join(theirs, file), text);
        }
      };
      save({ "always.txt": "1\n", ...first });
      push("first");
      assert.equal(pullBoard(board).updated, true);
      save({ "always.txt": "2\n", ...then });
      push("then");
      rmSync(path.join(board, link), { recursive: true, force: true });
      mkdirSync(path.dirname(path.join(board, link)), { recursive: true });
      symlinkSync(link.endsWith("empty") ? path.join(outside, "empty") : outside, path.join(board, link));
      const { updated, swallowed, failure } = pullBoard(board);
      assert.equal(updated, false, what);
      // Git itself refuses to replace a folder of my own that holds something, and names it.
      if (link === "box/empty") assert.match(failure?.message ?? "", /'box' would lose untracked files/, what);
      else assert.equal(failure?.details?.reason, "path_taken", `${what} ${swallowed}`);
      assert.equal(read(board, "always.txt"), "1\n", what);
      assert.ok(lstatSync(path.join(board, link)).isSymbolicLink(), what);
      assert.deepEqual(kept(gitDir), [], what);
      untouched(what);
    });
  }
});

test("move: a link that appears between two steps stops it, and one that leaves in the same move does not", posix, async () => {
  await withScene(({ topo, theirs, board, push }) => {
    const { outside, untouched } = outsideOf(topo);
    symlinkSync(outside, path.join(theirs, "link"));
    for (const folder of ["in", "out"]) mkdirSync(path.join(theirs, folder));
    for (const file of ["in/x.txt", "out/x.txt"]) writeFileSync(path.join(theirs, file), "SAME\n");
    push("first");
    assert.equal(pullBoard(board).updated, true);
    rmSync(path.join(theirs, "link"));
    mkdirSync(path.join(theirs, "link"));
    for (const file of ["a.txt", "in/x.txt", "link/x.txt"]) writeFileSync(path.join(theirs, file), "NEW\n");
    rmSync(path.join(theirs, "out"), { recursive: true });
    push("then");
    for (const folder of ["in", "out"]) {
      const undo = beforeChange(board, (count: number) => {
        if (count !== 1) return;
        renameSync(path.join(board, folder), path.join(topo.dir, "aside"));
        symlinkSync(outside, path.join(board, folder));
      });
      const { updated } = pullBoard(board);
      undo();
      assert.equal(updated, false, folder);
      untouched(folder);
      rmSync(path.join(board, folder));
      renameSync(path.join(topo.dir, "aside"), path.join(board, folder));
      assert.equal(status(board), "", folder);
    }
    assert.equal(pullBoard(board).updated, true);
    assert.equal(read(board, "link/x.txt"), "NEW\n");
    assert.equal(lstatSync(path.join(board, "link")).isDirectory(), true);
    untouched("the link left");
  });
});

test("settleStoppedMove: undoing goes through no link either", posix, async () => {
  await withStoppedMove(({ topo, board, stop }) => {
    const { outside, untouched } = outsideOf(topo);
    writeFileSync(path.join(outside, "x.txt"), LONG("NEW x"));
    stop(5);
    // It holds exactly what the move put there, and what it deleted is not there.
    rmSync(path.join(board, "plan"), { recursive: true });
    symlinkSync(outside, path.join(board, "plan"));
    settleStoppedMove(board);
    untouched("the arriving version");
    assert.ok(lstatSync(path.join(board, "plan")).isSymbolicLink());
    assert.equal(read(board, "gone.txt"), LONG("OLD gone.txt"), "and the rest goes back");
  });
  await withScene(({ topo, theirs, board, gitDir, push }) => {
    const { outside, untouched } = outsideOf(topo);
    mkdirSync(path.join(theirs, "box"));
    writeFileSync(path.join(theirs, "box/gone.txt"), "OLD\n");
    const from = push("old");
    assert.equal(pullBoard(board).updated, true);
    rmSync(path.join(theirs, "box"), { recursive: true });
    writeFileSync(path.join(theirs, "other.txt"), "NEW\n");
    const to = push("new");
    git(board, ["fetch", "-q", "origin"]);
    writeFileSync(path.join(gitDir, "superbee-move"), `${BOARD_BRANCH} ${from} ${to}\n`);
    rmSync(path.join(board, "box"), { recursive: true });
    symlinkSync(outside, path.join(board, "box"));
    settleStoppedMove(board);
    untouched("a file to put back");
  });
});

/** A commit on `parent` whose tree also has `file`, which no Git command would write. */
function commitWith(repo: string, parent: string, file: string): string {
  const blob = git(repo, ["hash-object", "-w", path.join(repo, "index.md")]).trim();
  const tree = (rows: Array<[mode: string, name: string, id: string]>): string => {
    const raw = path.join(path.dirname(repo), "tree");
    const order = ([mode, name]: [string, string, string]) => Buffer.from(mode === "40000" ? `${name}/` : name);
    writeFileSync(raw, Buffer.concat(rows.sort((a, b) => order(a).compare(order(b))).map(([mode, name, id]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]))));
    return git(repo, ["hash-object", "-t", "tree", "-w", "--literally", raw]).trim();
  };
  const names = file.split("/");
  let row: [string, string, string] = ["100644", names.pop()!, blob];
  for (const name of names.reverse()) row = ["40000", name, tree([row])];
  const rows = git(repo, ["ls-tree", "-z", parent]).split("\0").filter(Boolean).map((line): [string, string, string] => {
    const [meta = "", name = ""] = line.split("\t");
    const [mode = "", , id = ""] = meta.split(" ");
    return [mode.replace(/^0/, ""), name, id];
  });
  return git(repo, ["commit-tree", "-p", parent, "-m", "made by hand", tree([...rows, row])]).trim();
}

test("move: a path Git does not check out is neither written nor removed", posix, async () => {
  const names = [".git/hooks/x", ".git/hooks/absent", ".GIT/hooks/x", ".g\u200cit/hooks/x", "git~1/hooks/x", "tasks/.git/x", ".git", "../beside.txt", "tasks/../../beside.txt", "tasks/../index.md", "./index.md"];
  await withScene(({ topo, board: linked }) => {
    const standalone = path.join(topo.dir, "standalone");
    git(topo.dir, ["clone", "-q", "--branch", BOARD_BRANCH, topo.origin, standalone]);
    for (const board of [linked, standalone]) {
      // Git refuses these two disks' own spellings of `.git` everywhere only when told to.
      for (const disk of ["HFS", "NTFS"]) git(board, ["config", `core.protect${disk}`, "true"]);
      const beside = path.join(path.dirname(board), "beside.txt");
      const hook = path.join(git(board, ["rev-parse", "--absolute-git-dir"]).trim(), "hooks", "x");
      mkdirSync(path.dirname(hook), { recursive: true });
      for (const file of [beside, hook]) writeFileSync(file, readFileSync(path.join(board, "index.md")));
      const everything = () => [status(board), read(board, "index.md"), read(path.dirname(beside), "beside.txt"), read(path.dirname(hook), "x"), git(board, ["config", "--list", "--local"])];
      const before = everything();
      const base = git(board, ["rev-parse", "HEAD"]).trim();
      for (const name of names) {
        const bad = commitWith(board, base, name);
        // The same file otherwise would be the only thing that moves.
        const good = git(board, ["commit-tree", "-p", bad, "-m", "without it", `${base}^{tree}`]).trim();
        const changes: number[] = [];
        for (const [from, to] of [[base, bad], [bad, good]] as const) {
          git(board, ["update-ref", `refs/heads/${BOARD_BRANCH}`, from]);
          const undo = beforeChange(board, (count: number) => changes.push(count));
          let moved: ReturnType<typeof moveBoard> = null;
          let refused = false;
          try {
            moved = moveBoard(board, BOARD_BRANCH, from, to);
          } catch (error) {
            assert.match(String(error), /outside repository|invalid path/i, name);
            assert.doesNotMatch((error as { help?: string }).help ?? "", /move .* out of|disk space/, name);
            refused = true;
          } finally {
            undo();
          }
          // One that leaves and is not there needs no step, so the board may move past it.
          if (from === base) assert.ok(refused || moved, name);
          assert.notEqual(moved?.refusal?.details?.reason, "path_taken", `nobody is asked to make room for ${name}`);
          git(board, ["update-ref", `refs/heads/${BOARD_BRANCH}`, base]);
          assert.deepEqual(everything(), before, `${name} ${from === base ? "arriving" : "leaving"}`);
        }
        assert.deepEqual(changes, [], `no file step was taken: ${name}`);
      }
      rmSync(hook);
      rmSync(beside);
    }
  });
});

test("move: two arriving names that are one file on this disk replace nothing", posix, async (t) => {
  await withScene(({ theirs, board, topo }) => {
    writeFileSync(path.join(board, "probe"), "");
    const ignoresCase = existsSync(path.join(board, "PROBE"));
    rmSync(path.join(board, "probe"));
    if (!ignoresCase) return t.skip("this disk tells the two names apart");
    const { outside, untouched } = outsideOf(topo);
    const text = git(theirs, ["hash-object", "-w", path.join(theirs, "index.md")]).trim();
    writeFileSync(path.join(topo.dir, "target"), outside);
    const link = git(theirs, ["hash-object", "-w", path.join(topo.dir, "target")]).trim();
    for (const rows of [[`100644,${text},pair.txt`, `100644,${text},PAIR.txt`], [`120000,${link},box`, `100644,${text},BOX/x.txt`]]) {
      const before = git(board, ["rev-parse", "HEAD"]);
      for (const row of rows) git(theirs, ["-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", row]);
      git(theirs, ["commit", "-q", "-m", "two in one"]);
      git(theirs, ["push", "-q", "origin", BOARD_BRANCH]);
      assert.equal(pullBoard(board).updated, false);
      assert.equal(git(board, ["rev-parse", "HEAD"]), before);
      assert.equal(status(board), "");
      untouched(rows[0]!);
      git(theirs, ["reset", "-q", "--hard", "HEAD~1"]);
      git(theirs, ["push", "-q", "-f", "origin", BOARD_BRANCH]);
    }
  });
});

test("move: a submodule's folder is made and kept, and the folder a command was started in stays", posix, async () => {
  await withScene(({ topo, theirs, board, push }) => {
    const sub = path.join(topo.dir, "sub");
    git(topo.dir, ["init", "-q", sub]);
    git(sub, ["commit", "-q", "--allow-empty", "-m", "sub"]);
    const module = `160000,${git(sub, ["rev-parse", "HEAD"]).trim()}`;
    mkdirSync(path.join(theirs, "here"));
    for (const file of ["swap", "here/only.txt"]) writeFileSync(path.join(theirs, file), "1\n");
    push("first");
    assert.equal(pullBoard(board).updated, true);
    const move = (message: string): void => {
      git(theirs, ["commit", "-q", "-m", message]);
      git(theirs, ["push", "-q", "origin", BOARD_BRANCH]);
    };
    git(theirs, ["rm", "-q", "--cached", "swap"]);
    git(theirs, ["update-index", "--add", "--cacheinfo", `${module},swap`, "--cacheinfo", `${module},added`]);
    git(theirs, ["rm", "-q", "here/only.txt"]);
    move("submodules");
    const started = process.cwd();
    process.chdir(path.join(board, "here"));
    try {
      assert.equal(pullBoard(board).updated, true);
      assert.ok(existsSync(path.join(board, "here")), "Git keeps that folder too");
    } finally {
      process.chdir(started);
    }
    for (const folder of ["swap", "added"]) assert.ok(lstatSync(path.join(board, folder)).isDirectory(), folder);
    assert.equal(status(board), "");

    // Work in a submodule's folder is not removed for a file of that name.
    git(path.join(board, "added"), ["init", "-q"]);
    writeFileSync(path.join(board, "added/work.txt"), "WORK\n");
    const inside = () => (readdirSync(path.join(board, "added"), { recursive: true }) as string[]).sort();
    const all = inside();
    git(theirs, ["rm", "-q", "--cached", "added"]);
    git(theirs, ["update-index", "--add", "--cacheinfo", `100644,${git(theirs, ["rev-parse", "HEAD:index.md"]).trim()},added`]);
    move("a file again");
    assert.equal(pullBoard(board).updated, false);
    assert.deepEqual(inside(), all, "nor any empty folder in it");
  });
});
