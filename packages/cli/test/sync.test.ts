// Tests for `sync` (U3a core flow + U3b conflict strings, plans/sync-verb-implementation
// §U3a/§U3b) — entry self-heal, provision, commit, pull, push, envelope, the CONVERGING conflict
// mechanic's pinned strings/composite framing, and the awareness cache/cursor write U4 consumes.
// The U3b-specific scenarios (binding convergence chain, multi-commit loop, reserved-file
// conflict, --show-incoming) live in `sync-conflict.test.ts`.
//
// Two layers, mirroring the codebase's own convention (status.ts/home.ts export pure helpers for
// direct unit testing; git-backed behavior is exercised over the U0 harness):
//
//   1. Pure-function unit tests (no git, no filesystem) for the message-pack string builders and
//      the swallow/classification mappers — fast, and pin the exact strings directly.
//   2. Integration tests over `git-harness.ts`'s real scratch topologies, driving `sync()` itself.
//      Cursor/cache/marker state lives under Superbee's private `~/.superbee-state/sync/` (U2), keyed PER CLONE (remote
//      URL + checkout root — PR#13 review item 4), so two clones under ONE home keep separate
//      state files (the dedicated cross-clone isolation tests below drive exactly that, the
//      agent-worktree same-machine shape). Scenarios simulating two DIFFERENT founders on two
//      machines still scope EACH clone's HOME separately (mirrors `auth-cli.test.ts`'s
//      `withHome`) — per-machine credential/state separation is a real thing to model even
//      though the keying alone would now keep the files apart.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, rename, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUILT_COMMAND, commandEnv } from "./support/command-batch.js";
import { withIsolatedUserEnv } from "./support/user-env.js";
import { initBundle } from "@superbee/core";

import {
  buildConvergeMessage,
  cap,
  convergeDocLine,
  convergeHelp,
  entryLabel,
  ffSwallowToError,
  pickHelp,
  pushFailureMessage,
  PUSH_FAIL_ACCESS_MESSAGE,
  buildPushFailurePartial,
  buildSyncReceipt,
  sync,
  toIncomingRows,
  PUSH_FAIL_SAFETY_MESSAGE,
  PUSH_FAIL_NETWORK_MESSAGE,
  SYNC_LOCAL_ONLY_MESSAGE,
  SYNC_REMOTE_STATE_UNKNOWN_MESSAGE,
  syncLocalOnlyNote,
  syncRemoteStateUnknownNote,
} from "../src/commands/sync.js";
import {
  originDocsBetween,
  provisionAnnouncement,
  singleActor,
  toDeltaRows,
  type DocChange,
} from "@superbee/board-git";
import { cliInvocation } from "../src/invocation.js";
import { doc } from "../src/commands/doc.js";
import { CliError } from "../src/errors.js";
import { render } from "../src/output.js";
import { REANCHOR_NOTE, readSyncState, bundleKey, syncExportsDir, syncStateDir, writeCursor } from "../src/cursor.js";
import {
  BOARD_BRANCH,
  BUNDLE_DIR,
  boardHead,
  commitBoard,
  danglingCursorSha,
  divergeSameDoc,
  gitTry,
  holdIndexLock,
  isMidRebase,
  makeTwoCloneTopology,
  modifyBoardDoc,
  originBoardHead,
  publishNamedBoard,
  pushBoard,
  readBoardFile,
  wedgeMidRebase,
  markSyncStartedRebase,
  writeBoardDoc,
  git,
  type BoardRepo,
} from "../../board-git/test/git-harness.js";
import { testInvocation } from "./support/command-prefix.js";
import { rendered } from "./support/rendered-command.js";
import { runCli } from "./support/private-state-fixtures.js";

/** The one sync envelope (S4) as TOON appends it to a receipt that moved nothing. */
const envelopeToon = (home: "local" | "git") => `schema_version: 2\nhome: ${home}\nsent: 0\nreceived: 0\nconflicts: 0\nheld: 0\nnext: []\n`;

// ── test scaffolding ───────────────────────────────────────────────────────────

async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  return withIsolatedUserEnv(home, run);
}

async function inDir<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const original = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(original);
  }
}

/** Capture everything `sync()` writes to its injected stdout, joined as one string. */
function captureStdout(): { stdout: (s: string) => void; text: () => string } {
  const chunks: string[] = [];
  return { stdout: (s: string) => chunks.push(s), text: () => chunks.join("") };
}

/**
 * Run `sync(argv)` under an isolated per-call HOME (a distinct "machine"). Returns captured stdout.
 * `hookInstalled` is pinned true so the one-time onboarding hint (its OWN suite: autopull.test.ts)
 * never perturbs this file's exact-receipt assertions — a temp HOME has no hook by construction.
 */
async function runSync(home: string, argv: string[]): Promise<{ out: string; err?: CliError }> {
  const cap = captureStdout();
  try {
    await withHome(home, () => sync(argv, { stdout: cap.stdout, hookInstalled: () => true }));
    return { out: cap.text() };
  } catch (err) {
    if (err instanceof CliError) return { out: cap.text(), err };
    throw err;
  }
}

async function tempHomes(n: number): Promise<{ homes: string[]; cleanup: () => Promise<void> }> {
  const homes = await Promise.all(
    Array.from({ length: n }, () => mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-home-"))),
  );
  return { homes, cleanup: async () => Promise.all(homes.map((h) => rm(h, { recursive: true, force: true }))).then(() => undefined) };
}

function docChange(partial: Partial<DocChange> & Pick<DocChange, "docId" | "verb">): DocChange {
  return { kind: "Note", title: partial.docId, actor: "unknown", ...partial };
}

/**
 * Author a board doc through the REAL CLI write path (`doc write … --actor <name> --dir <board>`)
 * — NOT the harness's `writeBoardDoc` engine hand-seeding. This is what pins actor attribution
 * end-to-end: the CLI itself must persist the edition-appropriate advisory attribution into
 * frontmatter, because portable document bytes are the per-doc source sync enriches.
 */
async function cliDocWrite(boardDir: string, id: string, args: string[]): Promise<void> {
  await doc(["write", id, ...args, "--dir", boardDir, "--json"], {
    stdout: () => {},
    readStdin: async () => undefined,
  });
}

test("bare binding-selected sync commits only the proven private board owner", async () => {
  const topology = await makeTwoCloneTopology();
  const homes = await tempHomes(1);
  try {
    await writeFile(
      path.join(topology.a.root, ".superbee.json"),
      JSON.stringify({ bundle: topology.b.board }),
    );
    await writeBoardDoc(topology.b, "tasks/bound-owner", {
      frontmatter: { type: "Task", title: "Bound owner", actor: "private-owner" },
      body: "# Bound owner\n",
    });
    const publicHead = boardHead(topology.a);

    const result = await inDir(topology.a.root, () => runSync(homes.homes[0]!, []));
    assert.equal(result.err, undefined, result.err?.message);
    assert.notEqual(boardHead(topology.b), publicHead, "the private board received the sync commit");
    assert.equal(boardHead(topology.a), publicHead, "the public checkout's stale board was never selected");
    assert.match(result.out, /committed: 1/);
  } finally {
    await topology.cleanup();
    await homes.cleanup();
  }
});

test("plain bare binding remains a selected local bundle and never probes either board", async () => {
  const topology = await makeTwoCloneTopology();
  const homes = await tempHomes(1);
  try {
    const invalid = path.join(topology.b.root, "not-a-board");
    await mkdir(invalid);
    await writeFile(path.join(invalid, "index.md"), "---\nokf_version: 0.2\n---\n");
    await writeFile(path.join(topology.a.root, ".superbee.json"), JSON.stringify({ bundle: invalid }));
    const publicHead = boardHead(topology.a);

    const result = await inDir(topology.a.root, () => runSync(homes.homes[0]!, []));
    assert.equal(result.err, undefined, result.err?.message);
    assert.match(result.out, /nothing to sync/);
    assert.equal(boardHead(topology.a), publicHead, "plain binding never falls back to public sync");
  } finally {
    await topology.cleanup();
    await homes.cleanup();
  }
});

test("bare binding-selected show-incoming reads the private board ref", async () => {
  const topology = await makeTwoCloneTopology();
  const homes = await tempHomes(1);
  try {
    await writeFile(path.join(topology.a.root, ".superbee.json"), JSON.stringify({ bundle: topology.b.board }));
    await writeBoardDoc(topology.b, "tasks/private-incoming", {
      frontmatter: { type: "Task", title: "Private incoming", actor: "private-owner" },
      body: "# Private incoming\n",
    });
    commitBoard(topology.b, "board: private incoming");
    pushBoard(topology.b);
    git(topology.b.board, ["fetch", "origin"]);
    const publicHead = boardHead(topology.a);

    const result = await inDir(topology.a.root, () => runSync(homes.homes[0]!, ["--show-incoming", "tasks/private-incoming"]));
    assert.equal(result.err, undefined, result.err?.message);
    assert.match(result.out, /id: tasks\/private-incoming/);
    assert.equal(boardHead(topology.a), publicHead, "show-incoming never retargeted to the public board");
  } finally {
    await topology.cleanup();
    await homes.cleanup();
  }
});

// ── pure-function unit tests ───────────────────────────────────────────────────

test("cap: shows all rows under the limit; caps + reports total over it; 0 means unlimited", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(cap(rows, 20), { shown: 3, total: 3, rows });
  assert.deepEqual(cap(rows, 2), { shown: 2, total: 3, rows: rows.slice(0, 2) });
  assert.deepEqual(cap(rows, 0), { shown: 3, total: 3, rows });
  assert.deepEqual(cap([], 20), { shown: 0, total: 0, rows: [] });
});

test("convergeDocLine: concept doc, EXACT test-pinned per-doc string (adjudication D)", () => {
  assert.equal(
    convergeDocLine({ entry: "tasks/seed-one", isDoc: true, exportPath: "/x/tasks/seed-one.md", bodyExportPath: "/x/tasks/seed-one.body.md", landed: true }),
    "doc tasks/seed-one — teammate's version kept; yours saved at /x/tasks/seed-one.md — reconcile with doc update",
  );
});

test("entryLabel: driven by the EXPLICIT isDoc discriminator — a dotted doc id labels as a doc (round-2 REQUIRED 2)", () => {
  assert.equal(entryLabel({ entry: "log.md", isDoc: false }), "log.md");
  assert.equal(entryLabel({ entry: "tasks/seed-one", isDoc: true }), "doc tasks/seed-one");
  // The retired string-shape heuristic misread this as a raw path; the discriminator cannot.
  assert.equal(entryLabel({ entry: "notes/v1.2", isDoc: true }), "doc notes/v1.2");
});

test("convergeDocLine: a reserved-file entry (log.md) renders VERBATIM — never 'doc log.md' — and drops the reconcile suffix", () => {
  const line = convergeDocLine({ entry: "log.md", isDoc: false, exportPath: "/x/log.md", bodyExportPath: null, landed: true });
  assert.equal(line, "log.md — teammate's version kept; yours saved at /x/log.md");
  assert.ok(!line.includes("doc log.md"), `expected no "doc log.md" in: ${line}`);
  assert.ok(!line.includes("reconcile with doc update"), "no doc-update reconcile hint for a reserved file");
});

test("convergeDocLine: a local-side deletion (no export) says so honestly instead of naming a missing file", () => {
  assert.equal(
    convergeDocLine({ entry: "tasks/seed-one", isDoc: true, exportPath: null, bodyExportPath: null, landed: true }),
    "doc tasks/seed-one — teammate's version kept (your side deleted it; nothing to save); the document is back with their change, so carry it over if you moved it, then delete it again",
  );
});

test("convergeDocLine: a doc DELETED UPSTREAM says 'deletion kept' and points at --resolve keep, never doc update (review fix 2)", () => {
  const line = convergeDocLine({ entry: "tasks/seed-one", isDoc: true, exportPath: "/x/tasks/seed-one.md", bodyExportPath: "/x/tasks/seed-one.body.md", landed: false });
  assert.equal(
    line,
    "doc tasks/seed-one — teammate's deletion kept; yours saved at /x/tasks/seed-one.md — re-create with sync --resolve keep",
  );
  assert.ok(!line.includes("doc update"), "doc update on a deleted doc fails NOT_FOUND — never suggested here");
});

test("convergeDocLine: NO body export (unparseable/non-roundtrippable local blob) — the fixing-verb suffix is DROPPED (round-3 LOW 1)", () => {
  // Only the FULL export exists; telling the user to `doc update --body-file` with it would nest
  // YAML frontmatter into the body — so no verb is suggested at all (mirrors the deletion case).
  const landedLine = convergeDocLine({ entry: "tasks/weird", isDoc: true, exportPath: "/x/tasks/weird.md", bodyExportPath: null, landed: true });
  assert.equal(landedLine, "doc tasks/weird — teammate's version kept; yours saved at /x/tasks/weird.md");
  assert.ok(!landedLine.includes("doc update"), "no doc-update suffix without a body export");
  const deletedLine = convergeDocLine({ entry: "tasks/weird", isDoc: true, exportPath: "/x/tasks/weird.md", bodyExportPath: null, landed: false });
  assert.equal(deletedLine, "doc tasks/weird — teammate's deletion kept; yours saved at /x/tasks/weird.md");
  assert.ok(!deletedLine.includes("doc write"), "no doc-write suffix without a body export");
});

test("buildConvergeMessage: multiple entries join with '; ', and the DROPPED phrase stays dropped (amended pack c)", () => {
  const msg = buildConvergeMessage(
    [
      { entry: "tasks/seed-one", isDoc: true, exportPath: "/x/tasks/seed-one.md", bodyExportPath: "/x/tasks/seed-one.body.md", landed: true },
      { entry: "log.md", isDoc: false, exportPath: "/x/log.md", bodyExportPath: null, landed: true },
    ],
    [],
  );
  assert.equal(
    msg,
    "doc tasks/seed-one — teammate's version kept; yours saved at /x/tasks/seed-one.md — reconcile with doc update; " +
      "log.md — teammate's version kept; yours saved at /x/log.md",
  );
  assert.ok(!msg.includes("nothing was overwritten"), "the amended pack DROPS this phrase");
});

test("convergeHelp: the documented reconcile chain — show-incoming → doc update --body-file → sync", () => {
  assert.equal(
    convergeHelp(testInvocation("aslite"), "tasks/seed-one", "/x/tasks/seed-one.md"),
    "aslite sync --show-incoming tasks/seed-one → aslite doc update tasks/seed-one --body-file /x/tasks/seed-one.md → aslite sync",
  );
});

test("pickHelp: prefers a LANDED doc; falls back to the doc-write re-create chain; none usable → no help (review fix 2 + round-2 REQUIRED 3)", () => {
  const landed = {
    relPath: "tasks/a.md", entry: "tasks/a", isDoc: true,
    exportPath: "/x/tasks/a.md", bodyExportPath: "/x/tasks/a.body.md", landed: true,
  };
  const deletedUpstream = {
    relPath: "tasks/b.md", entry: "tasks/b", isDoc: true,
    exportPath: "/x/tasks/b.md", bodyExportPath: "/x/tasks/b.body.md", landed: false,
  };
  const localDeletion = {
    relPath: "tasks/c.md", entry: "tasks/c", isDoc: true,
    exportPath: null, bodyExportPath: null, landed: true,
  };
  const unparseable = {
    relPath: "tasks/d.md", entry: "tasks/d", isDoc: true,
    exportPath: "/x/tasks/d.md", bodyExportPath: null, landed: true,
  };

  // A deleted-upstream doc listed FIRST must not win over a landed one — and the chain names the
  // BODY-ONLY export (round-2 REQUIRED 3: `--body-file` input, literally executable).
  assert.equal(
    pickHelp(testInvocation("aslite"), [deletedUpstream, landed], []),
    "aslite sync --show-incoming tasks/a → aslite doc update tasks/a --body-file /x/tasks/a.body.md → aslite sync",
  );
  // Every conflicted doc deleted upstream → the doc-write re-create chain (body export again).
  assert.equal(
    pickHelp(testInvocation("aslite"), [deletedUpstream], []),
    "aslite sync --resolve keep --doc tasks/b → aslite sync",
  );
  // Nothing usable at all (no export, or no BODY export to feed --body-file) → no help.
  assert.equal(pickHelp(testInvocation("aslite"), [localDeletion], []), undefined);
  assert.equal(pickHelp(testInvocation("aslite"), [unparseable], []), undefined);
});

test("pickHelp: a claim-only conflict is never the chain's subject — the loser is not routed into publishing over the winner", () => {
  const claimOnly = {
    relPath: "tasks/a.md", entry: "tasks/a", isDoc: true,
    exportPath: "/x/tasks/a.md", bodyExportPath: "/x/tasks/a.body.md", landed: true,
  };
  const bodyDiverged = {
    relPath: "tasks/b.md", entry: "tasks/b", isDoc: true,
    exportPath: "/x/tasks/b.md", bodyExportPath: "/x/tasks/b.body.md", landed: true,
  };
  const claimAnalysis = { meta: {}, frontmatterDiffers: [], claim: { statement: "owner is a", only: true } };
  const plainAnalysis = { meta: {}, frontmatterDiffers: ["title"] };

  assert.equal(pickHelp(testInvocation("aslite"), [claimOnly], [claimAnalysis]), undefined, "no chain at all for a claim-only run");
  // A claim-only doc listed FIRST must not win the pick over a doc that really needs merging.
  assert.equal(
    pickHelp(testInvocation("aslite"), [claimOnly, bodyDiverged], [claimAnalysis, plainAnalysis]),
    "aslite sync --show-incoming tasks/b → aslite doc update tasks/b --body-file /x/tasks/b.body.md → aslite sync",
  );
});

test("ffSwallowToError: git-missing / no-upstream reuse the EXACT test-pinned wording (message pack f)", () => {
  const missing = ffSwallowToError("git-missing", testInvocation("agentstate-lite"));
  assert.equal(missing.code, "GIT_MISSING");
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.message, "sync needs git, which isn't installed on this machine");

  // Pull-only reports the missing pull source without implying that local-only use is invalid.
  const noUpstream = ffSwallowToError("no-upstream", testInvocation("agentstate-lite"));
  assert.equal(noUpstream.code, "NO_UPSTREAM");
  assert.equal(noUpstream.exitCode, 1);
  assert.equal(
    noUpstream.message,
    "the board branch isn't linked to a remote — there is nothing to pull from or push to " +
      "(a local-only board is a supported mode; sharing needs a remote 'board' branch)",
  );
  assert.ok(noUpstream.help && noUpstream.help.length > 0, "no-upstream carries a fixing hint");
  assert.match(noUpstream.help!, /local-only/, "the fixing hint names local-only as supported");
});

test("ffSwallowToError: auth is exit 4, network/busy/dirty/diverged classify sensibly", () => {
  assert.equal(ffSwallowToError("auth", testInvocation("aslite")).exitCode, 4);
  assert.equal(ffSwallowToError("auth", testInvocation("aslite")).code, "AUTH_REQUIRED");
  assert.equal(ffSwallowToError("network", testInvocation("aslite")).exitCode, 1);
  assert.equal(ffSwallowToError("network", testInvocation("aslite")).code, "TRANSIENT");
  assert.equal(ffSwallowToError("busy", testInvocation("aslite")).code, "GIT_BUSY");
  assert.equal(ffSwallowToError("diverged", testInvocation("aslite")).code, "CONFLICT");
  assert.equal(ffSwallowToError("diverged", testInvocation("aslite")).exitCode, 5);
  assert.equal(ffSwallowToError("dirty", testInvocation("aslite")).code, "RUNTIME");
  assert.equal(ffSwallowToError("totally-unknown-reason", testInvocation("aslite")).code, "RUNTIME");
});

test("pushFailureMessage: only contextualized update pushes get permission-aware exact guidance", () => {
  const auth = new CliError("AUTH_REQUIRED", "git push was denied access to the remote");
  const network = new CliError("TRANSIENT", "git push could not reach the remote — offline; retry");
  const sharing = {
    operation: "update-board",
    remote_repository: "exists-confirmed",
    remote_board: "exists-confirmed",
    repository_creation: "irrelevant",
    required_authority: "repository-write-and-board-update-policy",
    local_work: "committed",
    cause_certainty: "best-effort",
    possible_causes: ["authentication", "repository-write", "branch-policy"],
  };
  const contextualAuth = new CliError("AUTH_REQUIRED", auth.message, { details: { sharing } });
  const contextualNetwork = new CliError("TRANSIENT", network.message, {
    details: { sharing: { ...sharing, possible_causes: ["network"] } },
  });
  assert.equal(pushFailureMessage(contextualAuth), PUSH_FAIL_ACCESS_MESSAGE);
  assert.equal(pushFailureMessage(contextualNetwork), PUSH_FAIL_NETWORK_MESSAGE);
  assert.equal(pushFailureMessage(auth), PUSH_FAIL_SAFETY_MESSAGE, "pre-push fetch failures retain established copy");
  assert.equal(pushFailureMessage(network), PUSH_FAIL_SAFETY_MESSAGE, "pre-push fetch failures retain established copy");
  assert.equal(
    PUSH_FAIL_ACCESS_MESSAGE,
    "Committed to the board locally. Your work is saved. The remote did not accept the update " +
      "to origin/board. Verify the active HTTPS/SSH identity, repository-specific Write access, and " +
      "board-update policy; re-run sync only after one of those conditions changes.",
  );
  assert.doesNotMatch(PUSH_FAIL_ACCESS_MESSAGE, /repository creat/i);
  assert.doesNotMatch(PUSH_FAIL_NETWORK_MESSAGE, /Write access|repository creat/i);
});

test("pushFailureMessage: provider-neutral remote rejection names policy/rule/hook without GitHub certainty", () => {
  const rejected = new CliError("RUNTIME", "rejected", {
    details: {
      op: "push",
      reason: "remote-rejected",
      best_effort: true,
      sharing: { operation: "update-board" },
    },
  });
  const message = pushFailureMessage(rejected);
  assert.match(message, /remote policy, branch rule, or server-side hook may be responsible/);
  assert.doesNotMatch(message, /GitHub ruleset/i);
  assert.doesNotMatch(message, /repository creat/i);
});

test("push-failure partial carries the same sharing projection in its top-level details carrier", () => {
  const details = {
    op: "push",
    best_effort: true,
    sharing: {
      operation: "update-board",
      remote_repository: "exists-confirmed",
      remote_board: "exists-confirmed",
      repository_creation: "irrelevant",
      required_authority: "repository-write-and-board-update-policy",
      local_work: "committed",
      cause_certainty: "best-effort",
      possible_causes: ["authentication", "repository-write", "branch-policy"],
    },
  };
  const partial = buildPushFailurePartial(
    { kind: "already", boardPath: "/repo/.superbee" },
    PUSH_FAIL_ACCESS_MESSAGE,
    [],
    [],
    20,
    undefined,
    details,
  );
  assert.strictEqual(partial.details, details);
  assert.equal((partial.details as typeof details).sharing.operation, "update-board");
  assert.equal(partial.pushed, 0);
  const json = JSON.parse(render(partial, "json")) as typeof partial;
  assert.deepEqual(json.details, details);
  const toon = render(partial, "default");
  assert.match(toon, /operation: update-board/);
  assert.match(toon, /remote_repository: exists-confirmed/);
  assert.match(toon, /repository_creation: irrelevant/);
  assert.match(toon, /local_work: committed/);
});

test("pushFailureMessage: a non-fast-forward TRANSIENT keeps its actionable retry guidance", () => {
  const race = new CliError(
    "TRANSIENT",
    "a teammate pushed to the board at the same time — re-run sync to incorporate their changes and retry",
    { details: { op: "push", retryable: true, reason: "non-fast-forward" } },
  );
  assert.equal(
    pushFailureMessage(race),
    "Committed to the board locally. Your work is saved. " +
      "a teammate pushed to the board at the same time — re-run sync to incorporate their changes and retry",
  );
});

test("pushFailureMessage: any OTHER push-failure code still reassures, with its own classified message", () => {
  const busy = new CliError("GIT_BUSY", "another git process is using this repository — retry once it finishes");
  const msg = pushFailureMessage(busy);
  assert.notEqual(msg, PUSH_FAIL_SAFETY_MESSAGE, "not the auth/network-specific exact string");
  assert.ok(msg.startsWith("Committed to the board locally. Your work is saved."));
  assert.ok(msg.includes(busy.message));
});

test("singleActor: one actor across all committed docs, none when multiple (or zero) docs", () => {
  const one = [docChange({ docId: "a", verb: "added", actor: "mike" }), docChange({ docId: "b", verb: "updated", actor: "mike" })];
  const two = [docChange({ docId: "a", verb: "added", actor: "mike" }), docChange({ docId: "b", verb: "updated", actor: "brian" })];
  assert.equal(singleActor(one), "mike");
  assert.equal(singleActor(two), undefined);
  assert.equal(singleActor([]), undefined);
});

test("toIncomingRows / toDeltaRows: project DocChange into each consumer's own row shape", () => {
  const changes = [docChange({ docId: "tasks/x", verb: "added", kind: "Task", title: "X", actor: "mike" })];
  assert.deepEqual(toIncomingRows(changes), [{ verb: "added", kind: "Task", id: "tasks/x", title: "X", actor: "mike" }]);
  assert.deepEqual(toDeltaRows(changes), [{ docId: "tasks/x", verb: "added", kind: "Task", title: "X", actor: "mike" }]);
});

test("provisionAnnouncement: decisions/board-branch-sync rider 2 — a mutation is ALWAYS announceable, a no-op never is", () => {
  assert.deepEqual(
    provisionAnnouncement({ kind: "provisioned", boardPath: "/x/.agentstate-lite", source: "remote" }),
    { provisioned: "/x/.agentstate-lite — materialized from origin/board" },
  );
  // review SHOULD-FIX: a board materialized from an ALREADY-EXISTING local branch (greenfield
  // combo 2 / establish's own empty-root branch) never claims a remote origin it never touched.
  assert.deepEqual(
    provisionAnnouncement({ kind: "provisioned", boardPath: "/x/.agentstate-lite", source: "local" }),
    { provisioned: "/x/.agentstate-lite — materialized from the local board branch" },
  );
  assert.deepEqual(provisionAnnouncement({ kind: "repaired", boardPath: "/x/.agentstate-lite" }), {
    repaired: "/x/.agentstate-lite — worktree pointers repaired",
  });
  assert.equal(provisionAnnouncement({ kind: "already", boardPath: "/x/.agentstate-lite" }), undefined);
  assert.equal(provisionAnnouncement({ kind: "no_repo" }), undefined);
  assert.equal(provisionAnnouncement({ kind: "no_board", remoteState: "absent" }), undefined);
});

// ── integration tests over the U0 git harness ──────────────────────────────────

test("sync: no git repo at all -> the definitive 'nothing to sync' empty state, exit 0", async () => {
  const { homes, cleanup } = await tempHomes(1);
  const plainDir = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-plain-"));
  try {
    const { out, err } = await runSync(homes[0]!, ["--dir", plainDir]);
    assert.equal(err, undefined);
    assert.equal(out, `sync: nothing to sync\n${envelopeToon("local")}`);
  } finally {
    await cleanup();
    await rm(plainDir, { recursive: true, force: true });
  }
});

test("sync: a git repo with no board branch anywhere AND no bundle is ALSO 'nothing to sync'", async () => {
  const { homes, cleanup } = await tempHomes(1);
  const lone = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-lone-"));
  try {
    git(lone, ["init", "-b", "main"]);
    const { out, err } = await runSync(homes[0]!, ["--dir", lone]);
    assert.equal(err, undefined);
    assert.equal(out, `sync: nothing to sync\n${envelopeToon("local")}`);
  } finally {
    await cleanup();
    await rm(lone, { recursive: true, force: true });
  }
});

/** A git repo carrying a conventional bundle folder (index.md signature) but NO board branch anywhere. */
async function makeLocalOnlyRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-localonly-"));
  git(repo, ["init", "-b", "main"]);
  await mkdir(path.join(repo, BUNDLE_DIR), { recursive: true });
  await writeFile(path.join(repo, BUNDLE_DIR, "index.md"), '---\nokf_version: "0.1"\n---\n');
  return repo;
}

test("sync: a repo with no origin whose bundle exists gets the local-only state, and never claims a remote", async () => {
  const { homes, cleanup } = await tempHomes(1);
  const repo = await makeLocalOnlyRepo();
  try {
    const { out, err } = await runSync(homes[0]!, ["--dir", repo]);
    assert.equal(err, undefined, err?.message);
    assert.ok(out.includes(SYNC_LOCAL_ONLY_MESSAGE), `pinned local-only line missing from: ${out}`);
    assert.ok(out.includes(syncLocalOnlyNote(cliInvocation(), "no_origin")), `pinned no-origin note missing from: ${out}`);
    assert.ok(!/remote repository is visible/.test(out), "a repo with no origin has no remote repository to report");
    assert.ok(out.includes("git remote add origin"), "the note says how to add the remote sharing needs");
    assert.ok(out.includes("sync --establish"), "the note routes sharing to the REAL verb");
    assert.ok(!out.includes("nothing to sync"), "must not reuse the no-repo/no-bundle empty state");
    assert.ok(!out.includes("already up to date"), "must not reuse the clean shared-board empty state");
  } finally {
    await cleanup();
    await rm(repo, { recursive: true, force: true });
  }
});

test("sync: LOCAL board changes present → the local-only state still appears, sync mutates nothing and never claims a commit", async () => {
  const { homes, cleanup } = await tempHomes(1);
  const repo = await makeLocalOnlyRepo();
  try {
    // Real local work must not be answered with a bare "nothing to sync".
    await cliDocWrite(path.join(repo, BUNDLE_DIR), "notes/local-work", [
      "--type", "Note", "--title", "Local work", "--body", "# local\n", "--actor", "human:mike",
    ]);
    const before = git(repo, ["status", "--porcelain"]);

    const { out, err } = await runSync(homes[0]!, ["--dir", repo]);
    assert.equal(err, undefined, err?.message);
    assert.ok(out.includes(SYNC_LOCAL_ONLY_MESSAGE), `pinned local-only line missing from: ${out}`);
    assert.ok(!/committed/.test(out.replace("sync committed nothing", "")), "never claims a commit happened");
    assert.ok(out.includes("sync committed nothing"), "the note states the no-commit fact explicitly");
    // And it genuinely didn't: the repo's git state is byte-identical.
    assert.equal(git(repo, ["status", "--porcelain"]), before, "sync mutated no git state");
    assert.ok(existsSync(path.join(repo, BUNDLE_DIR, "notes", "local-work.md")), "the local doc is untouched");
  } finally {
    await cleanup();
    await rm(repo, { recursive: true, force: true });
  }
});

test("sync: a failed first fetch reports remote state as unknown and never recommends establishing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-unknown-"));
  const remote = path.join(root, "origin.git");
  const offlineRemote = path.join(root, "origin.offline.git");
  const seed = path.join(root, "seed");
  const repo = path.join(root, "repo");
  const { homes, cleanup } = await tempHomes(1);
  try {
    git(root, ["init", "--bare", remote]);
    git(root, ["init", "-b", "board", seed]);
    await writeFile(path.join(seed, "index.md"), '---\nokf_version: "0.1"\n---\n');
    git(seed, ["add", "index.md"]);
    git(seed, ["commit", "-m", "shared board"]);
    git(seed, ["remote", "add", "origin", remote]);
    git(seed, ["push", "-u", "origin", "board"]);

    git(root, ["init", "-b", "main", repo]);
    git(repo, ["remote", "add", "origin", remote]);
    await mkdir(path.join(repo, BUNDLE_DIR), { recursive: true });
    await writeFile(path.join(repo, BUNDLE_DIR, "index.md"), '---\nokf_version: "0.1"\n---\n');
    await rename(remote, offlineRemote);

    const before = git(repo, ["status", "--porcelain"]);
    const { out, err } = await runSync(homes[0]!, ["--dir", repo]);
    assert.equal(err, undefined, err?.message);
    assert.ok(out.includes(SYNC_REMOTE_STATE_UNKNOWN_MESSAGE));
    assert.ok(out.includes(syncRemoteStateUnknownNote(cliInvocation(), true)));
    assert.ok(!out.includes(SYNC_LOCAL_ONLY_MESSAGE));
    assert.ok(!out.includes("--establish"), "must not recommend publication while remote state is unknown");
    assert.notEqual(
      gitTry(repo, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/board"]).status,
      0,
      "the clone never fetched the remote board ref",
    );
    assert.equal(git(repo, ["status", "--porcelain"]), before);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("sync: a single-branch clone discovers a remote board despite its refspec and a stale board/* tracking ref", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-single-branch-"));
  const remote = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const repo = path.join(root, "repo");
  const { homes, cleanup } = await tempHomes(1);
  try {
    git(root, ["init", "--bare", remote]);
    git(root, ["init", "-b", "main", seed]);
    await writeFile(path.join(seed, "README.md"), "# project\n");
    git(seed, ["add", "README.md"]);
    git(seed, ["commit", "-m", "main"]);
    git(seed, ["checkout", "-b", "board"]);
    await writeFile(path.join(seed, "index.md"), '---\nokf_version: "0.1"\n---\n');
    git(seed, ["add", "index.md"]);
    git(seed, ["commit", "-m", "shared board"]);
    git(seed, ["remote", "add", "origin", remote]);
    git(seed, ["push", "origin", "main", "board"]);

    git(root, ["clone", "--single-branch", "--branch", "main", remote, repo]);
    assert.match(
      git(repo, ["config", "--get-all", "remote.origin.fetch"]),
      /refs\/heads\/main:refs\/remotes\/origin\/main/,
    );
    git(repo, ["update-ref", "refs/remotes/origin/board/old", "HEAD"]);
    await mkdir(path.join(repo, BUNDLE_DIR), { recursive: true });
    await writeFile(path.join(repo, BUNDLE_DIR, "index.md"), '---\nokf_version: "0.1"\n---\n');

    const { out, err } = await runSync(homes[0]!, ["--dir", repo]);
    assert.equal(err?.code, "RUNTIME", "the local bundle conflicts with the discovered shared board");
    assert.ok(!out.includes(SYNC_LOCAL_ONLY_MESSAGE));
    assert.ok(!`${out}\n${err?.message ?? ""}\n${err?.help ?? ""}`.includes("--establish"));
    assert.equal(
      gitTry(repo, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/board"]).status,
      0,
      "the explicit board fetch bypasses the main-only refspec",
    );
    assert.notEqual(
      gitTry(repo, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/board/old"]).status,
      0,
      "the impossible stale child namespace was removed before fetching exact board",
    );
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("sync: standalone board-branch root checkout commits, pushes, pulls, and stays idempotent", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const directA = path.join(topo.dir, "direct-A");
  const directB = path.join(topo.dir, "direct-B");
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, directA]);
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, directB]);
    // Standalone authority must not depend on the clone's ambient fetch refspec continuing to
    // cover board. Provisioning probes/fetches the exact remote ref and transports the prior
    // cached baseline so receipts remain truthful even under this narrowed configuration.
    git(directB, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);

    const clean = await runSync(homes[0]!, ["--dir", directA]);
    assert.equal(clean.err, undefined, clean.err?.message);
    assert.equal(clean.out, `sync: already up to date\n${envelopeToon("git")}`);
    assert.equal(existsSync(path.join(directA, BUNDLE_DIR)), false, "sync never creates a nested worktree");

    await cliDocWrite(directA, "notes/from-slack-agent", [
      "--type", "Note", "--title", "From Slack agent", "--body", "# Direct checkout\n", "--actor", "process:claude-tag",
    ]);
    const written = await runSync(homes[0]!, ["--dir", directA]);
    assert.equal(written.err, undefined, written.err?.message);
    assert.match(written.out, /committed: 1/);
    assert.match(written.out, /pushed: 1/);
    assert.match(written.out, /actor: "process:claude-tag"/);
    assert.equal(git(directA, ["rev-parse", "HEAD"]).trim(), git(topo.origin, ["rev-parse", "board"]).trim());

    assert.notEqual(
      git(directB, ["rev-parse", "HEAD"]).trim(),
      git(topo.origin, ["rev-parse", "board"]).trim(),
      "the second standalone checkout is stale before its own sync",
    );
    assert.equal(
      git(directB, ["rev-parse", "HEAD"]).trim(),
      git(directB, ["rev-parse", `refs/remotes/origin/${BOARD_BRANCH}`]).trim(),
      "the cached tracking ref remains the pre-fetch baseline",
    );

    const received = await runSync(homes[1]!, ["--dir", directB, "--pull-only"]);
    assert.equal(received.err, undefined, received.err?.message);
    assert.match(received.out, /pulled: 1/);
    assert.match(received.out, /notes\/from-slack-agent/);
    assert.match(received.out, /process:claude-tag/);
    assert.equal(await readFile(path.join(directB, "notes", "from-slack-agent.md"), "utf8")
      .then((content) => content.includes("# Direct checkout")), true);

    const again = await runSync(homes[1]!, ["--dir", directB, "--pull-only"]);
    assert.equal(again.out, `sync: already up to date\n${envelopeToon("git")}`);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a pull receipt with an unavailable comparison explains the unknown count", () => {
  const receipt = buildSyncReceipt({
    outcome: { kind: "already", boardPath: "/board" },
    commitDocs: [], pushedCount: 0, receiptDocs: null, limit: 20,
  });
  assert.deepEqual(receipt, {
    committed: 0, pushed: 0, pull: "completed, but the incoming document count could not be determined",
  });
  assert.match(render(receipt, "default"), /the incoming document count could not be determined/);
  assert.match(render(receipt, "json"), /the incoming document count could not be determined/);
});

test("sync: a standalone pull-only retry reports documents after the tracking ref already advanced", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes: [home], cleanup } = await tempHomes(1);
  const reader = path.join(topo.dir, "retry-reader");
  const docId = "tasks/seed-one";
  const docPath = path.join(reader, `${docId}.md`);
  const head = () => git(reader, ["rev-parse", "HEAD"]).trim();
  const tracking = () => git(reader, ["rev-parse", `refs/remotes/origin/${BOARD_BRANCH}`]).trim();
  const pull = () => runCli(["sync", "--pull-only", "--dir", reader, "--json"], { cwd: reader, home: home! });
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, reader]);
    const before = head();
    assert.equal(tracking(), before);
    const previous = await readFile(docPath, "utf8");
    await modifyBoardDoc(topo.a, docId, { body: "# Delivered on retry\n" });
    commitBoard(topo.a, "edit one task upstream");
    pushBoard(topo.a);
    const upstream = originBoardHead(topo);
    assert.notEqual(upstream, before);

    const lock = holdIndexLock({ name: "retry-reader", root: reader, board: reader });
    try {
      const refused = pull();
      assert.equal(refused.status, 1, refused.stderr || refused.stdout);
      assert.match(refused.stdout + refused.stderr, /code: GIT_BUSY/);
      assert.equal(tracking(), upstream, "the refused pull fetched the tracking ref");
      assert.equal(head(), before, "the refused pull did not fast-forward the checkout");
      assert.equal(await readFile(docPath, "utf8"), previous);
    } finally {
      lock.release();
    }

    const retried = pull();
    assert.equal(retried.status, 0, retried.stderr || retried.stdout);
    assert.equal(head(), upstream);
    assert.equal(tracking(), upstream);
    assert.equal(originBoardHead(topo), upstream);
    assert.match(await readFile(docPath, "utf8"), /# Delivered on retry/);
    const receipt = JSON.parse(retried.stdout);
    assert.equal(receipt.schema_version, 2);
    assert.equal(receipt.received, 1);
    assert.equal(receipt.pulled, 1);
    assert.equal(receipt.committed, 0);
    assert.equal(receipt.pushed, 0);
    assert.equal(receipt.sent, 0);
    assert.equal(receipt.incoming.total, 1);
    assert.deepEqual(receipt.incoming.rows.map(({ id, verb }: { id: string; verb: string }) => ({ id, verb })), [
      { id: docId, verb: "updated" },
    ]);

    const unchanged = pull();
    assert.equal(unchanged.status, 0, unchanged.stderr || unchanged.stdout);
    const unchangedReceipt = JSON.parse(unchanged.stdout);
    assert.equal(unchangedReceipt.received, 0);
    assert.equal(unchangedReceipt.sync, "already up to date");
    assert.equal(head(), upstream);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: pull-only preserves a fetch error even when the cached ref fast-forwards HEAD", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    const before = boardHead(topo.b);
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Fetched earlier\n" });
    commitBoard(topo.a, "edit one task upstream");
    pushBoard(topo.a);
    const cached = originBoardHead(topo);
    git(topo.b.board, ["fetch", "origin", BOARD_BRANCH]);
    git(topo.b.board, ["remote", "set-url", "origin", path.join(topo.dir, "missing-origin.git")]);
    assert.notEqual(cached, before);
    assert.equal(boardHead(topo.b), before);

    const failed = await runSync(homes[0]!, ["--dir", topo.b.root, "--pull-only"]);
    assert.equal(failed.err?.code, "AUTH_REQUIRED");
    assert.equal(failed.out, "");
    assert.equal(boardHead(topo.b), cached);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a named board (board-<name>) syncs from a standalone clone without touching origin/board", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const name = "board-fairport";
  try {
    publishNamedBoard(topo, name);
    const writer = path.join(topo.dir, "fairport-writer");
    const reader = path.join(topo.dir, "fairport-reader");
    git(topo.dir, ["clone", "--no-local", "--branch", name, topo.origin, writer]);
    git(topo.dir, ["clone", "--no-local", "--branch", name, topo.origin, reader]);
    const defaultBoard = git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim();

    const clean = await runSync(homes[0]!, ["--dir", writer]);
    assert.equal(clean.err, undefined, clean.err?.message);
    assert.equal(clean.out, `sync: already up to date\n${envelopeToon("git")}`);

    await cliDocWrite(writer, "notes/town-content", [
      "--type", "Note", "--title", "Town content", "--body", "# Fairport\n", "--actor", "process:hm-refresh-ci",
    ]);
    const sent = await runSync(homes[0]!, ["--dir", writer]);
    assert.equal(sent.err, undefined, sent.err?.message);
    assert.match(sent.out, /committed: 1/);
    assert.match(sent.out, /pushed: 1/);
    assert.equal(git(topo.origin, ["rev-parse", name]).trim(), git(writer, ["rev-parse", "HEAD"]).trim());
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), defaultBoard, "origin/board is untouched");
    assert.equal(existsSync(path.join(writer, BUNDLE_DIR)), false, "sync never creates a nested worktree");

    const received = await runSync(homes[1]!, ["--dir", reader, "--pull-only"]);
    assert.equal(received.err, undefined, received.err?.message);
    assert.match(received.out, /pulled: 1/);
    assert.match(received.out, /notes\/town-content/);

    // The converging conflict mechanic keeps origin/board-fairport's version, never origin/board's.
    const writerRepo: BoardRepo = { name: "writer", root: writer, board: writer };
    const readerRepo: BoardRepo = { name: "reader", root: reader, board: reader };
    await modifyBoardDoc(writerRepo, "tasks/seed-one", { body: "# Writer wins the race\n" });
    assert.equal((await runSync(homes[0]!, ["--dir", writer])).err, undefined);
    await modifyBoardDoc(readerRepo, "tasks/seed-one", { body: "# Reader loses the race\n" });
    const conflicted = await runSync(homes[1]!, ["--dir", reader]);
    assert.equal(conflicted.err?.code, "CONFLICT");
    assert.match(await readBoardFile(readerRepo, "tasks/seed-one.md"), /Writer wins the race/);
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), defaultBoard, "origin/board is untouched");

    // The conflict verbs read the named board's upstream, never origin/board (which this clone also fetched).
    const inspected = await runSync(homes[1]!, ["--dir", reader, "--inspect", "--doc", "tasks/seed-one"]);
    assert.equal(inspected.err, undefined, inspected.err?.message);
    assert.match(inspected.out, new RegExp(`origin/${name} \\(as of the last fetch\\)`));
    assert.match(inspected.out, /Writer wins the race/);
    const taken = await runSync(homes[1]!, ["--dir", reader, "--resolve", "take", "--doc", "tasks/seed-one"]);
    assert.equal(taken.err, undefined, taken.err?.message);
    assert.equal((await runSync(homes[1]!, ["--dir", reader])).err, undefined);
    assert.match(git(topo.origin, ["show", `${name}:tasks/seed-one.md`]), /Writer wins the race/);
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), defaultBoard, "origin/board is untouched");

    const home = await import("../src/bundle-home.js");
    const facts = await home.gitBoardAt(writer);
    assert.equal(facts?.branch, name);
    assert.equal(facts?.upstream, `origin/${name}`);

    // Establishment never creates the default board from a named board's clone: it is already shared.
    git(topo.origin, ["update-ref", "-d", `refs/heads/${BOARD_BRANCH}`]);
    const established = await runSync(homes[0]!, ["--dir", writer, "--establish"]);
    assert.equal(established.err, undefined, established.err?.message);
    assert.match(established.out, /already established/);
    assert.notEqual(gitTry(topo.origin, ["show-ref", "--verify", `refs/heads/${BOARD_BRANCH}`]).status, 0);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a pulled commit that removes a named board's marker stops the sync before any push", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const name = "board-fairport";
  try {
    publishNamedBoard(topo, name);
    const teammate = path.join(topo.dir, "marker-remover");
    const victim = path.join(topo.dir, "marker-victim");
    git(topo.dir, ["clone", "--no-local", "--branch", name, topo.origin, teammate]);
    git(topo.dir, ["clone", "--no-local", "--branch", name, topo.origin, victim]);
    // The victim also holds an unpushed commit on a local `board` branch: nothing may publish it.
    git(victim, ["branch", BOARD_BRANCH, `origin/${BOARD_BRANCH}`]);
    const privateWork = git(victim, ["commit-tree", "-p", BOARD_BRANCH, "-m", "private default-board work", `${BOARD_BRANCH}^{tree}`]).trim();
    git(victim, ["update-ref", `refs/heads/${BOARD_BRANCH}`, privateWork]);
    git(teammate, ["rm", "-q", ".superbee-board.json"]);
    git(teammate, ["commit", "-q", "-m", "drop the marker"]);
    git(teammate, ["push", "-q", "origin", name]);
    const defaultBoard = git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim();

    await cliDocWrite(victim, "notes/victim-work", ["--type", "Note", "--title", "Victim", "--body", "# mine\n"]);
    const refused = await runSync(homes[1]!, ["--dir", victim]);
    assert.equal(refused.err?.code, "CONFLICT");
    assert.equal(refused.err?.details?.state, "named-board-undeclared");
    assert.match(refused.err?.help ?? "", /restore \.superbee-board\.json/);
    assert.notEqual(gitTry(topo.origin, ["cat-file", "-e", `${name}:notes/victim-work.md`]).status, 0, "nothing was pushed to the named board either");

    // Once the teammate restores the marker upstream, the clone is told how to pick it up.
    git(teammate, ["revert", "--no-edit", "HEAD"]);
    git(teammate, ["push", "-q", "origin", name]);
    git(victim, ["fetch", "-q", "origin"]);
    const stuck = await runSync(homes[1]!, ["--dir", victim]);
    assert.equal(stuck.err?.code, "CONFLICT");
    assert.match(stuck.err?.help ?? "", new RegExp(`git pull --rebase origin ${name}`));
    git(victim, ["pull", "-q", "--rebase", "origin", name]);
    const recovered = await runSync(homes[1]!, ["--dir", victim]);
    assert.equal(recovered.err, undefined, recovered.err?.message);
    assert.equal(git(topo.origin, ["rev-parse", name]).trim(), git(victim, ["rev-parse", "HEAD"]).trim());
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), defaultBoard, "origin/board is untouched");

  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: standalone checkout without a cached origin ref still reports the docs fetched this run", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const writer = path.join(topo.dir, "root-writer");
  const reader = path.join(topo.dir, "root-reader-no-cache");
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, writer]);
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, reader]);
    git(reader, ["update-ref", "-d", `refs/remotes/origin/${BOARD_BRANCH}`]);

    await cliDocWrite(writer, "notes/fetched-without-cache", [
      "--type", "Note", "--title", "Fetched without cache", "--body", "# Arrived\n", "--actor", "process:claude-tag",
    ]);
    const sent = await runSync(homes[0]!, ["--dir", writer]);
    assert.equal(sent.err, undefined, sent.err?.message);

    const received = await runSync(homes[1]!, ["--dir", reader, "--pull-only"]);
    assert.equal(received.err, undefined, received.err?.message);
    assert.match(received.out, /pulled: 1/);
    assert.match(received.out, /notes\/fetched-without-cache/);
    assert.match(received.out, /process:claude-tag/);
    assert.equal(existsSync(path.join(reader, "notes", "fetched-without-cache.md")), true);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: standalone exact fetch repairs an unproven cache without losing the incoming receipt", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const writer = path.join(topo.dir, "root-unproven-cache-writer");
  const reader = path.join(topo.dir, "root-unproven-cache-reader");
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, writer]);
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, reader]);
    git(reader, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);

    await cliDocWrite(writer, "notes/recovered-from-unproven-cache", [
      "--type", "Note", "--title", "Recovered cache", "--body", "# Arrived\n", "--actor", "process:claude-tag",
    ]);
    const sent = await runSync(homes[0]!, ["--dir", writer]);
    assert.equal(sent.err, undefined, sent.err?.message);

    const tree = git(reader, ["rev-parse", "HEAD^{tree}"]).trim();
    const unrelated = git(reader, ["commit-tree", tree, "-m", "unrelated cached remote evidence"]).trim();
    git(reader, ["update-ref", `refs/remotes/origin/${BOARD_BRANCH}`, unrelated]);

    const received = await runSync(homes[1]!, ["--dir", reader, "--pull-only"]);
    assert.equal(received.err, undefined, received.err?.message);
    assert.match(received.out, /pulled: 1/);
    assert.match(received.out, /notes\/recovered-from-unproven-cache/);
    assert.match(received.out, /process:claude-tag/);
    assert.equal(existsSync(path.join(reader, "notes", "recovered-from-unproven-cache.md")), true);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: standalone checkout cannot recreate a deleted remote board from a stale excluded tracking ref", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const direct = path.join(topo.dir, "root-stale-excluded-ref");
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, direct]);
    const localHead = git(direct, ["rev-parse", "HEAD"]).trim();
    git(direct, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    git(topo.origin, ["update-ref", "-d", `refs/heads/${BOARD_BRANCH}`]);
    assert.equal(
      gitTry(direct, ["show-ref", "--verify", `refs/remotes/origin/${BOARD_BRANCH}`]).status,
      0,
      "the standalone clone begins with a stale cached tracking ref excluded by its fetch refspec",
    );

    await cliDocWrite(direct, "notes/remains-private", [
      "--type", "Note", "--title", "Remains private", "--body", "# Never republish implicitly\n", "--actor", "process:codex",
    ]);
    const refused = await runSync(homes[0]!, ["--dir", direct]);
    assert.equal(refused.err?.code, "NO_UPSTREAM");
    assert.match(refused.err?.message ?? "", /bare sync will not.*create origin\/board/);
    assert.equal(git(direct, ["rev-parse", "HEAD"]).trim(), localHead, "refusal occurs before committing local work");
    assert.notEqual(
      gitTry(topo.origin, ["show-ref", "--verify", `refs/heads/${BOARD_BRANCH}`]).status,
      0,
      "ordinary sync must not recreate the deleted remote board",
    );
    assert.equal(existsSync(path.join(direct, "notes", "remains-private.md")), true);
    assert.equal(existsSync(path.join(direct, BUNDLE_DIR)), false, "refusal never creates a nested worktree");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: standalone remote-unknown state never commits, pushes, or recommends establishment", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const cached = path.join(topo.dir, "root-unknown-cached");
  const uncached = path.join(topo.dir, "root-unknown-uncached");
  const offlineOrigin = `${topo.origin}.offline`;
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, cached]);
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, uncached]);
    git(cached, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    git(uncached, ["update-ref", "-d", `refs/remotes/origin/${BOARD_BRANCH}`]);
    await cliDocWrite(cached, "notes/cached-offline-work", [
      "--type", "Note", "--title", "Cached offline", "--body", "# Local only\n", "--actor", "process:codex",
    ]);
    await cliDocWrite(uncached, "notes/uncached-offline-work", [
      "--type", "Note", "--title", "Uncached offline", "--body", "# Local only\n", "--actor", "process:codex",
    ]);
    const cachedHead = git(cached, ["rev-parse", "HEAD"]).trim();
    const uncachedHead = git(uncached, ["rev-parse", "HEAD"]).trim();
    await rename(topo.origin, offlineOrigin);

    for (const [i, root, head] of [[0, cached, cachedHead], [1, uncached, uncachedHead]] as const) {
      const result = await runSync(homes[i]!, ["--dir", root]);
      assert.equal(result.err, undefined, result.err?.message);
      assert.ok(result.out.includes(SYNC_REMOTE_STATE_UNKNOWN_MESSAGE));
      assert.ok(!result.out.includes("--establish"), "unknown remote state must never suggest publication");
      assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), head, "unknown authority refuses before commit");
    }
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: an unrelated tracked board root cannot acquire publication authority from origin/board", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const foreign = path.join(topo.dir, "foreign-root-board");
  try {
    await mkdir(foreign, { recursive: true });
    git(foreign, ["init", "-b", BOARD_BRANCH]);
    await initBundle(foreign);
    await writeFile(path.join(foreign, "foreign.md"), "foreign history must not publish\n");
    git(foreign, ["add", "-A"]);
    git(foreign, ["commit", "-m", "unrelated local board"]);
    git(foreign, ["remote", "add", "origin", topo.origin]);
    git(foreign, ["fetch", "origin", `${BOARD_BRANCH}:refs/remotes/origin/${BOARD_BRANCH}`]);
    git(foreign, ["config", `branch.${BOARD_BRANCH}.remote`, "origin"]);
    git(foreign, ["config", `branch.${BOARD_BRANCH}.merge`, `refs/heads/${BOARD_BRANCH}`]);
    const remoteBefore = git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim();
    const localBefore = git(foreign, ["rev-parse", "HEAD"]).trim();

    const refused = await runSync(homes[0]!, ["--dir", foreign]);
    assert.equal(refused.err?.code, "CONFLICT");
    assert.equal(git(topo.origin, ["rev-parse", BOARD_BRANCH]).trim(), remoteBefore);
    assert.equal(git(foreign, ["rev-parse", "HEAD"]).trim(), localBefore);
    assert.equal(existsSync(path.join(foreign, BUNDLE_DIR)), false);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a legitimate standalone checkout heals an interrupted board rebase before routing", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const upstream = path.join(topo.dir, "root-rebase-upstream");
  const wedged = path.join(topo.dir, "root-rebase-wedged");
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, upstream]);
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, wedged]);

    const upstreamRepo: BoardRepo = { name: "upstream", root: upstream, board: upstream };
    const wedgedRepo: BoardRepo = { name: "wedged", root: wedged, board: wedged };
    await modifyBoardDoc(upstreamRepo, "tasks/seed-one", { frontmatter: { actor: "alice" }, body: "# Upstream\n" });
    commitBoard(upstreamRepo, "upstream divergence");
    pushBoard(upstreamRepo);

    await modifyBoardDoc(wedgedRepo, "tasks/seed-one", { frontmatter: { actor: "bob" }, body: "# Local\n" });
    commitBoard(wedgedRepo, "local divergence");
    const localBefore = git(wedged, ["rev-parse", "HEAD"]).trim();
    git(wedged, ["fetch", "origin"]);
    assert.notEqual(gitTry(wedged, ["rebase", `origin/${BOARD_BRANCH}`]).status, 0);
    markSyncStartedRebase(wedged);
    const rebasePath = path.resolve(wedged, git(wedged, ["rev-parse", "--git-path", "rebase-merge"]).trim());
    assert.equal(existsSync(rebasePath), true, "fixture is genuinely mid-rebase");

    const result = await runSync(homes[0]!, ["--dir", wedged, "--pull-only"]);
    assert.equal(result.err?.code, "CONFLICT", "the healed checkout remains honestly diverged");
    assert.equal(existsSync(rebasePath), false, "entry recovery clears the interrupted rebase");
    assert.equal(git(wedged, ["rev-parse", "HEAD"]).trim(), localBefore);
    assert.equal(existsSync(path.join(wedged, BUNDLE_DIR)), false);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: root OKF bundle on the wrong branch fails closed before nested worktree creation", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const direct = path.join(topo.dir, "direct-wrong-branch");
  try {
    git(topo.dir, ["clone", "--no-local", "--branch", BOARD_BRANCH, topo.origin, direct]);
    git(direct, ["checkout", "-b", "not-board"]);

    const result = await runSync(homes[0]!, ["--dir", direct]);
    assert.equal(result.err?.code, "CONFLICT");
    assert.equal(result.err?.details?.state, "standalone-board-wrong-branch");
    assert.match(result.err?.help ?? "", /separate checkout.*'board'/);
    assert.equal(existsSync(path.join(direct, BUNDLE_DIR)), false);
    assert.equal(git(direct, ["status", "--porcelain"]), "", "refusal is non-mutating");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a run that pushes commits left from an earlier run counts their documents as sent", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    // Two documents committed on the board earlier and never pushed (a push that failed).
    await cliDocWrite(topo.a.board, "notes/one", ["--type", "Note", "--title", "One", "--body", "# one\n"]);
    await cliDocWrite(topo.a.board, "notes/two", ["--type", "Note", "--title", "Two", "--body", "# two\n"]);
    git(topo.a.board, ["add", "-A"]);
    git(topo.a.board, ["commit", "-q", "-m", "earlier run"]);
    const retried = await runSync(homes[0]!, ["--dir", topo.a.root, "--json"]);
    assert.equal(retried.err, undefined, retried.err?.message);
    const receipt = JSON.parse(retried.out) as Record<string, unknown>;
    assert.deepEqual([receipt.committed, receipt.pushed, receipt.home, receipt.sent], [0, 1, "git", 2]);
  } finally {
    await topo.cleanup();
    await cleanup();
  }
});

test("sync: two-clone founder e2e with optional board state and a read-only home", {
  skip: process.getuid?.() === 0 || process.platform === "win32",
}, async (t) => {
  const topo = await makeTwoCloneTopology();
  const { a, b } = topo;
  const home = path.join(topo.dir, "home");
  const state = path.join(topo.dir, "mounted board state");
  const exports = path.join(state, "exports");
  const alternateState = path.join(topo.dir, "separate mount", "board state");
  const original = originBoardHead(topo);
  const docId = "notes/founder";
  const docPath = `${docId}.md`;
  const remoteBytes = () => git(topo.origin, ["show", `refs/heads/${BOARD_BRANCH}:${docPath}`]);
  const assertBoardAt = async (repo: BoardRepo, tip: string, bytes: string) => {
    assert.equal(boardHead(repo), tip);
    assert.equal(await readBoardFile(repo, docPath), bytes);
    assert.equal(git(repo.board, ["status", "--porcelain"]), "");
  };
  const launch = (repo: BoardRepo, stateDir: string | undefined, argv: string[]) => {
    const result = spawnSync(process.execPath, [BUILT_COMMAND, ...argv], {
      cwd: repo.root,
      env: commandEnv(home, { SUPERBEE_BOARD_STATE_DIR: stateDir }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
  };
  const run = (repo: BoardRepo, stateDir: string | undefined, ...args: string[]) =>
    launch(repo, stateDir, ["sync", "--dir", repo.root, "--json", ...args]);
  const success = (result: ReturnType<typeof launch>) => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };

  await mkdir(home, { mode: 0o500 });
  t.after(async () => {
    await chmod(home, 0o700);
    await topo.cleanup();
  });
  await mkdir(state, { mode: 0o700 });
  await mkdir(alternateState, { mode: 0o700, recursive: true });
  await assert.rejects(writeFile(path.join(home, "denial-probe"), ""), { code: "EACCES" });

  success(launch(a, state, ["doc", "write", docId, "--type", "Note", "--title", "Founder note",
    "--body", "# hi\n", "--actor", "human:mike", "--dir", a.board, "--json"]));
  const firstBytes = await readBoardFile(a, docPath);
  const sent = success(run(a, state));
  assert.equal(sent.actor, "human:mike");
  assert.deepEqual([sent.committed, sent.pushed, sent.pulled], [1, 1, 0]);
  assert.deepEqual([sent.home, sent.sent, sent.received, sent.conflicts, sent.held], ["git", 1, 0, 0, 0]);
  assert.deepEqual(sent.incoming.rows, []);
  const firstTip = boardHead(a);
  assert.notEqual(firstTip, original);
  assert.equal(originBoardHead(topo), firstTip);
  assert.equal(remoteBytes(), firstBytes);
  await assertBoardAt(a, firstTip, firstBytes);

  assert.equal(boardHead(b), original);
  const pulled = success(run(b, alternateState, "--pull-only"));
  assert.deepEqual([pulled.committed, pulled.pushed, pulled.pulled], [0, 0, 1]);
  assert.deepEqual([pulled.home, pulled.sent, pulled.received], ["git", 0, 1]);
  assert.equal(pulled.incoming.rows[0].id, docId);
  assert.equal(pulled.incoming.rows[0].actor, "human:mike");
  assert.equal(git(b.board, ["rev-parse", "origin/board"]).trim(), firstTip);
  assert.equal(originBoardHead(topo), firstTip);
  await assertBoardAt(b, firstTip, firstBytes);
  for (const [repo, root] of [[a, state], [b, alternateState]] as const) {
    const { hint: _hint, ...receipt } = success(run(repo, root, ...(repo === b ? ["--pull-only"] : [])));
    assert.deepEqual(receipt, { sync: "already up to date", schema_version: 2, home: "git",
      sent: 0, received: 0, conflicts: 0, held: 0, next: [] });
  }
  const [record] = (await readdir(alternateState)).filter((name) => name.endsWith(".json"));
  assert.ok(record);
  const awareness = JSON.parse(await readFile(path.join(alternateState, record), "utf8"));
  assert.equal(awareness.cursor.token, firstTip);
  assert.equal(awareness.cache.unpushedCount, 0);

  // A safe fast-forward can report the Git delta when HOME-backed awareness is unavailable.
  await modifyBoardDoc(a, docId, { body: "Second edit on origin.\n" });
  const upstreamBytes = await readBoardFile(a, docPath);
  const sharedTip = commitBoard(a, "Advance origin without CLI bookkeeping");
  pushBoard(a);
  const degraded = run(b, undefined, "--pull-only");
  const received = success(degraded);
  assert.deepEqual([received.pulled, received.pushed], [1, 0]);
  assert.match(degraded.stderr, /state|awareness/i);
  await assertBoardAt(b, sharedTip, upstreamBytes);
  assert.equal(originBoardHead(topo), sharedTip);

  const copies = new Map<string, string>();
  for (const repo of [a, b]) {
    git(repo.board, ["reset", "--hard", firstTip]);
    await modifyBoardDoc(repo, docId, { body: `Private edit from clone ${repo.name}.\n` });
    const localBytes = await readBoardFile(repo, docPath);
    const localTip = commitBoard(repo, "Save the local edit before sync");
    if (repo === a) {
      // The per-clone record remains writable. An invalid export root must still block convergence.
      await rm(exports, { recursive: true, force: true });
      await writeFile(exports, "not an export directory");
      const refused = run(repo, state);
      const failure = refused.stdout + refused.stderr;
      assert.equal(refused.status, 1, failure);
      assert.match(failure, /board_conflict_storage_unavailable/);
      assert.ok(failure.includes(exports), failure);
      assert.match(failure, /help:.*SUPERBEE_BOARD_STATE_DIR/);
      await assertBoardAt(repo, localTip, localBytes);
      assert.equal(originBoardHead(topo), sharedTip);
      assert.equal(isMidRebase(repo), false);
      await rm(exports);
    }
    const conflicted = run(repo, state);
    assert.equal(conflicted.status, 5, conflicted.stdout + conflicted.stderr);
    const inspected = success(run(repo, state, "--inspect", docId));
    const saved: string = inspected.local.saved_at;
    assert.ok(saved.startsWith(exports + path.sep), saved);
    assert.ok(!copies.has(saved), "clones shared a recovery file");
    assert.equal(await readFile(saved, "utf8"), localBytes);
    copies.set(saved, localBytes);
    if (repo === a) {
      await chmod(exports, 0o755);
      try {
        const refused = run(repo, state, "--inspect", docId);
        assert.equal(refused.status, 1, refused.stdout + refused.stderr);
        assert.match(refused.stdout + refused.stderr, /board_conflict_storage_unavailable/);
      } finally {
        await chmod(exports, 0o700);
      }
      const containing = path.dirname(saved);
      await chmod(containing, 0o100);
      try {
        await assert.rejects(readdir(containing), { code: "EACCES" });
        for (const args of [["--inspect", docId], ["--resolve", "take", "--doc", docId]]) {
          const refused = run(repo, state, ...args);
          const failure = refused.stdout + refused.stderr;
          assert.equal(refused.status, 1, failure);
          assert.match(failure, /board_conflict_storage_unavailable/);
          assert.ok(failure.includes(containing), failure);
          assert.match(failure, /help:.*SUPERBEE_BOARD_STATE_DIR/);
        }
        success(run(repo, state, "--pull-only"));
        assert.equal(await readFile(saved, "utf8"), localBytes);
      } finally {
        await chmod(containing, 0o700);
      }
      assert.equal(success(run(repo, state, "--inspect", docId)).local.saved_at, saved);
    }
    await assertBoardAt(repo, sharedTip, upstreamBytes);
    assert.equal(originBoardHead(topo), sharedTip);
  }
  for (const [saved, bytes] of copies) assert.equal(await readFile(saved, "utf8"), bytes);
  assert.equal(remoteBytes(), upstreamBytes);
  assert.deepEqual(await readdir(home), []);
});

test("sync: actor attribution e2e carries a conforming human actor through the receipt, commit, and incoming rows", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const [homeA, homeB] = homes;
  try {
    // NO harness hand-seeding: the portable attribution must come from the CLI write path itself,
    // or sync's per-doc enrichment falls back to "unknown" everywhere.
    await cliDocWrite(topo.a.board, "notes/attributed", [
      "--type", "Note", "--title", "Attributed note", "--body", "# hi\n", "--actor", "human:alice",
    ]);

    const a = await runSync(homeA!, ["--dir", topo.a.root]);
    assert.equal(a.err, undefined, a.err?.message);
    assert.match(a.out, /committed: 1/);
    assert.match(a.out, /actor: "human:alice"/, "the receipt's actor comes per-doc from frontmatter, via the real CLI write");
    assert.ok(!a.out.includes("unknown"), `no 'unknown' anywhere in A's receipt:\n${a.out}`);

    // The commit subject is the human mirror of the same enrichment and keeps the full actor.
    const subject = git(topo.a.board, ["log", "-1", "--format=%s"]).trim();
    assert.equal(subject, "board: human:alice — added notes/attributed");

    // B's incoming rows attribute the change to alice, never unknown.
    const b = await runSync(homeB!, ["--dir", topo.b.root, "--pull-only"]);
    assert.equal(b.err, undefined, b.err?.message);
    assert.match(b.out, /pulled: 1/);
    assert.match(b.out, /notes\/attributed/);
    assert.match(b.out, /human:alice/, "B's incoming row carries the author");
    assert.ok(!b.out.includes("unknown"), `no 'unknown' anywhere in B's incoming rows:\n${b.out}`);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: explicit v0.2 write keeps actor attribution without a legacy top-level actor", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const [homeA, homeB] = homes;
  try {
    await writeFile(
      path.join(topo.a.board, "index.md"),
      "---\nokf_version: '0.2'\n---\n# v0.2 board\n",
      "utf8",
    );
    await cliDocWrite(topo.a.board, "notes/v02-attributed", [
      "--type", "Note", "--title", "Attributed v0.2 note", "--body", "# hi\n", "--actor", "human:alice",
    ]);

    const stored = await readBoardFile(topo.a, "notes/v02-attributed.md");
    assert.match(stored, /^superbee_updated_by: 'human:alice'$/m);
    assert.match(stored, /^  by: 'human:alice'$/m);
    assert.doesNotMatch(stored, /^actor:/m, "v0.2 bytes do not restore the legacy attribution field");

    const a = await runSync(homeA!, ["--dir", topo.a.root]);
    assert.equal(a.err, undefined, a.err?.message);
    assert.match(a.out, /actor: "human:alice"/);
    assert.equal(git(topo.a.board, ["log", "-1", "--format=%s"]).trim(), "board: human:alice — added notes/v02-attributed");

    const b = await runSync(homeB!, ["--dir", topo.b.root, "--pull-only"]);
    assert.equal(b.err, undefined, b.err?.message);
    assert.match(b.out, /notes\/v02-attributed/);
    assert.match(b.out, /human:alice/);
    assert.ok(!b.out.includes("unknown"), `no unknown attribution in B's rows:\n${b.out}`);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: CONVERGING conflict (pre-committed divergence) — exit 5, upstream kept, yours exported, pristine worktree, the exact string", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const [homeA, homeB] = homes;
  try {
    // `divergeSameDoc` already COMMITS both sides (A pushes; B commits LOCALLY but does not push)
    // — so B arrives at `sync` with a real, already-committed, unpushed divergent commit. This
    // means `stageAndCommit` is a skip-empty no-op here (committedThisRun = false), so the
    // converge message arrives WITHOUT the post-commit safety prefix — pinned EXACTLY below.
    const div = await divergeSameDoc(topo);
    const localBytes = await readBoardFile(topo.b, div.docPath);
    assert.equal(gitTry(topo.b.board, ["status", "--porcelain"]).stdout, "", "sanity: B's divergent edit is already committed, not left dirty");

    const result = await runSync(homeB!, ["--dir", topo.b.root]);
    assert.ok(result.err, "expected a thrown CliError");
    assert.equal(result.err!.code, "CONFLICT");
    assert.equal(result.err!.exitCode, 5);

    const exportPath = path.join(syncExportsDir(bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.b.board }), homeB!), div.docPath);
    assert.equal(
      result.err!.message,
      `doc ${div.docId} — teammate's version kept; yours saved at ${exportPath} — reconcile with doc update`,
    );
    assert.ok(!result.err!.message.includes("nothing was overwritten"), "the amended pack DROPS this phrase");

    // The teammate's version was KEPT: the rebase COMPLETED (B's now-empty commit was dropped)
    // and the landed content is exactly origin/board's.
    assert.equal(isMidRebase(topo.b), false, "the rebase completed — never left mid-state");
    assert.equal(boardHead(topo.b), div.aHead, "B's board converged onto origin/board's tip");
    assert.match(git(topo.b.board, ["show", `HEAD:${div.docPath}`]), /changed by A/);
    assert.equal(gitTry(topo.b.board, ["status", "--porcelain"]).stdout, "", "worktree pristine after the completed rebase");

    // YOURS was saved: the export file is BYTE-IDENTICAL to B's local version.
    const exported = await readFile(exportPath, "utf8");
    assert.equal(exported, localBytes, "export file byte-identical to the local version");

    // The envelope rows carry {id, kind, title, yours, yours_body, theirs} + the help chain
    // (amended pack c; round-2 REQUIRED 3: the chain consumes the BODY-ONLY export).
    const bodyExportPath = exportPath.replace(/\.md$/, ".body.md");
    const conflicts = (result.err!.details as { conflicts: { rows: Record<string, unknown>[] } }).conflicts;
    assert.equal(conflicts.rows.length, 1);
    assert.equal(conflicts.rows[0]!.id, div.docId);
    assert.equal(conflicts.rows[0]!.kind, "Task");
    assert.equal(conflicts.rows[0]!.title, "Seed one");
    assert.equal(conflicts.rows[0]!.yours, exportPath);
    assert.equal(conflicts.rows[0]!.yours_body, bodyExportPath);
    assert.equal(conflicts.rows[0]!.theirs, "kept");
    assert.ok(
      result.err!.help!.includes(`sync --show-incoming ${rendered(div.docId)}`),
      `help chain step 1: ${result.err!.help}`,
    );
    assert.ok(
      result.err!.help!.includes(`doc update ${rendered(div.docId)} --body-file ${rendered(bodyExportPath)}`),
      `help chain step 2 (body-only input): ${result.err!.help}`,
    );
    // The body-only companion really is body-only (no YAML frontmatter to nest).
    const bodyExport = await readFile(bodyExportPath, "utf8");
    assert.ok(!bodyExport.startsWith("---"), "body export carries no frontmatter block");
    assert.match(bodyExport, /changed by B/);

    // Nothing moved on origin's side.
    assert.equal(originBoardHead(topo), div.aHead, "origin/board untouched by B's conflicted sync");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: commit-then-conflict — the run's OWN commit lands, then the envelope composes the safety framing with the EXACT converge string", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const [, homeB] = homes;
  try {
    // A commits + pushes a change to the shared seed doc.
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# Seed one\n\nA's version.\n" });
    commitBoard(topo.a, "board: alice — updated tasks/seed-one");
    pushBoard(topo.a);
    const originAfterA = originBoardHead(topo);

    // B edits the SAME doc but does NOT commit. Unlike the pre-committed-divergence test above
    // (where divergeSameDoc pre-commits both sides and stageAndCommit no-ops), sync's own commit
    // step must land B's work THIS run (committedThisRun = true) BEFORE the rebase hits the
    // conflict — the most common real entry into a conflict: a founder's `doc update` leaves
    // uncommitted changes and sync sweeps them up.
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB's conflicting version.\n" });
    const localBytes = await readBoardFile(topo.b, "tasks/seed-one.md");
    assert.notEqual(gitTry(topo.b.board, ["status", "--porcelain"]).stdout, "", "sanity: B's edit is UNCOMMITTED before sync");

    const result = await runSync(homeB!, ["--dir", topo.b.root]);
    assert.ok(result.err, "expected a thrown CliError");
    assert.equal(result.err!.code, "CONFLICT");
    assert.equal(result.err!.exitCode, 5);
    // The composite, pinned EXACTLY: safety framing first — made TRUE by the commit (B's version
    // was committed, then exported when the converging rebase kept upstream) — then the converge
    // terminal string passes through UNCHANGED as the suffix.
    const exportPath = path.join(
      syncExportsDir(bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.b.board }), homeB!),
      "tasks/seed-one.md",
    );
    assert.equal(
      result.err!.message,
      "Committed to the board locally. Your work is saved. " +
        `doc tasks/seed-one — teammate's version kept; yours saved at ${exportPath} — reconcile with doc update`,
    );
    assert.ok(JSON.stringify(result.err!.details ?? {}).includes("tasks/seed-one"), "conflict rows carry the doc id");

    // "your work is saved" is TRUE twice over: B's version is in the export file byte-for-byte,
    // and the board itself CONVERGED onto the teammate's version (the rebase completed).
    assert.equal(await readFile(exportPath, "utf8"), localBytes, "export byte-identical to B's version");
    assert.match(git(topo.b.board, ["show", "HEAD:tasks/seed-one.md"]), /A's version/);

    // Every converge invariant holds on the composite path too: rebase completed, pristine
    // worktree, origin untouched (the conflicted run never pushes).
    assert.equal(isMidRebase(topo.b), false);
    assert.equal(gitTry(topo.b.board, ["status", "--porcelain"]).stdout, "", "worktree pristine after the completed rebase");
    assert.equal(originBoardHead(topo), originAfterA, "origin/board untouched by B's conflicted sync");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: push-fail after a successful commit -> PARTIAL envelope leading with safety, exit 1, work stays committed locally", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    await writeBoardDoc(topo.a, "notes/pushfail", { frontmatter: { type: "Note", title: "Push fail", actor: "brian" }, body: "# x\n" });

    // Deterministic push failure: a rejecting pre-receive hook on the bare origin (no network
    // flakiness needed). classifyGitError has no specific pattern for a hook rejection, so this
    // exercises the GENERALIZED (non-auth/network) branch of pushFailureMessage — see that
    // function's own unit test above for the auth/network EXACT-string case.
    const hookPath = path.join(topo.origin, "hooks", "pre-receive");
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(hookPath, "#!/bin/sh\necho 'rejecting all pushes (test fixture)' >&2\nexit 1\n", { mode: 0o755 }),
    );

    const before = boardHead(topo.a);
    const result = await runSync(homes[0]!, ["--dir", topo.a.root]);
    assert.ok(result.err, "expected a thrown (handled) CliError");
    assert.equal(result.err!.exitCode, 1);
    assert.match(result.out, /^warning:/);
    assert.match(result.out, /Committed to the board locally. Your work is saved\./);
    assert.match(result.out, /committed: 1/);
    assert.match(result.out, /pushed: 0/);
    assert.match(result.out, /details:/);
    assert.match(result.out, /operation: update-board/);
    assert.match(result.out, /remote_repository: exists-confirmed/);
    assert.match(result.out, /remote_board: exists-confirmed/);
    assert.match(result.out, /repository_creation: irrelevant/);
    assert.match(result.out, /local_work: committed/);
    assert.doesNotMatch(result.out, /repository creation permission/i);

    // The commit really landed locally, just never reached origin.
    const after = boardHead(topo.a);
    assert.notEqual(after, before, "a new local commit was made");
    assert.equal(originBoardHead(topo), before, "origin never received it");

    // Recovery: remove the hook, re-run — should push cleanly now (no "already up to date": a
    // real push of the previously-stuck commit happens).
    await import("node:fs/promises").then((fs) => fs.rm(hookPath));
    const recovered = await runSync(homes[0]!, ["--dir", topo.a.root]);
    assert.equal(recovered.err, undefined, recovered.err?.message);
    assert.match(recovered.out, /committed: 0/);
    assert.match(recovered.out, /pushed: 1/);
    assert.equal(originBoardHead(topo), after);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a stale mid-rebase state at ENTRY self-heals (adjudication C) before reaching its terminal outcome", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  const [homeA, homeB] = homes;
  try {
    // Plant a real same-doc divergence and ACTUALLY wedge B's board worktree mid-rebase (a
    // crash/kill mid-run) — the exact U0 fixture built for this.
    const div = await wedgeMidRebase(topo);
    assert.equal(isMidRebase(topo.b), true, "sanity: really wedged");

    const result = await runSync(homeB!, ["--dir", topo.b.root]);

    // The self-heal must have run BEFORE anything else: the worktree is never left mid-rebase,
    // regardless of the outcome below.
    assert.equal(isMidRebase(topo.b), false, "self-healed — never left stuck mid-rebase");

    // The underlying divergence is REAL (same doc, both sides), so a fresh rebase attempt hits it
    // again immediately after healing — and since U3b the fresh attempt CONVERGES (upstream kept,
    // local exported, rebase completed) and reaches the CONFLICT(5) terminal envelope; the command
    // never hangs or re-wedges.
    assert.ok(result.err, "expected a thrown CliError");
    assert.equal(result.err!.code, "CONFLICT");
    assert.equal(result.err!.exitCode, 5);
    assert.ok(result.err!.message.includes(div.docId));
    assert.ok(result.err!.message.includes("teammate's version kept"), "the converging terminal string");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: git-missing exit taxonomy — a broken PATH surfaces GIT_MISSING/exit 1 with the exact message", async () => {
  const { homes, cleanup } = await tempHomes(1);
  const plainDir = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-nogit-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = ""; // no `git` binary resolvable
    const { err } = await runSync(homes[0]!, ["--dir", plainDir]);
    assert.ok(err, "expected a thrown CliError");
    assert.equal(err!.code, "GIT_MISSING");
    assert.equal(err!.exitCode, 1);
    assert.equal(err!.message, "sync needs git, which isn't installed on this machine");
  } finally {
    process.env.PATH = originalPath;
    await cleanup();
    await rm(plainDir, { recursive: true, force: true });
  }
});

test("sync: exit taxonomy sanity — CONFLICT=5, GIT_MISSING/handled-push-fail=1 (already covered above), USAGE=2 for a bad --limit", async () => {
  const { homes, cleanup } = await tempHomes(1);
  try {
    const { err } = await runSync(homes[0]!, ["--limit", "-1"]);
    assert.ok(err);
    assert.equal(err!.code, "USAGE");
    assert.equal(err!.exitCode, 2);
  } finally {
    await cleanup();
  }
});

// ── cold-review findings (post-hoc regression tests) ───────────────────────────

test("sync: FINDING 1 regression — a pre-migration repo's PLAIN .agentstate-lite dir is never mistaken for a board worktree; a wedged PARENT rebase is left completely untouched", async () => {
  // Reproduces the exact vulnerability the reviewer found: `.agentstate-lite` as a plain directory
  // committed on `main` (THIS project's own on-disk shape today, before U5 ever runs) has no `.git`
  // of its own — `git -C .agentstate-lite rev-parse --git-path rebase-merge` used to walk UP into
  // the PARENT repo's shared git dir, so the self-heal probe would find (and abort!) the user's OWN
  // in-progress rebase on `main`, entirely unrelated to sync.
  const repo = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-test-finding1-"));
  const { homes, cleanup } = await tempHomes(1);
  try {
    git(repo, ["init", "-b", "main"]);
    await mkdir(path.join(repo, ".agentstate-lite"), { recursive: true });
    await writeFile(path.join(repo, ".agentstate-lite", "index.md"), '---\nokf_version: "0.1"\n---\n');
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "initial (pre-migration bundle committed on main)"]);

    // Wedge the MAIN repo (NOT .agentstate-lite) mid-rebase via a real conflicting history.
    git(repo, ["checkout", "-b", "feature"]);
    await writeFile(path.join(repo, "conflict.txt"), "feature version\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feature change"]);
    git(repo, ["checkout", "main"]);
    await writeFile(path.join(repo, "conflict.txt"), "main version\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "main change"]);
    const r = gitTry(repo, ["rebase", "feature"]);
    assert.notEqual(r.status, 0, "sanity: this rebase is expected to conflict");
    const rebaseMergePath = git(repo, ["rev-parse", "--git-path", "rebase-merge"]).trim();
    const wedgedPath = path.resolve(repo, rebaseMergePath);
    assert.ok(existsSync(wedgedPath), "sanity: the PARENT repo is really wedged mid-rebase");

    await runSync(homes[0]!, ["--dir", repo]);

    assert.ok(existsSync(wedgedPath), "the parent repo's rebase state must be COMPLETELY UNTOUCHED");
  } finally {
    await cleanup();
    await rm(repo, { recursive: true, force: true });
  }
});

test("sync: FINDING 2 regression — an authoring-only full sync reports pulled:0 and never lists its own committed doc as incoming", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    await writeBoardDoc(topo.a, "notes/self-authored", {
      frontmatter: { type: "Note", title: "Self authored", actor: "mike" },
      body: "# x\n",
    });

    const result = await runSync(homes[0]!, ["--dir", topo.a.root]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.match(result.out, /committed: 1/);
    assert.match(result.out, /pushed: 1/);
    assert.match(result.out, /pulled: 0/);
    assert.ok(!result.out.includes("notes/self-authored"), "the self-authored doc must never appear as its own incoming");

    // Direct unit coverage of the underlying primitive too: diffing origin/board against ITSELF
    // (nothing fetched) always yields an empty result, regardless of local commit history.
    assert.deepEqual(originDocsBetween(topo.a.board, "HEAD", "HEAD"), []);
    assert.deepEqual(originDocsBetween(topo.a.board, null, "HEAD"), []);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: the central happy path — a genuine local commit AND a real remote doc both land in one full sync, correctly attributed", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    // Replicates divergeDifferentDoc's shape (A edits+pushes tasks/seed-one; B has an unpushed
    // local commit on the DIFFERENT tasks/seed-two — no content conflict) WITHOUT that fixture's
    // own trailing `fetchBoard(topo.b)` call — that fetch would let B "already know" about A's
    // push BEFORE sync() ever runs, making sync's own fetch a no-op and defeating the point of this
    // test: THIS sync call's own fetch must be what pulls tasks/seed-one in.
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# tasks/seed-one\n\nchanged by A\n" });
    commitBoard(topo.a, "board: A edits tasks/seed-one", { author: { name: "alice", email: "alice@example.invalid" } });
    pushBoard(topo.a);

    await modifyBoardDoc(topo.b, "tasks/seed-two", { body: "# tasks/seed-two\n\nchanged by B\n" });
    commitBoard(topo.b, "board: B edits tasks/seed-two", { author: { name: "bob", email: "bob@example.invalid" } });

    // B ALSO has a genuinely NEW, uncommitted doc — THIS sync run's own commit step must create it.
    await writeBoardDoc(topo.b, "notes/b-own", {
      frontmatter: { type: "Note", title: "B's own note", actor: "brian" },
      body: "# hi\n",
    });

    const result = await runSync(homes[0]!, ["--dir", topo.b.root]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.match(result.out, /committed: 1/, "only notes/b-own is NEW this run");
    assert.match(result.out, /pushed: 2/, "notes/b-own PLUS the pre-existing unpushed tasks/seed-two commit");
    assert.match(result.out, /pulled: 1/, "only tasks/seed-one arrived from origin");
    assert.match(result.out, /actor: brian/, "the local commit's own actor");
    assert.match(result.out, /tasks\/seed-one/, "the real incoming doc");
    assert.ok(!result.out.includes("notes/b-own"), "B's own new doc must not appear as incoming");
    assert.ok(!result.out.includes("tasks/seed-two"), "B's PRE-EXISTING committed doc must not appear as incoming either");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a raw-edited document with invalid frontmatter holds everything outgoing — named, nothing committed or pushed, files untouched — while incoming still arrives", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-two", { body: "# tasks/seed-two\n\nchanged by A\n" });
    commitBoard(topo.a, "board: A edits tasks/seed-two", { author: { name: "alice", email: "alice@example.invalid" } });
    pushBoard(topo.a);
    const originBefore = originBoardHead(topo);
    // An agent's plain file writes: an unquoted ': ' in a title is invalid YAML (one new file, one edit).
    const badNew = "---\ntype: Note\ntitle: Import bundles: archive upload\n---\nbody\n";
    const badEdit = "---\ntype: Task\ntitle: Seed one: broken\n---\nB's edit\n";
    await mkdir(path.join(topo.b.board, "notes", "deep"), { recursive: true });
    await writeFile(path.join(topo.b.board, "notes", "deep", "bad[1].md"), badNew);
    await writeFile(path.join(topo.b.board, "tasks", "seed-one.md"), badEdit);
    await writeBoardDoc(topo.b, "notes/fine", { frontmatter: { type: "Note", title: "Fine", actor: "brian" }, body: "# ok\n" });
    const headBefore = boardHead(topo.b);

    const result = await runSync(homes[0]!, ["--dir", topo.b.root, "--json"]);
    assert.equal(result.err?.code, "CONFLICT", "a held document needs the writer: exit 5");
    assert.match(result.err!.message, /invalid frontmatter \(notes\/deep\/bad\[1\], tasks\/seed-one\); nothing was published/);
    assert.match(result.err!.help ?? "", /quote any value that contains ': '/);
    const receipt = JSON.parse(result.out) as { held: number; pulled: number; held_documents: { id: string; reason: string }[] };
    assert.equal(receipt.held, 2);
    assert.deepEqual(receipt.held_documents.map((row) => [row.id, row.reason]), [
      ["notes/deep/bad[1]", "malformed_frontmatter"],
      ["tasks/seed-one", "malformed_frontmatter"],
    ]);
    assert.equal(receipt.pulled, 1, "the teammate's edit to another document still arrived");
    assert.equal(originBoardHead(topo), originBefore, "nothing reached origin/board");
    assert.notEqual(boardHead(topo.b), headBefore, "the board fast-forwarded");
    assert.equal(git(topo.b.board, ["log", "--format=%an", "-1"]).trim(), "alice", "no local commit was made");
    assert.equal(await readBoardFile(topo.b, "notes/deep/bad[1].md"), badNew, "the writer's bytes stay untouched");
    assert.equal(await readBoardFile(topo.b, "tasks/seed-one.md"), badEdit);
    assert.match(await readBoardFile(topo.b, "notes/fine.md"), /Fine/, "the valid edit waits, uncommitted, for the next sync");

    // Fixed: the next sync publishes everything that waited.
    await writeFile(path.join(topo.b.board, "notes", "deep", "bad[1].md"), badNew.replace("Import bundles: archive upload", "'Import bundles: archive upload'"));
    await writeFile(path.join(topo.b.board, "tasks", "seed-one.md"), badEdit.replace("Seed one: broken", "'Seed one: fixed'"));
    const fixed = await runSync(homes[0]!, ["--dir", topo.b.root]);
    assert.equal(fixed.err, undefined, fixed.err?.message);
    const published = git(topo.origin, ["ls-tree", "-r", "--name-only", BOARD_BRANCH]);
    assert.ok(published.includes("notes/deep/bad[1].md") && published.includes("notes/fine.md"));
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a malformed document already in an unpushed local commit is held — nothing is pushed until a fix is committed on top", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    // A hand-made commit, or one an older client could not push.
    await writeFile(path.join(topo.b.board, "notes", "bad.md"), "---\ntype: Note\ntitle: Import: archive upload\n---\nx\n");
    commitBoard(topo.b, "manual commit", { author: { name: "bob", email: "bob@example.invalid" } });
    const before = originBoardHead(topo);

    const held = await runSync(homes[0]!, ["--dir", topo.b.root, "--json"]);
    assert.equal(held.err?.code, "CONFLICT");
    assert.match(held.err!.message, /invalid frontmatter \(notes\/bad\)/);
    assert.match((JSON.parse(held.out) as { sync: string }).sync, /local commits carry these documents/);
    assert.equal(originBoardHead(topo), before, "nothing was pushed");

    await writeFile(path.join(topo.b.board, "notes", "bad.md"), "---\ntype: Note\ntitle: 'Import: archive upload'\n---\nx\n");
    const fixed = await runSync(homes[0]!, ["--dir", topo.b.root]);
    assert.equal(fixed.err, undefined, fixed.err?.message);
    assert.match(git(topo.origin, ["show", `${BOARD_BRANCH}:notes/bad.md`]), /'Import: archive upload'/);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a held edit whose path a teammate also changed is never overwritten — the board is not pulled", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    await modifyBoardDoc(topo.a, "tasks/seed-one", { body: "# tasks/seed-one\n\nchanged by A\n" });
    commitBoard(topo.a, "board: A edits tasks/seed-one", { author: { name: "alice", email: "alice@example.invalid" } });
    pushBoard(topo.a);
    const badEdit = "---\ntype: Task\ntitle: Seed one: broken\n---\nB's edit\n";
    await writeFile(path.join(topo.b.board, "tasks", "seed-one.md"), badEdit);
    const headBefore = boardHead(topo.b);

    const result = await runSync(homes[0]!, ["--dir", topo.b.root, "--json"]);
    assert.equal(result.err?.code, "CONFLICT");
    const receipt = JSON.parse(result.out) as { pull?: string };
    assert.match(receipt.pull ?? "", /not pulled \(dirty\)/);
    assert.equal(boardHead(topo.b), headBefore);
    assert.equal(await readBoardFile(topo.b, "tasks/seed-one.md"), badEdit, "the writer's bytes are never replaced");
    assert.ok(!isMidRebase(topo.b));
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: FINDING 3 — a commit that lands, then a fetch failure, still gets the safety framing + an honest cache write (stranded-commit path)", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    // B is already provisioned (the topology's default) — break its origin AFTER provisioning, so
    // THIS run's commit step (purely local) still succeeds, and only the fetch/rebase step fails.
    // provisionBoardWorktree short-circuits to "already" for an already-provisioned worktree
    // WITHOUT re-fetching, so the broken URL is never touched until fetchRebase's own throwing fetch.
    const badOrigin = "/nonexistent-origin-path-xyz";
    git(topo.b.root, ["remote", "set-url", "origin", badOrigin]);
    await writeBoardDoc(topo.b, "notes/stranded", {
      frontmatter: { type: "Note", title: "Stranded", actor: "brian" },
      body: "# x\n",
    });

    const before = boardHead(topo.b);
    const result = await runSync(homes[0]!, ["--dir", topo.b.root]);
    assert.ok(result.err, "expected a thrown CliError");
    assert.match(result.err!.message, /Committed to the board locally. Your work is saved/);
    const after = boardHead(topo.b);
    assert.notEqual(after, before, "the commit genuinely landed locally despite the fetch failure");

    // The cache was written with honest (post-commit) backstop counts BEFORE the throw.
    const key = bundleKey({ remoteUrl: badOrigin, subpath: "", checkoutRoot: topo.b.board });
    const state = await readSyncState(key, homes[0]!);
    assert.ok(state.cache, "cache was written despite the thrown error");
    assert.equal(state.cache!.unpushedCount, 1, "the stranded commit is honestly reflected as unpushed");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

// ── review round 2: wrong-target-git-operation regressions ─────────────────────

test("sync: an independent NESTED git repo at .agentstate-lite is NEVER healed — its in-progress rebase survives (round-2 finding 1)", async () => {
  const outer = await mkdtemp(path.join(tmpdir(), "agentstate-lite-sync-nested-"));
  try {
    const idc = ["-c", "user.name=t", "-c", "user.email=t@t.test"];
    // Outer project repo (no board anywhere).
    git(outer, ["init", "-q", "-b", "main"]);
    await writeFile(path.join(outer, "README.md"), "outer\n");
    git(outer, [...idc, "add", "-A"]);
    git(outer, [...idc, "commit", "-q", "-m", "outer initial"]);

    // An UNRELATED standalone repo squatting at exactly `.agentstate-lite` (its own `git init`,
    // NOT a linked board worktree), wedged mid-rebase with a real conflict.
    const nested = path.join(outer, ".agentstate-lite");
    await mkdir(nested);
    git(nested, ["init", "-q", "-b", "main"]);
    await writeFile(path.join(nested, "a.txt"), "one\n");
    git(nested, [...idc, "add", "-A"]);
    git(nested, [...idc, "commit", "-q", "-m", "base"]);
    git(nested, ["checkout", "-q", "-b", "feature"]);
    await writeFile(path.join(nested, "a.txt"), "two\n");
    git(nested, [...idc, "commit", "-q", "-am", "feature change"]);
    git(nested, ["checkout", "-q", "main"]);
    await writeFile(path.join(nested, "a.txt"), "three\n");
    git(nested, [...idc, "commit", "-q", "-am", "main change"]);
    git(nested, ["checkout", "-q", "feature"]);
    const rebase = gitTry(nested, [...idc, "rebase", "main"]);
    assert.notEqual(rebase.status, 0, "sanity: the nested repo's rebase stopped on a conflict");
    const rebaseState = path.join(nested, ".git", "rebase-merge");
    assert.ok(existsSync(rebaseState), "sanity: the nested repo is genuinely mid-rebase");
    const wedgedHead = gitTry(nested, ["rev-parse", "HEAD"]).stdout.trim();

    // sync in the OUTER repo: must not touch the nested repo, and reports nothing to sync.
    const { homes, cleanup } = await tempHomes(1);
    try {
      const result = await runSync(homes[0]!, ["--dir", outer]);
      assert.equal(result.err, undefined, result.err?.message);
      assert.match(result.out, /nothing to sync/);
      assert.ok(existsSync(rebaseState), "the nested repo's in-progress rebase is UNTOUCHED");
      assert.equal(gitTry(nested, ["rev-parse", "HEAD"]).stdout.trim(), wedgedHead, "nested HEAD unmoved");
    } finally {
      await cleanup();
    }
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

// ── PR#13 review item 4: per-CLONE state keying (same origin, same machine, ONE HOME) ───────────

test("sync: cross-clone isolation — clone A's clean sync must NOT erase clone B's stranded-unpushed backstop state (one origin, ONE HOME)", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const home = homes[0]!; // ONE home — the same-machine multi-clone shape (agent worktrees) the bug lived in
  try {
    // B strands TWO committed-but-unpushed board commits: a rejecting pre-receive hook on origin
    // makes B's full sync fail at the push step — the exact empirical PR#13 shape ("clone B had 2
    // stranded unpushed commits; cache unpushed: 2").
    await modifyBoardDoc(topo.b, "tasks/seed-one", { body: "# Seed one\n\nB's first stranded edit\n" });
    commitBoard(topo.b, "board: B edit one");
    await modifyBoardDoc(topo.b, "tasks/seed-two", { body: "# Seed two\n\nB's second stranded edit\n" });
    commitBoard(topo.b, "board: B edit two");
    const hookPath = path.join(topo.origin, "hooks", "pre-receive");
    await writeFile(hookPath, "#!/bin/sh\necho 'rejecting all pushes (test fixture)' >&2\nexit 1\n", { mode: 0o755 });
    const bResult = await runSync(home, ["--dir", topo.b.root]);
    assert.ok(bResult.err, "B's push was rejected — the commits are genuinely stranded");

    const keyB = bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.b.board });
    const bBefore = await readSyncState(keyB, home);
    assert.equal(bBefore.cache?.unpushedCount, 2, "B's backstop honestly records the 2 stranded commits");
    const bCursor = bBefore.cursor?.token;
    assert.equal(bCursor, boardHead(topo.b), "B's cursor is B's OWN board HEAD");

    // A's CLEAN sync under the SAME home (hook removed first, so A is genuinely clean end to end).
    await rm(hookPath);
    const aResult = await runSync(home, ["--dir", topo.a.root]);
    assert.equal(aResult.err, undefined, aResult.err?.message);
    assert.equal(aResult.out, `sync: already up to date\n${envelopeToon("git")}`);

    // A got its OWN state file under its OWN key…
    const keyA = bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.a.board });
    assert.notEqual(keyA, keyB, "same origin, same machine, two clones → two keys (the fix)");
    const aState = await readSyncState(keyA, home);
    assert.equal(aState.cache?.unpushedCount, 0, "A's own state is honestly clean");

    // …and the bug's exact target case: B's stranded state SURVIVED A's clean sync.
    const bAfter = await readSyncState(keyB, home);
    assert.equal(bAfter.cache?.unpushedCount, 2, "B's 'unpushed: 2' backstop survives A's clean sync");
    assert.equal(bAfter.cursor?.token, bCursor, "B's cursor untouched by A's sync");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: same-clone key stability — syncs from the repo root, a subdirectory, and inside the board worktree all reuse ONE state file", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const home = homes[0]!;
  try {
    const first = await runSync(home, ["--dir", topo.a.root]);
    assert.equal(first.err, undefined, first.err?.message);
    const stateFiles = async () => (await readdir(syncStateDir(home))).filter((f) => f.endsWith(".json")).sort();
    const afterFirst = await stateFiles();
    assert.equal(afterFirst.length, 1, "one clone → one state file");

    // Different invocation directories inside the SAME clone must derive the SAME key: the repo
    // root, a plain subdirectory, and the board-interior retarget path all resolve one board.
    const fromSubdir = await runSync(home, ["--dir", path.join(topo.a.root, "src")]);
    assert.equal(fromSubdir.err, undefined, fromSubdir.err?.message);
    const fromBoardInterior = await runSync(home, ["--dir", topo.a.board]);
    assert.equal(fromBoardInterior.err, undefined, fromBoardInterior.err?.message);
    assert.deepEqual(await stateFiles(), afterFirst, "no second state file ever appeared for this clone");

    // And the file is readable under the key sync derives: remote + THIS checkout's board root.
    const key = bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.a.board });
    const state = await readSyncState(key, home);
    assert.equal(state.cursor?.token, boardHead(topo.a), "cursor persisted and re-read under the stable per-clone key");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: a dangling stored cursor under the per-clone key still re-anchors with the HONEST note through the real sync flow", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  const home = homes[0]!;
  try {
    // Plant the cursor under the SAME key sync derives — if resolveBundleKey and this key ever
    // disagreed, sync would silently fall back to the first-sync baseline (no note) and this fails.
    const key = bundleKey({ remoteUrl: topo.origin, subpath: "", checkoutRoot: topo.a.board });
    const dangling = await danglingCursorSha(topo.a);
    await writeCursor(key, { tier: "git", token: dangling }, home);

    const result = await runSync(home, ["--dir", topo.a.root]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.match(result.out, /delta unavailable \(history rewritten or repositioned\)/, "the honest re-anchor note reaches the receipt");

    const state = await readSyncState(key, home);
    assert.equal(state.cursor?.token, boardHead(topo.a), "cursor re-anchored to HEAD");
    assert.equal(state.cache?.note, REANCHOR_NOTE);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: run from INSIDE the board worktree retargets to the enclosing project and just works (round-2 finding 2)", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    await writeBoardDoc(topo.a, "notes/from-inside", { frontmatter: { type: "Note", title: "From inside", actor: "brian" }, body: "# x\n" });

    // `--dir` pointed AT the board worktree itself — where an agent sits right after
    // `doc write --dir .agentstate-lite`. Previously: RUNTIME with a leaked doubled path.
    const result = await runSync(homes[0]!, ["--dir", topo.a.board]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.match(result.out, /committed: 1/);
    assert.match(result.out, /pushed: 1/);
    assert.equal(gitTry(topo.a.board, ["status", "--porcelain"]).stdout, "", "board worktree clean after the sync");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

// ── worktree portability + loud provisioning (2026-07-08 field finding + rider 2) ──────────────
//
// decisions/board-branch-sync rider 2 (binding): "provisioning is detection-gated and loud … says
// so in structured output — never a silent git mutation." These tests pin the exact announcement
// strings sync's envelope must carry whenever provisioning itself did something, and prove the
// mount-move field finding (a sandbox/devcontainer remount snaps a board worktree's ABSOLUTE
// pointers) self-repairs end-to-end through the REAL `sync()` entry point — not just the
// lower-level `provisionBoardWorktree` unit covered in git-porcelain.test.ts.

test("sync: loud provisioning — a fresh unprovisioned clone's FIRST sync announces 'provisioned', never silently", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const { homes, cleanup } = await tempHomes(1);
  try {
    const result = await runSync(homes[0]!, ["--dir", topo.a.root]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.ok(
      /provisioned: .*\.superbee — materialized from origin\/board/.test(result.out),
      `expected the provisioned announcement in: ${result.out}`,
    );
    // A fresh clone with nothing else pending still hits the "already up to date" shortcut — the
    // very regression this rider closes (previously: a bare 'sync: already up to date', silent
    // about the provisioning that just happened).
    assert.match(result.out, /sync: already up to date/);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: loud provisioning — THE MOUNT-MOVE FIELD FINDING end-to-end — a moved/remounted repo self-repairs through the REAL sync() entry point and announces 'repaired'", async () => {
  // provision:true — the harness's own raw `worktree add` (no relative-paths config) writes
  // ABSOLUTE pointers, reproducing the pre-2.48-shaped state a sandbox/CI/devcontainer mount-move
  // breaks (empirically verified live, board task sync-worktree-portability).
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(2);
  try {
    const staleGitFile = (await readFile(path.join(topo.a.board, ".git"), "utf8")).trim();
    const stalePointer = staleGitFile.replace(/^gitdir:\s*/, "");
    assert.equal(path.isAbsolute(stalePointer), true, "precondition: the harness's own provisioning wrote ABSOLUTE pointers");

    const movedRoot = path.join(path.dirname(topo.a.root), `moved-${path.basename(topo.a.root)}`);
    await rename(topo.a.root, movedRoot);
    const movedBoard = path.join(movedRoot, BUNDLE_DIR);

    // Plant a genuine local change BEFORE syncing, so a clean run through the repaired worktree
    // proves it is fully FUNCTIONAL (commit + push), not merely self-consistent.
    await cliDocWrite(movedBoard, "notes/post-move", [
      "--type",
      "Note",
      "--title",
      "Post-move",
      "--body",
      "# hi\n",
      "--actor",
      "human:mike",
    ]);

    const result = await runSync(homes[0]!, ["--dir", movedRoot]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.ok(
      /repaired: .*\.superbee — worktree pointers repaired/.test(result.out),
      `expected the repaired announcement in: ${result.out}`,
    );
    assert.match(result.out, /committed: 1/);
    assert.match(result.out, /pushed: 1/);

    // End-to-end, the OTHER side: B (never moved) picks up the repaired-and-pushed doc via an
    // ordinary pull-only sync — proving the repaired worktree's push genuinely reached origin.
    const b = await runSync(homes[1]!, ["--dir", topo.b.root, "--pull-only"]);
    assert.equal(b.err, undefined, b.err?.message);
    assert.match(b.out, /pulled: 1/);
    assert.match(b.out, /notes\/post-move/);

    // And the repaired worktree is usable by ordinary git too, not just this CLI.
    assert.equal(gitTry(movedBoard, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(), "board");

    // Steady-state re-run from the (now healthy) moved location: NEITHER announcement key appears.
    const again = await runSync(homes[0]!, ["--dir", movedRoot]);
    assert.equal(again.out, `sync: already up to date\n${envelopeToon("git")}`, "no provisioned/repaired key on a steady-state re-run");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: moved/remounted repo still repairs when invoked from INSIDE the stale board checkout", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  let movedRoot: string | undefined;
  try {
    movedRoot = path.join(path.dirname(topo.a.root), `moved-${path.basename(topo.a.root)}`);
    await rename(topo.a.root, movedRoot);
    const movedBoard = path.join(movedRoot, BUNDLE_DIR);

    const result = await runSync(homes[0]!, ["--dir", movedBoard]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.ok(
      /repaired: .*\.superbee — worktree pointers repaired/.test(result.out),
      `expected repair announcement instead of a false empty state: ${result.out}`,
    );
    assert.match(result.out, /sync: already up to date/);
    assert.equal(gitTry(movedBoard, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(), "board");
  } finally {
    await cleanup();
    if (movedRoot) await rm(movedRoot, { recursive: true, force: true });
    await topo.cleanup();
  }
});

test("sync: steady state carries NEITHER 'provisioned' NOR 'repaired' — an already-healthy worktree's sync stays exactly 'sync: already up to date'", async () => {
  const topo = await makeTwoCloneTopology(); // provision:true, healthy pointers, no move
  const { homes, cleanup } = await tempHomes(1);
  try {
    const result = await runSync(homes[0]!, ["--dir", topo.a.root]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.equal(result.out, `sync: already up to date\n${envelopeToon("git")}`);
    assert.ok(!result.out.includes("provisioned:"));
    assert.ok(!result.out.includes("repaired:"));
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

// ── review round 2 (post cold-review), gap #4: loud provisioning on the OTHER two entry points ─

test("sync: loud provisioning — a fresh unprovisioned clone's FIRST `--pull-only` run ALSO announces 'provisioned' (not just the full-sync path)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const { homes, cleanup } = await tempHomes(1);
  try {
    const result = await runSync(homes[0]!, ["--dir", topo.a.root, "--pull-only"]);
    assert.equal(result.err, undefined, result.err?.message);
    assert.ok(
      /provisioned: .*\.superbee — materialized from origin\/board/.test(result.out),
      `expected the provisioned announcement in: ${result.out}`,
    );
    assert.match(result.out, /sync: already up to date/);
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: loud provisioning — a FRESH provision followed by a broken-origin failure still carries 'provisioned' in the thrown error's details (AUTH_REQUIRED)", async () => {
  const topo = await makeTwoCloneTopology({ provision: false });
  const { homes, cleanup } = await tempHomes(1);
  try {
    // Break origin AFTER the initial clone already fetched refs/remotes/origin/board (mirrors
    // FINDING 3's own technique): provisioning succeeds from that pre-fetched local ref (needs no
    // network), but STEP 3's own `fetch` inside fetchBoard then fails for real.
    git(topo.a.root, ["remote", "set-url", "origin", "/nonexistent-origin-xyz"]);
    const result = await runSync(homes[0]!, ["--dir", topo.a.root]);
    assert.ok(result.err, "expected a thrown CliError");
    assert.equal(result.err!.code, "AUTH_REQUIRED");
    assert.equal(
      result.err!.details?.provisioned,
      `${topo.a.board} — materialized from origin/board`,
      "the fresh provision is announced even though the run ultimately failed",
    );
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});

test("sync: THE HEAL-ORDERING EDGE — a repaired worktree that was ALSO wedged mid-rebase gets healed before the commit/pull step, converging cleanly instead of failing on 'rebase already in progress'", async () => {
  const topo = await makeTwoCloneTopology();
  const { homes, cleanup } = await tempHomes(1);
  try {
    // Wedge B mid-rebase on a genuine same-doc conflict (tasks/seed-one), THEN move the entire
    // repo — reproducing a worse-case composite: `healStaleRebaseBeforeProvisioning`'s entry-heal
    // (STEP 0) correctly SKIPS this worktree at entry (its stale pointers make repoTopLevel(...)
    // resolve to nothing, reading as "not a linked worktree yet" rather than "wedged") — so without
    // the heal-ordering fix, provisioning's own repair would fix the POINTERS but leave the wedge
    // behind, and the next `git rebase` attempt would fail outright ("a rebase is already in
    // progress") instead of cleanly reaching the converging conflict mechanic.
    const div = await wedgeMidRebase(topo);
    assert.ok(isMidRebase(topo.b), "sanity: genuinely wedged before the move");

    const movedRoot = path.join(path.dirname(topo.b.root), `moved-${path.basename(topo.b.root)}`);
    await rename(topo.b.root, movedRoot);
    const movedBoard = path.join(movedRoot, BUNDLE_DIR);

    const result = await runSync(homes[0]!, ["--dir", movedRoot]);
    // The healed wedge lets STEP 3 start a FRESH rebase, which re-hits the SAME same-doc conflict —
    // resolved by the CONVERGING mechanic (U3b), a clean CONFLICT(5) terminal, never a raw
    // "rebase already in progress" RUNTIME failure.
    assert.ok(result.err, "expected the converging CONFLICT terminal");
    assert.equal(result.err!.code, "CONFLICT");
    assert.ok(result.err!.message.includes(div.docId), result.err!.message);
    // Loud provisioning still applies on this (error) path too — rider 2 is not receipt-only.
    assert.equal(result.err!.details?.repaired, `${movedBoard} — worktree pointers repaired`);

    // And the heal genuinely ran: the worktree is no longer wedged mid-rebase.
    const movedRepo: BoardRepo = { name: "B-moved", root: movedRoot, board: movedBoard };
    assert.equal(isMidRebase(movedRepo), false, "the wedge was healed before the pull step reached it");
  } finally {
    await cleanup();
    await topo.cleanup();
  }
});
