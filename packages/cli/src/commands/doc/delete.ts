import { renderUsage } from "../../output.js";
// `doc delete <id>` — see `../doc.ts`'s header comment; hard-delete, idempotent, non-cascading.
import { parseArgs } from "node:util";
import { pathFromConceptId, isReservedFile, VersionConflict } from "@superbee/core";
import { assertResolvedLocalRouteIdentity, boardAttributionForRoute, resolveLocalBundleRoute } from "../../bundle.js";
import { CliError, classifyBundleError } from "../../errors.js";
import { assertActorAcceptedByBundle, resolveActor } from "../../actor.js";
import { boardPostPersistHook } from "../../board-attribution.js";
import { expectedVersionFlag } from "../../declaration-writes.js";
import { firePostPersist, runDelete } from "../../mutate.js";
import { parseLeafOrUsage } from "../../args.js";
import { CLI_LEAVES } from "../../command-spec.js";
import { render, resolveMode } from "../../output.js";
import { cliInvocation } from "../../invocation.js";
import { conceptIdFromCliArgument, resolveConceptIdCliArgument } from "../../concept-id.js";
import { DOC_DELETE_USAGE, type DocCliDeps } from "./common.js";
import { commandToken } from "../../command-text.js";

export async function docDelete(argv: string[], deps: Partial<DocCliDeps>): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));

  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          "expected-version": { type: "string" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.docDelete,
  );
  if (values.help) {
    stdout(renderUsage(DOC_DELETE_USAGE));
    return;
  }

  const rawId = positionals[0]?.trim();
  if (!rawId) {
    throw new CliError("USAGE", "doc delete requires a concept <id> positional", {
      help: `${cliInvocation()} doc delete <id>`,
    });
  }
  await deleteDocument(rawId, values, stdout);
}

/** Delete the document `raw` names: `doc delete`, and `delete` when its key is a document's. */
export async function deleteDocument(
  raw: string,
  values: { "expected-version"?: string; actor?: string; dir?: string; json?: boolean },
  stdout: (s: string) => void,
): Promise<void> {
  // Decidable without a bundle, so before any I/O. The document `index.md` is spelled `index.md.md`.
  const named = conceptIdFromCliArgument(raw);
  if (isReservedFile(pathFromConceptId(named))) {
    throw new CliError(
      "USAGE",
      `'${named}' is a reserved file (index.md/log.md) — reserved files cannot be deleted.`,
      { help: `${cliInvocation()} doc delete --help` },
    );
  }
  const expectedVersion = expectedVersionFlag(values["expected-version"], `${cliInvocation()} doc delete ${commandToken(named)} --expected-version <v>`);

  const route = await resolveLocalBundleRoute(values.dir);
  const { bundle } = route;
  await assertResolvedLocalRouteIdentity(route);
  const id = await resolveConceptIdCliArgument(bundle, raw);
  const actor = resolveActor(values.actor, { help: `${cliInvocation()} doc delete ${commandToken(id)} --actor <name>` });
  let deleted: boolean;
  try {
    await assertActorAcceptedByBundle(bundle, actor);
    const onPersisted = boardPostPersistHook(boardAttributionForRoute(route), actor);
    await assertResolvedLocalRouteIdentity(route);
    deleted = await runDelete({ bundle, id, expectedVersion });
    if (deleted) await firePostPersist(onPersisted);
  } catch (error) {
    if (!(error instanceof VersionConflict)) throw classifyBundleError(error);
    throw new CliError(
      "STALE_HEAD",
      `'${id}' has moved since --expected-version ${commandToken(String(error.expected))} was read (current: ` +
        `${error.actual ?? "absent"}) — re-read and retry with the current version.`,
      {
        help: `${cliInvocation()} doc read ${commandToken(id)}`,
        details: { expected: error.expected, actual: error.actual },
      },
    );
  }

  // AXI P6: deleting an ABSENT id is SUCCESS (deleted:false), never NOT_FOUND — exit 0 either way.
  stdout(render({ doc: "deleted", id, deleted, help: [`${cliInvocation()} list`] }, resolveMode(values)));
}
