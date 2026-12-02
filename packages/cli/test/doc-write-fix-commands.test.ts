/**
 * `doc write` runs the write operations. Each command its refusals suggest is run here, placeholders
 * filled, and must do what the message says; each refusal writes nothing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initBundle, readDocVersioned, writeDoc } from "@superbee/core";
import { doc } from "../src/commands/doc.js";
import { kind } from "../src/commands/kind.js";
import { kinds } from "../src/commands/kinds.js";
import { newCommand } from "../src/commands/new.js";
import { CliError } from "../src/errors.js";
import { parseCommandLine } from "./support/rendered-command.js";

const quiet = { stdout: () => {}, readStdin: async () => undefined };

async function fixture(t: test.TestContext, edition: "0.1" | "0.2" | "0.3" = "0.2") {
  const root = await mkdtemp(join(tmpdir(), "superbee-doc-write-fix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "bundle");
  // Core writes 0.3 documents only through guarded creates and patches: plant on 0.2, then move.
  const bundle = await initBundle(dir, { okfVersion: edition === "0.3" ? "0.2" : edition });
  await writeDoc(bundle, {
    id: "conventions/task",
    frontmatter: { type: "Convention", title: "Task", governs: "Task", fields: { required: ["title", "owner"], optional: [] } },
    body: "# Task\n",
  });
  await writeDoc(bundle, { id: "notes/n1", frontmatter: { type: "Note", title: "N1" }, body: "Keep me.\n" });
  if (edition === "0.3") await writeFile(join(dir, "index.md"), "---\nokf_version: '0.3'\n---\n");
  /** Every file under the bundle and its bytes: what a refusal must leave as it was. */
  const files = async () => {
    const out: Record<string, string> = {};
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) out[join(entry.parentPath, entry.name)] = await readFile(join(entry.parentPath, entry.name), "utf8");
    return out;
  };
  return { dir, bundle, files };
}

/** The refusal `argv` (a `doc write`) raises, with nothing written. */
async function refused(dir: string, files: () => Promise<Record<string, string>>, argv: string[]): Promise<CliError> {
  const before = await files();
  let caught: unknown;
  try {
    await doc(["write", ...argv, "--dir", dir, "--json"], quiet);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CliError, `doc write ${argv.join(" ")} must be refused`);
  assert.deepEqual(await files(), before, "a refused write changes nothing");
  return caught;
}

/** The words of a suggested command after the program name, placeholders filled. */
function words(command: string, fill: Record<string, string> = {}): string[] {
  const argv = parseCommandLine(command);
  return argv.slice(argv.indexOf("superbee") + 1).map((word) => {
    if (Object.hasOwn(fill, word)) return fill[word]!;
    assert.doesNotMatch(word, /^<.*>$/, `unfilled placeholder ${word} in ${command}`);
    return word;
  });
}

/** Runs a suggested `doc` or `kind` command against `dir`, answering its JSON receipt. */
async function run(dir: string, command: string, fill: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const [group, ...rest] = words(command, fill);
  let out = "";
  const deps = { ...quiet, stdout: (text: string) => void (out += text) };
  if (group === "doc") await doc([...rest, "--dir", dir, "--json"], deps);
  else if (group === "kind") await kind([...rest, "--dir", dir, "--json"], deps);
  else if (group === "kinds") await kinds([...rest, "--dir", dir, "--json"], deps);
  else if (group === "new") await newCommand([...rest, "--dir", dir, "--json"], deps);
  else assert.fail(`unexpected command ${command}`);
  return JSON.parse(out) as Record<string, unknown>;
}

test("a Convention is not replaced whole; the suggested doc update and kind field commands do what it says", async (t) => {
  const { dir, bundle, files } = await fixture(t);
  const error = await refused(dir, files, ["conventions/task", "--type", "Convention", "--title", "Task 2", "--body", "# Task\n"]);
  assert.equal(error.code, "USAGE");
  assert.match(error.message, /refusing to overwrite kind convention 'conventions\/task'/);
  // "To change its title/body, use 'doc update' (it preserves the schema)".
  await run(dir, error.help!, { "<t>": "Task 2" });
  const updated = (await readDocVersioned(bundle, "conventions/task")).doc.frontmatter;
  assert.equal(updated.title, "Task 2");
  assert.equal(updated.governs, "Task");
  // "To change the schema fields, use '... kind field Task add/remove <name>'".
  const schema = /'([^']* kind field Task) add\/remove <name>'/.exec(error.message)?.[1];
  assert.ok(schema, error.message);
  await run(dir, `${schema} add reviewer`);
  assert.deepEqual(((await readDocVersioned(bundle, "conventions/task")).doc.frontmatter.fields as { optional: string[] }).optional, ["reviewer"]);
});

test("a body is not blanked without a body source; doc update keeps it, --blank-body blanks it", async (t) => {
  const { dir, bundle, files } = await fixture(t);
  const error = await refused(dir, files, ["notes/n1", "--type", "Note", "--title", "N1 again"]);
  assert.match(error.message, /refusing to silently blank it/);
  // The suggested `doc update <id>` names the command; alone it asks for a field, and that keeps the body.
  const bare = await doc([...words(error.help!).slice(1), "--dir", dir], quiet).then(() => undefined, (e: unknown) => e);
  assert.ok(bare instanceof CliError && bare.help);
  await run(dir, bare.help, { "<t>": "N1 again" });
  const patched = (await readDocVersioned(bundle, "notes/n1")).doc;
  assert.equal(patched.frontmatter.title, "N1 again");
  assert.equal(patched.body, "Keep me.\n");
  // "or pass --blank-body to blank it deliberately".
  await run(dir, "superbee doc write notes/n1 --type Note --title N1 --blank-body");
  assert.equal((await readDocVersioned(bundle, "notes/n1")).doc.body.trim(), "");
});

test("a Kind refusal on an existing document points to doc update, which sets the field and keeps the rest", async (t) => {
  const { dir, bundle, files } = await fixture(t);
  await writeDoc(bundle, { id: "tasks/t1", frontmatter: { type: "Task", title: "T1" }, body: "First.\n" });
  const error = await refused(dir, files, ["tasks/t1", "--type", "Task", "--title", "T", "--body", "x"]);
  assert.equal(error.code, "USAGE");
  assert.match(error.message, /Nothing was written: every write must satisfy its Kind\. 'doc write' replaces the whole document and cannot set 'owner'; to change some fields and keep the rest, use 'doc update' instead, for example: /);
  assert.match(error.help!, / doc update tasks\/t1 --owner <value>$/);
  await run(dir, error.help!, { "<value>": "ada" });
  const saved = (await readDocVersioned(bundle, "tasks/t1")).doc;
  assert.equal(saved.frontmatter.owner, "ada");
  assert.equal(saved.body.trim(), "First.");
});

test("a Kind refusal on a new document points to new, which creates it with the write's values and the field", async (t) => {
  const { dir, bundle, files } = await fixture(t);
  const error = await refused(dir, files, ["tasks/new", "--type", "Task", "--title", "New task", "--body", "Body.\n"]);
  assert.match(error.message, /'doc write' cannot set 'owner'; create it with 'new' instead, for example: /);
  await run(dir, error.help!, { "<value>": "ada" });
  const saved = (await readDocVersioned(bundle, "tasks/new")).doc;
  assert.equal(saved.frontmatter.owner, "ada");
  assert.equal(saved.frontmatter.title, "New task");
  assert.equal(saved.body.trim(), "Body.");
});

test("a Kind refusal for a field doc write has a flag for repeats the write with that flag, which writes", async (t) => {
  const { dir, bundle, files } = await fixture(t);
  await writeDoc(bundle, {
    id: "conventions/memo",
    frontmatter: { type: "Convention", title: "Memo", governs: "Memo", fields: { required: ["title", "actor"], optional: [] } },
    body: "",
  });
  const error = await refused(dir, files, ["memos/m1", "--type", "Memo", "--title", "M", "--body", "Memo."]);
  assert.match(error.message, /Retry with --actor, for example: /);
  assert.match(error.help!, / doc write memos\/m1 --type Memo --title M --body Memo\. --actor <value>$/);
  await run(dir, error.help!, { "<value>": "human:ada" });
  const saved = (await readDocVersioned(bundle, "memos/m1")).doc;
  assert.equal(saved.frontmatter.actor, "human:ada");
  assert.equal(saved.body.trim(), "Memo.");
});

test("a Kind refusal of a write whose body came on stdin points to what the Kind declares", async (t) => {
  const { dir, files } = await fixture(t);
  const before = await files();
  const error = await doc(["write", "tasks/piped", "--type", "Task", "--title", "P", "--dir", dir, "--json"], {
    ...quiet,
    readStdin: async () => "Piped.\n",
  }).then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof CliError);
  assert.deepEqual(await files(), before);
  assert.match(error.message, /'.*kinds' lists what the Kind declares\./);
  const listed = await run(dir, error.help!);
  assert.match(JSON.stringify(listed), /"owner"/);
});

test("an id spelled another way names the stored spelling, on every edition; writing to it works", async (t) => {
  for (const edition of ["0.1", "0.2", "0.3"] as const) {
    const { dir, bundle, files } = await fixture(t, edition);
    for (const [id, existing] of [["notes/N1", "notes/n1"], ["Notes/fresh", "notes/fresh"]] as const) {
      const error = await refused(dir, files, [id, "--type", "Note", "--body", "x", ...(edition === "0.3" ? [] : ["--create-only"])]);
      assert.equal(error.code, "USAGE", `${edition} ${id}`);
      assert.match(error.message, /Use the existing spelling\./);
      assert.equal(error.help, `use the existing spelling: ${existing}.md`);
      if (existing === "notes/fresh") {
        await run(dir, `superbee doc write ${existing} --type Note --body x --create-only`);
        assert.equal((await readDocVersioned(bundle, existing)).doc.body.trim(), "x");
      }
    }
  }
});

test("a non-canonical id names the spelling to use; writing to it works", async (t) => {
  for (const edition of ["0.2", "0.3"] as const) {
    const { dir, bundle, files } = await fixture(t, edition);
    const error = await refused(dir, files, ["notes/résumé", "--type", "Note", "--body", "x"]);
    assert.equal(error.code, "USAGE");
    const use = /Use '([^']+)'\.$/.exec(error.message)?.[1];
    assert.equal(use, "notes/résumé");
    await run(dir, "superbee doc write notes/résumé --type Note --body x");
    assert.equal((await readDocVersioned(bundle, use!)).doc.body.trim(), "x");
  }
});

test("an existing id under --create-only points to doc update, which edits it", async (t) => {
  const { dir, bundle, files } = await fixture(t);
  const error = await refused(dir, files, ["notes/n1", "--type", "Note", "--create-only", "--body", "x"]);
  assert.equal(error.code, "ALREADY_EXISTS");
  const bare = await doc([...words(error.help!).slice(1), "--dir", dir], quiet).then(() => undefined, (e: unknown) => e);
  assert.ok(bare instanceof CliError && bare.help);
  await run(dir, bare.help, { "<t>": "Edited" });
  assert.equal((await readDocVersioned(bundle, "notes/n1")).doc.frontmatter.title, "Edited");
});

test("an unreadable --timestamp suggests one this edition reads, which writes", async (t) => {
  const { dir, bundle, files } = await fixture(t, "0.1");
  const error = await refused(dir, files, ["notes/new", "--type", "Note", "--timestamp", "yesterday", "--body", "x"]);
  await run(dir, `${error.help!} --type Note --body x`, { "<iso>": "2026-07-03T12:00:00Z" });
  assert.match(String((await readDocVersioned(bundle, "notes/new")).doc.frontmatter.timestamp), /^2026-07-03T12:00:00/);
});

test("a bundle file's name in another letter case is refused on every disk, with no fix to run", async (t) => {
  const { dir, files } = await fixture(t);
  for (const id of ["Log", "notes/Index"]) {
    const error = await refused(dir, files, [id, "--type", "Note", "--body", "x"]);
    assert.equal(error.code, "USAGE");
    assert.equal(error.message, "This id is kept for a bundle's own files (index, log). Choose another id.");
    assert.equal(error.help, undefined);
  }
});
