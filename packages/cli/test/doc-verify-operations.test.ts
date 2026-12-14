/**
 * `doc verify` runs `documents.verify.v1`: the resolved actor is the door's identity, never input.
 * Like every write, the result must satisfy its Kind; the refusal's fix command lets it through.
 * A hosted checkout's guard refusal reaches the command as the guard's own error, nothing written,
 * and a verification without a caller's version is retried across a concurrent change.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FilesystemBackend, VersionConflict, loadKinds, readDoc, type Bundle, type StorageBackend } from "@superbee/core";
import { doc } from "../src/commands/doc.js";
import { CliError } from "../src/errors.js";
import { runVerify } from "../src/mutate.js";

const TASK = "---\ntype: Convention\ntitle: Task\ngoverns: Task\npath: tasks/\nfields:\n  required: [stage]\n  optional: []\n  values:\n    stage: [open, done]\n---\n# Task\n";

async function folder(edition: string): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "superbee-verify-operations-"));
  const write = async (rel: string, text: string) => {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  };
  await write("index.md", `---\nokf_version: "${edition}"\n---\n# fixture\n`);
  await write("conventions/task.md", TASK);
  await write("tasks/good.md", "---\ntype: Task\ntitle: Good\nstage: open\n---\nGood.\n");
  await write("tasks/bad.md", "---\ntype: Task\ntitle: Bad\n---\nBad.\n");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function run(argv: string[]): Promise<Record<string, unknown>> {
  let out = "";
  await doc([...argv, "--json"], { stdout: (s) => (out += s), readStdin: async () => undefined });
  return JSON.parse(out) as Record<string, unknown>;
}

async function refusal(promise: Promise<unknown>): Promise<CliError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CliError, String(error));
    return error;
  }
  assert.fail("expected a refusal");
}

/** The words of a suggested command after the CLI's invocation, with a placeholder filled in. */
function suggested(help: string, fill: Record<string, string>): string[] {
  const words = help.replace(/^.*?superbee /, "").match(/'[^']*'|\S+/g) ?? [];
  return words.map((word) => {
    const bare = word.replace(/^'|'$/g, "");
    return fill[bare] ?? bare;
  });
}

test("a document that fails its Kind is refused, nothing written; the suggested fix lets the verification through", async () => {
  for (const edition of ["0.2", "0.3"]) {
    const { root, cleanup } = await folder(edition);
    try {
      const before = await readFile(path.join(root, "tasks/bad.md"), "utf8");
      const refused = await refusal(run(["verify", "tasks/bad", "--actor", "human:ada", "--dir", root]));
      assert.equal(refused.code, "USAGE");
      assert.match(refused.message, /Nothing was written: every write must satisfy its Kind/);
      assert.equal(await readFile(path.join(root, "tasks/bad.md"), "utf8"), before, edition);
      const fix = suggested(refused.help ?? "", { "<open|done>": "open" });
      assert.deepEqual(fix.slice(0, 3), ["doc", "update", "tasks/bad"], refused.help);
      await run([...fix.slice(1), "--actor", "human:ada", "--dir", root]);
      const verified = await run(["verify", "tasks/bad", "--actor", "human:ada", "--dir", root]);
      assert.deepEqual([verified.changed, verified.trust], [true, "human-reviewed"], edition);
    } finally {
      await cleanup();
    }
  }
});

test("a stale version's suggested read gives the version that then verifies", async () => {
  const { root, cleanup } = await folder("0.2");
  try {
    const stale = await refusal(run(["verify", "tasks/good", "--actor", "human:ada", "--expected-version", `sha256:${"0".repeat(64)}`, "--dir", root]));
    assert.equal(stale.code, "STALE_HEAD");
    const read = await run([...suggested(stale.help ?? "", {}).slice(1), "--dir", root]);
    const verified = await run(["verify", "tasks/good", "--actor", "human:ada", "--expected-version", String(read.head_version), "--dir", root]);
    assert.equal(verified.changed, true);
    assert.deepEqual((await readDoc({ root }, "tasks/good")).frontmatter.verified, [{ by: "human:ada", at: (verified.verified as { latest_at: string }).latest_at }]);
  } finally {
    await cleanup();
  }
});

/** `root`'s bundle with its store wrapped by `wrap`. */
function bundleOf(root: string, wrap: (store: FilesystemBackend) => StorageBackend): Bundle {
  return { root, backend: wrap(new FilesystemBackend(root)) };
}

const verify = async (bundle: Bundle, expectedVersion?: string) =>
  runVerify({
    bundle,
    id: "tasks/good",
    registry: await loadKinds(bundle),
    actor: "human:ada",
    ...(expectedVersion === undefined ? {} : { expectedVersion: expectedVersion as `sha256:${string}` }),
  });

test("a hosted checkout's guard refusal reaches the command as the guard's error, nothing written", async () => {
  const { root, cleanup } = await folder("0.2");
  try {
    const before = await readFile(path.join(root, "tasks/good.md"), "utf8");
    const held = new CliError("FORBIDDEN", "held by the checkout");
    const guarded = bundleOf(root, (store) => new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "write") return async () => { throw held; };
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    }) as StorageBackend);
    await assert.rejects(verify(guarded), (error) => error === held);
    assert.equal(await readFile(path.join(root, "tasks/good.md"), "utf8"), before);
  } finally {
    await cleanup();
  }
});

/** Another writer retitles `tasks/good` after every read of it, `changes` times. */
function contended(root: string, changes: number) {
  return (store: FilesystemBackend): StorageBackend => {
    let left = changes;
    return new Proxy(store, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "read") return (value as (...args: unknown[]) => unknown).bind(target);
        return async (id: string) => {
          const answer = await target.read(id);
          if (id === "tasks/good" && left > 0) {
            left -= 1;
            await writeFile(path.join(root, "tasks/good.md"), `---\ntype: Task\ntitle: Changed ${left}\nstage: open\n---\nGood.\n`);
          }
          return answer;
        };
      },
    }) as StorageBackend;
  };
}

test("without a version a concurrent change is retried and the verification saved; with one it is a conflict", async () => {
  const { root, cleanup } = await folder("0.2");
  try {
    const { result } = await verify(bundleOf(root, contended(root, 2)));
    assert.equal(result.changed, true);
    const stored = await readDoc({ root }, "tasks/good");
    assert.equal(stored.frontmatter.title, "Changed 0");
    assert.equal((stored.frontmatter.verified as unknown[]).length, 1);

    const version = (await new FilesystemBackend(root).read("tasks/good")).version;
    await assert.rejects(verify(bundleOf(root, contended(root, 1)), version), (error) => error instanceof VersionConflict);
  } finally {
    await cleanup();
  }
});

test("0.3 refuses a lossy verification instant and a meaningful edit before a stored review", async () => {
  const { root, cleanup } = await folder("0.3");
  try {
    const file = path.join(root, "tasks/good.md");
    const before = await readFile(file, "utf8");
    const verifyAt = (at: string) => run(["verify", "tasks/good", "--actor", "human:ada", "--at", at, "--dir", root]);
    const precise = await refusal(verifyAt("2026-11-20T10:00:00.000000002Z"));
    assert.match(precise.message, /millisecond/);
    assert.equal(await readFile(file, "utf8"), before);

    const reviewed = await verifyAt("9999-01-01T10:00:00.123000Z");
    assert.equal(reviewed.trust, "human-reviewed");
    const saved = await readFile(file, "utf8");
    const edit = await refusal(run(["update", "tasks/good", "--body", "Revised.", "--actor", "process:writer", "--dir", root]));
    assert.match(edit.message, /clock/);
    assert.equal(await readFile(file, "utf8"), saved);
  } finally {
    await cleanup();
  }
});

test("--at is the door's clock: stored as an ISO UTC instant on every edition; a value Core cannot read is refused", async () => {
  for (const edition of ["0.2", "0.3"]) {
    const { root, cleanup } = await folder(edition);
    try {
      const offset = await run(["verify", "tasks/good", "--actor", "human:ada", "--at", "2026-11-20T12:00:00+02:00", "--dir", root]);
      assert.deepEqual(offset.verified, { count: 1, latest_at: "2026-11-20T10:00:00.000Z" }, edition);
      const date = await refusal(run(["verify", "tasks/good", "--actor", "human:ada", "--at", "2026-02-30", "--dir", root]));
      assert.equal(date.code, "USAGE");
      for (const bad of ["junk", "2026-11-20T10:00:00"]) {
        const refused = await refusal(run(["verify", "tasks/good", "--actor", "human:ada", "--at", bad, "--dir", root]));
        assert.equal(refused.code, "USAGE", `${edition} ${bad}`);
      }
      assert.equal(((await readDoc({ root }, "tasks/good")).frontmatter.verified as unknown[]).length, 1);
    } finally {
      await cleanup();
    }
  }
});
