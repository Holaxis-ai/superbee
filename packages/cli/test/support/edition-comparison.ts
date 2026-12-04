import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandEnv } from "./command-batch.js";
import { EDITION_ACTOR, EDITION_BUNDLES, EDITION_CLOCK_START, EDITION_OPERATIONS, writeEditionCorpus } from "./edition-corpus.js";

export interface EditionRequest {
  readonly bundle: string;
  readonly inputs: string;
  readonly clockStart: number;
  readonly operations: readonly { readonly id: string; readonly argv: readonly string[]; readonly ownDir?: true }[];
}
export interface FileChange { readonly path: string; readonly change: "added" | "modified" | "removed"; readonly sha256?: string; readonly bytes?: string }
export interface EditionResult { readonly id: string; readonly status: number; readonly stdout: string; readonly stderr: string; readonly changes: readonly FileChange[] }
interface WorkerAnswer { readonly initial: readonly FileChange[]; readonly results: readonly EditionResult[] }

export const BASELINE_DIR = fileURLToPath(new URL("../fixtures/edition-comparison/", import.meta.url));
export const RECORD_COMMAND = "npm run test:edition-baseline -w @superbee/cli";
const worker = fileURLToPath(new URL("./edition-comparison-worker.ts", import.meta.url));
const loader = fileURLToPath(new URL("../ts-loader.mjs", import.meta.url));
/** Files up to this size are shown in full; larger or binary files by hash only. */
const SHOWN_BYTES = 16_384;

/**
 * Help lines print the bare `superbee` only when PATH reaches this build (as `npm run` does through
 * node_modules/.bin once it is linked), else `npx --no-install superbee`. PATH is pinned so that
 * choice never depends on how the test was started.
 */
const PINNED_PATH = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);

function runWorker(request: EditionRequest, cwd: string, home: string): Promise<WorkerAnswer> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", loader, worker], {
      cwd, env: commandEnv(home, { SUPERBEE_ACTOR: EDITION_ACTOR, TZ: "UTC", LANG: "C", LC_ALL: "C", PATH: PINNED_PATH }),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const log: Buffer[] = [];
    child.stdio[3]?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stdout?.on("data", (chunk: Buffer) => log.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => log.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code !== 0 || signal !== null || log.length > 0) {
        reject(new Error(`edition worker for ${request.bundle} failed (${code ?? signal}): ${Buffer.concat(log).toString("utf8")}`));
      } else resolve(JSON.parse(Buffer.concat(out).toString("utf8")));
    });
    child.stdin?.end(JSON.stringify(request));
  });
}

/** Runs the operation list against a fresh copy of every bundle; returns each bundle's record. */
export async function recordEditionCorpus(): Promise<Map<string, string>> {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "edition-comparison-")));
  try {
    writeEditionCorpus(tmp);
    const records = await Promise.all(EDITION_BUNDLES.map(async ({ name }) => {
      const home = path.join(tmp, "homes", name);
      mkdirSync(home, { recursive: true });
      const answer = await runWorker({
        bundle: path.join(tmp, "bundles", name), inputs: path.join(tmp, "inputs"),
        clockStart: EDITION_CLOCK_START, operations: EDITION_OPERATIONS,
      }, tmp, home);
      return [name, render(name, answer, tmp)] as const;
    }));
    return new Map(records);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Everything scrubbed, and why. Nothing else is: clocks and ids are pinned, not scrubbed.
 * 1. The run's temporary folder becomes `<tmp>` (bundles live at `<tmp>/bundles/<name>`).
 * 2. The retirement scan's `observation_digest` is a hash over the bundle's absolute path, so it
 *    differs on every run; it is replaced by a placeholder. The scan's other fields are kept.
 */
function normalize(text: string, tmp: string): string {
  return text.replaceAll(tmp, "<tmp>")
    .replace(/(observation_digest"?: *)"sha256:[0-9a-f]{64}"/g, '$1"<digest over the absolute bundle path>"');
}

function block(label: string, text: string): string[] {
  if (text === "") return [`-- ${label}: empty`];
  const lines = text.split("\n");
  const complete = lines.at(-1) === "";
  if (complete) lines.pop();
  return [`-- ${label}`, ...lines.map((line) => `| ${line}`), ...(complete ? [] : ["\\ no newline at end"])];
}

/** Compact JSON is shown indented when that is lossless: re-serializing gives back the exact bytes. */
function output(label: string, text: string): string[] {
  const body = text.endsWith("\n") ? text.slice(0, -1) : undefined;
  if (body !== undefined && body.startsWith("{") && !body.includes("\n")) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (JSON.stringify(parsed) === body) return block(`${label} (one line of compact JSON, shown indented)`, `${JSON.stringify(parsed, null, 2)}\n`);
    } catch { /* not JSON: shown as is */ }
  }
  return block(label, text);
}

function renderChange(change: FileChange, tmp: string): string[] {
  const mark = { added: "A", modified: "M", removed: "D" }[change.change];
  if (change.bytes === undefined) return [`${mark} ${change.path}`];
  const bytes = Buffer.from(normalize(Buffer.from(change.bytes, "base64").toString("latin1"), tmp), "latin1");
  const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const text = bytes.toString("utf8");
  const shown = bytes.length <= SHOWN_BYTES && !text.includes("�") && !text.includes("\u0000");
  return [`${mark} ${change.path} ${hash} ${bytes.length} bytes`, ...(shown ? block("content", text).slice(1).map((line) => `  ${line}`) : [])];
}

function render(name: string, answer: WorkerAnswer, tmp: string): string {
  const lines = [
    `# Edition comparison record for the bundle "${name}".`,
    `# Generated; do not edit. Re-record after an intended change: ${RECORD_COMMAND}`,
    "",
    "== corpus",
    ...answer.initial.map((change) => `${change.path} ${change.sha256}`),
  ];
  for (const [index, result] of answer.results.entries()) {
    const argv = EDITION_OPERATIONS[index]?.argv ?? [];
    lines.push("", `== ${String(index + 1).padStart(2, "0")} ${result.id}: superbee ${argv.map((arg) => /^[\w./:@{}=-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(" ")}`);
    lines.push(`exit ${result.status}`);
    lines.push(...output("stdout", normalize(result.stdout, tmp)));
    lines.push(...output("stderr", normalize(result.stderr, tmp)));
    lines.push(...(result.changes.length === 0 ? ["-- files: unchanged"] : ["-- files", ...result.changes.flatMap((change) => renderChange(change, tmp))]));
  }
  return `${lines.join("\n")}\n`;
}

function sections(record: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current = "(header)";
  for (const line of record.split("\n")) {
    if (line.startsWith("== ")) current = line.slice(3);
    out.set(current, [...(out.get(current) ?? []), line]);
  }
  return out;
}

/** A line diff (longest common subsequence) of one section, at most `limit` lines of output. */
function lineDiff(expected: readonly string[], actual: readonly string[], limit = 60): string[] {
  const n = expected.length;
  const m = actual.length;
  const width = m + 1;
  const lcs = new Int32Array((n + 1) * width);
  const at = (i: number, j: number): number => lcs[i * width + j] ?? 0;
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) {
    lcs[i * width + j] = expected[i] === actual[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  }
  // Each run of changes is headed by the part it sits in (stdout, stderr, files, or a file's path).
  const isHeading = (line: string): boolean => line.startsWith("-- ") || /^[AMD] /.test(line);
  const out: string[] = [];
  let heading = "";
  let shown = "";
  const emit = (line: string): void => {
    if (heading !== shown && heading !== "") out.push(`    @ ${heading}`);
    shown = heading;
    out.push(line);
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const left = expected[i] ?? "";
    const right = actual[j] ?? "";
    if (i < n && j < m && left === right) {
      if (isHeading(left)) heading = left;
      i += 1; j += 1; continue;
    }
    if (j < m && (i === n || at(i, j + 1) >= at(i + 1, j))) { emit(`    + ${right}`); j += 1; }
    else { emit(`    - ${left}`); i += 1; }
  }
  return out.length > limit ? [...out.slice(0, limit), `    ... ${out.length - limit} more changed lines`] : out;
}

/** Undefined when identical; otherwise a readable report naming the bundle and each operation that moved. */
export function describeDifference(bundle: string, expected: string, actual: string): string | undefined {
  if (expected === actual) return undefined;
  const before = sections(expected);
  const after = sections(actual);
  const report = [`Edition comparison: bundle "${bundle}" differs from its recorded baseline (- recorded, + now).`];
  for (const key of [...new Set([...before.keys(), ...after.keys()])]) {
    const a = before.get(key) ?? [];
    const b = after.get(key) ?? [];
    if (a.join("\n") === b.join("\n")) continue;
    report.push(`  operation ${key}:`, ...lineDiff(a, b));
  }
  report.push(
    "The harness runs the built CLI, which bundles Core: run `npm run build` first, or a source change is not what ran.",
    `If the change is intended, re-record with: ${RECORD_COMMAND}`,
    "then read the diff of packages/cli/test/fixtures/edition-comparison/ before committing it: every line that moved is a behavior change.",
  );
  return report.join("\n");
}
