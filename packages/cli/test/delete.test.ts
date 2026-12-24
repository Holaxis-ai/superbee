/**
 * `agentstate-lite delete --doc-key <key>` — the top-level, key-addressed delete verb
 * (symmetric with `promote`/`pull`; the DELETE-operation pass, binding plan item 9).
 *
 * Covers the same `.md`-suffix routing split `promote`/`pull` use (A6/B6), the CAS contract
 * (`--expected-version` omitted = unconditional; a stale token = CONFLICT exit 5), idempotency
 * (an absent key is `deleted:false`, exit 0, never NOT_FOUND), the no-positionals guard, and
 * registration in `KNOWN_COMMANDS`/the command reference. `doc.test.ts` covers `doc delete
 * <id>`, the concept-native form this verb complements.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { initBundle, readDoc, readBlob, writeDoc, writeBlob, readDocVersioned } from "@superbee/core";

import { deleteCommand, type DeleteCliDeps } from "../src/commands/delete.js";
import { docDelete } from "../src/commands/doc/delete.js";
import { CliError, toExit } from "../src/errors.js";
import { KNOWN_COMMANDS } from "../src/cli.js";
import { commandReference } from "../src/reference.js";
import { testInvocation } from "./support/command-prefix.js";

const OLD_TS = "2020-01-01T00:00:00.000Z";

async function withDeleteActorEnv<T>(env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
  const keys = ["SUPERBEE_ACTOR"] as const;
  const before = keys.map(key => process.env[key]);
  for (const key of keys) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try { return await run(); }
  finally {
    for (const [i, key] of keys.entries()) {
      if (before[i] === undefined) delete process.env[key];
      else process.env[key] = before[i];
    }
  }
}

const DOCUMENT_DELETE_SURFACES = [
  { name: "doc delete", run: (root: string, flags: string[]) => docDelete(["notes/a", "--dir", root, "--json", ...flags], { stdout: () => {} }) },
  { name: "delete --doc-key", run: (root: string, flags: string[]) => deleteCommand(["--doc-key", "notes/a.md", "--dir", root, "--json", ...flags], { stdout: () => {} }) },
];
for (const surface of DOCUMENT_DELETE_SURFACES) {
  for (const row of [
    { name: "v0.1 free-form configured actor", edition: "0.1", env: { SUPERBEE_ACTOR: "legacy name" }, flags: [], refused: false },
    { name: "v0.2 canonical environment actor", edition: "0.2", env: { SUPERBEE_ACTOR: "human:canonical" }, flags: [], refused: false },
    { name: "explicit actor overrides environment", edition: "0.2", env: { SUPERBEE_ACTOR: "invalid" }, flags: ["--actor", "human:explicit"], refused: false },
    { name: "missing actor is allowed", edition: "0.2", env: {}, flags: [], refused: false },
    { name: "invalid configured actor", edition: "0.2", env: { SUPERBEE_ACTOR: "invalid" }, flags: [], refused: true },
    { name: "blank configured actor", edition: "0.2", env: { SUPERBEE_ACTOR: " " }, flags: [], refused: true },
    { name: "blank explicit actor", edition: "0.2", env: {}, flags: ["--actor", " "], refused: true },
    { name: "invalid configured actor still refuses absence", edition: "0.2", env: { SUPERBEE_ACTOR: "invalid" }, flags: [], refused: true, absent: true },
  ] as const) {
    test(`${surface.name} actor policy: ${row.name}`, async () => {
      const root = await tempDir();
      try {
        await initBundle(root, { okfVersion: row.edition });
        const absent = "absent" in row && row.absent;
        if (!absent) await writeDoc({ root }, { id: "notes/a", frontmatter: { type: "Note" }, body: "keep until accepted" });
        const file = path.join(root, "notes/a.md");
        const before = absent ? undefined : await readFile(file);
        await withDeleteActorEnv(row.env, async () => {
          if (row.refused) await assert.rejects(() => surface.run(root, [...row.flags]), (error: unknown) => error instanceof CliError && error.code === "USAGE");
          else await surface.run(root, [...row.flags]);
        });
        if (row.refused && !absent) assert.deepEqual(await readFile(file), before);
        else await assert.rejects(() => readFile(file), { code: "ENOENT" });
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  }
  test(`${surface.name}: absent document remains success with an explicit stale token`, async () => {
    const { dir, cleanup } = await makeBundle();
    try {
      await withDeleteActorEnv({}, () => surface.run(dir, ["--expected-version", "old-version"]));
    } finally { await cleanup(); }
  });
  test(`${surface.name}: a literal .md-suffixed concept is deleted without touching reserved bytes`, async () => {
    const { dir, cleanup } = await makeBundle();
    try {
      await writeDoc({ root: dir }, { id: "index.md", frontmatter: { type: "Note" }, body: "ordinary concept" });
      const index = await readFile(path.join(dir, "index.md"));
      await withDeleteActorEnv({}, () => surface.name === "doc delete"
        ? docDelete(["index.md.md", "--dir", dir], { stdout: () => {} })
        : deleteCommand(["--doc-key", "index.md.md", "--dir", dir], { stdout: () => {} }));
      await assert.rejects(() => readFile(path.join(dir, "index.md.md")), { code: "ENOENT" });
      assert.deepEqual(await readFile(path.join(dir, "index.md")), index);
    } finally { await cleanup(); }
  });
}

test("delete blob route ignores invalid and blank document attribution", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    for (const env of [{ SUPERBEE_ACTOR: "invalid" }, { SUPERBEE_ACTOR: " " }] as NodeJS.ProcessEnv[]) {
      await writeBlob({ root: dir }, "keep.bin", new Uint8Array([1, 2, 3]));
      const receipt = await withDeleteActorEnv(env, () => runDelete(["--doc-key", "keep.bin", "--dir", dir, "--actor", " "]));
      assert.equal(receipt.route, "blob");
      assert.equal(receipt.deleted, true);
    }
  } finally { await cleanup(); }
});

// `delete` on a document's key is `doc delete`: one answer per case, and no command to paste that
// holds a version the caller has not read.
const STALE = `sha256:${"0".repeat(64)}`;
for (const row of [
  { name: "a stale version", edition: "0.2", flags: [["--expected-version", STALE]], exit: 5, kept: true },
  { name: "a document that is not there", edition: "0.2", absent: true, flags: [[], ["--expected-version", STALE]], exit: 0 },
  { name: "a version left out where it is needed, or blank", edition: "0.3", flags: [[], ["--expected-version", " "]], exit: 2, kept: true },
  { name: "a document other documents link to", edition: "0.2", flags: [[]], exit: 0 },
  { name: "a reserved file, bundle or not", edition: "0.2", id: "index", flags: [[], ["--dir", "/superbee/no-such-bundle"]], exit: 2, kept: true },
] as const) {
  test(`both delete spellings give one answer: ${row.name}`, async () => {
    for (const flags of row.flags as readonly (readonly string[])[]) {
      const answers: unknown[] = [];
      for (const spelling of ["doc delete", "delete --doc-key"] as const) {
        const { dir, cleanup } = await makeBundle(row.edition);
        try {
          const id = (row as { id?: string }).id ?? "notes/a";
          const note = (body: string) => `---\ntype: Note\n---\n${body}\n`;
          await mkdir(path.join(dir, "notes"));
          if (!("absent" in row)) await writeFile(path.join(dir, "notes/a.md"), note("An edit nobody has read."));
          await writeFile(path.join(dir, "notes/b.md"), note("See [a](a.md)."));
          const { version } = await readDocVersioned({ root: dir }, "notes/b");
          const unread = "absent" in row ? version : (await readDocVersioned({ root: dir }, "notes/a")).version;
          let out = "";
          const argv = ["--dir", dir, ...flags, "--json"], io = { stdout: (text: string) => void (out += text) };
          const exit = await withDeleteActorEnv({}, async () => {
            await (spelling === "doc delete" ? docDelete([id, ...argv], io) : deleteCommand(["--doc-key", `${id}.md`, ...argv], io));
            return 0;
          }).catch((error: unknown) => {
            const { exitCode, envelope } = toExit(error);
            const help = envelope.error.help ?? "";
            assert.ok(!help.includes(String(unread)), help);
            out = JSON.stringify(envelope);
            return exitCode;
          });
          assert.equal(exit, row.exit, out);
          assert.equal(await readFile(path.join(dir, "notes/a.md")).then(() => true, () => false), "kept" in row);
          assert.equal((await readDocVersioned({ root: dir }, "notes/b")).version, version, "a delete leaves other documents' links alone");
          answers.push(JSON.parse(out));
        } finally { await cleanup(); }
      }
      assert.deepEqual(answers[1], answers[0]);
    }
  });
}

test("delete of a file at a stale version points at pull, never at a delete holding the version nobody read", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    const old = await writeBlob({ root: dir }, "files/a.txt", new TextEncoder().encode("one"));
    await writeBlob({ root: dir }, "files/a.txt", new TextEncoder().encode("two"));
    const current = (await readBlob({ root: dir }, "files/a.txt"))!.version;
    await assert.rejects(() => deleteCommand(["--doc-key", "files/a.txt", "--expected-version", String(old), "--dir", dir]), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.exitCode, 5);
      assert.deepEqual(error.details, { expected: old, actual: current });
      assert.match(error.help!, / pull --doc-key files\/a\.txt --out <path>$/);
      return true;
    });
    assert.ok(await readBlob({ root: dir }, "files/a.txt"));
  } finally { await cleanup(); }
});

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "agentstate-lite-delete-test-"));
}

async function makeBundle(okfVersion = "0.2"): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await tempDir();
  await initBundle(dir, { okfVersion });
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Run `delete`, capturing + parsing its `--json` stdout. */
async function runDelete(argv: string[], deps: Partial<DeleteCliDeps> = {}): Promise<Record<string, unknown>> {
  let out = "";
  await deleteCommand([...argv, "--json"], { stdout: (s) => (out += s), ...deps });
  return JSON.parse(out) as Record<string, unknown>;
}

// ── doc route ──────────────────────────────────────────────────────────────

test("delete --doc-key <x>.md: routes as a DOC, removes it, and it is genuinely gone", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    await writeDoc({ root: dir }, { id: "concepts/a", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "Body." });

    const result = await runDelete(["--doc-key", "concepts/a.md", "--dir", dir]);
    assert.equal(result.doc, "deleted");
    assert.equal(result.id, "concepts/a");
    assert.equal(result.deleted, true);
    assert.match((result.help as string[])[0]!, /\blist$/);

    await assert.rejects(() => readDoc({ root: dir }, "concepts/a"));
  } finally {
    await cleanup();
  }
});

test("delete --doc-key names exactly that file, also beside a document whose own name ends in .md", async () => {
  for (const [key, left] of [["x.md", "x.md.md"], ["x.md.md", "x.md"]] as const) {
    const { dir, cleanup } = await makeBundle();
    try {
      for (const file of ["x.md", "x.md.md"]) await writeFile(path.join(dir, file), "---\ntype: Note\n---\n");
      assert.equal((await runDelete(["--doc-key", key, "--dir", dir])).deleted, true);
      assert.deepEqual((await readdir(dir)).filter((file) => file.startsWith("x")), [left]);
    } finally { await cleanup(); }
  }
});

test("delete --doc-key <X>.MD (case-insensitive): routes as a DOC exactly like the lowercase form", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    await writeDoc({ root: dir }, { id: "concepts/mixed", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "x" });
    const result = await runDelete(["--doc-key", "concepts/mixed.MD", "--dir", dir]);
    assert.equal(result.id, "concepts/mixed");
    assert.equal(result.deleted, true);
    await assert.rejects(() => readDoc({ root: dir }, "concepts/mixed"));
  } finally {
    await cleanup();
  }
});

test("delete --doc-key <absent>.md: idempotent — deleted:false, exit 0, never NOT_FOUND", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    const result = await runDelete(["--doc-key", "concepts/never-existed.md", "--dir", dir]);
    assert.equal(result.id, "concepts/never-existed");
    assert.equal(result.deleted, false);
  } finally {
    await cleanup();
  }
});

// ── blob route ─────────────────────────────────────────────────────────────

test("delete --doc-key <key> (non-.md): routes as a BLOB, removes it, and it is genuinely gone", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    await writeBlob({ root: dir }, "artifacts/report.html", new TextEncoder().encode("<p>hi</p>"));

    const result = await runDelete(["--doc-key", "artifacts/report.html", "--dir", dir]);
    assert.equal(result.delete, "deleted");
    assert.equal(result.route, "blob");
    assert.equal(result.key, "artifacts/report.html");
    assert.equal(result.deleted, true);
    assert.match((result.help as string[])[0]!, /\blist$/);

    assert.equal(await readBlob({ root: dir }, "artifacts/report.html"), null);
  } finally {
    await cleanup();
  }
});

test("delete --doc-key <absent-blob>: idempotent — deleted:false, exit 0", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    const result = await runDelete(["--doc-key", "artifacts/never-existed.bin", "--dir", dir]);
    assert.equal(result.route, "blob");
    assert.equal(result.deleted, false);
  } finally {
    await cleanup();
  }
});

// ── CAS ────────────────────────────────────────────────────────────────────

test("delete --expected-version: a stale token is STALE_HEAD (exit 5, {expected,actual} details); the current token succeeds", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    await writeDoc({ root: dir }, { id: "concepts/a", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "v1" });
    const { version: v1 } = await readDocVersioned({ root: dir }, "concepts/a");
    await writeDoc({ root: dir }, { id: "concepts/a", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "v2" });
    const { version: v2 } = await readDocVersioned({ root: dir }, "concepts/a");
    assert.notEqual(v1, v2);

    await assert.rejects(
      () => deleteCommand(["--doc-key", "concepts/a.md", "--expected-version", v1, "--dir", dir, "--json"], {}),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "STALE_HEAD");
        assert.equal(err.exitCode, 5);
        assert.deepEqual(err.details, { expected: v1, actual: v2 });
        return true;
      },
    );
    assert.equal((await readDoc({ root: dir }, "concepts/a")).body.trim(), "v2"); // untouched

    const result = await runDelete(["--doc-key", "concepts/a.md", "--expected-version", v2, "--dir", dir]);
    assert.equal(result.deleted, true);
  } finally {
    await cleanup();
  }
});

test("delete --expected-version '' (blank): USAGE (exit 2), does NOT silently downgrade to an unconditional delete", async () => {
  const { dir, cleanup } = await makeBundle();
  try {
    await writeDoc({ root: dir }, { id: "concepts/a", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "keep" });
    await assert.rejects(
      () => deleteCommand(["--doc-key", "concepts/a.md", "--expected-version", "", "--dir", dir, "--json"], {}),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "USAGE");
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /empty value/);
        return true;
      },
    );
    // The doc must survive — a blank CAS token must never delete unconditionally.
    assert.equal((await readDoc({ root: dir }, "concepts/a")).body.trim(), "keep");
  } finally {
    await cleanup();
  }
});

// ── usage guards ───────────────────────────────────────────────────────────

test("delete: --doc-key is required (USAGE, exit 2)", async () => {
  await assert.rejects(
    () => deleteCommand(["--dir", "/does/not/matter", "--json"], {}),
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "USAGE");
      assert.equal(err.exitCode, 2);
      assert.match(err.message, /--doc-key/);
      return true;
    },
  );
});

test("delete: a stray positional is a USAGE error, not silently absorbed", async () => {
  await assert.rejects(
    () => deleteCommand(["stray.md", "--doc-key", "x.md", "--json"], {}),
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, "USAGE");
      assert.match(err.message, /positional/);
      return true;
    },
  );
});

test("delete --help: prints usage and does not touch a bundle", async () => {
  let out = "";
  await deleteCommand(["--help"], { stdout: (s) => (out += s) });
  assert.match(out, /superbee delete/);
});

// ── registration ─────────────────────────────────────────────────────────────

test("delete is registered in KNOWN_COMMANDS and the command reference", () => {
  assert.ok(KNOWN_COMMANDS.includes("delete"));
  const ref = commandReference(testInvocation("agentstate-lite"));
  const artifacts = ref.commands["Artifacts"] ?? [];
  assert.ok(artifacts.some((l) => l.startsWith("delete ")));
});
