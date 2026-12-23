import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { checkout } from "../../src/commands/checkout.js";
import { defaultHostedAuthDeps, type HostedAuthDeps } from "../../src/hosted-auth/session.js";
import { startFakeHostBridge } from "./fake-host-bridge.js";
import { BUNDLE, FakeHost, HOST, TOKEN } from "./fake-hosted-sync.js";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface CrashCheckout {
  host: FakeHost;
  home: string;
  cwd: string;
  folder: string;
  auth: HostedAuthDeps;
}

// One real checkout and child per kill point. Dispose the checkout before advancing,
// including on early completion, failed setup or a failed recovery assertion.
export async function* crashPoints({ only, makeHost = () => new FakeHost() }: { only?: number; makeHost?: () => FakeHost }) {
  let host: FakeHost;
  // Compile this sweep's driver once. Only the executable is shared across kill points.
  const dir = await mkdtemp(path.join(tmpdir(), "sb-crash-driver-"));
  const driver = path.join(dir, "sync.mjs");
  let bridge: Awaited<ReturnType<typeof startFakeHostBridge>> | undefined;
  try {
    await build({
      entryPoints: [path.join(CLI_ROOT, "test/support/qa-sync-child.ts")], outfile: driver,
      bundle: true, platform: "node", format: "esm", target: "node22",
    });
    bridge = await startFakeHostBridge(() => host, { origin: () => HOST });
    const url = bridge.url;
    for (let killAt = only ?? 1; killAt < (only ? only + 1 : 400); killAt += 1) {
      const root = await mkdtemp(path.join(tmpdir(), "sb-sync-crash-"));
      try {
        host = makeHost();
        const home = path.join(root, "home");
        const cwd = path.join(await realpath(root), "cwd");
        await mkdir(home);
        await mkdir(cwd);
        const auth = defaultHostedAuthDeps(home, { env: { SUPERBEE_ACCESS_TOKEN: TOKEN }, fetch: async () => { throw new Error("no sign-in"); } });
        await checkout([BUNDLE, "--host", HOST, "--dir", "team"], { stdout: () => {}, auth, cwd, fetch: host.fetch });
        const current = { host, home, cwd, folder: path.join(cwd, "team"), auth };
        yield { killAt, checkout: current, child: (argv?: string[]) => child(driver, current, url, killAt, argv) };
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  } finally {
    await Promise.all([bridge?.close(), rm(dir, { recursive: true, force: true })]);
  }
}

function child(driver: string, { home, cwd, folder }: CrashCheckout, bridge: string, killAt: number, argv: string[] = []): Promise<{ signal: NodeJS.Signals | null; code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [driver], { cwd: CLI_ROOT, env: { ...process.env, QA_CHILD: JSON.stringify({ home, cwd, folder, bridge, token: TOKEN, killAt, argv }) }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    proc.on("error", reject);
    proc.on("close", (code, signal) => resolve({ code, signal, stderr }));
  });
}
