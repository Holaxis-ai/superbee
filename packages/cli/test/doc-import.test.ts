/**
 * `doc import`: the plan, `--apply <token>` and `--resume <record>` flow over core's document
 * transfer, its AXI output shape and its exit codes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FilesystemBackend, initBundle, readDoc, TransferInterrupted, VersionConflict, writeDoc, type Bundle } from "@superbee/core";

import { doc } from "../src/commands/doc.js";
import { CliError, cliErrorFromTransfer, EXIT } from "../src/errors.js";
import { folderIdentity, indexCheckoutPath, writeBinding } from "../src/hosted/binding.js";
import { BUILT_COMMAND, commandEnv } from "./support/command-batch.js";

interface Fixture {
  root: string;
  home: string;
  source: Bundle;
  target: Bundle;
  cleanup: () => Promise<void>;
}

/**
 * The edition of both bundles. `doc-import-okf-03.test.ts` runs this whole file again on OKF 0.3,
 * the edition `init` creates. The documents are written on 0.2 and the edition then declared, so
 * both runs import the same bytes.
 */
const EDITION = process.env.SUPERBEE_IMPORT_TEST_EDITION === "0.3" ? "0.3" : "0.2";

async function declareEdition(bundle: Bundle): Promise<void> {
  const index = path.join(bundle.root, "index.md");
  const text = await readFile(index, "utf8");
  if (!text.includes("okf_version: '0.2'") && !text.includes('okf_version: "0.2"')) throw new Error(`unexpected index: ${text}`);
  await writeFile(index, text.replace(/okf_version: ['"]0\.2['"]/, `okf_version: '${EDITION}'`));
}

/** Write or rewrite a document's file the way an editor does, on any edition (0.3 has no plain overwrite through Core). */
async function put(bundle: Bundle, doc: { id: string; frontmatter: Record<string, unknown>; body: string }): Promise<void> {
  const file = path.join(bundle.root, `${doc.id}.md`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `---\n${JSON.stringify(doc.frontmatter)}\n---\n${doc.body}`);
}

async function makeFixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "superbee-doc-import-")));
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  const source = await initBundle(path.join(root, "wave"), { okfVersion: "0.2" });
  const target = await initBundle(path.join(root, "board"), { okfVersion: "0.2" });
  await writeDoc(source, { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Wave", bundle_id: "wave-bundle" }, body: "" });
  await writeDoc(source, { id: "themes/a", frontmatter: { type: "Theme", title: "A" }, body: "See [b](b.md), [f](../findings/f1.md) and [site](https://example.com).\n" });
  await writeDoc(source, { id: "themes/b", frontmatter: { type: "Theme", title: "B" }, body: "Back to [a](a.md).\n" });
  await writeDoc(source, { id: "findings/f1", frontmatter: { type: "Finding", title: "F1" }, body: "Evidence.\n" });
  await writeDoc(target, { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Board", bundle_id: "board-bundle" }, body: "" });
  await writeDoc(target, {
    id: "docs/dependencies",
    frontmatter: { type: "Bundle Dependencies", title: "Dependencies", dependencies: { wave: { bundle_id: "wave-bundle" } } },
    body: "",
  });
  await declareEdition(source);
  await declareEdition(target);
  return { root, home, source, target, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function baseArgs(fx: Fixture, extra: string[] = []): string[] {
  return ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--select", "type=Theme", "--prefix", "imp",
    "--actor", "process:import-test", "--dir", fx.target.root, ...extra];
}

async function run(fx: Fixture, argv: string[]): Promise<Record<string, unknown>> {
  let out = "";
  await doc([...argv, "--json"], { stdout: (s) => (out += s), home: fx.home } as Parameters<typeof doc>[1]);
  return JSON.parse(out) as Record<string, unknown>;
}

async function refusal(fx: Fixture, argv: string[]): Promise<CliError> {
  try {
    await run(fx, argv);
  } catch (error) {
    assert.ok(error instanceof CliError, String(error));
    return error;
  }
  assert.fail(`expected ${argv.join(" ")} to fail`);
}

test("plan output: keys in order, counts, untouched links and an exact apply command", async () => {
  const fx = await makeFixture();
  try {
    const plan = await run(fx, baseArgs(fx));
    assert.deepEqual(Object.keys(plan), ["import", "from", "documents", "links", "left_behind", "entries", "untouched_links", "record", "ready", "plan_token", "help"]);
    assert.equal(plan.import, "plan");
    assert.deepEqual(plan.from, { alias: "wave", bundle_id: "wave-bundle", label: fx.source.root });
    assert.equal(plan.documents, 2);
    assert.deepEqual(plan.links, { local: 2, qualified: 1, dequalified: 0, unchanged: 1, dangling_in_source: 0 });
    assert.deepEqual(plan.left_behind, { Finding: 1 });
    assert.deepEqual(plan.untouched_links, { shown: 1, total: 1, rows: [{ source: "themes/a", href: "https://example.com", reason: "external" }] });
    assert.equal(plan.ready, true);
    const help = plan.help as string[];
    assert.match(help[0]!, new RegExp(`--apply ${String(plan.plan_token).replace(/[/.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(help[0]!, /--select type=Theme --prefix imp/);
    assert.equal(existsSync(path.join(fx.target.root, "imp")), false, "planning writes nothing");

    const capped = await run(fx, baseArgs(fx, ["--limit", "1"]));
    assert.deepEqual({ shown: (capped.entries as { shown: number }).shown, total: (capped.entries as { total: number }).total }, { shown: 1, total: 2 });
    assert.match((capped.help as string[]).at(-1)!, /--limit 0 .*# every row/);
  } finally { await fx.cleanup(); }
});

test("import and refresh each scan the source once per preview, apply and replay", async (t) => {
  const fx = await makeFixture();
  t.after(fx.cleanup);
  const lists = t.mock.method(FilesystemBackend.prototype, "list");
  const batches = t.mock.method(FilesystemBackend.prototype, "readMany");
  const passes: Array<{ lists: number; batches: number }> = [];
  // The unselected finding only exists in the source, including after import.
  async function measured(args: string[]) {
    lists.mock.resetCalls();
    batches.mock.resetCalls();
    const result = await run(fx, args);
    const listed = await Promise.all(lists.mock.calls.map((call) => call.result));
    passes.push({
      lists: listed.filter((ids) => ids?.includes("findings/f1")).length,
      batches: batches.mock.calls.filter((call) => call.arguments[0].includes("findings/f1")).length,
    });
    return result;
  }
  const plan = await measured(baseArgs(fx));
  const apply = baseArgs(fx, ["--apply", String(plan.plan_token)]);
  const applied = await measured(apply);
  assert.deepEqual(applied.from, plan.from);
  assert.deepEqual(applied.links, plan.links);
  assert.deepEqual(await measured(apply), { ...applied, changed: false });

  await put(fx.source, { id: "themes/a", frontmatter: { type: "Theme", title: "A v2" }, body: "Updated.\n" });
  const record = (plan.record as { id: string }).id;
  const refresh = await measured(refreshArgs(fx, record));
  const update = refreshArgs(fx, record, ["--apply", String(refresh.plan_token)]);
  const refreshed = await measured(update);
  assert.deepEqual(refreshed.from, refresh.from);
  assert.equal(refreshed.documents, 1);
  assert.deepEqual(await measured(update), {
    ...refreshed, changed: false, documents: 0, written: { shown: 0, total: 0, rows: [] },
  });
  assert.deepEqual(passes, Array(6).fill({ lists: 1, batches: 1 }));
});

test("a source edit after preview invalidates both import and refresh tokens before any write", async (t) => {
  const fx = await makeFixture();
  t.after(fx.cleanup);
  const plan = await run(fx, baseArgs(fx));
  const record = (plan.record as { id: string }).id;
  const edit = (body: string) => put(fx.source, { id: "themes/a", frontmatter: { type: "Theme", title: "A" }, body });
  await edit("Second.\n");
  const stale = await refusal(fx, baseArgs(fx, ["--apply", String(plan.plan_token)]));
  assert.equal(stale.code, "TRANSFER_PLAN_CHANGED");
  assert.equal(existsSync(path.join(fx.target.root, `${record}.md`)), false);
  const current = await run(fx, baseArgs(fx));
  await run(fx, baseArgs(fx, ["--apply", String(current.plan_token)]));
  const before = await readDoc(fx.target, record);
  await edit("Third.\n");
  const refresh = await run(fx, refreshArgs(fx, record));
  await edit("Fourth.\n");
  const refused = await refusal(fx, refreshArgs(fx, record, ["--apply", String(refresh.plan_token)]));
  assert.equal(refused.code, "TRANSFER_PLAN_CHANGED");
  assert.equal((await readDoc(fx.target, "imp/themes/a")).body, "Second.\n");
  assert.deepEqual(await readDoc(fx.target, record), before);
});

test("apply writes create-only, re-applying the same token is a no-op, and a stale token exits 5", async () => {
  const fx = await makeFixture();
  try {
    const plan = await run(fx, baseArgs(fx));
    const token = String(plan.plan_token);
    const applied = await run(fx, baseArgs(fx, ["--apply", token]));
    assert.equal(applied.import, "applied");
    assert.equal(applied.changed, true);
    assert.equal(applied.documents, 2);
    assert.deepEqual(applied.record, { ...(applied.record as object), id: (plan.record as { id: string }).id, state: "applied" });
    const a = await readDoc(fx.target, "imp/themes/a");
    assert.equal(a.body, "See [b](b.md), [f](okf://wave/findings/f1.md) and [site](https://example.com).\n");
    assert.equal(a.frontmatter.superbee_updated_by, "process:import-test");

    const again = await run(fx, baseArgs(fx, ["--apply", token]));
    assert.equal(again.changed, false);

    const conflicted = await run(fx, baseArgs(fx));
    assert.equal(conflicted.ready, false, "a plan with conflicts still exits 0");
    assert.ok(((conflicted.conflicts as { rows: Array<{ code: string }> }).rows).some((row) => row.code === "target_exists"));

    const other = await refusal(fx, baseArgs(fx, ["--prefix", "other", "--apply", token]));
    assert.equal(other.code, "TRANSFER_PLAN_CHANGED");
    assert.equal(other.exitCode, EXIT.CONFLICT);
    assert.match(other.help ?? "", /doc import --from wave/);
  } finally { await fx.cleanup(); }
});

test("apply against a plan with conflicts is TRANSFER_CONFLICT and writes nothing", async () => {
  const fx = await makeFixture();
  try {
    const plan = await run(fx, baseArgs(fx));
    await put(fx.target, { id: "imp/themes/b", frontmatter: { type: "Theme", title: "occupied" }, body: "" });
    const error = await refusal(fx, baseArgs(fx, ["--apply", String(plan.plan_token)]));
    assert.equal(error.code, "TRANSFER_CONFLICT");
    assert.equal(error.exitCode, EXIT.CONFLICT);
    assert.equal(existsSync(path.join(fx.target.root, "imp", "themes", "a.md")), false);
  } finally { await fx.cleanup(); }
});

test("usage refusals: missing --from, undeclared or unbound alias, bad --select, --resume extras", async () => {
  const fx = await makeFixture();
  try {
    for (const [argv, pattern] of [
      [["import", "--dir", fx.target.root], /requires --from/],
      [["import", "--from", "nope", "--with", `nope=${fx.source.root}`, "--dir", fx.target.root], /not declared/],
      [["import", "--from", "wave", "--select", "type=Theme", "--dir", fx.target.root], /no copy of 'wave' is bound/],
      [baseArgs(fx, ["--select", "kind=Theme"]), /--select expects/],
      [["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--resume", "promotions/x", "--select", "type=Theme", "--dir", fx.target.root], /--resume takes only/],
    ] as const) {
      const error = await refusal(fx, [...argv]);
      assert.equal(error.exitCode, EXIT.USAGE, `${argv.join(" ")}: ${error.message}`);
      assert.match(error.message, pattern);
    }
  } finally { await fx.cleanup(); }
});

test("a hosted checkout target is refused with USAGE before any dependency read", async () => {
  const fx = await makeFixture();
  try {
    const canonical = await realpath(fx.target.root);
    const binding = {
      schema: 1 as const,
      checkout_id: "22222222-2222-2222-2222-222222222222",
      path: canonical,
      origin: "https://example.invalid",
      audience: "https://example.invalid/mcp",
      routes: "/sync/v1",
      workspace: null,
      workspaces: [],
      bundle_id: "board-bundle",
      principal_id: "fixture",
      created_at: "2026-10-20T00:00:00Z",
      state: "ready" as const,
      folder_identity: (await folderIdentity(fx.target.root))!,
    };
    await writeBinding(fx.home, binding);
    await indexCheckoutPath(fx.home, binding);
    const error = await refusal(fx, baseArgs(fx));
    assert.equal(error.code, "USAGE");
    assert.equal(error.exitCode, EXIT.USAGE);
    assert.match(error.message, /this folder is a hosted checkout/);
    assert.equal(existsSync(path.join(fx.target.root, "imp")), false);
  } finally { await fx.cleanup(); }
});

test("a bound copy with the wrong identity plans as not ready and refuses to apply", async () => {
  const fx = await makeFixture();
  try {
    await put(fx.source, { id: "docs/bundle", frontmatter: { type: "Bundle Name", title: "Wave", bundle_id: "imposter" }, body: "" });
    const plan = await run(fx, baseArgs(fx));
    assert.equal(plan.ready, false);
    assert.equal(((plan.conflicts as { rows: Array<{ code: string }> }).rows)[0]!.code, "alias_identity");
    assert.match((plan.help as string[])[0]!, /^fix the first conflict \(alias_identity/);
    const error = await refusal(fx, baseArgs(fx, ["--apply", "document-transfer/v1:sha256:00"]));
    assert.equal(error.code, "TRANSFER_CONFLICT");
  } finally { await fx.cleanup(); }
});

test("resume finishes an applying record, is idempotent, and a missing record exits 6", async () => {
  const fx = await makeFixture();
  try {
    const plan = await run(fx, baseArgs(fx));
    await run(fx, baseArgs(fx, ["--apply", String(plan.plan_token)]));
    const recordId = (plan.record as { id: string }).id;
    // Simulate a crash after the first document: the record is back at applying and one target is absent.
    const recordPath = path.join(fx.target.root, `${recordId}.md`);
    await writeFile(recordPath, (await readFile(recordPath, "utf8")).replace("promotion_state: applied", "promotion_state: applying"));
    await rm(path.join(fx.target.root, "imp", "themes", "b.md"));
    const interrupted = await refusal(fx, baseArgs(fx, ["--apply", String(plan.plan_token)]));
    assert.equal(interrupted.code, "TRANSFER_CONFLICT");
    assert.ok(interrupted.help?.endsWith(`--resume ${recordId}`));
    const resumeArgs = ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--actor", "process:import-test", "--dir", fx.target.root, "--resume", recordId];
    const resumed = await run(fx, resumeArgs);
    assert.equal(resumed.import, "resumed");
    assert.equal(resumed.changed, true);
    assert.equal((resumed.record as { state: string }).state, "applied");
    assert.equal((await readDoc(fx.target, "imp/themes/b")).body, "Back to [a](a.md).\n");
    const again = await run(fx, resumeArgs);
    assert.equal(again.changed, false);

    const missing = await refusal(fx, [...resumeArgs.slice(0, -1), "promotions/none"]);
    assert.equal(missing.code, "NOT_FOUND");
    assert.equal(missing.exitCode, EXIT.NOT_FOUND);
  } finally { await fx.cleanup(); }
});

test("an interrupted import maps by cause: a concurrent create is exit 5, an I/O failure exit 1", () => {
  const written = [{ source: "s/a", target: "imp/s/a", version: "sha256:1" }];
  const pending = [{ source: "s/b", target: "imp/s/b" }];
  const raced = cliErrorFromTransfer(new TransferInterrupted("promotions/x", written, pending, new VersionConflict("imp/s/b", null, "sha256:2")))!;
  assert.equal(raced.code, "TRANSFER_INTERRUPTED");
  assert.equal(raced.exitCode, EXIT.CONFLICT);
  assert.equal(raced.details?.record, "promotions/x");
  assert.equal(raced.details?.record_state, "applying");
  assert.deepEqual(raced.details?.pending, pending);
  const crashed = cliErrorFromTransfer(new TransferInterrupted("promotions/x", written, pending, new Error("EIO")))!;
  assert.equal(crashed.code, "RUNTIME");
  assert.equal(crashed.exitCode, EXIT.RUNTIME);
  assert.equal(crashed.details?.record, "promotions/x");
  assert.equal(cliErrorFromTransfer(new Error("other")), null);
});

test("built CLI: plan, apply, then status --with resolves every cross-bundle link", async () => {
  const fx = await makeFixture();
  try {
    const cli = (args: string[]) => spawnSync(process.execPath, [BUILT_COMMAND, ...args], { cwd: fx.root, env: commandEnv(fx.home), encoding: "utf8" });
    const args = ["doc", ...baseArgs(fx), "--json"];
    const planned = cli(args);
    assert.equal(planned.status, 0, planned.stdout + planned.stderr);
    const token = JSON.parse(planned.stdout).plan_token as string;
    const applied = cli([...args, "--apply", token]);
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    const stale = cli([...args.filter((a) => a !== "--json"), "--prefix", "elsewhere", "--apply", token]);
    assert.equal(stale.status, 5, stale.stdout);
    const status = cli(["status", "--with", `wave=${fx.source.root}`, "--dir", fx.target.root, "--json"]);
    assert.equal(status.status, 0, status.stdout + status.stderr);
    const report = JSON.parse(status.stdout) as Record<string, number>;
    assert.equal(report.cross_bundle_unresolved, 0);
    assert.equal(report.cross_bundle_unchecked, 0);
    assert.ok(report.cross_bundle_links! > 0);
    assert.equal(report.unresolved_links, 0);
  } finally { await fx.cleanup(); }
});

function refreshArgs(fx: Fixture, recordId: string, extra: string[] = []): string[] {
  return ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--refresh", recordId,
    "--actor", "process:import-test", "--dir", fx.target.root, ...extra];
}

test("--refresh plans, applies with its token, reports a local edit as a conflict and resolves it explicitly", async () => {
  const fx = await makeFixture();
  try {
    const plan = await run(fx, baseArgs(fx));
    await run(fx, baseArgs(fx, ["--apply", String(plan.plan_token)]));
    const recordId = (plan.record as { id: string }).id;

    const fresh = await run(fx, refreshArgs(fx, recordId));
    assert.deepEqual(Object.keys(fresh), ["import", "from", "record", "counts", "entries", "ready", "up_to_date", "help"]);
    assert.equal(fresh.up_to_date, true);

    const reimport = await run(fx, baseArgs(fx));
    assert.ok((reimport.help as string[]).some((line) => line.includes(`--refresh ${recordId}`)), "a colliding re-import points at the refresh");

    await put(fx.source, { id: "themes/a", frontmatter: { type: "Theme", title: "A v2" }, body: "Updated [b](b.md).\n" });
    await put(fx.source, { id: "themes/b", frontmatter: { type: "Theme", title: "B v2" }, body: "Updated [a](a.md).\n" });
    const local = await readDoc(fx.target, "imp/themes/b");
    await put(fx.target, { ...local, body: "Investor wording.\n" });

    const blocked = await run(fx, refreshArgs(fx, recordId));
    assert.equal(blocked.ready, false);
    assert.deepEqual((blocked.conflicts as { rows: Array<{ code: string; target: string }> }).rows.map((r) => [r.code, r.target]), [["target_edited", "imp/themes/b"]]);
    assert.match((blocked.help as string[])[0]!, /--overwrite imp\/themes\/b .*--skip imp\/themes\/b/);
    const refused = await refusal(fx, refreshArgs(fx, recordId, ["--apply", "document-transfer/v1:refresh:sha256:00"]));
    assert.equal(refused.code, "TRANSFER_CONFLICT");
    assert.equal(refused.exitCode, EXIT.CONFLICT);
    assert.equal((await readDoc(fx.target, "imp/themes/b")).body, "Investor wording.\n");

    const skipped = await run(fx, refreshArgs(fx, recordId, ["--skip", "imp/themes/b"]));
    assert.equal(skipped.ready, true);
    assert.match((skipped.help as string[])[0]!, /--refresh .* --skip imp\/themes\/b .*--apply /);
    const applied = await run(fx, refreshArgs(fx, recordId, ["--skip", "imp/themes/b", "--apply", String(skipped.plan_token)]));
    assert.equal(applied.import, "refreshed");
    assert.equal(applied.documents, 1);
    assert.equal((await readDoc(fx.target, "imp/themes/a")).body, "Updated [b](b.md).\n");
    assert.equal((await readDoc(fx.target, "imp/themes/b")).body, "Investor wording.\n");
    assert.equal((await readDoc(fx.target, recordId)).frontmatter.promotion_state, "applied");
  } finally { await fx.cleanup(); }
});

test("--refresh usage refusals", async () => {
  const fx = await makeFixture();
  try {
    const bind = ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--dir", fx.target.root];
    for (const [argv, pattern] of [
      [[...bind, "--refresh", "promotions/x", "--select", "type=Theme"], /--refresh takes the record's own selection/],
      [[...bind, "--refresh", "promotions/x", "--resume", "promotions/x"], /mutually exclusive/],
      [[...bind, "--select", "type=Theme", "--skip", "imp/themes/a"], /only with --refresh/],
      [[...bind, "--refresh", " "], /empty record id/],
    ] as Array<[string[], RegExp]>) {
      const error = await refusal(fx, argv);
      assert.equal(error.code, "USAGE", argv.join(" "));
      assert.match(error.message, pattern);
    }
    const missing = await refusal(fx, [...bind, "--refresh", "promotions/none"]);
    assert.equal(missing.code, "NOT_FOUND");
    await put(fx.target, { id: "notes/not-a-record", frontmatter: { type: "Note", title: "N" }, body: "" });
    const foreign = await refusal(fx, [...bind, "--refresh", "notes/not-a-record"]);
    assert.equal(foreign.code, "TRANSFER_RESUME_CONFLICT");
    assert.match(foreign.message, /cannot refresh/);
    assert.doesNotMatch(foreign.help ?? "", /--resume/, "a record a refresh refuses is not offered a resume");
    const apply = await refusal(fx, [...bind, "--refresh", "notes/not-a-record", "--apply", "stale"]);
    assert.equal(apply.code, foreign.code);
    assert.equal(apply.help, foreign.help);
  } finally { await fx.cleanup(); }
});

test("plan: a source id outside the canonical spelling is an unsafe_target_id conflict, not a mid-apply failure", async () => {
  const fx = await makeFixture();
  try {
    await put(fx.source, { id: "themes/zero\u{200b}width", frontmatter: { type: "Theme", title: "Z" }, body: "z\n" });
    const plan = await run(fx, baseArgs(fx));
    assert.equal(plan.ready, false);
    const rows = (plan.conflicts as { rows: Array<{ code: string; target: string; detail: string }> }).rows;
    assert.deepEqual(rows.map((row) => [row.code, row.target]), [["unsafe_target_id", "imp/themes/zero\u{200b}width"]]);
    assert.match(rows[0]!.detail, /invisible format character/);
  } finally { await fx.cleanup(); }
});

test("a selection too large for one record imports as several: capped lists, local links, one resume", async () => {
  const fx = await makeFixture();
  try {
    const count = 520;
    const row = (i: number): string => `rows/row-${String(i % count).padStart(5, "0")}`;
    for (let i = 0; i < count; i++) {
      await put(fx.source, { id: row(i), frontmatter: { type: "Row", title: `Row ${i}` }, body: `Next: [row](${row(i + 1).slice(5)}.md). Far: [row](${row(i + count / 2).slice(5)}.md).\n` });
    }
    const args = ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--select", "type=Row", "--actor", "process:import-test", "--dir", fx.target.root];

    const plan = await run(fx, [...args, "--limit", "1"]);
    assert.equal(plan.ready, true, JSON.stringify(plan.conflicts));
    assert.equal(plan.documents, count);
    assert.deepEqual([(plan.links as { local: number }).local, (plan.links as { qualified: number }).qualified], [count * 2, 0]);
    const planned = plan.records as { shown: number; total: number; rows: Array<{ id: string; state: string; documents: number }> };
    assert.ok(planned.total > 1, "520 documents need more than one record");
    assert.equal(planned.shown, 1, "the records list is capped like every list");
    assert.deepEqual(planned.rows[0], { id: (plan.record as { id: string }).id, state: "planned", documents: planned.rows[0]!.documents });
    assert.equal((plan.entries as { rows: Array<{ record?: string }> }).rows[0]!.record, planned.rows[0]!.id, "a plan row names the record that journals it");
    assert.match((plan.help as string[])[0]!, new RegExp(`writes ${count} documents and ${planned.total} records`));

    const applied = await run(fx, [...args, "--apply", plan.plan_token as string, "--limit", "0"]);
    assert.equal(applied.changed, true);
    assert.equal(applied.documents, count);
    const records = (applied.records as { total: number; rows: Array<{ id: string; state: string }> });
    assert.equal(records.total, planned.total);
    assert.ok(records.rows.every((r) => r.state === "applied"));
    assert.deepEqual(records.rows.map((r) => r.id), records.rows.map((_, i) => (i === 0 ? records.rows[0]!.id : `${records.rows[0]!.id}-part-${i + 1}`)));

    const last = await readFile(path.join(fx.target.root, `${row(count - 1)}.md`), "utf8");
    assert.match(last, /\[row\]\(row-00000\.md\)/, "a link to a copy another record journals is local");
    assert.doesNotMatch(last, /\]\(okf:\/\//, "no link in the body points back into the source");
    assert.match(last, new RegExp(`id: ${records.rows.at(-1)!.id.replace(/[/-]/g, "\\$&")}\\b`), "the copy names the record that journals it");

    const resumed = await run(fx, ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--resume", records.rows.at(-1)!.id, "--actor", "process:import-test", "--dir", fx.target.root]);
    assert.equal(resumed.changed, false);
    assert.equal((resumed.records as { total: number }).total, planned.total);
    assert.equal(resumed.documents, count);
  } finally {
    await fx.cleanup();
  }
});

test("an import that stopped while writing its records points back at the same token, not at a resume", () => {
  const pending = [{ source: "s/a", target: "s/a" }, { source: "s/b", target: "s/b" }];
  const stopped = new TransferInterrupted("promotions/x", [], pending, Object.assign(new Error("EIO"), { code: "EIO" }), "applying", { written: ["promotions/x"], of: 3 });
  const error = cliErrorFromTransfer(stopped)!;
  assert.match(error.message, /stopped while writing its records \(1 of 3 written, no document yet\).*Apply the same plan token again/);
  assert.deepEqual((error.details as { records_written: string[] }).records_written, ["promotions/x"]);
  assert.equal((error.details as { written_count: number }).written_count, 0);
});

/** A fixture with enough linked rows that an import of them needs more than one record. */
async function severalRecords(): Promise<{ fx: Fixture; args: string[]; count: number; row: (i: number) => string }> {
  const fx = await makeFixture();
  const count = 520;
  const row = (i: number): string => `rows/row-${String(i % count).padStart(5, "0")}`;
  for (let i = 0; i < count; i++) {
    await put(fx.source, { id: row(i), frontmatter: { type: "Row", title: `Row ${i}` }, body: `Next: [row](${row(i + 1).slice(5)}.md).\n` });
  }
  return { fx, count, row, args: ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--select", "type=Row", "--actor", "process:import-test", "--dir", fx.target.root] };
}

test("on disk, the same token finishes an import that stopped after its first record, and a resume says so", async () => {
  const { fx, args, count, row } = await severalRecords();
  try {
    const plan = await run(fx, [...args, "--limit", "0"]);
    const ids = (plan.records as { rows: Array<{ id: string }> }).rows.map((r) => r.id);
    assert.ok(ids.length > 1);
    const token = plan.plan_token as string;
    const applied = await run(fx, [...args, "--apply", token]);
    assert.equal(applied.changed, true);

    // Put the bundle back where a stop after the first record would have left it: that record as
    // it was first written, and nothing else of the import.
    const file = (id: string): string => path.join(fx.target.root, `${id}.md`);
    for (const id of ids.slice(1)) await rm(file(id));
    await rm(path.join(fx.target.root, "rows"), { recursive: true });
    const first = (await readFile(file(ids[0]!), "utf8"))
      .replace(/^promotion_state: applied$/m, "promotion_state: applying")
      .replace(/^\s+target_version: .*\n/gm, "");
    await writeFile(file(ids[0]!), first);

    const resume = await refusal(fx, ["import", "--from", "wave", "--with", `wave=${fx.source.root}`, "--resume", ids[0]!, "--actor", "process:import-test", "--dir", fx.target.root]);
    assert.equal(resume.code, "TRANSFER_RESUME_CONFLICT");
    assert.match(resume.message, /is missing; if the import stopped while writing its records, apply its plan token again/);
    assert.doesNotMatch(String(resume.help ?? ""), /--resume/, "a resume that cannot work is not suggested again");

    const finished = await run(fx, [...args, "--apply", token, "--limit", "0"]);
    assert.equal(finished.changed, true);
    assert.equal(finished.documents, count);
    assert.deepEqual((finished.records as { rows: Array<{ id: string; state: string }> }).rows.map((r) => [r.id, r.state]), ids.map((id) => [id, "applied"]));
    assert.ok(existsSync(file(row(count - 1))));

    // The same record with one entry edited away is refused, and nothing more is written.
    for (const id of ids.slice(1)) await rm(file(id));
    await rm(path.join(fx.target.root, "rows"), { recursive: true });
    await writeFile(file(ids[0]!), first.replace(/^\s+- source: rows\/row-00000\n(?:\s+\w+: .*\n)+?(?=\s+- source: )/m, ""));
    const refused = await refusal(fx, [...args, "--apply", token]);
    assert.equal(refused.code, "TRANSFER_CONFLICT");
    assert.match(refused.message, /changed since; delete that record and plan again/);
    assert.equal(existsSync(path.join(fx.target.root, "rows")), false);
  } finally {
    await fx.cleanup();
  }
});
