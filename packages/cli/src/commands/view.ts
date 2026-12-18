import { useCatalog } from "../local-search.js";
import { renderUsage } from "../output.js";
import { parseArgs } from "node:util";
import { parseSelectorOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { maybeAutoPull } from "../autopull.js";
import { openBundle } from "../bundle.js";
import { localViews } from "../local-operations.js";
import { CliError } from "../errors.js";
import { cliInvocation } from "../invocation.js";
import { commandToken } from "../command-text.js";
import { render, resolveMode } from "../output.js";
import { presentManagedLocalView, type UiCliDeps } from "./ui.js";
import type { HostedAccountDeps } from "../hosted/account.js";

export const VIEW_USAGE = `superbee view — inspect and open durable bundle Views

Usage:
  superbee view list [--limit <n>] [--dir <path>]
  superbee view open <viewId> [--dir <path>] [--actor <name>] [--no-open --json]
  superbee view read <viewId> [--out <path>] [--dir <path>] [--json]
  superbee view update <viewId> --expected-version <sha256:...> [--file <path>] [--dir <path>] [--json]
  superbee view create <name> --title <text> [--description <text>] [--access bundle-read|none] [--file <path>] [--dir <path>] [--json]

Lists the bundle's registered Views (views.list.v1, the same list as the web launcher and the MCP
list_views tool): every View document that is a valid registration, sorted by id, with its declared
access and optional title, description and presentation. Its HTML is not read here, so a listed
View can still fail to open (a missing entry, bytes that differ from its pin, or an entry that is
not HTML). superbee status names missing entries and invalid registrations.
Open selects one exact registered local View through the reusable managed UI. Its private,
one-use browser handoff expires after 60 seconds and establishes this UI authority's session;
the shell still requires approval for executable data-bearing View bytes. No reusable session
secret is included in the ordinary destination URL. Remote View opening is not supported here.

In a hosted checkout, read and update reach a View's page (its entry under views/) on the host,
which sync never sends: read prints the page's sha256 version (and --out saves its bytes), and
update replaces it, pinned to --expected-version, the page version you started from. Uploading
never approves execution (a site's pin, a hosted app slot's approval). create adds a new View
(its record and page) on the host, which needs the permission to change the bundle's model. See
view read --help, view update --help and view create --help.

Options:
  --limit <n>          Cap rows (default: 100; 0 = unlimited)
  --dir <path>         Bundle directory (default: discovered from the cwd)
  --actor <name>       Actor for the exact managed local authority (open only)
  --no-open           Prepare a private one-use handoff without opening a browser (open, --json only)
  --json               Emit compact JSON instead of TOON
  -h, --help           Show this help
`;

export interface ViewCliDeps extends Partial<UiCliDeps> {
  autoPull: (dir?: string) => Promise<unknown>;
  /** read, update and create: the checkout's person and the fetch the sync routes are reached with (tests inject both). */
  hosted: HostedAccountDeps;
  cwd: string;
}

export async function view(argv: string[], deps: Partial<ViewCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text));
  // read, update and create parse their own flags, so no other view leaf accepts --out or --file.
  if (argv[0] === "read" || argv[0] === "update" || argv[0] === "create") {
    const { viewRead, viewUpdate, viewCreate } = await import("./view-content.js");
    return (argv[0] === "read" ? viewRead : argv[0] === "update" ? viewUpdate : viewCreate)(argv.slice(1), { ...deps, stdout });
  }
  const { values, selection } = parseSelectorOrUsage(
    () => parseArgs({
      args: argv,
      options: {
        limit: { type: "string" },
        dir: { type: "string" },
        actor: { type: "string" },
        "no-open": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    }),
    "view",
    (positionals) => {
      if (positionals.length === 0) return { kind: "navigation" } as const;
      if (positionals[0] === "list") return { kind: "selected", leaf: CLI_LEAVES.viewList, data: positionals.slice(1), payload: undefined } as const;
      if (positionals[0] === "open") return { kind: "selected", leaf: CLI_LEAVES.viewOpen, data: positionals.slice(1), payload: undefined } as const;
      if (positionals[0] === "read" || positionals[0] === "update" || positionals[0] === "create") return { kind: "unknown", token: positionals[0], reason: "misplaced" } as const;
      return { kind: "unknown", token: positionals[0] } as const;
    },
  );
  if (selection.kind === "help" || selection.kind === "navigation") {
    stdout(renderUsage(VIEW_USAGE));
    return;
  }
  if (selection.kind === "unknown" && selection.reason === "misplaced") {
    throw new CliError("USAGE", `name the subcommand first: view ${selection.token} <viewId> [options]`, {
      help: `${cliInvocation()} view ${commandToken(selection.token ?? "")} --help`,
    });
  }
  if (selection.kind === "unknown") {
    throw new CliError("USAGE", `unknown view subcommand: ${selection.token ?? ""}`, {
      help: `${cliInvocation()} view --help`,
    });
  }
  if (selection.leaf === CLI_LEAVES.viewOpen) {
    if (values.limit !== undefined) throw new CliError("USAGE", "--limit is available only with view list");
    await presentManagedLocalView(selection.data[0]!, values, deps);
    return;
  }
  if (values.actor !== undefined || values["no-open"]) throw new CliError("USAGE", "--actor and --no-open are available only with view open");
  let limit = 100;
  if (values.limit !== undefined) {
    const raw = values.limit.trim();
    if (!/^\d+$/.test(raw)) {
      throw new CliError("USAGE", "--limit must be a non-negative integer (0 = unlimited)", {
        help: `${cliInvocation()} view list --limit 100`,
      });
    }
    limit = Number(raw);
  }

  await (deps.autoPull ?? maybeAutoPull)(values.dir);
  const bundle = await openBundle(values.dir);
  useCatalog(bundle);
  const all = await localViews(bundle);
  const rows = limit === 0 ? all : all.slice(0, limit);
  const truncated = rows.length < all.length;
  stdout(render({
    views: {
      count: all.length,
      shown: rows.length,
      truncated,
      rows,
    },
    ...(truncated ? { help: [`${cliInvocation()} view list --limit 0`] } : {}),
  }, resolveMode(values)));
}
