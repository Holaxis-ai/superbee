import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { isMainModule } from "./is-main-module.mjs";

function github(path) {
  return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));
}

// A PR gate has the same name but can represent less work. Only a full run of our
// workflow on the tagged commit can qualify it. Never fall back to an older success.
export function fullQualification(repository, sha, api = github) {
  const actions = `repos/${repository}/actions`;
  const { total_count, workflow_runs } = api(`${actions}/workflows/ci-tests.yml/runs?head_sha=${sha}&per_page=100&exclude_pull_requests=true`);
  if (total_count !== workflow_runs.length) throw new Error("Incomplete CI run history");
  const candidates = workflow_runs.filter(run => run.event === "merge_group" || run.event === "workflow_dispatch");
  if (!candidates.length) return false;
  for (const run of candidates) {
    if (run.head_sha !== sha || run.path !== ".github/workflows/ci-tests.yml" ||
        run.repository.full_name !== repository || !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
      throw new Error("Unexpected CI run identity");
    }
    if (run.status !== "completed") return false;
    if (!Number.isFinite(Date.parse(run.run_started_at))) throw new Error("Invalid CI start time");
  }
  // Reruns keep the run ID and creation time, but start a new attempt.
  candidates.sort((a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at));
  const [run, previous] = candidates;
  if (run.run_started_at === previous?.run_started_at || run.conclusion !== "success") {
    throw new Error(`No unambiguous successful full CI run for ${sha} (run ${run.id})`);
  }
  const result = api(`${actions}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  const gates = result.jobs.filter(job => job.name === "CI required lanes");
  const [gate] = gates;
  if (result.total_count !== result.jobs.length || gates.length !== 1 ||
      gate.run_id !== run.id || gate.run_attempt !== run.run_attempt || gate.head_sha !== sha ||
      gate.status !== "completed" || gate.conclusion !== "success") {
    throw new Error(`Missing successful CI required lanes on run ${run.id} attempt ${run.run_attempt}`);
  }
  console.log(`Full CI passed for ${sha} on ${run.event} run ${run.id} attempt ${run.run_attempt}`);
  return true;
}

if (isMainModule(import.meta.url)) {
  const { GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
  for (let attempt = 1; !fullQualification(GITHUB_REPOSITORY, GITHUB_SHA); attempt++) {
    if (attempt === 16) throw new Error(`Full CI missing or still pending for ${GITHUB_SHA}. Check CI tests on main before retrying.`);
    await wait(30_000);
  }
}
