import { mkdir, readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { cliInvocation } from "../../src/invocation.js";
import { doc } from "../../src/commands/doc.js";
import { sync } from "../../src/commands/sync.js";
import { parseCommandLine } from "./rendered-command.js";
import { withIsolatedUserEnv } from "./user-env.js";

/** Run a printed `a → b → c` chain exactly as printed, from `cwd`. A step that fails throws. */
export async function runPrintedSteps(home: string, cwd: string, chain: string): Promise<void> {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    await withIsolatedUserEnv(home, async () => {
      for (const command of chain.split(" → ").flatMap((step) => step.split(" && "))) {
        const inv = `${cliInvocation()} `;
        const words = parseCommandLine(command.startsWith(inv) ? command.slice(inv.length) : command);
        const [verb, ...rest] = words;
        if (verb === "mkdir") await mkdir(rest[1]!, { recursive: true });
        // `cp` keeps an existing file's mode, which `copyFile` does not.
        else if (verb === "cp") await writeFile(rest[1]!, await readFile(rest[0]!));
        else if (verb === "sync") await sync(rest, { stdout: () => {}, stderr: () => {} });
        else if (verb === "doc") await doc(rest, { stdout: () => {}, readStdin: async () => undefined });
        else assert.fail(`not a runnable step: ${command}`);
      }
    });
  } finally {
    process.chdir(previous);
  }
}
