// `sync --inspect` and `sync --resolve` on a saved conflict of a file that is not a document (a JSON
// feed snapshot, a binary blob): the file is named by its path and settled byte for byte, with the
// document verbs' guarantees. Two clones write the same file; nothing either wrote may be lost.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { runPrintedSync, settleAsPrinted } from "./support/printed-steps.js";
import { withIsolatedUserEnv } from "./support/user-env.js";

import { sync } from "../src/commands/sync.js";
import { shownCopy } from "./support/shown-copy.js";
import { status } from "../src/commands/status.js";
import { CliError } from "../src/errors.js";
import { cliInvocation } from "../src/invocation.js";
import { bundleKey, syncExportsDir } from "../src/cursor.js";
import { git, makeTwoCloneTopology, type BoardRepo, type TwoCloneTopology } from "../../board-git/test/git-harness.js";

interface RunResult {
  out: string;
  err?: CliError;
}

async function capture(home: string, run: (stdout: (text: string) => void) => Promise<void>): Promise<RunResult> {
  const out: string[] = [];
  try {
    await withIsolatedUserEnv(home, () => run((text: string) => void out.push(text)));
    return { out: out.join("") };
  } catch (err) {
    if (err instanceof CliError) return { out: out.join(""), err };
    throw err;
  }
}

const runSync = (home: string, argv: string[]): Promise<RunResult> => capture(home, (stdout) => sync(argv, { stdout }));

const REL = "feeds/snap.json";
const BASE = Buffer.from('{"alerts":[]}\n');
const THEIRS = Buffer.from('{"alerts":["A"]}\n');
// Not valid UTF-8, so only a byte comparison can tell the two sides apart.
const YOURS = Buffer.from([0x7b, 0x22, 0x42, 0x22, 0x3a, 0xff, 0xfe, 0x7d, 0x0a]);

interface Fixture {
  topo: TwoCloneTopology;
  homeA: string;
  homeB: string;
  file(repo: BoardRepo): string;
  saved(slot?: number): string;
  /** A publishes `theirs` first, then B's sync runs into it with `yours`. */
  collide(theirs: Buffer | null, yours: Buffer): Promise<void>;
  cleanup(): Promise<void>;
}

async function fixture(rel = REL): Promise<Fixture> {
  const topo = await makeTwoCloneTopology();
  const homeA = await mkdtemp(path.join(tmpdir(), "sb-conflict-files-a-"));
  const homeB = await mkdtemp(path.join(tmpdir(), "sb-conflict-files-b-"));
  const file = (repo: BoardRepo): string => path.join(repo.board, rel);
  const exportsDir = (): string => syncExportsDir(bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.b.board }), homeB);
  await mkdir(path.dirname(file(topo.a)), { recursive: true });
  await writeFile(file(topo.a), BASE);
  assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
  assert.equal((await runSync(homeB, ["--dir", topo.b.root])).err, undefined);
  return {
    topo,
    homeA,
    homeB,
    file,
    saved: (slot = 1) => (slot === 1 ? path.join(exportsDir(), rel) : path.join(`${exportsDir()}.repeat`, String(slot), rel)),
    async collide(theirs, yours) {
      if (theirs === null) await rm(file(topo.a));
      else await writeFile(file(topo.a), theirs);
      assert.equal((await runSync(homeA, ["--dir", topo.a.root])).err, undefined);
      await writeFile(file(topo.b), yours);
      assert.equal((await runSync(homeB, ["--dir", topo.b.root])).err?.exitCode, 5, "the plain sync converges and saves yours");
    },
    async cleanup() {
      await topo.cleanup();
      await rm(homeA, { recursive: true, force: true });
      await rm(homeB, { recursive: true, force: true });
    },
  };
}

/** Settle as `--inspect` says, with `bytes` as the edit. */
const settleWith = (f: Fixture, bytes: Buffer): Promise<Record<string, any>> =>
  settleAsPrinted(f.homeB, `${cliInvocation()} sync --inspect --doc ${REL} --dir ${f.topo.b.root}`, async () => {
    await mkdir(path.dirname(f.file(f.topo.b)), { recursive: true });
    await writeFile(f.file(f.topo.b), bytes);
  });

/** What `status` says about the board, and the commands it prints. */
async function statusOf(f: Fixture): Promise<{ state: string; help: string[] }> {
  const shown = await capture(f.homeB, (stdout) => status(["--dir", f.topo.b.root, "--json"], { stdout, home: f.homeB, autoPull: async () => undefined }));
  const { sync: board, help } = JSON.parse(shown.out);
  return { state: board.state, help };
}

const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

test("--inspect names a file by its path and shows both sides byte for byte, changing nothing", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const shown = await runSync(f.homeB, ["--inspect", "--doc", REL, "--dir", f.topo.b.root, "--json"]);
    assert.equal(shown.err, undefined, shown.err?.message);
    const record = JSON.parse(shown.out) as Record<string, any>;
    assert.equal(record.conflict, REL);
    assert.equal(record.kind, "file");
    assert.equal(record.reason, "changed_remotely");
    assert.equal(record.local.sha256, sha(YOURS));
    assert.equal(record.local.binary, true, "bytes that are not UTF-8 are not shown as text");
    assert.equal(record.local.content, null);
    assert.equal(record.remote.sha256, sha(THEIRS));
    assert.equal(record.remote.content, THEIRS.toString("utf8"));
    assert.deepEqual(Object.keys(record.choices), ["take", "revise"]);
    assert.ok(record.help.slice(0, 2).every((line: string) => line.includes(`--doc ${REL}`)));
    assert.deepEqual(await readFile(f.file(f.topo.b)), THEIRS);
    assert.deepEqual(await readFile(f.saved()), YOURS);
    assert.equal(git(f.topo.b.board, ["status", "--porcelain"]), "");
  } finally {
    await f.cleanup();
  }
});

test("status and sync point a file's saved conflict at the verbs instead of a hand merge", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const again = await runSync(f.homeB, ["--dir", f.topo.b.root, "--json"]);
    assert.equal(again.err, undefined, again.err?.message);
    const row = JSON.parse(again.out).saved_conflicts.rows[0] as Record<string, string>;
    assert.equal(row.path, REL);
    assert.match(row.next!, new RegExp(`sync --inspect --doc ${REL}`));
    assert.match(row.discard!, new RegExp(`sync --resolve take --doc ${REL}`));
    const shown = await capture(f.homeB, (stdout) => status(["--dir", f.topo.b.board, "--json"], { stdout, home: f.homeB, autoPull: async () => undefined }));
    assert.equal(shown.err, undefined, shown.err?.message);
    assert.ok((JSON.parse(shown.out).help as string[]).some((line) => line.includes(`sync --inspect --doc ${REL}`)));
  } finally {
    await f.cleanup();
  }
});

test("--resolve take restores the teammate's bytes and discards your saved copy", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const taken = await runSync(f.homeB, ["--resolve", "take", "--doc", REL, "--copy", await shownCopy(runSync, f.homeB, REL, f.topo.b.root), "--dir", f.topo.b.root, "--json"]);
    assert.equal(taken.err, undefined, taken.err?.message);
    assert.equal(JSON.parse(taken.out).file_state, "unchanged");
    assert.deepEqual(await readFile(f.file(f.topo.b)), THEIRS);
    assert.equal(existsSync(f.saved()), false);
    const again = await runSync(f.homeB, ["--inspect", "--doc", REL, "--dir", f.topo.b.root]);
    assert.equal(again.err?.code, "NOT_FOUND");
  } finally {
    await f.cleanup();
  }
});

test("take over a change made since the conflict says so and saves it first", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const merged = Buffer.from('{"alerts":["A","B"]}\n');
    await writeFile(f.file(f.topo.b), merged);

    const inspected = JSON.parse((await runSync(f.homeB, ["--inspect", "--doc", REL, "--dir", f.topo.b.root, "--json"])).out) as Record<string, any>;
    assert.match(inspected.choices.take, /unsent edit/);
    assert.equal(inspected.remote.file, undefined, "the file in the folder is no longer the teammate's version");

    const taken = await runSync(f.homeB, ["--resolve", "take", "--doc", REL, "--copy", await shownCopy(runSync, f.homeB, REL, f.topo.b.root), "--dir", f.topo.b.root, "--json"]);
    assert.equal(taken.err, undefined, taken.err?.message);
    const receipt = JSON.parse(taken.out) as Record<string, any>;
    assert.deepEqual(await readFile(f.file(f.topo.b)), THEIRS);
    assert.deepEqual(await readFile(receipt.unsent_edit_saved_at), merged, "the unsent change is saved before take restores theirs");
  } finally {
    await f.cleanup();
  }
});

test("--resolve revise records the file as you merged it, and the next sync publishes it", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const merged = Buffer.from('{"alerts":["A","B"]}\n');
    await writeFile(f.file(f.topo.b), merged);
    const revised = await runSync(f.homeB, ["--resolve", "revise", "--doc", REL, "--copy", await shownCopy(runSync, f.homeB, REL, f.topo.b.root), "--dir", f.topo.b.root, "--json"]);
    assert.equal(revised.err, undefined, revised.err?.message);
    assert.equal(existsSync(f.saved()), false);
    assert.equal((await runSync(f.homeB, ["--dir", f.topo.b.root])).err, undefined);
    assert.equal(git(f.topo.origin, ["show", `board:${REL}`]), merged.toString("utf8"));
  } finally {
    await f.cleanup();
  }
});

test("two saved copies are settled oldest first, and neither is lost", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const newer = Buffer.from('{"alerts":["B2"]}\n');
    await f.collide(Buffer.from('{"alerts":["A2"]}\n'), newer);
    assert.deepEqual(await readFile(f.saved(2)), newer, "the second conflict saved a second copy");

    // The older copy comes first: its text goes into the file, then the newer copy's beside it.
    const older = await settleWith(f, Buffer.concat([YOURS, newer]));
    assert.equal(older.local.sha256, sha(YOURS));
    assert.deepEqual(older.other_copies, [f.saved(2)]);
    const last = JSON.parse((await runSync(f.homeB, ["--inspect", "--doc", REL, "--dir", f.topo.b.root, "--json"])).out) as Record<string, any>;
    assert.equal(last.local.sha256, sha(newer));
    assert.equal((await runSync(f.homeB, ["--resolve", "take", "--doc", REL, "--copy", await shownCopy(runSync, f.homeB, REL, f.topo.b.root), "--dir", f.topo.b.root])).err, undefined);
    assert.deepEqual(await readFile(f.file(f.topo.b)), Buffer.concat([YOURS, newer]), "what was merged and sent stays");
  } finally {
    await f.cleanup();
  }
});

test("a file the teammate deleted is written again byte for byte, recorded and shared", async () => {
  const f = await fixture();
  try {
    await f.collide(null, YOURS);
    const shown = await settleWith(f, YOURS);
    assert.equal(shown.reason, "deleted_remotely");
    assert.equal((await runSync(f.homeA, ["--dir", f.topo.a.root])).err, undefined);
    assert.deepEqual(await readFile(f.file(f.topo.a)), YOURS, "the teammate receives your bytes exactly");
  } finally {
    await f.cleanup();
  }
});

test("a temp file a crashed write left in the board is never committed or pushed", async () => {
  const f = await fixture();
  try {
    const temp = path.join(path.dirname(f.file(f.topo.b)), ".snap.json.4242.1730000000000.0d6c1f4e-7a7e-4c39-9a51-2c5e3b8a9f10.tmp");
    await writeFile(temp, YOURS);
    await writeFile(f.file(f.topo.b), Buffer.from('{"alerts":["B"]}\n'));
    const synced = await runSync(f.homeB, ["--dir", f.topo.b.root]);
    assert.equal(synced.err, undefined, synced.err?.message);
    const tree = git(f.topo.origin, ["ls-tree", "-r", "--name-only", "board"]);
    assert.match(tree, /feeds\/snap\.json/);
    assert.doesNotMatch(tree, /\.tmp/, "the temp stays out of the board");
    assert.ok(existsSync(temp), "and is left where it was, untouched");
    const again = await runSync(f.homeB, ["--dir", f.topo.b.root, "--json"]);
    assert.equal(again.err, undefined, again.err?.message);
  } finally {
    await f.cleanup();
  }
});

test("--doc refuses an absolute path plainly instead of reading it as a bundle path", async () => {
  const f = await fixture();
  try {
    const shown = await runSync(f.homeB, ["--inspect", "--doc", "/etc/hosts", "--dir", f.topo.b.root]);
    assert.equal(shown.err?.code, "USAGE");
    assert.match(shown.err?.message ?? "", /absolute path/);
    assert.doesNotMatch(shown.err?.message ?? "", /'etc\/hosts'/);
  } finally {
    await f.cleanup();
  }
});

test("a crash temp alone in a new untracked folder does not read as a local change", async () => {
  const f = await fixture();
  try {
    const folder = path.join(f.topo.b.board, "feeds", "new");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, ".a.json.4242.1730000000000.0d6c1f4e-7a7e-4c39-9a51-2c5e3b8a9f10.tmp"), "partial");
    const shown = await capture(f.homeB, (stdout) => status(["--dir", f.topo.b.board, "--json"], { stdout, home: f.homeB, autoPull: async () => undefined }));
    assert.equal(shown.err, undefined, shown.err?.message);
    assert.equal(JSON.parse(shown.out).sync.state, "clean", "status stays clean");
    await writeFile(path.join(folder, "a.json"), "{}\n");
    const dirty = await capture(f.homeB, (stdout) => status(["--dir", f.topo.b.board, "--json"], { stdout, home: f.homeB, autoPull: async () => undefined }));
    assert.notEqual(JSON.parse(dirty.out).sync.state, "clean", "a real file beside it still counts");
  } finally {
    await f.cleanup();
  }
});

for (const [name, mine] of [["a file over the folder mine is in", "feeds/snap.json"], ["a folder where mine is a file", "feeds"]] as const) {
  test(`a teammate put ${name}: each printed command works, and settling leaves theirs as it is`, async () => {
    const f = await fixture();
    try {
      const [theirs, yours] = [path.join(f.topo.a.board, "feeds"), path.join(f.topo.b.board, "feeds")];
      if (mine === "feeds") {
        await writeFile(f.file(f.topo.a), THEIRS);
        await rm(yours, { recursive: true });
        await writeFile(yours, YOURS);
      } else {
        await rm(theirs, { recursive: true });
        await writeFile(theirs, THEIRS);
        await writeFile(f.file(f.topo.b), YOURS);
      }
      assert.equal((await runSync(f.homeA, ["--dir", f.topo.a.root])).err, undefined);
      const stopped = await runSync(f.homeB, ["--dir", f.topo.b.root, "--json"]);
      assert.equal(stopped.err?.exitCode, 5);
      const row = (stopped.err?.details?.conflicts as { rows: Record<string, string>[] }).rows.find((each) => (each.path ?? each.id) === mine)!;
      const shown = await runPrintedSync(f.homeB, row.next!);
      assert.equal(shown.local.sha256, sha(YOURS));
      assert.equal(shown.remote.deleted, true, "no file of theirs is at that path");
      const { help } = await statusOf(f);
      assert.deepEqual(help.slice(0, 2), [row.next, shown.help[0]], "status names the same two steps");
      const taken = await runPrintedSync(f.homeB, help[1]!);
      assert.equal(taken.file_state, "absent");
      assert.equal((await statusOf(f)).state, "clean");
      assert.deepEqual(await readFile(mine === "feeds" ? f.file(f.topo.b) : yours), THEIRS);
      assert.equal(git(f.topo.b.board, ["status", "--porcelain"]), "");
    } finally {
      await f.cleanup();
    }
  });
}

test("something of mine in place of a file they have: the printed steps work, and take removes none of it", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const copy = await shownCopy(runSync, f.homeB, REL, f.topo.b.root);
    const folder = path.dirname(f.file(f.topo.b));
    const settle = (choice: string) => runSync(f.homeB, ["--resolve", choice, "--doc", REL, "--copy", copy, "--dir", f.topo.b.root, "--json"]);
    const refused = async () => {
      const [next, discard] = (await statusOf(f)).help;
      assert.equal((await runPrintedSync(f.homeB, next!)).remote.sha256, sha(THEIRS));
      assert.match(discard!, /^rm /);
      assert.equal((await settle("take")).err?.details?.reason, "not_a_regular_file");
      assert.equal((await settle("revise")).err?.code, "CONFLICT");
      assert.deepEqual(await readFile(f.saved()), YOURS);
    };
    await rm(f.file(f.topo.b));
    await mkdir(f.file(f.topo.b));
    await writeFile(path.join(f.file(f.topo.b), "mine.txt"), "in no commit");
    await refused();
    assert.equal(await readFile(path.join(f.file(f.topo.b), "mine.txt"), "utf8"), "in no commit");
    await rm(folder, { recursive: true });
    await writeFile(folder, "a file where the folder was");
    await refused();
    assert.equal(await readFile(folder, "utf8"), "a file where the folder was");
    if (process.platform !== "win32") {
      // A link to nowhere answers as if nothing were there, which is what Windows says under a file too.
      await rm(folder);
      await symlink("nowhere", folder);
      await refused();
      assert.equal(await readlink(folder), "nowhere");
    }
  } finally {
    await f.cleanup();
  }
});

test("a version of theirs that Git cannot read is not taken for a deletion", async () => {
  const f = await fixture();
  try {
    await f.collide(THEIRS, YOURS);
    const copy = await shownCopy(runSync, f.homeB, REL, f.topo.b.root);
    const objectFile = (id: string) => path.resolve(f.topo.b.board, git(f.topo.b.board, ["rev-parse", "--git-path", `objects/${id.slice(0, 2)}/${id.slice(2)}`]).trim());
    const object = objectFile(git(f.topo.b.board, ["rev-parse", `origin/board:${REL}`]).trim());
    const tree = objectFile(git(f.topo.b.board, ["rev-parse", `origin/board:${path.posix.dirname(REL)}`]).trim());
    for (const damage of [async () => { await rm(object, { force: true }); await writeFile(object, "garbage"); }, () => rm(object), () => rm(tree)]) {
      await damage();
      for (const argv of [["--inspect"], ["--resolve", "take", "--copy", copy]]) {
        const run = await runSync(f.homeB, [...argv, "--doc", REL, "--dir", f.topo.b.root, "--json"]);
        assert.match(run.err?.message ?? "", /could not be read, so nothing changed/);
      }
      assert.deepEqual(await readFile(f.file(f.topo.b)), THEIRS);
      assert.deepEqual(await readFile(f.saved()), YOURS);
    }
  } finally {
    await f.cleanup();
  }
});

test("a hidden .md file, which is no document, keeps the verbs", async () => {
  const f = await fixture(".trash/old.md");
  try {
    await f.collide(THEIRS, Buffer.from("mine\n"));
    const shown = JSON.parse((await runSync(f.homeB, ["--dir", f.topo.b.root, "--json"])).out) as Record<string, any>;
    const [row] = shown.saved_conflicts.rows;
    assert.equal(row.path, ".trash/old.md");
    assert.match(row.next, /--inspect --doc \.trash\/old\.md /);
    assert.equal((await runPrintedSync(f.homeB, row.next)).conflict, ".trash/old");
  } finally {
    await f.cleanup();
  }
});
