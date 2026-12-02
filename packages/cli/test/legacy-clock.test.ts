import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initBundle, readDoc, writeDoc, parseTimestamp } from "@superbee/core";
import { doc } from "../src/commands/doc.js";
import { newCommand } from "../src/commands/new.js";
import { status } from "../src/commands/status.js";
import { CliError } from "../src/errors.js";

const INVALID = ["2026-09-08", "2026-09-08T12:30:00", "September 8, 2026", "2026-02-30T12:30:00Z", "", "   "];
const VALID = ["2026-09-08T12:30:00Z", "2026-09-08T12:30:00-06:00"];
type Command = "write" | "update" | "new";
// No CLI write authors the legacy clock: the write operations manage `timestamp`.

async function fixture(edition: "0.1" | "0.2" = "0.2") {
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-legacy-clock-"));
  const bundle = await initBundle(dir, { okfVersion: edition });
  await writeDoc(bundle, { id: "conventions/note", frontmatter: {
    type: "Convention", governs: "Note", fields: { optional: ["title", "timestamp"] },
  }, body: "" });
  // Imported clock deliberately bypasses normal create metadata to exercise no-op validation.
  await writeFile(path.join(dir, "existing.md"), '---\ntype: Note\ntitle: Keep\ntimestamp: "2026-09-08"\n---\nKeep body\n');
  return { dir, bundle };
}

async function run(command: Command, route: string[], timestamp: string, id = command === "update" ? "existing" : "created") {
  let output = "";
  const args = [...route, "--timestamp", timestamp, "--actor", "process:clock-test", "--json"];
  const deps = { stdout: (s: string) => { output += s; }, readStdin: async () => undefined };
  if (command === "new") await newCommand(["Note", id, ...args], deps);
  else await doc([command, id, ...(command === "write" ? ["--type", "Note", "--body", "Keep body\n"] : []), ...args], deps);
  return JSON.parse(output) as Record<string, unknown>;
}

for (const edition of ["0.1", "0.2"] as const) {
  test(`new and write: ${edition} refuse --timestamp, valid or not, and write nothing`, async () => {
    const { dir } = await fixture(edition);
    try {
      const before = await readFile(path.join(dir, "existing.md"), "utf8");
      for (const command of ["new", "write"] as const)
        for (const value of [...INVALID, ...VALID, "2026-09-08"]) {
          await assert.rejects(run(command, ["--dir", dir], value), (err: unknown) => err instanceof CliError && err.code === "USAGE", `${command} ${JSON.stringify(value)}`);
          await assert.rejects(readFile(path.join(dir, "created.md")), { code: "ENOENT" });
        }
      assert.equal(await readFile(path.join(dir, "existing.md"), "utf8"), before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("status: effective invalid legacy clocks are separate, bounded, edition-aware and read-only", async () => {
  for (const edition of ["0.1", "0.2"] as const) {
    const { dir, bundle } = await fixture(edition);
    try {
      const rows: Record<string, string> = {
        existing: 'timestamp: "2026-09-08"',
        blank: 'timestamp: ""',
        shadowed: 'timestamp: "2026-09-08"\ngenerated: {at: "2026-09-08T12:30:00Z"}',
        standard: 'timestamp: "2026-09-08"\ngenerated: {at: "invalid"}',
        absent: '',
        valid: 'timestamp: "2026-09-08T12:30:00-06:00"',
      };
      for (const [id, fields] of Object.entries(rows)) {
        await writeFile(path.join(dir, `${id}.md`), `---\ntype: Ungoverned\n${fields}\n---\nKeep body\n`);
      }
      const before = await Promise.all(Object.keys(rows).map((id) => readFile(path.join(dir, `${id}.md`), "utf8")));
      for (const route of [["--dir", dir]]) {
        let output = "";
        await status([...route, "--limit", "1", "--json"], { stdout: (s) => { output += s; } });
        const result = JSON.parse(output);
        if (edition === "0.2") {
          assert.equal(result.invalid_legacy_timestamps, 2);
          assert.equal(result.invalid_timestamps, 1);
          assert.equal(result.no_timestamp, 0);
          assert.equal(result.invalid_legacy_timestamp_fields.total, 2);
          assert.equal(result.invalid_legacy_timestamp_fields.shown, 1);
          assert.equal(result.invalid_legacy_timestamp_fields.rows[0].field, "timestamp");
          assert.match(result.invalid_legacy_timestamp_fields.help, /intended instant/);
        } else {
          assert.equal(result.invalid_legacy_timestamps, undefined);
          assert.equal(result.invalid_legacy_timestamp_fields, undefined);
        }
      }
      assert.deepEqual(await Promise.all(Object.keys(rows).map((id) => readFile(path.join(dir, `${id}.md`), "utf8"))), before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

for (const edition of ["0.1", "0.2"] as const) {
  test(`update: ${edition} continues refusing Kind-declared timestamp assignment`, async () => {
    const { dir } = await fixture(edition);
    try {
      const before = await readFile(path.join(dir, "existing.md"), "utf8");
      for (const value of [...INVALID, ...VALID]) {
        await assert.rejects(run("update", ["--dir", dir], value), /timestamp.*managed metadata/);
        assert.equal(await readFile(path.join(dir, "existing.md"), "utf8"), before);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("new's help says timestamp is managed; status help explains the edition-specific rule", async () => {
  const { dir } = await fixture();
  try {
    for (const [command, args] of [
      [newCommand, ["--help"]],
      [newCommand, ["Note", "--help", "--dir", dir]],
    ] as const) {
      let output = "";
      await command([...args], { stdout: (s) => { output += s; } });
      assert.match(output, /timestamp is managed/);
    }
    let output = "";
    await status(["--help"], { stdout: (s) => { output += s; } });
    assert.match(output, /invalid_legacy_timestamps/);
    assert.match(output, /ungoverned/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
