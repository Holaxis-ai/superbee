/**
 * Every write must satisfy its Kind, so a Kind refusal says how to fix it. Each fix command a
 * refusal suggests is run here, placeholders filled, and must do what the message says: complete
 * the document, under the type the refused write was setting.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initBundle, readDocVersioned, writeDoc, type Bundle } from "@superbee/core";
import { doc } from "../src/commands/doc.js";
import { kind } from "../src/commands/kind.js";
import { promote } from "../src/commands/promote.js";
import { CliError } from "../src/errors.js";
import { parseCommandLine } from "./support/rendered-command.js";

const quiet = { stdout: () => {}, readStdin: async () => undefined };

async function fixture(t: test.TestContext, edition: "0.1" | "0.2" = "0.2") {
  const root = await mkdtemp(join(tmpdir(), "superbee-kind-fix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "bundle");
  const bundle = await initBundle(dir, { okfVersion: edition });
  const convention = (governs: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    writeDoc(bundle, {
      id: `conventions/${governs.toLowerCase()}`,
      frontmatter: { type: "Convention", title: governs, governs, fields: { required: ["title"], optional: [], ...fields }, ...extra },
      body: "",
    });
  await convention("Task", { optional: ["owner"] });
  await convention("Review", { required: ["title", "reviewer"] });
  await convention("Strict", { required: ["title", "owner"] });
  await convention("Tagged", { required: ["title", "tags"] });
  await convention("Listed", { required: ["title", "labels"], types: { labels: "string-list" } });
  await convention("Staged", { required: ["title", "stage"], values: { stage: ["todo", "done"] } });
  await convention("Both", { required: ["title", "tags", "owner"] });
  await convention("Closed", { optional: [] }, { undeclared_fields: "error" });
  if (edition === "0.2") await convention("Sourced", { required: ["title", "sources"] });
  const progress = edition === "0.1" ? "status" : "superbee_progress_status";
  await convention("Tracked", { required: ["title", progress], values: { [progress]: ["open", "closed"] } });
  const plant = (id: string, frontmatter: { type: string } & Record<string, unknown>) => writeDoc(bundle, { id, frontmatter, body: "Body.\n" });
  const file = async (name: string, text: string) => { const path = join(root, name); await writeFile(path, text); return path; };
  return { dir, bundle, plant, file };
}

/** The refusal `argv` raises: nothing written, and its message offers `help` as the fix when it is a command. */
async function refusal(dir: string, bundle: Bundle, id: string, argv: string[]): Promise<CliError> {
  const before = (await readDocVersioned(bundle, id)).version;
  let caught: unknown;
  try { await doc([...argv, "--dir", dir, "--json"], quiet); } catch (error) { caught = error; }
  assert.ok(caught instanceof CliError, `${argv.join(" ")} must be refused`);
  assert.equal(caught.code, "USAGE");
  assert.match(caught.message, /Nothing was written: every write must satisfy its Kind/);
  assert.equal((await readDocVersioned(bundle, id)).version, before, "a refused write changes nothing");
  return caught;
}

/** Run a suggested `doc ...` command with its placeholders filled. */
async function runSuggested(dir: string, command: string, fill: Record<string, string>): Promise<Record<string, unknown>> {
  const argv = parseCommandLine(command);
  const words = argv.slice(argv.indexOf("doc") + 1).map((word) => {
    if (Object.hasOwn(fill, word)) return fill[word]!;
    assert.doesNotMatch(word, /^<.*>$/, `unfilled placeholder ${word} in ${command}`);
    return word;
  });
  let out = "";
  await doc([...words, "--dir", dir, "--json"], { ...quiet, stdout: (text) => { out += text; } });
  return JSON.parse(out) as Record<string, unknown>;
}

const offered = (err: CliError) => {
  assert.ok(err.help);
  assert.ok(err.message.endsWith(`for example with: ${err.help}`), err.message);
  return err.help;
};

test("a type change's fix sets --type first, so the type changes (old Kind lacks or declares the field)", async (t) => {
  const f = await fixture(t);
  for (const [id, target, field] of [["tasks/a", "Review", "reviewer"], ["tasks/b", "Strict", "owner"]] as const) {
    await f.plant(id, { type: "Task", title: "T" });
    const help = offered(await refusal(f.dir, f.bundle, id, ["update", id, "--type", target]));
    assert.match(help, new RegExp(`doc update ${id} --type ${target} --${field} <value>$`));
    await runSuggested(f.dir, help, { "<value>": "ada" });
    const stored = (await readDocVersioned(f.bundle, id)).doc.frontmatter;
    assert.equal(stored.type, target);
    assert.equal(stored[field], "ada");
  }
  // doc field set <id> type X gets the same command.
  await f.plant("tasks/c", { type: "Task", title: "T" });
  const help = offered(await refusal(f.dir, f.bundle, "tasks/c", ["field", "set", "tasks/c", "type", "Review"]));
  assert.match(help, /doc update tasks\/c --type Review --reviewer <value>$/);
  await runSuggested(f.dir, help, { "<value>": "ada" });
  assert.equal((await readDocVersioned(f.bundle, "tasks/c")).doc.frontmatter.type, "Review");
});

test("an unchanged type's fix names no --type, and an enum field's placeholder lists its values", async (t) => {
  const f = await fixture(t);
  await f.plant("misc/s", { type: "Staged", title: "T", stage: "bogus" });
  const help = offered(await refusal(f.dir, f.bundle, "misc/s", ["update", "misc/s", "--title", "New"]));
  assert.match(help, /doc update misc\/s --stage '<todo\|done>'$/);
  await runSuggested(f.dir, help, { "<todo|done>": "done" });
  assert.equal((await readDocVersioned(f.bundle, "misc/s")).doc.frontmatter.stage, "done");
});

for (const edition of ["0.1", "0.2"] as const) {
  test(`a progress status fix names --progress_status and stores the edition's field (OKF ${edition})`, async (t) => {
    const f = await fixture(t, edition);
    await f.plant("misc/p", { type: "Tracked", title: "T" });
    const help = offered(await refusal(f.dir, f.bundle, "misc/p", ["update", "misc/p", "--title", "New"]));
    assert.match(help, /doc update misc\/p --progress_status '<open\|closed>'$/);
    await runSuggested(f.dir, help, { "<open|closed>": "open" });
    const stored = (await readDocVersioned(f.bundle, "misc/p")).doc.frontmatter;
    assert.equal(stored[edition === "0.1" ? "status" : "superbee_progress_status"], "open");
  });
}

test("a required tags field's fix is doc field add, which doc update would refuse", async (t) => {
  const f = await fixture(t);
  await f.plant("misc/tg", { type: "Tagged", title: "T" });
  const help = offered(await refusal(f.dir, f.bundle, "misc/tg", ["update", "misc/tg", "--title", "New"]));
  assert.match(help, /doc field add misc\/tg tags <value>$/);
  await runSuggested(f.dir, help, { "<value>": "first" });
  assert.deepEqual((await readDocVersioned(f.bundle, "misc/tg")).doc.frontmatter.tags, ["first"]);
  // The refused write now goes through.
  await doc(["update", "misc/tg", "--title", "New", "--dir", f.dir, "--json"], quiet);
});

test("a required sources field's fix is doc field add with a source file", async (t) => {
  const f = await fixture(t);
  await f.plant("misc/sr", { type: "Sourced", title: "T" });
  const help = offered(await refusal(f.dir, f.bundle, "misc/sr", ["update", "misc/sr", "--title", "New"]));
  assert.match(help, /doc field add misc\/sr sources --from-file <source-file>$/);
  await runSuggested(f.dir, help, { "<source-file>": await f.file("source.json", JSON.stringify({ resource: "a report" })) });
  assert.deepEqual((await readDocVersioned(f.bundle, "misc/sr")).doc.frontmatter.sources, [{ resource: "a report" }]);
});

test("a required list-typed Kind field's fix replaces the whole list at the read version", async (t) => {
  const f = await fixture(t);
  await f.plant("misc/l", { type: "Listed", title: "T" });
  const help = offered(await refusal(f.dir, f.bundle, "misc/l", ["update", "misc/l", "--title", "New"]));
  assert.match(help, /doc field replace-all misc\/l labels --from-file <list-file> --expected-version <version>$/);
  await runSuggested(f.dir, help, {
    "<list-file>": await f.file("labels.json", JSON.stringify(["one", "two"])),
    "<version>": (await readDocVersioned(f.bundle, "misc/l")).version,
  });
  assert.deepEqual((await readDocVersioned(f.bundle, "misc/l")).doc.frontmatter.labels, ["one", "two"]);
});

test("no single command completes a list with other fields or a type change: the refusal points to kinds", async (t) => {
  const f = await fixture(t);
  await f.plant("misc/b", { type: "Both", title: "T" });
  await f.plant("tasks/t", { type: "Task", title: "T" });
  for (const [id, argv] of [["misc/b", ["update", "misc/b", "--title", "New"]], ["tasks/t", ["update", "tasks/t", "--type", "Tagged"]]] as const) {
    const err = await refusal(f.dir, f.bundle, id, [...argv]);
    assert.match(err.message, /Fix (this|these) and retry; '.*kinds' lists what the Kind declares\.$/);
    assert.doesNotMatch(err.message, /for example with/);
  }
});

test("an undeclared key's fix declares it, and the refused write then goes through", async (t) => {
  const f = await fixture(t);
  const file = await f.file("closed.md", "---\ntype: Closed\ntitle: T\ncolour: red\n---\n\nBody.\n");
  const write = () => promote([file, "--doc-key", "misc/c.md", "--strict", "--dir", f.dir, "--json"], { stdout: () => {} });
  let help = "";
  await assert.rejects(write(), (err: unknown) => {
    assert.ok(err instanceof CliError && err.code === "USAGE");
    help = err.help!;
    return true;
  });
  assert.match(help, /^Rename the key to a declared field, or declare it: .* kind field Closed add colour$/);
  const argv = parseCommandLine(help.slice(help.indexOf(": ") + 2));
  await kind([...argv.slice(argv.indexOf("kind") + 1), "--dir", f.dir, "--json"], { stdout: () => {} });
  await write();
  assert.equal((await readDocVersioned(f.bundle, "misc/c")).doc.frontmatter.colour, "red");
});

test("a stray progress_status key's fix sets the edition's progress field on the stored document", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.dir, "conventions/tracked.md"), (await readFile(join(f.dir, "conventions/tracked.md"), "utf8"))
    .replace("\ngoverns: Tracked\n", "\ngoverns: Tracked\nundeclared_fields: error\n"));
  await f.plant("misc/r", { type: "Tracked", title: "T", superbee_progress_status: "open" });
  const { version } = await readDocVersioned(f.bundle, "misc/r");
  const file = await f.file("tracked.md", "---\ntype: Tracked\ntitle: T\nsuperbee_progress_status: open\nprogress_status: closed\n---\n\nBody.\n");
  let help = "";
  await assert.rejects(promote([file, "--doc-key", "misc/r.md", "--expected-version", version, "--strict", "--dir", f.dir, "--json"], { stdout: () => {} }), (err: unknown) => {
    assert.ok(err instanceof CliError && err.code === "USAGE");
    help = err.help!;
    return true;
  });
  assert.match(help, /^Rename the key to 'superbee_progress_status' in the frontmatter, or set it with .* doc update misc\/r --progress_status <value>\.$/);
  await runSuggested(f.dir, help.slice(help.indexOf("set it with ") + "set it with ".length).replace(/\.$/, ""), { "<value>": "closed" });
  assert.equal((await readDocVersioned(f.bundle, "misc/r")).doc.frontmatter.superbee_progress_status, "closed");
});

test("doc field help says a type a Kind governs must satisfy it, as the refused retype above shows", async () => {
  let help = "";
  await doc(["field", "set", "--help"], { stdout: (text) => { help += text; } });
  assert.match(help, /a warning, never a refusal\.\nA type a Kind governs must satisfy that Kind, or nothing is written\./);
  assert.doesNotMatch(help, /never refuses the write/);
});
