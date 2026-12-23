// The one owner of retired paths: the refusals for retired environment names, flags and commands,
// each with its exact fix.
import { SUPERBEE_NO_AUTOPULL_ENV } from "@superbee/board-git";
import { SUPERBEE_ACTOR_ENV, SUPERBEE_NO_UPDATE_CHECK_ENV } from "./env-policy.js";
import { CliError, asHandled, toEnvelope } from "./errors.js";
import { MCP_APP_INSTALL } from "./integration-guidance.js";
import { cliInvocation } from "./invocation.js";
import { renderErrorEnvelope } from "./output.js";

/** Retired environment names and the Superbee name that replaced each one. */
export const RETIRED_ENV: readonly (readonly [retired: string, replacement: string])[] = Object.freeze([
  ["AGENTSTATE_LITE_ACTOR", SUPERBEE_ACTOR_ENV],
  ["ASLITE_NO_UPDATE_CHECK", SUPERBEE_NO_UPDATE_CHECK_ENV],
  ["AGENTSTATE_LITE_NO_AUTOPULL", SUPERBEE_NO_AUTOPULL_ENV],
] as const);

/**
 * The retired ambient remote default. It once chose a remote server when no `--dir` was given, so it
 * is refused only there (see `bundle.ts`); beside an explicit `--dir` it never mattered and is
 * ignored, as before.
 */
export const RETIRED_REMOTE_ENV = "AGENTSTATE_LITE_REMOTE";

/** The refusal for {@link RETIRED_REMOTE_ENV}, raised where it used to select a server. */
export function retiredRemoteEnvRefusal(): CliError {
  return new CliError("USAGE", `${RETIRED_REMOTE_ENV} is no longer read; remote access was removed.`, {
    help: `unset ${RETIRED_REMOTE_ENV} wherever it is set. ${remoteRoutes(cliInvocation())}`,
    details: { code: "RETIRED_ENV", retired_env: [RETIRED_REMOTE_ENV] },
  });
}

/**
 * Retired names that are set while their replacement is not: the cases where ignoring the old name
 * would silently change behavior. Presence counts, even empty; a value is never read.
 */
export function retiredEnvNames(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return RETIRED_ENV.filter(([retired, replacement]) => Object.hasOwn(env, retired) && !Object.hasOwn(env, replacement)).map(([retired]) => retired);
}

/** The refusal for {@link retiredEnvNames}: names only, never a value. */
export function retiredEnvRefusal(names: readonly string[]): CliError {
  const pairs = RETIRED_ENV.filter(([retired]) => names.includes(retired));
  const renames = pairs.map(([retired, replacement]) => `${retired} to ${replacement}`).join(" and ");
  return new CliError("USAGE", `${pairs.map(([retired]) => retired).join(" and ")} ${pairs.length === 1 ? "is" : "are"} no longer read; Superbee reads only `
    + `${pairs.map(([, replacement]) => replacement).join(" and ")}.`, {
    help: `rename ${renames} wherever it is set (shell profile, CI, hook or MCP config), same value, then run the command again.`,
    details: { code: "RETIRED_ENV", retired_env: pairs.map(([retired]) => retired) },
  });
}

/** The routes away from the removed `--remote` client, shared by every refusal that names it. */
function remoteRoutes(cli: string): string {
  return `Hosted bundle: ${cli} checkout <bundle-id>. Local bundle: --dir <path>.`;
}

/** The last release that still carries the removed remote client and reference server. */
const LAST_REMOTE_RELEASE = "superbee@0.4.5";

/**
 * A removed command word. `--remote` is found by parsers instead: a command's own parser through
 * {@link retiredFlagInParse}, and the CLI entry's leading-flag handling through
 * {@link refuseLeadingRetiredFlag}, so an option VALUE spelled `--remote` is never mistaken for it.
 */
export function isRetiredCommand(command: string | undefined): command is "serve" | "mcp" {
  return command === "serve" || command === "mcp";
}

/**
 * Whether a command parser met `--remote` as a flag: strict parsers reject it as an unknown option,
 * lenient ones return it among their values.
 */
export function retiredFlagInParse(outcome: { error: unknown } | { values: object | undefined }): boolean {
  if ("error" in outcome) {
    const err = outcome.error as { code?: unknown; message?: unknown } | null;
    return err?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && typeof err.message === "string" && /'--remote'/.test(err.message);
  }
  return outcome.values !== undefined && Object.hasOwn(outcome.values, "remote");
}

/** Removed `sync` spellings and the commands that do the same job. */
const RETIRED_SYNC = {
  "--show-incoming": (cli: string): string =>
    `See both versions of a conflict: ${cli} sync --inspect --doc <id>. Any other incoming file: git show <upstream>:<path>, where <upstream> is origin/board on a Git board, or the branch's upstream for a bundle committed with your code.`,
  "--resolve keep": (cli: string): string =>
    `Put your version in the document (doc update <id> --body-file <saved body copy>), then ${cli} sync --resolve revise --doc <id>, then ${cli} sync. ${cli} sync --inspect --doc <id> prints the exact commands.`,
} as const;

/** Refuse `sync --show-incoming`. A stdout byte request gets the refusal on stderr, never in its bytes. */
export function refuseRetiredSyncFlag(argv: readonly string[]): void {
  const end = argv.indexOf("--");
  const flags = end === -1 ? argv : argv.slice(0, end);
  if (!flags.some((arg) => arg === "--show-incoming" || arg.startsWith("--show-incoming="))) return;
  const refusal = retiredInputRefusal("--show-incoming");
  if (!requestsByteChannel(argv)) throw refusal;
  process.stderr.write(renderErrorEnvelope(toEnvelope(refusal)));
  throw asHandled(refusal);
}

/** The refusal for a retired input. A URL passed to the CLI may carry credentials, so omit it. */
export function retiredInputRefusal(input: "--remote" | "serve" | "mcp" | keyof typeof RETIRED_SYNC): CliError {
  if (input === "mcp") {
    return new CliError("USAGE", "The local MCP app is installed separately.", {
      help: MCP_APP_INSTALL.guide,
      details: { code: "RETIRED_COMMAND", input },
    });
  }
  const cli = cliInvocation();
  if (Object.hasOwn(RETIRED_SYNC, input)) {
    return new CliError("USAGE", `sync ${input} was removed${input === "--resolve keep" ? " on Git boards" : ""}.`, {
      help: RETIRED_SYNC[input as keyof typeof RETIRED_SYNC](cli),
      details: { code: "RETIRED_FLAG", input },
    });
  }
  if (input === "serve") {
    return new CliError("USAGE", "superbee serve was removed.", {
      help: `Use --dir <path>, and ${cli} ui --dir <path> for the browser. Old server: npx ${LAST_REMOTE_RELEASE} serve --dir <path>.`,
      details: { code: "RETIRED_COMMAND", input },
    });
  }
  return new CliError("USAGE", "--remote was removed.", {
    help: `${remoteRoutes(cli)} Old server: npx ${LAST_REMOTE_RELEASE} <command> --remote <url>.`,
    details: { code: "RETIRED_FLAG", input },
  });
}

/**
 * The refusal for a pre-v2 source plugin pointer (the single GitHub record 0.4.3 wrote). Registering
 * or removing github replaces it; the accepted generation it named stays on disk.
 */
export function retiredSourcePluginPointerRefusal(): CliError {
  const cli = cliInvocation();
  return new CliError("USAGE", "The source plugin pointer source-plugin-github.json uses the retired pre-v2 format, which is no longer read.", {
    help: `Re-register the GitHub plugin: run ${cli} source plugin register <built-folder>, then ${cli} source plugin register <built-folder> --accept <digest>. Or run ${cli} source plugin remove github to clear it. Neither deletes the old accepted copy.`,
    details: { code: "RETIRED_SOURCE_PLUGIN_POINTER" },
  });
}

/**
 * The CLI entry's refusal for `--remote` in a leading flag block with no command word to parse it.
 * The envelope goes where the command puts its errors, as for retired environment names.
 */
export function refuseLeadingRetiredFlag(argv: readonly string[]): void {
  writeEntryRefusal(argv, retiredInputRefusal("--remote"));
}

/** The CLI entry's refusal for a removed command word, before any work. */
export function refuseRetiredInput(argv: readonly string[]): boolean {
  const [input] = argv;
  if (!isRetiredCommand(input)) return false;
  writeEntryRefusal(argv, retiredInputRefusal(input));
  return true;
}

function writeEntryRefusal(argv: readonly string[], error: CliError): void {
  const stderr = argv[0] === "mcp" || requestsRawField(argv) || requestsByteChannel(argv);
  (stderr ? process.stderr : process.stdout).write(renderErrorEnvelope(toEnvelope(error)));
  process.exitCode = 2;
}

/**
 * The CLI entry's refusal for retired environment names, before any work.
 */
export function refuseRetiredEnv(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const names = retiredEnvNames(env);
  if (names.length) {
    writeEntryRefusal(argv, retiredEnvRefusal(names));
    return true;
  }
  if (Object.hasOwn(env, RETIRED_REMOTE_ENV) && selectedRemoteByDefault(argv)) {
    writeEntryRefusal(argv, retiredRemoteEnvRefusal());
    return true;
  }
  return false;
}

/** The commands whose bundle selection read {@link RETIRED_REMOTE_ENV} when no `--dir` was given. */
const AMBIENT_REMOTE_COMMANDS: ReadonlySet<string> = new Set([
  "artifact", "blobs", "delete", "deps", "doc", "kind", "kinds", "link", "list", "new", "promote",
  "pull", "query", "recipe", "recipes", "search", "status", "ui", "view",
]);

/** Whether `argv` is a command that once let the retired remote default choose its bundle. */
function selectedRemoteByDefault(argv: readonly string[]): boolean {
  const command = argv[0];
  const reads = command !== undefined
    && (AMBIENT_REMOTE_COMMANDS.has(command) || (command === "bundle" && argv[1] === "id"));
  if (!reads) return false;
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  return !scanned.some((arg) => arg === "--dir" || arg.startsWith("--dir="));
}

/** The `retired_env` line the hook path shows in place of refusing, or undefined when none apply. */
export function retiredEnvHomeLine(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const names = retiredEnvNames(env);
  if (!names.length) return undefined;
  const refusal = retiredEnvRefusal(names);
  return `${refusal.message} This session skips the update check and automatic pull until it is fixed. Fix: ${refusal.help}`;
}

const BYTE_CHANNEL_FLAGS = ["--out", "--body-out", "--rendered-out"];

function requestsByteChannel(argv: readonly string[]): boolean {
  return argv.some((arg, index) =>
    (BYTE_CHANNEL_FLAGS.includes(arg) && argv[index + 1]?.trim() === "-")
    || BYTE_CHANNEL_FLAGS.some((flag) => arg.startsWith(`${flag}=`) && arg.slice(flag.length + 1).trim() === "-"));
}

function requestsRawField(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--field" || arg.startsWith("--field="));
}
