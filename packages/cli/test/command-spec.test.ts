import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  CLI_COMMAND_GROUPS,
  CLI_LEAVES,
  HOME_LEAF,
  PUBLIC_COMMAND_NAMES,
  PUBLIC_LEAVES,
  type CommandSpecGroup,
} from "../src/command-spec.js";
import { supportedEditionsText } from "@superbee/core";
import { KNOWN_COMMANDS, PUBLIC_HANDLERS, RUNTIME_COMMANDS } from "../src/cli.js";
import { PROMOTE_USAGE } from "../src/commands/promote.js";
import { DELETE_USAGE } from "../src/commands/delete.js";
import { HOSTED_SYNC_USAGE } from "../src/hosted/sync.js";
import { HOSTED_CHECKOUT_REFUSALS } from "../src/hosted/refusals.js";
import { COMMAND_GROUPS } from "../src/reference.js";
import { projectCommandSpec } from "./support/command-spec-projector.js";

test("canonical graph owns unique indexed public leaves and one hidden home leaf", () => {
  assert.equal(PUBLIC_LEAVES.length, Object.keys(CLI_LEAVES).length);
  assert.equal(new Set(PUBLIC_LEAVES.map((leaf) => leaf.id)).size, PUBLIC_LEAVES.length);
  assert.equal(new Set(PUBLIC_LEAVES.map((leaf) => leaf.path)).size, PUBLIC_LEAVES.length);
  assert.deepEqual(PUBLIC_LEAVES.map((leaf) => leaf.id).sort(), Object.keys(CLI_LEAVES).sort());
  assert.equal(PUBLIC_LEAVES.every((leaf) => leaf.exposure === "public"), true);
  assert.equal(HOME_LEAF.exposure, "hidden");
  assert.equal(PUBLIC_LEAVES.some((leaf) => leaf.path === "home" || leaf.path === "update"), false);
  assert.strictEqual(CLI_LEAVES.query.canonical, CLI_LEAVES.list);
  assert.strictEqual(CLI_LEAVES.query.arity, CLI_LEAVES.list.arity);
});

test("reference, known names, exact handlers, and runtime registration are graph projections", () => {
  const projectedPaths = CLI_COMMAND_GROUPS.flatMap((group) => group.commands.flatMap((row) => row.leaves.map((leaf) => leaf.path)));
  const referencePaths = COMMAND_GROUPS.flatMap((group) => group.commands.flatMap((row) => row.paths));
  assert.deepEqual(referencePaths, projectedPaths);
  assert.strictEqual(KNOWN_COMMANDS, PUBLIC_COMMAND_NAMES);
  assert.deepEqual(Object.keys(PUBLIC_HANDLERS), PUBLIC_COMMAND_NAMES);
  assert.deepEqual(Object.keys(RUNTIME_COMMANDS), [...PUBLIC_COMMAND_NAMES, "home", "update"]);
});

test("public command order preserves the user-facing unknown-command diagnostic", () => {
  assert.deepEqual(PUBLIC_COMMAND_NAMES, [
    "init", "bundle", "catalog", "index", "doc", "promote", "pull", "blobs", "delete",
    "link", "list", "query", "new", "artifact", "kinds", "kind", "recipes", "recipe",
    "status", "ui", "sync", "hook", "skill", "session-start", "version", "view", "setup",
    "login", "whoami", "logout", "checkout", "turn-end", "export", "publish", "op", "access", "deps", "notify", "inbox", "search", "source", "workload",
  ]);
});

test("pure projection seam gives a one-row change budget for one synthetic addition", () => {
  const before = projectCommandSpec(CLI_COMMAND_GROUPS);
  const synthetic = {
    group: "Synthetic",
    commands: [{
      id: "probe",
      usage: "probe",
      summary: "Synthetic projection probe",
      leaves: [{ id: "probe", path: "probe", arity: { count: 0 } } as never],
    }],
  } as const satisfies CommandSpecGroup;
  const after = projectCommandSpec([...CLI_COMMAND_GROUPS, synthetic]);
  assert.deepEqual(after.paths.slice(0, -1), before.paths);
  assert.equal(after.paths.at(-1), "probe");
  assert.equal(after.rows.length, before.rows.length + 1);
  assert.equal(after.commandNames.filter((name) => name === "probe").length, 1);
});

test("nested-leaf and exact-count changes project from one graph value", () => {
  const before = projectCommandSpec(CLI_COMMAND_GROUPS);
  const targetRowId = "bundleLocate";
  const targetLeafId = "bundleLocate";
  const nestedGroups = CLI_COMMAND_GROUPS.map((group) => ({
    ...group,
    commands: group.commands.map((row) => row.id === targetRowId
      ? { ...row, leaves: [...row.leaves, { id: "bundleInspect", path: "bundle inspect", arity: { count: 0 } } as never] }
      : row),
  })) as readonly CommandSpecGroup[];
  const nested = projectCommandSpec(nestedGroups);
  assert.equal(nested.rows.length, before.rows.length);
  assert.equal(nested.paths.length, before.paths.length + 1);
  assert.equal(nested.commandNames.length, before.commandNames.length);
  assert.equal(nested.rows.find((row) => row.id === targetRowId)?.paths.at(-1), "bundle inspect");
  assert.equal(nested.leaves.find((leaf) => leaf.id === "bundleInspect")?.path, "bundle inspect");

  const countGroups = CLI_COMMAND_GROUPS.map((group) => ({
    ...group,
    commands: group.commands.map((row) => row.id === targetRowId
      ? {
          ...row,
          leaves: row.leaves.map((leaf) => leaf.id === targetLeafId
            ? { ...leaf, arity: { kind: "exact" as const, count: leaf.arity.count + 1 } }
            : leaf),
        }
      : row),
  })) as readonly CommandSpecGroup[];
  const changed = projectCommandSpec(countGroups);
  const beforeCounts = new Map(before.leaves.map((leaf) => [leaf.id, leaf.count]));
  assert.deepEqual(
    changed.leaves.filter((leaf) => leaf.count !== beforeCounts.get(leaf.id)),
    [{ id: targetLeafId, path: CLI_LEAVES.bundleLocate.path, count: CLI_LEAVES.bundleLocate.arity.count + 1 }],
  );
});

test("command-spec stays at the dependency bottom", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/command-spec.ts"), "utf8");
  assert.doesNotMatch(source, /^\s*import\s/m);
});

test("command-spec writes edition names out, and they are Core's list", () => {
  // It imports nothing, so the editions a summary names are written by hand; this ties them to Core.
  const verify = CLI_COMMAND_GROUPS.flatMap((group) => group.commands).find((row) => row.id === "docVerify");
  assert.ok(verify!.summary.startsWith(`Append one OKF ${supportedEditionsText("verification", "or", "v")} verification event`), verify!.summary);
});

test("sync catalog summary distinguishes repository creation, establishment, and joining", () => {
  const sync = CLI_COMMAND_GROUPS.flatMap((group) => group.commands).find((row) => row.id === "sync");
  assert.ok(sync);
  assert.match(sync.summary, /remote repository must already exist/i);
  assert.match(sync.summary, /does not create/i);
  assert.match(sync.summary, /--establish.*board branch/is);
  assert.match(sync.summary, /plain `sync`.*join/is);
  assert.match(sync.summary, /repository-specific.*branch-create policy/i);
});


test("hosted ordinary-file help distinguishes frozen delivery from document recovery and Artifact publication", () => {
  assert.match(HOSTED_SYNC_USAGE, /Edited documents are sent whole/);
  assert.match(HOSTED_SYNC_USAGE, /opaque bytes with exact version and MIME pins, up to 16 MiB/);
  assert.match(HOSTED_SYNC_USAGE, /new local files require explicit promote/);
  assert.match(HOSTED_SYNC_USAGE, /Conflict inspection and resolution/);
  assert.match(HOSTED_SYNC_USAGE, /tracked ordinary file in a version conflict/);
  assert.match(HOSTED_SYNC_USAGE, /deleted document files back/);
  assert.match(HOSTED_SYNC_USAGE, /Absence alone does not\s+authorize resubmission/);
  assert.match(HOSTED_SYNC_USAGE, /two token families are not interchangeable/);
  assert.match(HOSTED_SYNC_USAGE, /targeted delivery does not run unrelated sync work/);
  assert.match(HOSTED_SYNC_USAGE, /Exact-request promote\/delete.*without a pull/s);
  assert.match(PROMOTE_USAGE, /canonical target pathname/);
  assert.match(PROMOTE_USAGE, /durable before authentication; an unchanged\s+retry resumes exactly/);
  assert.match(PROMOTE_USAGE, /replacement without --content-type preserves its observed hosted MIME/);
  assert.match(PROMOTE_USAGE, /Historical hosted\s+MIME is never inferred/);
  assert.match(DELETE_USAGE, /requires preserved version and MIME pins and a\s+clean target/);
  assert.match(DELETE_USAGE, /delivery\s+may remain incomplete/);
  assert.match(DELETE_USAGE, /Recreated, dirty or unknown targets are held/);
  assert.match(DELETE_USAGE, /not an unconditional\s+or absent-key success path/);
  for (const usage of [HOSTED_SYNC_USAGE, PROMOTE_USAGE, DELETE_USAGE]) assert.match(usage, /Artifact create acknowledges bytes before queuing its record; normal sync confirms that record/);
  const artifact = HOSTED_CHECKOUT_REFUSALS.find(row => row.words.join(" ") === "artifact *");
  assert.equal(artifact?.reason, "not_syncable");
  assert.equal(artifact!.when!(["create"]), false);
  assert.equal(artifact!.when!(["unknown"]), true);
  assert.doesNotMatch(artifact!.why, /blobs.*do not sync/);
});


test("local output export is projected as egress with independent result semantics",()=>{
  const op=CLI_COMMAND_GROUPS.flatMap(group=>group.commands).find(row=>row.id==='op');assert.ok(op);
  assert.match(op.usage,/--export-output <json-role>=<path>/);assert.match(op.summary,/uniquely declared application\/json/);assert.match(op.summary,/partial failure/);
  assert.equal(CLI_LEAVES.opRun.pathFlags.find(flag=>flag.flag==='export-output')?.role,'egress');
});

test("snapshot leaves own the closed ingress surface and input-only preview language",()=>{
 assert.deepEqual(CLI_LEAVES.sourceSnapshotRun.pathFlags,[{flag:"dir",role:"bundle-root"},{flag:"snapshot",role:"ingress"}]);
 assert.deepEqual(CLI_LEAVES.sourceSnapshotCheck.pathFlags,[{flag:"inputs-file",role:"ingress"},{flag:"settings-file",role:"ingress"}]);
 assert.deepEqual(CLI_LEAVES.sourceSnapshotCheck.pathPositionals,[{index:0,role:"ingress"}]);
 const rows=CLI_COMMAND_GROUPS.flatMap(group=>group.commands);assert.match(rows.find(row=>row.id==="sourceSnapshotRun")!.summary,/Preview exact input and policy/);
 assert.match(rows.find(row=>row.id==="sourceSnapshotCheck")!.usage,/--inputs-file.*--settings-file/);
});
