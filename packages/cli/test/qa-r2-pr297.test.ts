import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  attempt, bulkHost, bulkIds, deletes, fails, fileOf, harness, ok, readFileOrNull,
  rowFor, rowsOf, writeDoc, type H, type Outcome,
} from "./support/sync-delete.js";

const HOUR = 3600 * 1000;
const held = (r: Outcome) => rowsOf(r.receipt).filter((row) => row.reason === "bulk_deletion").map((row) => row.id);
const hold = (r: Outcome) => r.receipt?.deletions_held as { count: number; accept_mismatch?: string; confirmation_required: { token: string; agent_instruction: string; command_for_person: string } } | undefined;
/** The token the hold printed: what an agent runs only after the person confirms. */
const tokenOf = (r: Outcome) => hold(r)!.confirmation_required.token;
const all23 = () => ["notes/alpha", "notes/beta", "projects/2026/plan", ...bulkIds(20)];

// Freeze both sides of the comparison: new Date() stamps acknowledgements,
// while Date.now() evaluates their age. Only the Date clock is mocked.
for (const [name, elapsed, shouldHold] of [
  ["W1 within the day", HOUR, true],
  ["W2 exactly at expiry", 24 * HOUR, false],
  ["W3 just before expiry", 24 * HOUR - 1, true],
  ["W4 after the clock rolls back", -48 * HOUR, true],
] as const) {
  test(name + ": cumulative delete window", async (t) => {
    const h = await harness(bulkHost(20));
    const start = Date.now() + 48 * HOUR;
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const first = all23().slice(0, 7);
    const second = all23().slice(7, 14);
    for (const id of first) await unlink(fileOf(h, id));
    await ok(h);
    assert.deepEqual(h.host.applied.slice().sort(), first.sort());
    h.host.writes.length = 0;
    t.mock.timers.setTime(start + elapsed);
    for (const id of second) await unlink(fileOf(h, id));
    const result = await attempt(h);
    assert.deepEqual(held(result).sort(), shouldHold ? second : []);
    assert.equal(result.ok ? "sent" : result.error.code, shouldHold ? "CONFLICT" : "sent");
    assert.equal(deletes(h).length, shouldHold ? 0 : second.length);
    for (const id of second) assert.equal(h.host.docs.has(id), shouldHold, id);
  });
}

test("L1 laundering by dilution: add as many new files, sync, then delete every original in one scan", async () => {
  const h = await harness(bulkHost(20));
  for (let i = 0; i < 23; i += 1) await writeDoc(h, `junk/j${i}`, `J${i}`, "junk\n");
  await ok(h);
  for (const id of all23()) await unlink(fileOf(h, id));
  const r = await attempt(h);
  console.log(`# L1 after committing 23 new files, deleting all 23 originals: held=${held(r).length} deletes sent=${deletes(h).length} originals left on host=${all23().filter((id) => h.host.docs.has(id)).length}`);
  assert.equal(held(r).length, 23, "files created within the window never join the baseline");
});

test("L2 laundering by delete-then-recreate of the same ids: does re-creating reset the count?", async () => {
  const h = await harness(bulkHost(20));
  const ids = bulkIds(20);
  const saved = new Map<string, string>();
  for (const id of ids.slice(0, 7)) { saved.set(id, (await readFileOrNull(h, id))!); await unlink(fileOf(h, id)); }
  await ok(h);
  for (const [id, bytes] of saved) await writeFile(fileOf(h, id), bytes);
  await ok(h);
  let deleted = 7;
  const rounds: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    const batch = ids.slice(7 + round * 5, 12 + round * 5);
    for (const id of batch) await unlink(fileOf(h, id));
    const r = await attempt(h);
    rounds.push(held(r).length);
    if (held(r).length === 0) deleted += batch.length;
  }
  console.log(`# L2 recreate 7 then delete 5 per sync: held per round=${JSON.stringify(rounds)}; host holds ${h.host.docs.size}`);
});

test("R1 moving 12 of 15 creates the new files and keeps the originals held across sync", async () => {
  const h = await harness(bulkHost(12));
  await mkdir(path.join(h.folder, "moved"), { recursive: true });
  for (const id of bulkIds(12)) {
    const bytes = (await readFileOrNull(h, id))!;
    await unlink(fileOf(h, id));
    await writeFile(path.join(h.folder, `moved/${path.basename(id)}.md`), bytes);
  }
  const originals = bulkIds(12);
  const moved = originals.map(id => "moved/" + path.basename(id));
  for (let pass = 0; pass < 2; pass++) {
    const result = await attempt(h);
    assert.deepEqual(held(result).sort(), originals);
    assert.equal(deletes(h).length, 0);
    assert.deepEqual(h.host.applied.slice().sort(), moved);
    for (const id of originals) assert.ok(h.host.docs.has(id), id);
  }
});

test("R2 mixing: 4 renames + 4 deletes of 15 are 8 deletions: held", async () => {
  const h = await harness(bulkHost(12));
  await mkdir(path.join(h.folder, "moved"), { recursive: true });
  for (const id of bulkIds(4)) {
    const bytes = (await readFileOrNull(h, id))!;
    await unlink(fileOf(h, id));
    await writeFile(path.join(h.folder, `moved/${path.basename(id)}.md`), bytes);
  }
  for (const id of bulkIds(8).slice(4)) await unlink(fileOf(h, id));
  const r = await attempt(h);
  assert.equal(held(r).length, 8);
  assert.equal(deletes(h).length, 0);
});

test("A1 accept with a wrong count (lower, higher, zero, junk) accepts nothing", async () => {
  const h = await harness(bulkHost(9));
  for (const id of bulkIds(9)) await unlink(fileOf(h, id));
  const first = await fails(h);
  const digest = tokenOf(first).split(":")[1]!;
  for (const n of [`8:${digest}`, `10:${digest}`, "9:000000000000", `23:${digest}`]) {
    const r = await attempt(h, ["--accept-deletes", n]);
    assert.ok(hold(r)?.accept_mismatch, `n=${n}`);
  }
  for (const n of ["0", "-1", "9x", "09", " 9", "9", `09:${digest}`, `9:${digest}0`]) {
    const r = await attempt(h, ["--accept-deletes", n]);
    assert.equal(r.ok, false, `n=${n}`);
  }
  assert.equal(deletes(h).length, 0);
});

test("A2 accept binds the held set: hold 9, restore one by hand, delete another, the old token accepts nothing", async () => {
  const h = await harness(bulkHost(12));
  const ids = bulkIds(12);
  const bytes = (await readFileOrNull(h, ids[0]!))!;
  for (const id of ids.slice(0, 9)) await unlink(fileOf(h, id));
  const first = await attempt(h);
  const shown = held(first);
  await writeFile(fileOf(h, ids[0]!), bytes);
  await unlink(fileOf(h, ids[9]!));
  const a = await attempt(h, ["--accept-deletes", tokenOf(first)]);
  const sent = deletes(h).map((c) => String(c.body.documentId));
  const unseen = sent.filter((id) => !shown.includes(id));
  console.log(`# A2 accept 9 after the set changed: ok=${a.ok} sent=${sent.length} never shown as held=${JSON.stringify(unseen)}`);
  assert.ok(hold(a)?.accept_mismatch, "R1/N3: a different set of the same count is refused");
  assert.deepEqual(sent, []);
});

test("A3 accept on a sync with no hold does nothing, and is not remembered for a later hold", async () => {
  const h = await harness(bulkHost(9));
  await ok(h, ["--accept-deletes", "9:000000000000"]);
  for (const id of bulkIds(9)) await unlink(fileOf(h, id));
  const r = await attempt(h);
  assert.equal(held(r).length, 9);
});

test("A4 after accepting, the window restarts: a further mass delete is held again", async () => {
  const h = await harness(bulkHost(20));
  const ids = all23();
  for (const id of ids.slice(0, 12)) await unlink(fileOf(h, id));
  const heldRun = await fails(h);
  await ok(h, ["--accept-deletes", tokenOf(heldRun)]);
  for (const id of ids.slice(12, 18)) await unlink(fileOf(h, id));
  const r = await attempt(h);
  assert.equal(held(r).length, 6, "6 of 11 remaining is more than half");
});

test("P1 restore after a partial push: quota stops after the first delete; --restore-deletes puts back only what never left", async () => {
  const h = await harness(bulkHost(4));
  let admitted = 0;
  h.host.hook = (call) => (call.route === "delete" && admitted++ >= 1 ? { kind: "respond", status: 429, body: { error: { code: "request_capacity", scope: "bundle", message: "q", retryable: false, writeState: "not_applied" } } } : undefined);
  for (const id of ["notes/alpha", "notes/beta", "projects/2026/plan"]) await unlink(fileOf(h, id));
  await fails(h);
  h.host.hook = undefined;
  const gone = ["notes/alpha", "notes/beta", "projects/2026/plan"].filter((id) => !h.host.docs.has(id));
  const r = await ok(h, ["--restore-deletes"]);
  const files = await Promise.all(["notes/alpha", "notes/beta", "projects/2026/plan"].map(async (id) => [id, (await readFileOrNull(h, id)) !== null] as const));
  const after = await attempt(h);
  console.log(`# P1 deleted on host=${JSON.stringify(gone)} restored=${r.restored} files=${JSON.stringify(files)}; next sync=${after.ok ? after.receipt.status : after.error.code} rows=${JSON.stringify(rowsOf(after.receipt).map((x) => [x.id, x.state, x.reason]))}`);
  for (const [id, present] of files) assert.equal(present, !gone.includes(id), `${id}: a restored file must be exactly one still on the host`);
  assert.equal(after.ok && after.receipt.status, "up_to_date");
  assert.equal(deletes(h).length, 2, "restored deletes are never sent later");
});

test("P2 restore after a lost answer (in flight): the maybe-sent delete is not restored; sync settles it", async () => {
  const h = await harness();
  h.host.hook = (call) => (call.route === "delete" ? { kind: "apply-then-drop" } : call.route === "outcome" ? { kind: "drop" } : undefined);
  await unlink(fileOf(h, "notes/alpha"));
  await fails(h);
  h.host.hook = undefined;
  const r = await ok(h, ["--restore-deletes"]);
  assert.equal(r.restored, 0);
  const s = await ok(h);
  assert.equal(rowFor(s, "notes/alpha")?.reason, "deleted");
  assert.equal(await readFileOrNull(h, "notes/alpha"), null);
});

test("P3 restore never overwrites a file written meanwhile", async () => {
  const h = await harness(bulkHost(9));
  for (const id of bulkIds(9)) await unlink(fileOf(h, id));
  await fails(h);
  await writeDoc(h, "bulk/n00", "Mine", "new content\n");
  await ok(h, ["--restore-deletes"]);
  assert.match((await readFileOrNull(h, "bulk/n00"))!, /new content/);
});

test("C1 a hold and a second sync process: accept blocked in flight, a concurrent restore and sync are sync_busy; state is consistent", async () => {
  const h = await harness(bulkHost(9));
  for (const id of bulkIds(9)) await unlink(fileOf(h, id));
  const heldRun = await fails(h);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const inFlight = new Promise<void>((resolve) => (entered = resolve));
  let first = true;
  h.before = async (route) => {
    if (route === "delete" && first) { first = false; entered(); await gate; }
  };
  const accepting = attempt(h, ["--accept-deletes", tokenOf(heldRun)], 5_000);
  await inFlight;
  const other: H = { ...h, out: [], before: undefined };
  const restore = await attempt(other, ["--restore-deletes"], 200);
  const plain = await attempt(other, [], 200);
  release();
  const a = await accepting;
  assert.equal(!restore.ok && restore.error.details?.reason, "sync_busy");
  assert.equal(!plain.ok && plain.error.details?.reason, "sync_busy");
  assert.ok(a.ok, !a.ok ? `${a.error.code} ${a.error.message}` : "");
  assert.equal(bulkIds(9).filter((id) => h.host.docs.has(id)).length, 0);
  const after = await ok(h);
  assert.equal(after.status, "up_to_date");
});

test("C2 two processes race hold-then-accept against restore (the restore wins the lock first): accept finds nothing held", async () => {
  const h = await harness(bulkHost(9));
  for (const id of bulkIds(9)) await unlink(fileOf(h, id));
  const heldRun = await fails(h);
  await ok(h, ["--restore-deletes"]);
  const a = await attempt(h, ["--accept-deletes", tokenOf(heldRun)]);
  assert.equal(deletes(h).length, 0);
  assert.ok(a.ok);
});

test("R3 rm -rf plus the same number of regenerated files: held once, then released by a plain second sync", async () => {
  const h = await harness(bulkHost(20));
  for (const id of all23()) await unlink(fileOf(h, id));
  for (let i = 0; i < 23; i += 1) await writeDoc(h, `regen/r${i}`, `R${i}`, "regenerated\n");
  const first = await attempt(h);
  const second = await attempt(h);
  console.log(`# R3 first run held=${held(first).length}; second plain run held=${held(second).length}; originals left on host=${all23().filter((id) => h.host.docs.has(id)).length}`);
  assert.equal(held(second).length, 23, "N1: regenerated files never release the held originals");
  assert.equal(all23().filter((id) => h.host.docs.has(id)).length, 23);
});
