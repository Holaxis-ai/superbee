import { cliInvocation } from "../../src/invocation.js";
import { sync } from "../../src/commands/sync.js";
import { parseCommandLine } from "./rendered-command.js";
import { withIsolatedUserEnv } from "./user-env.js";

/** Run one printed `sync` command as printed, and return its JSON receipt. A failure throws. */
export async function runPrintedSync(home: string, command: string): Promise<Record<string, any>> {
  const inv = `${cliInvocation()} sync`;
  if (!command.startsWith(inv)) throw new Error(`not a printed sync command: ${command}`);
  const out: string[] = [];
  await withIsolatedUserEnv(home, () => sync([...parseCommandLine(command.slice(inv.length)), "--json"], { stdout: (text) => void out.push(text), stderr: () => {} }));
  return JSON.parse(out.join("")) as Record<string, any>;
}

/** Settle a conflict as the output says: run the printed first step, make the edit, then record and send it. */
export async function settleAsPrinted(home: string, first: string, edit: (shown: Record<string, any>) => Promise<unknown>): Promise<Record<string, any>> {
  const shown = await runPrintedSync(home, first);
  await edit(shown);
  await runPrintedSync(home, shown.help[1]);
  await runPrintedSync(home, shown.help[2]);
  return shown;
}
