// `kind field <Kind> add/remove <name>` — editing a kind convention's declared schema (cold-start
// study: the recurring C3 maintenance-journey gap; `kinds` LISTS, `kind` EDITS).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  initBundle,
  loadKinds,
  readDoc,
  writeDoc,
  CONVENTION_TYPE,
  FilesystemBackend,
  type Bundle,
  type OkfDocument,
  type Version,
} from "@superbee/core";
import { installRecipe } from "@superbee/core/recipe-lifecycle";
import { CONTEXT_NOTES_RECIPE } from "../src/recipe-source.js";
import { kind } from "../src/commands/kind.js";
import { doc } from "../src/commands/doc.js";
import { pull } from "../src/commands/pull.js";
import { promote } from "../src/commands/promote.js";
import { cliInvocation } from "../src/invocation.js";
import { list } from "../src/commands/list.js";
import { status } from "../src/commands/status.js";
import { CliError } from "../src/errors.js";

type WriteFn = (id: string, d: OkfDocument, options?: { expectedVersion?: Version | null }) => Promise<Version>;

/**
 * Route every write the CLI makes through the FilesystemBackend it constructs to `wrap`, which
 * receives the unpatched write and the backend, until the returned restore runs.
 */
function patchLocalWrites(wrap: (originalWrite: WriteFn, backend: FilesystemBackend) => WriteFn): () => void {
  const original = FilesystemBackend.prototype.write;
  FilesystemBackend.prototype.write = async function (this: FilesystemBackend, id, d, options) {
    return wrap((i, doc, o) => original.call(this, i, doc, o), this)(id, d, options);
  };
  return () => { FilesystemBackend.prototype.write = original; };
}

async function seeded(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-kind-test-"));
  await initBundle(dir, { okfVersion: "0.2" });
  await installRecipe({ root: dir }, CONTEXT_NOTES_RECIPE); // declares the Context Note kind
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** The words of a command the CLI printed (POSIX single quotes only, as it renders them). */
function commandWords(command: string): string[] {
  const words: string[] = [];
  for (const match of command.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)) words.push(match[1] !== undefined ? match[1].replaceAll("'\\''", "'") : match[2]!);
  return words;
}

/** Runs a command a refusal suggested, as printed, after `fill` replaces its placeholders. */
async function runSuggested(command: string, fill: (word: string) => string = (word) => word): Promise<string> {
  const prefix = commandWords(String(cliInvocation()));
  const words = commandWords(command);
  assert.deepEqual(words.slice(0, prefix.length), prefix, command);
  const [verb, ...argv] = words.slice(prefix.length).map(fill);
  let out = "";
  const stdout = (text: string) => void (out += text);
  if (verb === "kind") await kind(argv, { stdout });
  else if (verb === "doc") await doc(argv, { stdout });
  else if (verb === "pull") await pull([...argv, "--json"], { stdout });
  else if (verb === "promote") await promote(argv, { stdout });
  else assert.fail(`unexpected suggested command: ${command}`);
  return out;
}

async function runKind(argv: string[]): Promise<Record<string, unknown>> {
  let out = "";
  await kind([...argv, "--json"], { stdout: (s) => (out += s) });
  return JSON.parse(out) as Record<string, unknown>;
}

test("kind field add: adds an optional field; the registry then declares it; idempotent re-add is changed:false", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const r1 = await runKind(["field", "Context Note", "add", "due", "--dir", dir]);
    assert.equal(r1.changed, true);
    assert.ok((r1.optional as string[]).includes("due"));

    const reg = await loadKinds({ root: dir });
    assert.ok(reg.kinds.get("Context Note")!.fields.optional.includes("due"));

    const r2 = await runKind(["field", "Context Note", "add", "due", "--dir", dir]);
    assert.equal(r2.changed, false); // idempotent
  } finally {
    await cleanup();
  }
});

test("kind field add --values sets an enum and preserves governs/path (whole-convention preserved)", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const r = await runKind(["field", "Context Note", "add", "level", "--values", "low,med,high", "--dir", dir]);
    assert.equal(r.changed, true);
    assert.deepEqual((r.values as Record<string, string[]>).level, ["low", "med", "high"]);

    // The edit touched ONLY fields — governs/path survive.
    const convId = (await loadKinds({ root: dir })).kinds.get("Context Note")!.id;
    const conv = await readDoc({ root: dir }, convId);
    assert.equal(conv.frontmatter.governs, "Context Note");
    assert.equal(conv.frontmatter.path, "context-notes/");
  } finally {
    await cleanup();
  }
});

test("kind field keeps progress_status logical while materializing the current storage coordinate", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "superbee-kind-progress-test-"));
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    await writeDoc({ root: dir }, {
      id: "conventions/task",
      frontmatter: {
        type: CONVENTION_TYPE,
        governs: "Task",
        fields: { required: ["title"], optional: [], values: {} },
      },
      body: "",
    });
    const added = await runKind([
      "field", "Task", "add", "progress_status", "--required", "--values", "todo,done", "--dir", dir,
    ]);
    assert.equal(added.field, "progress_status");
    assert.deepEqual(added.required, ["title", "progress_status"]);
    assert.deepEqual(added.values, { progress_status: ["todo", "done"] });
    assert.doesNotMatch(JSON.stringify(added), /superbee_progress_status|stored_as/);

    const raw = await readDoc({ root: dir }, "conventions/task");
    const fields = raw.frontmatter.fields as Record<string, unknown>;
    assert.deepEqual(fields.required, ["title", "superbee_progress_status"]);
    assert.deepEqual(fields.values, { superbee_progress_status: ["todo", "done"] });

    const removed = await runKind(["field", "Task", "remove", "progress_status", "--dir", dir]);
    assert.deepEqual(removed.required, ["title"]);
    assert.equal(removed.values, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("kind field remove: drops the field; idempotent when already absent", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const r1 = await runKind(["field", "Context Note", "remove", "tags", "--dir", dir]);
    assert.equal(r1.changed, true);
    assert.ok(!(r1.optional as string[]).includes("tags"));
    const r2 = await runKind(["field", "Context Note", "remove", "tags", "--dir", dir]);
    assert.equal(r2.changed, false);
  } finally {
    await cleanup();
  }
});

test("kind field remove: deletes matching valid field guidance, preserves unrelated entries, and omits an emptied map", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    const convention = await readDoc(bundle, "conventions/context-note");
    const fields = convention.frontmatter.fields as Record<string, unknown>;
    fields.descriptions = { tags: "Searchable labels.", title: "A concise title." };
    await writeDoc(bundle, convention);

    await runKind(["field", "Context Note", "remove", "tags", "--dir", dir]);
    let updated = await readDoc(bundle, "conventions/context-note");
    assert.deepEqual((updated.frontmatter.fields as Record<string, unknown>).descriptions, {
      title: "A concise title.",
    });

    await runKind(["field", "Context Note", "remove", "title", "--dir", dir]);
    updated = await readDoc(bundle, "conventions/context-note");
    assert.ok(!("descriptions" in (updated.frontmatter.fields as Record<string, unknown>)));
  } finally {
    await cleanup();
  }
});

test("kind field remove: preserves malformed fields.descriptions verbatim", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    const convention = await readDoc(bundle, "conventions/context-note");
    const fields = convention.frontmatter.fields as Record<string, unknown>;
    fields.descriptions = "malformed but unrelated raw data";
    await writeDoc(bundle, convention);

    await runKind(["field", "Context Note", "remove", "tags", "--dir", dir]);
    const updated = await readDoc(bundle, "conventions/context-note");
    assert.equal(
      (updated.frontmatter.fields as Record<string, unknown>).descriptions,
      "malformed but unrelated raw data",
    );
  } finally {
    await cleanup();
  }
});

test("kind field mutation keeps valid enum value descriptions coherent", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    const convention = await readDoc(bundle, "conventions/context-note");
    const fields = convention.frontmatter.fields as Record<string, unknown>;
    fields.values = { title: ["short"], tags: ["keep", "drop"] };
    fields.value_descriptions = {
      title: { short: "Title guidance." },
      tags: { keep: "Keep guidance.", drop: "Drop guidance." },
    };
    await writeDoc(bundle, convention);

    await runKind(["field", "Context Note", "add", "tags", "--values", "keep,new", "--dir", dir]);
    let updated = await readDoc(bundle, "conventions/context-note");
    assert.deepEqual((updated.frontmatter.fields as Record<string, any>).value_descriptions, {
      title: { short: "Title guidance." },
      tags: { keep: "Keep guidance." },
    });

    await runKind(["field", "Context Note", "remove", "tags", "--dir", dir]);
    updated = await readDoc(bundle, "conventions/context-note");
    assert.deepEqual((updated.frontmatter.fields as Record<string, any>).value_descriptions, {
      title: { short: "Title guidance." },
    });
    const registry = await loadKinds(bundle);
    assert.ok(!registry.warnings.some((w) => w.field?.startsWith("fields.value_descriptions.tags")));
  } finally {
    await cleanup();
  }
});

test("kind field mutation preserves malformed outer and target-inner value-description values", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    for (const shape of ["outer", "inner"] as const) {
      const convention = await readDoc(bundle, "conventions/context-note");
      const fields = convention.frontmatter.fields as Record<string, unknown>;
      fields.values = { tags: ["a", "b"], title: ["short"] };
      fields.value_descriptions = shape === "outer"
        ? new Date("2026-07-01T00:00:00.000Z")
        : { tags: new Date("2026-07-01T00:00:00.000Z"), title: { short: "Unrelated sibling." } };
      await writeDoc(bundle, convention);

      await runKind(["field", "Context Note", "add", "tags", "--values", "a", "--dir", dir]);
      let updated = await readDoc(bundle, "conventions/context-note");
      let raw = (updated.frontmatter.fields as Record<string, unknown>).value_descriptions;
      if (shape === "outer") assert.equal(raw, "2026-07-01T00:00:00.000Z");
      else {
        assert.equal((raw as Record<string, unknown>).tags, "2026-07-01T00:00:00.000Z");
        assert.deepEqual((raw as Record<string, unknown>).title, { short: "Unrelated sibling." });
      }
      const warningField = shape === "outer" ? "fields.value_descriptions" : "fields.value_descriptions.tags";
      assert.ok((await loadKinds(bundle)).warnings.some((w) => w.code === "KIND_CONVENTION_BAD_SHAPE" && w.field === warningField));

      await runKind(["field", "Context Note", "remove", "tags", "--dir", dir]);
      updated = await readDoc(bundle, "conventions/context-note");
      raw = (updated.frontmatter.fields as Record<string, unknown>).value_descriptions;
      if (shape === "outer") assert.equal(raw, "2026-07-01T00:00:00.000Z");
      else {
        assert.equal((raw as Record<string, unknown>).tags, "2026-07-01T00:00:00.000Z");
        assert.deepEqual((raw as Record<string, unknown>).title, { short: "Unrelated sibling." });
      }
      assert.ok((await loadKinds(bundle)).warnings.some((w) => w.code === "KIND_CONVENTION_BAD_SHAPE" && w.field === warningField));
    }
  } finally {
    await cleanup();
  }
});

test("kind field add/remove treats prototype-looking names as own data keys", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    for (const field of ["__proto__", "constructor", "toString"]) {
      await runKind(["field", "Context Note", "add", field, "--values", "yes,no", "--dir", dir]);
      let convention = await readDoc(bundle, "conventions/context-note");
      let fields = convention.frontmatter.fields as Record<string, any>;
      assert.equal(Object.prototype.hasOwnProperty.call(fields.values, field), true);
      assert.deepEqual(fields.values[field], ["yes", "no"]);
      assert.equal(Object.getPrototypeOf(fields.values), Object.prototype);

      fields.value_descriptions = Object.fromEntries([[field, { yes: "Yes guidance." }]]);
      await writeDoc(bundle, convention);
      await runKind(["field", "Context Note", "remove", field, "--dir", dir]);
      convention = await readDoc(bundle, "conventions/context-note");
      fields = convention.frontmatter.fields as Record<string, any>;
      assert.equal(Object.prototype.hasOwnProperty.call(fields.values ?? {}, field), false);
      assert.equal(Object.prototype.hasOwnProperty.call(fields.value_descriptions ?? {}, field), false);
    }
  } finally {
    await cleanup();
  }
});

test("kind field remove: an absent field does not normalize an existing empty descriptions map", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    const convention = await readDoc(bundle, "conventions/context-note");
    (convention.frontmatter.fields as Record<string, unknown>).descriptions = {};
    await writeDoc(bundle, convention);

    const result = await runKind(["field", "Context Note", "remove", "absent", "--dir", dir]);
    assert.equal(result.changed, false);
    const updated = await readDoc(bundle, "conventions/context-note");
    assert.deepEqual((updated.frontmatter.fields as Record<string, unknown>).descriptions, {});
  } finally {
    await cleanup();
  }
});

test("kind field guards: unknown kind, every body control name, and a bad action are all USAGE (exit 2)", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const cases: Array<[string[], RegExp]> = [
      [["field", "Bogus", "add", "x", "--dir", dir], /unknown kind 'Bogus'/],
      [["field", "Context Note", "add", "type", "--dir", dir], /reserved by the CLI/],
      [["field", "Context Note", "add", "body", "--dir", dir], /reserved by the CLI/],
      [["field", "Context Note", "add", "body-file", "--dir", dir], /reserved by the CLI/],
      [["field", "Context Note", "add", "status", "--values", "open,closed", "--dir", dir], /'status' is the OKF v0\.[23] lifecycle field/],
      [["field", "Context Note", "frobnicate", "x", "--dir", dir], /must be 'add' or 'remove'/],
    ];
    for (const [argv, re] of cases) {
      await assert.rejects(
        () => kind([...argv, "--json"], { stdout: () => {} }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.equal(err.code, "USAGE");
          assert.match(err.message, re);
          return true;
        },
      );
    }
  } finally {
    await cleanup();
  }
});

test("kind field remove remains a migration path for body controls declared before reservation", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const bundle: Bundle = { root: dir };
    const convention = await readDoc(bundle, "conventions/context-note");
    const fields = convention.frontmatter.fields as Record<string, unknown>;
    fields.optional = [...(fields.optional as string[]), "body", "body-file"];
    await writeDoc(bundle, convention);

    for (const field of ["body", "body-file"]) {
      const result = await runKind(["field", "Context Note", "remove", field, "--dir", dir]);
      assert.equal(result.changed, true);
    }

    const updated = await readDoc(bundle, "conventions/context-note");
    const optional = ((updated.frontmatter.fields as Record<string, unknown>).optional ?? []) as string[];
    assert.equal(optional.includes("body"), false);
    assert.equal(optional.includes("body-file"), false);
  } finally {
    await cleanup();
  }
});

test("kind field preserves fields.* siblings it does not own: terminal (and unknown future keys) survive an unrelated edit, and list --open still filters", async () => {
  // Regression pin (PR #20 review, MAJOR): `kind field` used to REBUILD `fields` from a whitelist
  // of {required, optional, values}, so ANY kind-field edit silently destroyed a declared
  // `fields.terminal` — a clean exit-0 that turned `list --open` into a no-op. The fix is
  // structural: every sibling key under `fields` that the command does not own passes through
  // VERBATIM (lenient-parse posture), so a future declaration key cannot re-open the hole either —
  // pinned here with a deliberately-unrecognized `experimental` sibling alongside `terminal`.
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-kind-terminal-test-"));
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    await writeDoc(
      { root: dir },
      {
        id: "conventions/task",
        frontmatter: {
          type: CONVENTION_TYPE,
          title: "Task",
          governs: "Task",
          path: "tasks/",
          fields: {
            required: ["title", "status"],
            optional: [],
            values: { status: ["todo", "doing", "done", "canceled"] },
            terminal: { status: ["done", "canceled"] },
            experimental: { note: "an unrecognized future sibling — must survive verbatim" },
          },
          timestamp: "2026-07-01T00:00:00.000Z",
        },
        body: "A unit of work.",
      },
    );
    await writeDoc({ root: dir }, { id: "tasks/open", frontmatter: { type: "Task", title: "Open", status: "todo", timestamp: "2026-07-01T00:00:00.000Z" }, body: "" });
    await writeDoc({ root: dir }, { id: "tasks/done", frontmatter: { type: "Task", title: "Done", status: "done", timestamp: "2026-07-01T00:00:00.000Z" }, body: "" });

    const runListOpen = async (): Promise<string[]> => {
      let out = "";
      await list(["--type", "Task", "--open", "--dir", dir, "--json"], { stdout: (s) => (out += s) });
      const parsed = JSON.parse(out) as { docs: Array<{ id: string }> };
      return parsed.docs.map((d) => d.id).sort();
    };

    // Baseline: the terminal declaration is live — --open excludes the done Task.
    assert.deepEqual(await runListOpen(), ["tasks/open"], "baseline: --open filters before the edit");

    // The UNRELATED edit: add an optional field. Must not touch terminal or the unknown sibling.
    const r = await runKind(["field", "Task", "add", "due", "--dir", dir]);
    assert.equal(r.changed, true);

    // On-disk truth: the convention's raw frontmatter still carries BOTH sibling keys, verbatim.
    const conv = await readDoc({ root: dir }, "conventions/task");
    const fields = conv.frontmatter.fields as Record<string, unknown>;
    assert.deepEqual(fields.terminal, { status: ["done", "canceled"] }, "fields.terminal survived the unrelated edit");
    assert.deepEqual(
      fields.experimental,
      { note: "an unrecognized future sibling — must survive verbatim" },
      "an unrecognized fields.* sibling survived verbatim",
    );

    // Behavioral truth: --open still filters (the declaration still powers the derivation).
    assert.deepEqual(await runListOpen(), ["tasks/open"], "--open still filters after the edit");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("schema-evolution journey: a new required field is refused with the steps that land it; those steps, run as printed, land it", async () => {
  // The maintenance journey the `kind field` command exists for, verified across the command
  // boundary (kind → doc update → status): a narrowing is refused while existing instances would
  // fail it, the refusal's own commands fix them, and the evolved schema re-lints the instances.
  const { dir, cleanup } = await seeded();
  try {
    const note = (id: string, extra: Record<string, unknown> = {}) =>
      writeDoc({ root: dir }, { id, frontmatter: { type: "Context Note", title: id, timestamp: "2026-07-01T00:00:00.000Z", ...extra }, body: "# Summary\n\nA." });
    // Two pre-existing Context Note instances (governed), neither carrying a `priority` field.
    await note("notes/a");
    await note("notes/b");

    const runStatus = async (): Promise<{ id: string; field: string }[]> => {
      let out = "";
      await status(["--limit", "0", "--dir", dir, "--json"], { stdout: (s) => (out += s) });
      const parsed = JSON.parse(out) as { kind_lint?: { rows: { id: string; field: string }[] } };
      return (parsed.kind_lint?.rows ?? []).filter((r) => r.field === "priority");
    };
    assert.equal((await runStatus()).length, 0, "no priority lint before the field exists");

    // Adding `priority` as REQUIRED is refused while both docs lack it; nothing is written.
    const convention = path.join(dir, "conventions", "context-note.md");
    const beforeBytes = await readFile(convention, "utf8");
    const add = ["field", "Context Note", "add", "priority", "--required", "--values", "high,low", "--dir", dir];
    let refusal: CliError | undefined;
    await runKind(add).catch((error: unknown) => void (refusal = error as CliError));
    assert.ok(refusal instanceof CliError && refusal.code === "USAGE", String(refusal));
    assert.match(refusal.message, /Nothing was written/);
    assert.match(refusal.message, /KIND_FIELD_MISSING on 'priority': notes\/a, notes\/b/);
    assert.match(refusal.message, /add it as optional with .*kind field 'Context Note' add priority --values high,low --dir/);
    assert.equal(await readFile(convention, "utf8"), beforeBytes, "the Kind is unchanged");
    const commands = (refusal.details as { commands: string[] }).commands;
    assert.equal(refusal.help, commands[0], "help is the first step");
    assert.equal(commands.length, 3, commands.join("\n"));

    // The steps, run as printed: declare it optional, set it on each named doc, then the same command.
    await runSuggested(commands[0]!);
    for (const id of ["notes/a", "notes/b"])
      await runSuggested(commands[1]!.replace("notes/a", id), (word) => (word === "<high|low>" ? "high" : word));
    await runSuggested(commands[2]!);
    assert.deepEqual(commandWords(commands[2]!).slice(commandWords(String(cliInvocation())).length), ["kind", ...add]);
    const declared = await runKind(["field", "Context Note", "add", "priority", "--required", "--values", "high,low", "--dir", dir]);
    assert.equal(declared.changed, false, "the command landed the change");
    assert.ok((declared.required as string[]).includes("priority"));

    // Re-lint: an existing doc that drops the field afterwards is flagged.
    await note("notes/b");
    assert.deepEqual((await runStatus()).map((r) => r.id), ["notes/b"], "the existing doc is flagged for priority");

    // Roll it back: removing `priority` clears the warning.
    const removed = await runKind(["field", "Context Note", "remove", "priority", "--dir", dir]);
    assert.equal(removed.changed, true);
    assert.equal((await runStatus()).length, 0, "removing the field clears the lint");
  } finally {
    await cleanup();
  }
});

test("a narrowing refused over values and types names a fix per finding that works as printed; debt on another field does not block", async () => {
  const { dir, cleanup } = await seeded();
  try {
    const note = (id: string, extra: Record<string, unknown> = {}) =>
      writeDoc({ root: dir }, { id, frontmatter: { type: "Context Note", title: id, timestamp: "2026-07-01T00:00:00.000Z", ...extra }, body: "# Summary\n\nA." });
    await note("notes/a", { mood: "calm", size: "3" });
    await note("notes/b", { mood: "angry", size: "big" });
    await runKind(["field", "Context Note", "add", "mood", "--dir", dir]);
    await runKind(["field", "Context Note", "add", "size", "--dir", dir]);
    // A new optional field, even restricted, is never refused, whatever the documents hold.
    assert.equal((await runKind(["field", "Context Note", "add", "color", "--values", "red,blue", "--type", "string-list", "--dir", dir])).changed, true);

    // Values: notes/b's mood is not among them; the fix is a doc update.
    const refusedBy = async (argv: string[]): Promise<CliError> => {
      try {
        await runKind(argv);
      } catch (error) {
        assert.ok(error instanceof CliError, String(error));
        return error;
      }
      return assert.fail(`expected a refusal: ${argv.join(" ")}`);
    };
    let refusal = await refusedBy(["field", "Context Note", "add", "mood", "--values", "calm,happy", "--dir", dir]);
    assert.match(refusal.message, /KIND_FIELD_VALUE on 'mood': notes\/b \(fix each, for example: .*doc update notes\/b --mood '<calm\|happy>'/);
    let commands = (refusal.details as { commands: string[] }).commands;
    assert.equal(refusal.help, commands[0]);
    await runSuggested(commands[0]!, (word) => (word === "<calm|happy>" ? "happy" : word));
    await runSuggested(commands.at(-1)!);
    assert.equal((await runKind(["field", "Context Note", "add", "mood", "--values", "calm,happy", "--dir", dir])).changed, false);

    // Type: a doc update stores text, so the fix is pull, correct, promote.
    refusal = await refusedBy(["field", "Context Note", "add", "size", "--type", "integer", "--dir", dir]);
    assert.match(refusal.message, /KIND_FIELD_TYPE on 'size': notes\/a, notes\/b/);
    commands = (refusal.details as { commands: string[] }).commands;
    assert.match(commands[0]!, /pull --doc-key notes\/a\.md --out <file>/);
    for (const [id, value] of [["notes/a", "3"], ["notes/b", "7"]] as const) {
      const file = path.join(dir, "..", `${path.basename(dir)}-${id.replace("/", "-")}.md`);
      const fill = (word: string) => (word === "<file>" ? file : word === "notes/a.md" ? `${id}.md` : word);
      const pulled = JSON.parse(await runSuggested(commands[0]!, fill)) as { version: string };
      await writeFile(file, (await readFile(file, "utf8")).replace(/^size: .*$/m, `size: ${value}`));
      await runSuggested(commands[1]!, (word) => (word === "<version>" ? pulled.version : fill(word)));
      await rm(file, { force: true });
    }
    await runSuggested(commands.at(-1)!);
    assert.equal((await runKind(["field", "Context Note", "add", "size", "--type", "integer", "--dir", dir])).changed, false);
  } finally {
    await cleanup();
  }
});

// ── Defect A (mutation-boundary consolidation): kind field's lost-update bug ───────────────────────
//
// `kind field` used to do an UNVERSIONED readDoc -> in-memory edit -> unconditional writeDoc with NO
// expectedVersion at all — a pure last-writer-wins race over the convention doc. Two concurrent `kind
// field add` calls declaring DIFFERENT fields would silently lose one: both read the same starting
// doc, both computed their own edit against it, and whichever write landed LAST won outright,
// clobbering the other's change with no error and no warning. Now it runs `kinds.change-field.v1`,
// Core's "patch" mode (a versioned read -> CAS write with a bounded conflict retry): the loser's retry
// re-reads the winner's write and re-applies its OWN edit on top — both fields survive.

// These two tests inject a competing write DETERMINISTICALLY at the exact moment our own write
// attempts to land, wrapping the local backend's write, rather than relying on real concurrent
// `Promise.all` timing, which does not reliably reproduce this race.

test("kind field: a competing writer's field-add (a DIFFERENT field) lands between our read and write — Defect A: both fields survive, not just the last writer's", async () => {
  const { dir, cleanup } = await seeded();
  const bundle: Bundle = { root: dir }; // declares the Context Note kind
  const registry = await loadKinds(bundle);
  const convId = registry.kinds.get("Context Note")!.id;

  // The FIRST time our own write attempts a real CAS write for the convention doc, inject a race:
  // a separate writer adds a DIFFERENT field first, using OUR OWN read's version (so it wins),
  // leaving our own write's token stale.
  let injected = false;
  const restore = patchLocalWrites((originalWrite, backend) => async (id, d, options) => {
    if (id === convId && !injected && options?.expectedVersion) {
      injected = true;
      const current = await backend.read(convId);
      const fm = current.doc.frontmatter;
      const fields = { ...(fm.fields as Record<string, unknown>) };
      const optional = Array.isArray(fields.optional) ? [...(fields.optional as string[])] : [];
      optional.push("field-b");
      await originalWrite(
        convId,
        { ...current.doc, frontmatter: { ...fm, fields: { ...fields, optional } } },
        { expectedVersion: options.expectedVersion },
      );
    }
    return originalWrite(id, d, options);
  });

  try {
    let out = "";
    await kind(["field", "Context Note", "add", "field-a", "--dir", dir, "--json"], { stdout: (s) => (out += s) });
    const result = JSON.parse(out) as Record<string, unknown>;
    assert.equal(result.changed, true);

    // Both fields must be declared — a last-writer-wins (unversioned) write would show only
    // ONE of them here, since our own write would have silently clobbered the competing one.
    const conv = await readDoc(bundle, convId);
    const optional = (conv.frontmatter.fields as Record<string, unknown>).optional as string[];
    assert.ok(optional.includes("field-a"), "our own field survived");
    assert.ok(optional.includes("field-b"), "the competing writer's field survived (Defect A fix)");
  } finally {
    restore();
    await cleanup();
  }
});

test("kind field: a competing 'doc update'-style title edit lands between our read and write — never silently clobbered", async () => {
  const { dir, cleanup } = await seeded();
  const bundle: Bundle = { root: dir };
  const registry = await loadKinds(bundle);
  const convId = registry.kinds.get("Context Note")!.id;

  // Same injection technique, but the competing write is an UNRELATED field (a title edit — the
  // shape a concurrent `doc update` to the SAME convention would make), never touching `fields` at
  // all — proving the fix isn't merely "two field edits happen to merge" but a genuine CAS retry.
  let injected = false;
  const restore = patchLocalWrites((originalWrite, backend) => async (id, d, options) => {
    if (id === convId && !injected && options?.expectedVersion) {
      injected = true;
      const current = await backend.read(convId);
      await originalWrite(
        convId,
        { ...current.doc, frontmatter: { ...current.doc.frontmatter, title: "Raced title" } },
        { expectedVersion: options.expectedVersion },
      );
    }
    return originalWrite(id, d, options);
  });

  try {
    let out = "";
    await kind(["field", "Context Note", "add", "field-c", "--dir", dir, "--json"], { stdout: (s) => (out += s) });
    const result = JSON.parse(out) as Record<string, unknown>;
    assert.equal(result.changed, true);

    const conv = await readDoc(bundle, convId);
    const optional = (conv.frontmatter.fields as Record<string, unknown>).optional as string[];
    assert.ok(optional.includes("field-c"), "our own field survived");
    assert.equal(conv.frontmatter.title, "Raced title", "the competing writer's title edit survived");
  } finally {
    restore();
    await cleanup();
  }
});

// ── P1 review finding: re-verifying a version-matched read is not the same as re-verifying the
// DOMAIN invariant this command depends on ──────────────────────────────────────────────────────
//
// The Defect A fix above proves the field-edit MERGES across a race — but that only shows the
// primitive's CAS pairing works, not that `kind field`'s own domain logic is race-safe. A second
// review round found a real gap: `buildCandidate` re-read the convention on every attempt but never
// re-checked it still GOVERNS the kind name the command was invoked with. A competing writer that
// renames the SAME convention's `governs` between attempts (e.g. 'Context Note' -> 'Renamed Kind')
// would have the retry silently re-splice field lists onto the RENAMED convention under the OLD kind
// name — a version-safe write that is nonetheless a domain-wrong one. `buildCandidate` now re-checks
// `governs === kindName` on EVERY attempt and refuses (STALE_HEAD) if it no longer holds.

test("kind field: a competing writer renames the convention's 'governs' between attempts — refuses (STALE_HEAD) instead of editing the wrong kind's schema (P1 review fix)", async () => {
  const { dir, cleanup } = await seeded();
  const bundle: Bundle = { root: dir };
  const registry = await loadKinds(bundle);
  const convId = registry.kinds.get("Context Note")!.id;

  // The FIRST time our own write attempts a real CAS write for the convention doc, a competing
  // writer renames its 'governs' first, using OUR OWN read's version (so it wins).
  let injected = false;
  const restore = patchLocalWrites((originalWrite, backend) => async (id, d, options) => {
    if (id === convId && !injected && options?.expectedVersion) {
      injected = true;
      const current = await backend.read(convId);
      await originalWrite(
        convId,
        { ...current.doc, frontmatter: { ...current.doc.frontmatter, governs: "Renamed Kind" } },
        { expectedVersion: options.expectedVersion },
      );
    }
    return originalWrite(id, d, options);
  });

  try {
    await assert.rejects(
      () =>
        kind(["field", "Context Note", "add", "field-d", "--dir", dir, "--json"], { stdout: () => {} }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "STALE_HEAD");
        assert.match(err.message, /no longer governs 'Context Note'/);
        assert.match(err.message, /Renamed Kind/);
        return true;
      },
    );

    // The rename survived, untouched — our field edit never landed on the wrong doc.
    const conv = await readDoc(bundle, convId);
    assert.equal(conv.frontmatter.governs, "Renamed Kind");
    const fields = conv.frontmatter.fields as Record<string, unknown> | undefined;
    const optional = (fields?.optional as string[] | undefined) ?? [];
    assert.ok(!optional.includes("field-d"), "our own field must NOT have been added to the renamed convention");
  } finally {
    restore();
    await cleanup();
  }
});

// ── P2 review finding: the enum-value no-op comparison used a collision-prone join(" ") ────────────
//
// `["a b","c"].join(" ")` and `["a","b c"].join(" ")` are BOTH `"a b c"` — so a naive join-based
// equality check reports two GENUINELY DIFFERENT enum splits as identical, wrongly converging a real
// change to `changed:false` (and silently keeping the STALE enum list on disk). Fixed to a
// length + element-wise comparison, which no delimiter choice can ever collide on.

test("kind field add --values: a DIFFERENT enum split that happens to join-collide with the existing one is NOT mistaken for a no-op (P2 review fix)", async () => {
  const { dir, cleanup } = await seeded();
  try {
    // Seed with a split that collides via naive join(" ") with a DIFFERENT split below:
    // ["a b","c"].join(" ") === ["a","b c"].join(" ") === "a b c".
    const r1 = await runKind(["field", "Context Note", "add", "collide", "--values", "a b,c", "--dir", dir]);
    assert.equal(r1.changed, true);
    assert.deepEqual((r1.values as Record<string, string[]>).collide, ["a b", "c"]);

    // A genuinely DIFFERENT enum split that joins identically must be reported changed:true, not
    // mistaken for a no-op.
    const r2 = await runKind(["field", "Context Note", "add", "collide", "--values", "a,b c", "--dir", dir]);
    assert.equal(r2.changed, true, "a different enum split that join-collides must still be a real change");
    assert.deepEqual((r2.values as Record<string, string[]>).collide, ["a", "b c"]);

    // A TRUE no-op (re-adding the IDENTICAL split) still converges.
    const r3 = await runKind(["field", "Context Note", "add", "collide", "--values", "a,b c", "--dir", dir]);
    assert.equal(r3.changed, false);
  } finally {
    await cleanup();
  }
});

test("kind redraft refuses a concurrent declaration-bearing replacement", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-kind-redraft-race-"));
  const bundle: Bundle = { root: dir };
  let restore = (): void => {};
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    await writeDoc(bundle, { id: "plans/a", frontmatter: { type: "Plan", title: "A" }, body: "# Summary\n\nplan\n" });
    await writeDoc(bundle, { id: "conventions/plan", frontmatter: { type: "Convention", title: "Plan", governs: "Plan" }, body: "Dismissed\n" });
    const proposal = await runKind(["draft", "Plan", "--dir", dir]);
    let injected = false;
    restore = patchLocalWrites((originalWrite, backend) => async (id, next, options = {}) => {
      if (id === "conventions/plan" && !injected && options.expectedVersion) {
        injected = true;
        const current = await backend.read(id);
        await originalWrite(id, { ...current.doc, frontmatter: { ...current.doc.frontmatter, fields: { required: ["title"] } }, body: "Concurrent schema\n" }, options);
      }
      return originalWrite(id, next, options);
    });
    await assert.rejects(() => runKind(["draft", "Plan", "--apply", proposal.plan_token as string, "--dir", dir]), /changed during redraft/);
    assert.equal(injected, true);
    const current = await readDoc(bundle, "conventions/plan");
    assert.deepEqual(current.frontmatter.fields, { required: ["title"] });
    assert.equal(current.body, "Concurrent schema\n");
  } finally {
    restore();
    await rm(dir, { recursive: true, force: true });
  }
});
