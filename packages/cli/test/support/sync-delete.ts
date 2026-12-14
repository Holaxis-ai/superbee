import { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { decode } from "@toon-format/toon";

import { CliError } from "../../src/errors.js";
import { checkout } from "../../src/commands/checkout.js";
import { sync } from "../../src/commands/sync.js";
import { defaultHostedAuthDeps, type HostedAuthDeps } from "../../src/hosted-auth/session.js";
import { BUNDLE, FakeHost, HOST, TOKEN } from "./fake-hosted-sync.js";
import { personAtTerminal, type FakeTerminal } from "./fake-terminal.js";

export interface H {
  home: string;
  cwd: string;
  folder: string;
  auth: HostedAuthDeps;
  host: FakeHost;
  out: string[];
  before?: (route: string, body: Record<string, unknown>) => Promise<void> | void;
  /** The person's terminal; by default one where the person confirms what they are asked. */
  terminal?: FakeTerminal;
}

const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
  roots.clear();
});

export async function harness(host = new FakeHost()): Promise<H> {
  const home = await mkdtemp(path.join(tmpdir(), "sb-qa297-home-"));
  roots.add(home);
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "sb-qa297-cwd-")));
  roots.add(cwd);
  const auth = defaultHostedAuthDeps(home, { env: { SUPERBEE_ACCESS_TOKEN: TOKEN }, fetch: async () => { throw new Error("no sign-in"); } });
  const h: H = { home, cwd, folder: path.join(cwd, "team"), auth, host, out: [] };
  await checkout([BUNDLE, "--host", HOST, "--dir", "team"], { stdout: () => {}, auth, cwd, fetch: host.fetch });
  host.requests.length = 0;
  host.writes.length = 0;
  host.applied.length = 0;
  return h;
}

const instant = async () => {};
const fetchFor = (h: H) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const route = new URL(String(input)).pathname.replace(/^\/sync\/v1\//, "");
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    await h.before?.(route, body);
    return h.host.fetch(input, init);
  }) as typeof fetch;

export type Outcome = { ok: true; receipt: Record<string, unknown> } | { ok: false; error: CliError; receipt: Record<string, unknown> | null };

export async function attempt(h: H, argv: string[] = [], lockWaitMs = 200): Promise<Outcome> {
  const out: string[] = [];
  try {
    await sync(["--dir", h.folder, ...argv], { stdout: (t: string) => void out.push(t), auth: h.auth, cwd: h.cwd, fetch: fetchFor(h), write: { sleep: instant, lookupDelayMs: 0 }, sleep: instant, lockWaitMs, terminal: h.terminal ?? personAtTerminal() });
    h.out = out;
    return { ok: true, receipt: decode(out.at(-1)!.trim()) as Record<string, unknown> };
  } catch (error) {
    h.out = out;
    const receipt = out.length > 0 ? (decode(out.at(-1)!.trim()) as Record<string, unknown>) : null;
    if (!(error instanceof CliError)) return { ok: false, error: new CliError("RUNTIME", `UNMAPPED ${(error as Error).name}: ${(error as Error).message}`), receipt };
    return { ok: false, error, receipt };
  }
}
export async function ok(h: H, argv: string[] = []) {
  const r = await attempt(h, argv);
  if (!r.ok) assert.fail(`expected success, got ${r.error.code}: ${r.error.message} ${JSON.stringify(r.error.details)} ${JSON.stringify(r.receipt)}`);
  return r.receipt;
}
export async function fails(h: H, argv: string[] = []) {
  const r = await attempt(h, argv);
  if (r.ok) assert.fail(`expected failure, got ${JSON.stringify(r.receipt)}`);
  return r;
}

type Row = { id: string; state: string; reason: string; version: string | null; message: string };
export const rowsOf = (r: Record<string, unknown> | null): Row[] => (r?.rows as Row[]) ?? [];
export const rowFor = (r: Record<string, unknown> | null, id: string) => rowsOf(r).find((row) => row.id === id);
export const fileOf = (h: H, id: string) => path.join(h.folder, `${id}.md`);
export const readFileOrNull = (h: H, id: string) => readFile(fileOf(h, id), "utf8").catch(() => null);
export const writeDoc = async (h: H, id: string, title: string, body: string) => {
  await mkdir(path.dirname(fileOf(h, id)), { recursive: true });
  await writeFile(fileOf(h, id), `---\ntype: "Note"\ntitle: ${JSON.stringify(title)}\n---\n${body}`);
};
export const writeRoutes = (h: H) => h.host.writes.filter((c) => c.route !== "outcome");
export const deletes = (h: H) => h.host.writes.filter((c) => c.route === "delete");
export const tombstones = (h: H, id: string) => h.host.tombstones.get(id)?.length ?? 0;

/** A host with `n` extra documents under bulk/, plus the fixture's three. */
export function bulkHost(n: number): FakeHost {
  const host = new FakeHost();
  for (let i = 0; i < n; i += 1) host.put(`bulk/n${String(i).padStart(2, "0")}`, { type: "Note", title: `N${i}` }, `bulk ${i}\n`);
  return host;
}
export const bulkIds = (n: number) => Array.from({ length: n }, (_, i) => `bulk/n${String(i).padStart(2, "0")}`);
