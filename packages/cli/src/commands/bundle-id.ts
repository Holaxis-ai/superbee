// `superbee bundle id set <id>` — declare this bundle's portable id: `bundle_id` in `docs/bundle`
// under the `Bundle Name` marker type, the field core's `declaredBundleId` reads. A composition of
// the write operations: `documents.update.v1` sets the field on a stored `docs/bundle`, and
// `documents.create.v1` creates it when there is none. Every write operation keeps a declared id as
// it is, so a different existing id is refused, by the same rule on every door.
import { parseArgs } from "node:util";
import {
  BUNDLE_NAME_DOC_ID,
  BUNDLE_NAME_DOC_TYPE,
  bundleIdDeclaration,
  BundleIdRefusedError,
  DocumentNotFoundError,
  isHostedBundleId,
  loadKinds,
  type BundleIdRefusal,
} from "@superbee/core";

import { resolveActor } from "../actor.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { commandToken } from "../command-text.js";
import {
  DECLARATION_COMMON_OPTIONS,
  declarationErrorHooks,
  declarationPersistHook,
  expectedVersionFlag,
  givenFlags,
  openDeclarationTarget,
} from "../declaration-writes.js";
import { CliError } from "../errors.js";
import { cliInvocation } from "../invocation.js";
import { firePostPersist, mutationCliError, runUpdate, runWholeWrite, type OperationWritten } from "../mutate.js";
import { render, renderUsage, resolveMode } from "../output.js";

export const BUNDLE_ID_SET_USAGE = `superbee bundle id set — declare this bundle's portable id

Usage:
  superbee bundle id set <id> [--expected-version <v>] [--actor <name>] [--dir <path>]

Writes bundle_id into docs/bundle, the document a bundle names itself in. Another bundle's
docs/dependencies names this bundle by that id, and 'status --with' checks the two agree.

<id> is lower-case letters and digits joined by '.', '_' or '-', starting with a letter, at most
128 characters (the hosted bundle-id rule).

docs/bundle is created (type '${BUNDLE_NAME_DOC_TYPE}') when missing. An existing docs/bundle keeps
its title, name, body and every other field. Setting a valid id repairs a malformed bundle_id in
place. A docs/bundle of another type is refused (CONFLICT). Setting the id it already has is a
no-op (changed:false). Other bundles resolve links against the declared id, so setting a different
id is refused (CONFLICT) and nothing is written. To really change it, edit
bundle_id in docs/bundle.md by hand, or run 'doc delete docs/bundle' and then set the new id (that
drops the document's title, body and every other field). Either way, update the docs/dependencies
of every bundle that names the old id.

The document is re-serialized on write: YAML comments and formatting in its frontmatter are not
preserved.

Options:
${DECLARATION_COMMON_OPTIONS}
`;

const USAGE_HELP = `${cliInvocation()} bundle id set --help`;

function invalidBundleId(id: string): CliError {
  return new CliError(
    "USAGE",
    `'${id}' is not a portable bundle id: use lower-case letters and digits joined by '.', '_' or '-', starting with a letter, at most 128 characters`,
    { help: USAGE_HELP, details: { reason: "BUNDLE_ID", bundle_id: id } },
  );
}

/** Keep the requested directory in recovery commands for a refused declaration. */
function bundleIdRefusal(refusal: BundleIdRefusal, id: string, dir: string | undefined): CliError {
  if (refusal.reason === "invalid_bundle_id") return invalidBundleId(id);
  if (refusal.reason === "not_bundle_name_doc") {
    const type = refusal.type;
    return new CliError(
      "CONFLICT",
      `${BUNDLE_NAME_DOC_ID} exists with type ${JSON.stringify(type ?? null)}, so it does not name this bundle; ` +
        `give it type '${BUNDLE_NAME_DOC_TYPE}' (${cliInvocation()} doc update ${BUNDLE_NAME_DOC_ID} --type ${commandToken(BUNDLE_NAME_DOC_TYPE)}) or move it, then retry`,
      { help: `${cliInvocation()} doc read ${BUNDLE_NAME_DOC_ID}`, details: { reason: "BUNDLE_DOC_TYPE", type: type ?? null } },
    );
  }
  return new CliError(
    "CONFLICT",
    `this bundle's id is ${JSON.stringify(refusal.current)}, and a declared bundle id does not change: links from other bundles resolve against it. Nothing was written`,
    {
      help: `${cliInvocation()} doc read ${BUNDLE_NAME_DOC_ID}${givenFlags([["dir", dir]])}`,
      details: { reason: "BUNDLE_ID_DIFFERS", current: refusal.current, requested: refusal.requested },
    },
  );
}

export async function bundleId(argv: string[], stdout: (s: string) => void): Promise<void> {
  if (argv[0] !== "set") {
    if (argv[0] === undefined || argv[0] === "-h" || argv[0] === "--help") {
      stdout(renderUsage(BUNDLE_ID_SET_USAGE));
      return;
    }
    throw new CliError("USAGE", `unknown bundle id subcommand: ${argv[0]} (expected set)`, { help: USAGE_HELP });
  }
  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv.slice(1),
        options: {
          "expected-version": { type: "string" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.bundleIdSet,
  );
  if (values.help) {
    stdout(renderUsage(BUNDLE_ID_SET_USAGE));
    return;
  }

  const id = positionals[0]!.trim();
  if (!isHostedBundleId(id)) throw invalidBundleId(id);
  const retry = `${cliInvocation()} bundle id set ${commandToken(id)}`;
  const rerun = `${retry}${givenFlags([["actor", values.actor], ["dir", values.dir]])}`;
  const expectedVersion = expectedVersionFlag(values["expected-version"], `${retry} --expected-version <v>`);
  const actor = resolveActor(values.actor, { help: `${retry} --actor <name>` });
  const target = await openDeclarationTarget(values.dir);
  const registry = await loadKinds(target.bundle);

  // Set the field on the stored docs/bundle (documents.update.v1); with none stored and no version
  // given, create it (documents.create.v1). A create that loses to a concurrent one is a conflict.
  let created = false;
  let previous: unknown = null;
  let written: OperationWritten;
  let mode: "patch" | "create-only" = "patch";
  try {
    try {
      written = await runUpdate({
        bundle: target.bundle,
        id: BUNDLE_NAME_DOC_ID,
        registry,
        ...(actor === undefined ? {} : { actor }),
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        change: (existing) => {
          // A generic update may edit an unrelated document's field. The setter needs the marker.
          bundleIdDeclaration(existing, id);
          previous = existing.frontmatter.bundle_id ?? null;
          return { setFields: { bundle_id: id } };
        },
      });
    } catch (error) {
      if (!(error instanceof DocumentNotFoundError) || expectedVersion !== undefined) throw error;
      mode = "create-only";
      created = true;
      written = await runWholeWrite({
        bundle: target.bundle,
        id: BUNDLE_NAME_DOC_ID,
        registry,
        ...(actor === undefined ? {} : { actor }),
        mode,
        document: () => bundleIdDeclaration(undefined, id),
      });
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof BundleIdRefusedError) throw bundleIdRefusal(error.refusal, id, values.dir);
    const errors = declarationErrorHooks(BUNDLE_NAME_DOC_ID, { expectedVersion, retry: rerun });
    throw await mutationCliError(error, {
      bundle: target.bundle,
      id: BUNDLE_NAME_DOC_ID,
      mode,
      registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      errors: { ...errors, alreadyExists: errors.staleHead },
    });
  }
  const { result } = written;
  if (result.changed) await firePostPersist(declarationPersistHook(target, actor));

  const receipt: Record<string, unknown> = {
    bundle_id: id,
    doc: BUNDLE_NAME_DOC_ID,
    result: !result.changed ? "unchanged" : created ? "created" : "updated",
    previous: result.changed && !created ? previous : null,
    changed: result.changed,
    version: result.version,
  };
  if (result.warnings.length > 0) receipt.warnings = result.warnings;
  receipt.help = [`${cliInvocation()} doc read ${BUNDLE_NAME_DOC_ID}`];
  stdout(render(receipt, resolveMode(values)));
}
