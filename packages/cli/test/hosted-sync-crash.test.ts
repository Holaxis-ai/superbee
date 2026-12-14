// Adversarial QA (PR 295): SIGKILL a hosted `sync` just before each of its side effects, in turn,
// then re-run sync until it settles. Nothing may be lost or duplicated at any kill point.
import test from "node:test";
import { CrashSweepProgress } from "./support/crash-sweep-progress.js";
import assert from "node:assert/strict";
import { readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { decode } from "@toon-format/toon";

import { CliError } from "../src/errors.js";
import { sync } from "../src/commands/sync.js";
import { child, crashPoints, type CrashCheckout } from "./support/sync-crash.js";

async function scenario({ host, folder }: CrashCheckout) {
  // Local: a replace and a create. Host: a change to beta (refresh) and a deletion of plan (removal).
  await writeFile(path.join(folder, "notes/alpha.md"), '---\ntype: "Note"\ntitle: "Alpha"\n---\nLOCAL alpha.\n');
  await writeFile(path.join(folder, "notes/gamma.md"), '---\ntype: "Note"\ntitle: "Gamma"\n---\nLOCAL gamma.\n');
  host.put("notes/beta", { type: "Note", title: "Beta" }, "HOST beta.\n");
  host.remove("projects/2026/plan");
}

async function inProcessSync(s: CrashCheckout) {
  const first = await inProcessSyncOnce(s);
  return first.aged ? inProcessSyncOnce(s) : first;
}

async function inProcessSyncOnce(s: CrashCheckout) {
  const out: string[] = [];
  try {
    await sync(["--dir", s.folder], { stdout: (t: string) => void out.push(t), auth: s.auth, cwd: s.cwd, fetch: s.host.fetch, write: { sleep: async () => {}, lookupDelayMs: 0 }, sleep: async () => {}, lockWaitMs: 500 });
    return { ok: true as const, aged: false, receipt: decode(out.at(-1)!.trim()) as Record<string, unknown> };
  } catch (error) {
    // A lock orphaned by the kill (a process killed while taking it) is refused as lock_orphaned,
    // not retryable, and its help says to remove it: do exactly that, as the person would.
    if (error instanceof CliError && error.details?.reason === "lock_orphaned" && typeof error.details.lock === "string") {
      await rm(error.details.lock, { recursive: true, force: true });
    }
    // Right after the kill, an owner-less lock is indistinguishable from a claim in progress and
    // reads as busy for the claim grace. Let that time pass (age the lock), then run again: it is
    // now reported as orphaned, which the branch above handles as the person would.
    if (error instanceof CliError && error.details?.reason === "sync_busy" && typeof error.details.lock === "string" && !(await stat(path.join(error.details.lock, "owner.json")).catch(() => null))) {
      const past = new Date(Date.now() - 60_000);
      const aged = await utimes(error.details.lock, past, past).then(() => true, () => false);
      if (aged) return { ok: false as const, aged: true, error: "aged an owner-less lock", receipt: null };
    }
    return { ok: false as const, aged: false, error: error instanceof CliError ? `${error.code} ${error.message} ${JSON.stringify(error.details)}` : String(error), receipt: out.length ? (decode(out.at(-1)!.trim()) as Record<string, unknown>) : null };
  }
}

async function dotFiles(folder: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(folder, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await dotFiles(folder, rel)));
    else if (entry.name.startsWith(".")) out.push(rel);
  }
  return out;
}

test("SIGKILL at every step of pull, export and push, then re-run: nothing lost or duplicated", { timeout: 1_800_000 }, async () => {
  const only = process.env.QA_ONLY ? Number(process.env.QA_ONLY) : undefined;
  if (only !== undefined) assert.ok(Number.isSafeInteger(only) && only > 0 && only < 400, "QA_ONLY must name a kill point from 1 through 399");
  const failures: string[] = [];
  const litter: string[] = [];
  const progress = new CrashSweepProgress({ singlePoint: only !== undefined });
  for await (const { killAt, url, checkout: s } of crashPoints({ only })) {
    await scenario(s);
    const run = await child(s, url, killAt);
    const killed = run.signal === "SIGKILL";
    const label = /QA_KILL \d+ (.*)/.exec(run.stderr)?.[1] ?? "(completed)";
    progress.observe(killAt, run);
    // Recover: re-run until settled (a pause or lost answer may take one more run).
    let last;
    for (let i = 0; i < 5; i += 1) {
      last = await inProcessSync(s);
      if (last.ok && last.receipt.status === "up_to_date") break;
    }
    const problems: string[] = [];
    const alpha = s.host.docs.get("notes/alpha");
    const gamma = s.host.docs.get("notes/gamma");
    if (alpha?.body !== "LOCAL alpha.\n") problems.push(`host alpha=${JSON.stringify(alpha?.body)}`);
    if (gamma?.body !== "LOCAL gamma.\n") problems.push(`host gamma=${JSON.stringify(gamma?.body)}`);
    const counts = (id: string) => s.host.applied.filter((x) => x === id).length;
    if (counts("notes/alpha") !== 1) problems.push(`alpha applied ${counts("notes/alpha")}x`);
    if (counts("notes/gamma") !== 1) problems.push(`gamma applied ${counts("notes/gamma")}x`);
    if (counts("notes/beta") !== 0) problems.push(`beta applied ${counts("notes/beta")}x (host change overwritten)`);
    if (s.host.docs.has("projects/2026/plan")) problems.push("plan re-created");
    const file = async (id: string) => readFile(path.join(s.folder, `${id}.md`), "utf8").catch(() => null);
    if (!(await file("notes/alpha"))?.includes("LOCAL alpha.")) problems.push(`file alpha=${JSON.stringify(await file("notes/alpha"))}`);
    if (!(await file("notes/gamma"))?.includes("LOCAL gamma.")) problems.push(`file gamma=${JSON.stringify(await file("notes/gamma"))}`);
    if (!(await file("notes/beta"))?.includes("HOST beta.")) problems.push(`file beta=${JSON.stringify(await file("notes/beta"))}`);
    if ((await file("projects/2026/plan")) !== null) problems.push("plan.md still in folder");
    if (!last!.ok || last!.receipt.status !== "up_to_date") problems.push(`never settles: ${last!.ok ? JSON.stringify(last!.receipt.rows) : last!.error}`);
    const dots = await dotFiles(s.folder);
    if (dots.length > 0) litter.push(`#${killAt} ${label}: ${dots.join(", ")}`);
    if (only) console.log(`# detail #${killAt}: ${JSON.stringify(last)} projection-schema-before-recovery-n/a`);
    if (problems.length > 0) failures.push(`#${killAt} kill before [${label}]: ${problems.join("; ")}`);
    if (!killed) break;
  }
  if (only === undefined) progress.assertComplete();
  console.log(`# crash sweep: ${progress.steps} side effects in an uninterrupted run; ${failures.length} failing kill points`);
  for (const line of litter) console.log(`# litter ${line}`);
  for (const line of failures) console.log(`# FAIL ${line}`);
  assert.deepEqual(failures, []);
  void stat;
});
