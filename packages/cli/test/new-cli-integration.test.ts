import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { CONVENTION_TYPE, initBundle, readDoc, writeDoc, type Bundle } from "@superbee/core";
import { shellArg } from "../src/invocation.js";
import { extractSerializedField, parseCommandLine } from "./support/rendered-command.js";

const cliBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../superbee/dist/superbee.mjs");
const T = "2026-07-01T00:00:00.000Z";

// `new` creates through `documents.create.v1`, which refuses the field names `__proto__`,
// `constructor` and `prototype` as every other document write does (`doc update` already refused
// them): nothing is written. Other prototype-looking names are ordinary own properties.
test("built CLI new persists prototype-looking options as exact own properties, refuses unsafe names and rejects omissions", async () => {
  assert.ok(existsSync(cliBin), "root npm run build must create the built CLI before this proof runs");
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-new-built-"));
  try {
    const bundle: Bundle = { root: dir };
    await initBundle(dir, { okfVersion: "0.1" });
    const cases: { field: string; args: string[]; expected?: unknown; values?: string[] }[] = [
      { field: "__proto__", args: ["--__proto__", "proto-value"], values: ["proto-value"] },
      { field: "constructor", args: ["--constructor=ctor-value"], values: ["ctor-value"] },
      { field: "toString", args: ["--toString", "first", "--toString", "second"], expected: ["first", "second"] },
    ];
    for (const entry of cases) {
      const kindName = `Built ${entry.field}`;
      const suffix = entry.field.replaceAll("_", "dash");
      await writeDoc(bundle, {
        id: `conventions/built-${suffix}`,
        frontmatter: {
          type: CONVENTION_TYPE,
          governs: kindName,
          fields: { required: [entry.field], values: entry.values ? Object.fromEntries([[entry.field, entry.values]]) : {} },
          timestamp: T,
        },
        body: "",
      });

      const presentId = `present-${suffix}`;
      const result = spawnSync("node", [cliBin, "new", kindName, presentId, ...entry.args, "--dir", dir, "--json"], { encoding: "utf8" });
      if (entry.expected === undefined) {
        assert.equal(result.status, 2, `stdout=${result.stdout} stderr=${result.stderr}`);
        assert.match(result.stdout, /A field name is empty, reserved or longer than 256 bytes/);
        await assert.rejects(() => readDoc(bundle, presentId));
      } else {
        assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
        const saved = await readDoc(bundle, presentId);
        assert.equal(Object.prototype.hasOwnProperty.call(saved.frontmatter, entry.field), true);
        assert.deepEqual((saved.frontmatter as Record<string, unknown>)[entry.field], entry.expected);
        assert.equal(Object.getPrototypeOf(saved.frontmatter), Object.prototype);
      }

      const missingId = `missing-${suffix}`;
      const missing = spawnSync("node", [cliBin, "new", kindName, missingId, "--dir", dir, "--json"], { encoding: "utf8" });
      assert.equal(missing.status, 2, `stdout=${missing.stdout} stderr=${missing.stderr}`);
      assert.match(missing.stdout, new RegExp(entry.field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      await assert.rejects(() => readDoc(bundle, missingId));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("built CLI new accepts logical progress_status while preserving v0.1 status storage", async () => {
  assert.ok(existsSync(cliBin), "root npm run build must create the built CLI before this proof runs");
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-progress-new-"));
  try {
    const bundle: Bundle = { root: dir };
    await initBundle(dir, { okfVersion: "0.1" });
    await writeDoc(bundle, {
      id: "conventions/task",
      frontmatter: {
        type: CONVENTION_TYPE,
        governs: "Task",
        path: "tasks/",
        fields: {
          required: ["title", "status"],
          optional: [],
          values: { status: ["todo", "done"] },
        },
        timestamp: T,
      },
      body: "",
    });

    const result = spawnSync(
      "node",
      [cliBin, "new", "Task", "logical", "--title", "Logical", "--progress_status", "todo", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(receipt.field_coordinates, undefined);
    const saved = await readDoc(bundle, "tasks/logical");
    assert.equal(saved.frontmatter.status, "todo");
    assert.equal(Object.hasOwn(saved.frontmatter, "progress_status"), false);

    const duplicate = spawnSync(
      "node",
      [cliBin, "new", "Task", "duplicate", "--title", "Duplicate", "--status", "todo", "--progress_status", "done", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(duplicate.status, 2, `stdout=${duplicate.stdout} stderr=${duplicate.stderr}`);
    assert.match(duplicate.stdout, /'progress_status' was supplied more than once/);
    assert.doesNotMatch(duplicate.stdout, /--status|stored field/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("built CLI new maps logical progress_status to the producer-qualified v0.2 coordinate", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-progress-v02-new-"));
  try {
    const bundle: Bundle = { root: dir };
    await initBundle(dir, { okfVersion: "0.2" });
    await writeFile(path.join(dir, "index.md"), "---\nokf_version: '0.2'\n---\n# Bundle\n", "utf8");
    await writeDoc(bundle, {
      id: "conventions/task",
      frontmatter: {
        type: CONVENTION_TYPE,
        governs: "Task",
        path: "tasks/",
        fields: {
          required: ["title", "superbee_progress_status"],
          optional: ["status", "priority"],
          values: {
            superbee_progress_status: ["todo", "done"],
            status: ["draft", "stable", "deprecated"],
            priority: ["high"],
          },
        },
      },
      body: "",
    });
    const help = spawnSync("node", [cliBin, "new", "Task", "--help", "--dir", dir], { encoding: "utf8" });
    assert.equal(help.status, 0, `stdout=${help.stdout} stderr=${help.stderr}`);
    assert.match(help.stdout, /--progress_status <v>  required/);
    assert.doesNotMatch(help.stdout, /superbee_progress_status|stored as/);

    const missingProgress = spawnSync(
      "node",
      [cliBin, "new", "Task", "missing-progress", "--title", "Missing", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(missingProgress.status, 2, `stdout=${missingProgress.stdout} stderr=${missingProgress.stderr}`);
    assert.match(missingProgress.stdout, /progress_status/);
    assert.doesNotMatch(missingProgress.stdout, /superbee_progress_status/);
    // TOON quotes scalars containing a rendered token; decode that presentation envelope before
    // checking the command itself. Shared helper rather than a local copy — this file had the only
    // correct handling in the repo, and a second copy of a rule is how the other sites drifted.
    const fixingCommand = extractSerializedField(missingProgress.stdout, "help");
    assert.ok(fixingCommand, `missing-field refusal carries a fixing command: ${missingProgress.stdout}`);
    const validTargets = [dir, realpathSync(dir)].map((target) =>
      `new ${shellArg("Task")} --help --dir ${shellArg(target)}`
    );
    assert.ok(
      validTargets.some((tail) => fixingCommand!.endsWith(tail)),
      `fixing command retains the requested physical target: ${fixingCommand}`,
    );

    for (const duplicateFields of [
      ["--progress_status", "todo", "--superbee_progress_status", "done"],
      ["--superbee_progress_status", "todo", "--progress_status", "done"],
    ]) {
      const duplicate = spawnSync(
        "node",
        [cliBin, "new", "Task", `duplicate-${duplicateFields[0]!.includes("superbee") ? "raw" : "logical"}`, "--title", "Duplicate", ...duplicateFields, "--dir", dir, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(duplicate.status, 2, `stdout=${duplicate.stdout} stderr=${duplicate.stderr}`);
      assert.match(duplicate.stdout, /'progress_status' was supplied more than once/);
      assert.doesNotMatch(duplicate.stdout, /superbee_progress_status/);
    }

    const literalValue = spawnSync(
      "node",
      [cliBin, "new", "Task", "literal-value", "--title", "Literal", "--progress_status", "todo", "--priority", "superbee_progress_status", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(literalValue.status, 2, `stdout=${literalValue.stdout} stderr=${literalValue.stderr}`);
    assert.match(literalValue.stdout, /'priority' value 'superbee_progress_status'/);

    const result = spawnSync(
      "node",
      [cliBin, "new", "Task", "v02", "--title", "V02", "--progress_status", "todo", "--status", "stable", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const saved = await readDoc(bundle, "tasks/v02");
    assert.equal(saved.frontmatter.superbee_progress_status, "todo");
    assert.equal(saved.frontmatter.status, "stable");
    assert.equal(Object.hasOwn(saved.frontmatter, "progress_status"), false);
    assert.equal(Object.hasOwn(saved.frontmatter, "timestamp"), false);
    assert.equal(Object.hasOwn(saved.frontmatter, "actor"), false);
    // Every v0.2 create without a usable time now seeds the one standard clock (horizon or not).
    assert.equal((saved.frontmatter.generated as { by?: string }).by, "process:superbee");
    assert.match((saved.frontmatter.generated as { at?: string }).at ?? "", /^\d{4}-/);
    assert.equal((JSON.parse(result.stdout) as Record<string, unknown>).field_coordinates, undefined);

    const attributed = spawnSync(
      "node",
      [cliBin, "new", "Task", "attributed", "--title", "Attributed", "--progress_status", "todo", "--actor", "openai/codex", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(attributed.status, 0, `stdout=${attributed.stdout} stderr=${attributed.stderr}`);
    const attributedDoc = await readDoc(bundle, "tasks/attributed");
    assert.equal((attributedDoc.frontmatter.generated as { by?: string }).by, "openai/codex");
    assert.equal(attributedDoc.frontmatter.superbee_updated_by, "openai/codex");

    const invalid = spawnSync(
      "node",
      [cliBin, "new", "Task", "invalid-actor", "--title", "Invalid actor", "--progress_status", "todo", "--actor", "codex-root", "--dir", dir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(invalid.status, 2, `stdout=${invalid.stdout} stderr=${invalid.stderr}`);
    assert.match(invalid.stdout, /'codex-root' is not an OKF actor.*process:codex-root/);
    await assert.rejects(() => readDoc(bundle, "tasks/invalid-actor"));

    const invalidFromEnv = spawnSync(
      "node",
      [cliBin, "new", "Task", "invalid-env-actor", "--title", "Invalid env actor", "--progress_status", "todo", "--dir", dir, "--json"],
      { encoding: "utf8", env: { ...process.env, SUPERBEE_ACTOR: "codex-root" } },
    );
    assert.equal(invalidFromEnv.status, 2, `stdout=${invalidFromEnv.stdout} stderr=${invalidFromEnv.stderr}`);
    assert.match(invalidFromEnv.stdout, /'codex-root' is not an OKF actor.*process:codex-root/);
    await assert.rejects(() => readDoc(bundle, "tasks/invalid-env-actor"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("built CLI creates a work-tracking Task fresh without exposing its storage clock in the receipt", async () => {
  assert.ok(existsSync(cliBin), "root npm run build must create the built CLI before this proof runs");
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-fresh-task-"));
  try {
    const initialized = spawnSync(
      "node",
      [cliBin, "init", "--dir", dir, "--recipe", "work-tracking", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(initialized.status, 0, `stdout=${initialized.stdout} stderr=${initialized.stderr}`);

    const created = spawnSync(
      "node",
      [
        cliBin,
        "new",
        "Task",
        "fresh",
        "--title",
        "Fresh",
        "--progress_status",
        "todo",
        "--dir",
        dir,
        "--json",
      ],
      { encoding: "utf8" },
    );
    assert.equal(created.status, 0, `stdout=${created.stdout} stderr=${created.stderr}`);
    const receipt = JSON.parse(created.stdout) as Record<string, unknown>;
    assert.equal(receipt.timestamp, null);
    assert.equal(receipt.generated, undefined);

    const saved = await readDoc({ root: dir }, "tasks/fresh");
    assert.deepEqual(saved.frontmatter.generated, {
      by: "process:superbee",
      at: (saved.frontmatter.generated as Record<string, unknown>).at,
    });
    assert.equal(typeof (saved.frontmatter.generated as Record<string, unknown>).at, "string");
    assert.equal(Object.hasOwn(saved.frontmatter, "timestamp"), false);

    const status = spawnSync("node", [cliBin, "status", "--dir", dir, "--json"], { encoding: "utf8" });
    assert.equal(status.status, 0, `stdout=${status.stdout} stderr=${status.stderr}`);
    const health = JSON.parse(status.stdout) as Record<string, unknown>;
    assert.equal(health.no_timestamp, 0);
    assert.equal(health.stale, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("built CLI new and doc write refuse a non-canonical new id with the hosted reason, and leave existing ones editable", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-new-canonical-"));
  try {
    const bundle: Bundle = { root: dir };
    await initBundle(dir, { okfVersion: "0.1" });
    await writeDoc(bundle, {
      id: "conventions/note",
      frontmatter: { type: CONVENTION_TYPE, governs: "Note", fields: { required: ["title"] }, timestamp: T },
      body: "",
    });
    const bad = "notes/zero\u{200b}width";
    for (const argv of [["new", "Note", bad, "--title", "Z"], ["doc", "write", bad, "--type", "Note", "--body", "x"]]) {
      const result = spawnSync("node", [cliBin, ...argv, "--dir", dir, "--json"], { encoding: "utf8" });
      assert.equal(result.status, 2, `${argv[0]}: stdout=${result.stdout} stderr=${result.stderr}`);
      const text = `${result.stdout}${result.stderr}`;
      assert.match(text, /document_id_not_canonical/, argv[0]);
      assert.match(text, /format_character/, argv[0]);
      assert.match(text, /notes\/zerowidth/, argv[0]);
      assert.match(text, /notes\/zero\\\\u200bwidth/, `${argv[0]}: the message names the invisible character`);
    }
    assert.equal(existsSync(path.join(dir, `${bad}.md`)), false);

    await writeDoc(bundle, { id: bad, frontmatter: { type: "Note", title: "Old" }, body: "old" });
    const update = spawnSync("node", [cliBin, "doc", "write", bad, "--type", "Note", "--title", "New", "--body", "new", "--dir", dir, "--json"], { encoding: "utf8" });
    assert.equal(update.status, 0, `stdout=${update.stdout} stderr=${update.stderr}`);
    assert.equal((await readDoc(bundle, bad)).body.trim(), "new");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Help lines print the bare `superbee` only when PATH reaches this build (as `npm run` does through
 * node_modules/.bin once it is linked), else `npx --no-install superbee`. PATH is pinned so that
 * choice never depends on how the test was started.
 */
const PINNED_PATH = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);

/** The built CLI's answer to `argv` against `dir`: exit status, its `message` and `help` fields, and all it printed. */
function runBuilt(dir: string, argv: readonly string[]): { status: number | null; message?: string; help?: string; text: string } {
  const result = spawnSync(process.execPath, [cliBin, ...argv, "--dir", dir], { encoding: "utf8", env: { ...process.env, PATH: PINNED_PATH } });
  const text = `${result.stdout}${result.stderr}`;
  return { status: result.status, message: extractSerializedField(text, "message"), help: extractSerializedField(text, "help"), text };
}

/** A printed command's argv after the CLI's own name, with placeholders filled; `runBuilt` adds `--dir`. */
function printed(command: string, fill: Record<string, string> = {}): string[] {
  const argv = parseCommandLine(command);
  return argv.slice(argv.indexOf("superbee") + 1).map((word) => {
    if (Object.hasOwn(fill, word)) return fill[word]!;
    assert.doesNotMatch(word, /^<.*>$/, `unfilled placeholder ${word} in ${command}`);
    return word;
  }).filter((word, index, all) => word !== "--dir" && all[index - 1] !== "--dir");
}

// `new` creates through `documents.create.v1`: the refusals every document write gives, with
// nothing written, and each command a refusal suggests runs as printed and does what it says.
test("built CLI new refuses as every write does, and its suggested commands run as printed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-new-operations-"));
  const legacy = await mkdtemp(path.join(tmpdir(), "aslite-new-operations-01-"));
  try {
    const bundle: Bundle = { root: dir };
    await initBundle(dir, { okfVersion: "0.2" });
    await writeDoc(bundle, {
      id: "conventions/task",
      frontmatter: { type: CONVENTION_TYPE, governs: "Task", path: "tasks/", sections: ["Goal"], fields: { required: ["owner"], optional: ["title"] } },
      body: "",
    });
    await writeDoc(bundle, {
      id: "conventions/managed",
      frontmatter: { type: CONVENTION_TYPE, governs: "Managed", fields: { required: [], optional: ["okf_version", "superbee_updated_by"] } },
      body: "",
    });
    assert.equal(runBuilt(dir, ["new", "Task", "t1", "--owner", "ada"]).status, 0);

    // An existing id: the `doc update` remedy asks for a field, and its own help then patches it.
    const exists = runBuilt(dir, ["new", "Task", "t1", "--owner", "bo"]);
    assert.equal(exists.status, 5, exists.text);
    assert.match(String(exists.message), /Run 'npx --no-install superbee doc update tasks\/t1' to patch it, or choose another id\.$/);
    const asks = runBuilt(dir, printed(String(exists.help)));
    assert.equal(asks.status, 2, asks.text);
    const patched = runBuilt(dir, printed(String(asks.help), { "<t>": "Patched" }));
    assert.equal(patched.status, 0, patched.text);
    assert.equal((await readDoc(bundle, "tasks/t1")).frontmatter.title, "Patched");

    // A Kind refusal: its help prints the Kind's fields, as printed (with --dir).
    const missing = runBuilt(dir, ["new", "Task", "t2"]);
    assert.equal(missing.status, 2, missing.text);
    const help = spawnSync("node", [cliBin, ...parseCommandLine(String(missing.help)).slice(3)], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--owner <v> {2}required/);
    assert.equal(existsSync(path.join(dir, "tasks/t2.md")), false);

    // A reserved id is refused before the Kind is checked.
    const reserved = runBuilt(dir, ["new", "Task", "index", "--no-prefix"]);
    assert.equal(reserved.status, 2, reserved.text);
    assert.match(String(reserved.message), /'index' maps to a reserved file/);

    // A Kind field named for managed frontmatter is refused, as `doc update` refuses it.
    for (const field of ["okf_version", "superbee_updated_by"]) {
      const managed = runBuilt(dir, ["new", "Managed", "m/one", `--${field}`, "x"]);
      assert.equal(managed.status, 2, managed.text);
      assert.match(String(managed.message), /Managed frontmatter is set by the server/);
    }
    assert.equal(existsSync(path.join(dir, "m/one.md")), false);
    assert.equal(runBuilt(dir, ["new", "Managed", "m/one"]).status, 0);

    // timestamp is managed on every write: `new` refuses --timestamp even when the Kind declares it,
    // and the write stamps it.
    await initBundle(legacy, { okfVersion: "0.1" });
    await writeDoc({ root: legacy }, {
      id: "conventions/ctx",
      frontmatter: { type: CONVENTION_TYPE, governs: "Ctx", fields: { required: ["timestamp"], optional: [] }, timestamp: T },
      body: "",
    });
    for (const value of ["yesterday", "2026-10-01T00:00:00Z"]) {
      const refused = runBuilt(legacy, ["new", "Ctx", "c1", "--timestamp", value]);
      assert.equal(refused.status, 2, refused.text);
      assert.match(String(refused.message), /timestamp is managed/);
      assert.equal(existsSync(path.join(legacy, "c1.md")), false);
    }
    assert.equal(runBuilt(legacy, ["new", "Ctx", "c1"]).status, 0);
    assert.equal(typeof (await readDoc({ root: legacy }, "c1")).frontmatter.timestamp, "string");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(legacy, { recursive: true, force: true });
  }
});
