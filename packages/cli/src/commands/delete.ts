import { defaultHostedAuthDeps } from "../hosted-auth/session.js";
import type { HostedSyncDeps } from "../hosted/sync.js";
import { homedir } from "node:os";
import { admitOfflineBlob } from "../hosted/blob-sync.js";
import { renderUsage } from "../output.js";
// `superbee delete --doc-key <key>` — hard-delete a doc or blob by its key, symmetric with
// `promote`/`pull` (the DELETE-operation pass, binding plan item 9 — resolved decision).
//
// ROUTES BY TARGET (case-insensitive `.md` suffix, mirrors `promote`/`pull`'s B6 discipline): a
// `--doc-key` ending `.md` is a DOC, handed whole to `doc delete` (`deleteDocument`), so both
// spellings give one answer. Any OTHER key is a BLOB, deleted via `deleteBlob` (a pure pass-through
// — blobs carry no OKF semantics of their own to enforce).
//
// This verb exists because blob addressing lives ONLY in the --doc-key family; a `--delete` flag on
// `promote`/`pull` was rejected (those verbs move BYTES; this one REMOVES them).
//
// Idempotent (AXI P6): deleting an ABSENT key is SUCCESS (`deleted:false`, exit 0), never
// NOT_FOUND. Hard-delete — no tombstone, non-cascading (other docs' links to/from the deleted id
// are left exactly as written; backlinks are derived, so a dangling reference simply stops
// resolving on the next graph walk), and does NOT append a `log.md` entry (no other engine write
// path self-logs either — D8).
import { parseArgs } from "node:util";
import { conceptIdFromPath, deleteBlob, VersionConflict } from "@superbee/core";
import { openBundle } from "../bundle.js";
import { expectedVersionFlag } from "../declaration-writes.js";
import { CliError, classifyBundleError } from "../errors.js";
import { deleteDocument } from "./doc/delete.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";
import { commandFragment, commandToken } from "../command-text.js";

export const DELETE_USAGE = `superbee delete — hard-delete a doc or blob by its key (symmetric with promote/pull)

Usage:
  superbee delete --doc-key <key> [options]

Routes by the --doc-key's target (checked case-insensitively), symmetric with 'promote'/'pull':
  A key ending '.md' is a DOC: deleted and answered exactly as 'doc delete <id>', id = the key
  minus '.md'. A reserved id (index.md/log.md) is rejected as USAGE.
  Any OTHER key is a BLOB: opaque bytes (no OKF semantics to enforce). Outside a hosted
  checkout it is deleted directly.

This verb exists because blob addressing lives only in the --doc-key family.

Outside a hosted checkout, idempotent: deleting an ABSENT key is SUCCESS (deleted:false, exit 0), never NOT_FOUND. Hard-delete
— no tombstone, non-cascading (other docs' links to/from the deleted id are left exactly as
written), and does NOT append a log.md entry.

In a hosted checkout, ordinary-file deletion requires preserved version and MIME pins and a
clean target. A guarded local removal admits a frozen intent before authentication; delivery
may remain incomplete. Recreated, dirty or unknown targets are held. This is not an unconditional
or absent-key success path. Document --inspect/--resolve/--restore-deletes does not recover blob
requests; an uncertain blob request is looked up by its original identity, never resent merely
because lookup reports absence. Protected namespaces remain refused. Artifact create acknowledges bytes before queuing its record; normal sync confirms that record.

Options:
  --doc-key <key>          Key to delete (required) — ends '.md' -> doc route, else blob route
  --expected-version <v>   Compare-and-swap token from a prior read/write/pull receipt (a stale
                            token is a CONFLICT, exit 5; outside a hosted checkout omit for an
                            unconditional delete; hosted blobs always use preserved version+MIME pins)
  --actor <name>            Document route only: advisory board attribution (flag > actor environment).
                            v0.2 requires an OKF actor; blob deletion ignores this option/environment.
  --dir <path>              Bundle directory (default: discovered from the cwd)
  --json                    Emit compact JSON instead of TOON
  -h, --help                Show this help
`;

export interface DeleteCliDeps {
  hosted?: Partial<HostedSyncDeps>;
  home?: string;
  cwd?: string;
  stdout: (s: string) => void;
}

export async function deleteCommand(argv: string[], deps: Partial<DeleteCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));

  const { values } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          "doc-key": { type: "string" },
          "expected-version": { type: "string" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.delete,
  );
  if (values.help) {
    stdout(renderUsage(DELETE_USAGE));
    return;
  }
  const key = values["doc-key"]?.trim();
  if (!key) {
    throw new CliError("USAGE", "--doc-key <key> is required", {
      help: `${cliInvocation()} delete --doc-key <key>`,
    });
  }

  if (key.toLowerCase().endsWith(".md")) {
    // A leading `./` names exactly this file, as a key does, with no `.md` alias to guess at.
    await deleteDocument(`./${conceptIdFromPath(`${key.slice(0, -3)}.md`)}.md`, values, stdout);
    return;
  }

  const expectedVersion = expectedVersionFlag(values["expected-version"], `${cliInvocation()} delete --doc-key ${commandToken(key)} --expected-version <v>`);
  const home = deps.hosted?.auth?.home ?? deps.home ?? homedir(), cwd = deps.cwd ?? deps.hosted?.cwd ?? process.cwd();
  if (deps.home !== undefined && deps.hosted?.auth !== undefined && deps.home !== deps.hosted.auth.home) throw new CliError("USAGE", "offline admission and hosted delivery must use the same private-state home");
  const pending = await admitOfflineBlob({ operation: "delete", key, ...(values.dir === undefined ? {} : { dir: values.dir }), ...(expectedVersion === undefined ? {} : { expectedVersion }), home, cwd });
  if (pending) {
    const { finishAdmittedBlob } = await import("../hosted/sync.js");
    const resume = commandFragment`${cliInvocation()} delete --doc-key ${commandToken(key)} --dir ${commandToken(pending.binding.path)}${expectedVersion === undefined ? commandFragment`` : commandFragment` --expected-version ${commandToken(expectedVersion)}`}`;
    await finishAdmittedBlob(pending, "delete", { ...deps.hosted, auth: deps.hosted?.auth ?? defaultHostedAuthDeps(home), cwd, stdout }, resolveMode(values), resume);
    return;
  }

  let deleted: boolean;
  try {
    deleted = await deleteBlob(await openBundle(values.dir), key, expectedVersion ? { expectedVersion } : undefined);
  } catch (err) {
    if (!(err instanceof VersionConflict)) throw classifyBundleError(err);
    throw new CliError(
      "STALE_HEAD",
      `'${key}' has moved since --expected-version ${commandToken(String(err.expected))} was read (current: ` +
        `${err.actual ?? "absent"}) — re-read and retry with the current version.`,
      {
        help: `${cliInvocation()} pull --doc-key ${commandToken(key)} --out <path>`,
        details: { expected: err.expected, actual: err.actual },
      },
    );
  }

  // AXI P6: deleting an ABSENT key is SUCCESS (deleted:false), never NOT_FOUND — exit 0 either way.
  stdout(render({ delete: "deleted", route: "blob", key, deleted, help: [`${cliInvocation()} list`] }, resolveMode(values)));
}
