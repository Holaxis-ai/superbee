import { renderUsage } from "../../output.js";
// `doc update <id>` — the field-level PATCH verb; see `../doc.ts`'s header comment for the full
// rationale (Fork 1/Fork 2 of `plans/kind-aware-doc-surface.md`). Dynamic fields also accept the
// version-aware logical aliases declared by core's Kind field-coordinate policy.
import { parseArgs } from "node:util";
import { typedListPatchCliError } from "../../kind-write.js";
import {
  assertTypedListPatch,
  kindFieldInputValue,
  kindFieldsUndeclaredFinding,
  loadKinds,
  progressStatusCoordinate,
  resolveKindFieldCoordinate,
  TypedListPatchError,
  unknownKindFieldNames,
  type Bundle,
  type ConceptId,
  type KindRegistry,
  type OkfDocument,
} from "@superbee/core";
import {
  assertResolvedLocalRouteIdentity,
  boardAttributionForRoute,
  existingGitBoardRoute,
  resolveExistingGitBoardRoute,
  resolveLocalBundleRoute,
} from "../../bundle.js";
import { parseDocUpdateTokensOrUsage } from "../../args.js";
import { CLI_LEAVES } from "../../command-spec.js";
import { assertLeafArity } from "../../positional-arity.js";
import { CliError } from "../../errors.js";
import { render, resolveMode } from "../../output.js";
import { cliInvocation } from "../../invocation.js";
import { writeFindings, writeFindingsHelp } from "../../write-findings.js";
import { firePostPersist, mutationCliError, runMutation, type MutateResult } from "../../mutate.js";
import type { BodyReplacePosture } from "../../body-replace-guards.js";
import { isLegacyPageDoc, LEGACY_PAGE_TYPE_HINT } from "../../legacy-page.js";
import { boardPostPersistHook } from "../../board-attribution.js";
import { resolveActor } from "../../actor.js";
import { conceptIdFromCliArgument, resolveConceptIdCliArgument } from "../../concept-id.js";
import { readExternalTextFile } from "../../external-file.js";
import {
  docUpdateUsage,
  type DocCliDeps,
  defaultReadStdin,
  STDIN_SILENT_NOTE,
  STDIN_SILENT_TIMEOUT,
} from "./common.js";
import { docReadCommand } from "../../doc-read-command.js";
import { commandLiteral, commandToken } from "../../command-text.js";
import { currentExistingGitBoard } from "../../runtime-context.js";
import { scopedHostedCheckoutRoute, withScopedHostedCheckoutMutation } from "../../local-onboarding.js";
import { parseStaleAfter, staleAfterEditionCliError, staleAfterEditionRefusal, type StaleAfterEditionRefusal } from "../../stale-after.js";

const UPDATE_HELP = commandLiteral("doc update --help");

function updateRecovery(boardOnly: boolean) {
  const updateHelp = `${cliInvocation()} ${UPDATE_HELP}`;
  return {
    updateHelp,
    use: (ordinaryHelp: string) => boardOnly ? updateHelp : ordinaryHelp,
    read: (id: string, dir: string | undefined) => boardOnly && !dir?.trim()
      ? updateHelp
      : docReadCommand(cliInvocation(), id, boardOnly ? dir : undefined),
    list: (dir: string) => boardOnly && dir.trim()
      ? `${cliInvocation()} list --dir ${commandToken(dir)} --json`
      : `${cliInvocation()} list`,
  };
}

/** The `doc update` STANDARD patch fields; excludes control flags (--keep-timestamp/--strict/--dir/…). */
const DOC_UPDATE_FIELD_FLAGS = ["title", "description", "type", "stale-after", "body", "body-file"] as const;

/** `doc update` standard value flags that consume the next token (or `=value`) as a single string. */
const DOC_UPDATE_VALUE_FLAGS = new Set([
  "stale-after",
  "title",
  "description",
  "type",
  "body",
  "body-file",
  "dir",
  "remote",
  "expected-version",
  "actor",
]);
/** `doc update` standard boolean flags — no value; `--flag=value` on one of these is a USAGE error. */
const DOC_UPDATE_BOOLEAN_FLAGS = new Set([
  "keep-timestamp",
  "strict",
  "json",
  "replace-links",
  "accept-truncated-body",
]);

interface ParsedDocUpdateArgs {
  help: boolean;
  json: boolean;
  dir?: string;
  remote?: string;
  keepTimestamp: boolean;
  strict: boolean;
  replaceLinks: boolean;
  acceptTruncatedBody: boolean;
  title?: string;
  description?: string;
  type?: string;
  staleAfter?: string;
  /** `undefined` = not given at all; `""` = an explicit empty value (`--body ""`) — same distinction `values.body !== undefined` made. */
  body?: string;
  bodyFile?: string;
  /** `undefined` = not given; `""` = present-but-blank (a USAGE error, checked by the caller). */
  expectedVersion?: string;
  /** `undefined` = not given; `""` = present-but-blank (a USAGE error, checked by the caller). */
  actor?: string;
  positionals: string[];
  /** Every `--<field>` NOT among the standard flags above, captured as a single-value kind-field candidate. */
  kindFields: Map<string, string>;
}

/**
 * Parse `doc update`'s HYBRID grammar via `node:util` `parseArgs` (retiring the last hand-rolled
 * command tokenizer). Standard flags are DECLARED in the `parseArgs` options — so `parseArgs` owns
 * all character-level tokenization (`--x=y`, quoting, `--`, `-h`, and NAMING a shell-glued token) —
 * but each value flag's VALUE is read back from its OWN option token in the walk below, NOT off
 * `values`: under `strict:false` a configured `type:"string"` option given no trailing value comes
 * back as boolean `true` (not `undefined`, and parseArgs does not throw), which read blindly would
 * silently persist e.g. `title:true` or crash a later `.trim()`. The walk preserves
 * `--body`'s "even `''` counts as explicit" distinction and refuses the retired --tag channel. Because a doc's kind fields aren't known until the doc's
 * `type` is read at MUTATE time (and may be `--type`-overridden), they CANNOT be configured up
 * front — so the parse runs `strict:false, tokens:true` and a token walk buckets each option: a
 * KNOWN value/boolean flag is handled with its typed semantics; any OTHER `--<field>` /
 * `--<field>=<value>` is captured as a dynamic kind-field candidate (its value taken from the
 * adjacent leaked-positional token that `strict:false` produces) and validated LATE in
 * semantic input preparation (unknown field / ungoverned type -> USAGE, exit 2 — the taxonomy is unchanged;
 * only some malformed-flag messages improve). `parseArgs` owns all character-level tokenization
 * (`--x=y`, quoting, `--`, short `-h`, and NAMING a shell-glued token). Unlike `new` — whose Kind
 * positional is known before parsing, licensing a strict kind-aware config — pre-reading this doc's
 * type for a strict config would be an extra read AND unsound under concurrency.
 */
function parseDocUpdateArgs(argv: string[], boardOnly: boolean, recovery: ReturnType<typeof updateRecovery>): ParsedDocUpdateArgs {
  const { values: rawValues, tokens } = parseDocUpdateTokensOrUsage(
    () =>
      parseArgs({
        args: argv,
        tokens: true,
        strict: false, // dynamic kind fields are unconfigured — strict:true would reject them
        allowPositionals: true,
        options: {
          title: { type: "string" },
          description: { type: "string" },
          type: { type: "string" },
          "stale-after": { type: "string" },
          body: { type: "string" },
          "body-file": { type: "string" },
          dir: { type: "string" },
          "expected-version": { type: "string" },
          actor: { type: "string" },
          "keep-timestamp": { type: "boolean" },
          strict: { type: "boolean" },
          "replace-links": { type: "boolean" },
          "accept-truncated-body": { type: "boolean" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      }),
  );
  // Boolean flags are read straight off `rawValues` at the return (each wrapped in `Boolean(...)`,
  // which safely coerces the `string | boolean | undefined` that `strict:false` types every value
  // as). STRING value flags are deliberately NOT read from `rawValues`: under `strict:false` a
  // configured `type:"string"` option given no trailing value comes back as boolean `true`
  // (`--title` at end → `title:true`) WITHOUT throwing — reading that
  // back would persist `title:true` (silent corruption) or crash a later `.trim()`. The token walk
  // below instead takes each value flag's value from its OWN option token (`tok.value`, a real
  // `string | undefined`) and throws a clean USAGE when absent, reproducing the retired parser's
  // `takeValue()` guard AND keeping the value type-honest (no `string|boolean` cast for tsc to trust).
  const std: Record<string, string> = {}; // single-value standard flags, keyed by long-option name
  const positionals: string[] = [];
  const kindFields = new Map<string, string>();
  const consumed = new Set<number>(); // argv indices consumed as an unknown option's value

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok.kind === "option-terminator") continue; // bare `--`: trailing args already positional
    if (tok.kind === "positional") {
      if (consumed.has(tok.index)) continue; // was an unknown option's value
      positionals.push(tok.value);
      continue;
    }
    // tok.kind === "option"
    const name = tok.name;
    if (name === "help") continue; // -h/--help -> read from rawValues.help
    if (DOC_UPDATE_BOOLEAN_FLAGS.has(name)) {
      if (tok.value !== undefined) {
        // strict:false won't reject a boolean given `=value`; reject it here instead.
        throw new CliError("USAGE", `--${commandToken(name)} does not take a value (got --${commandToken(name)}=${commandToken(tok.value)})`, {
          help: `${cliInvocation()} doc update --help`,
        });
      }
      continue; // value read from rawValues.<name>
    }
    if (DOC_UPDATE_VALUE_FLAGS.has(name)) {
      // parseArgs already associated the value onto this token (`--x v`, `--x=v`, even greedily
      // consuming a following `--flag` as the value); a MISSING value leaves `tok.value` undefined
      // (parseArgs fell back to boolean `true`) → the same clean USAGE the retired `takeValue()` threw.
      if (tok.value === undefined) {
        throw new CliError("USAGE", `--${commandToken(name)} requires a value`, { help: `${cliInvocation()} doc update --help` });
      }
      std[name] = tok.value; // last-wins across repeats, matching the retired parser
      continue;
    }
    if (name === "tag") {
      const message = boardOnly
        ? "--tag no longer replaces tags. A scoped update cannot replace collections."
        : "--tag no longer replaces tags. Use doc field add/remove/replace-all <id> tags; replace-all requires --expected-version.";
      throw new CliError("USAGE", message, { help: recovery.use(`${cliInvocation()} doc field --help`) });
    }

    // Not a standard flag: a candidate kind-declared field. Validated once the registry is loaded
    // (unknown field / ungoverned type / typo of a standard flag are all rejected there, USAGE/exit 2).
    if (kindFields.has(name)) {
      throw new CliError("USAGE", `--${commandToken(name)} requires exactly ONE value; pass the flag once.`, {
        help: `${cliInvocation()} doc update --help`,
      });
    }
    let value: string | undefined;
    if (tok.value !== undefined) {
      value = tok.value; // --status=done (=form)
    } else {
      const next = tokens[t + 1];
      if (next && next.kind === "positional" && next.index === tok.index + 1) {
        value = next.value; // --status done (adjacent positional)
        consumed.add(next.index);
      }
    }
    if (value === undefined) {
      throw new CliError("USAGE", `--${commandToken(name)} requires a value`, { help: `${cliInvocation()} doc update --help` });
    }
    kindFields.set(name, value);
  }

  return {
    help: Boolean(rawValues.help),
    json: Boolean(rawValues.json),
    dir: std.dir,
    remote: std.remote,
    keepTimestamp: Boolean(rawValues["keep-timestamp"]),
    strict: Boolean(rawValues.strict),
    replaceLinks: Boolean(rawValues["replace-links"]),
    acceptTruncatedBody: Boolean(rawValues["accept-truncated-body"]),
    title: std.title,
    description: std.description,
    type: std.type,
    staleAfter: std["stale-after"],
    body: std.body,
    bodyFile: std["body-file"],
    expectedVersion: std["expected-version"],
    actor: std.actor,
    positionals,
    kindFields,
  };
}

export async function docUpdate(argv: string[], deps: Partial<DocCliDeps>): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const readStdin = deps.readStdin ?? defaultReadStdin;

  const scope = currentExistingGitBoard();
  const boardOnly = scope !== undefined;
  const recovery = updateRecovery(boardOnly);
  const p = parseDocUpdateArgs(argv, boardOnly, recovery);
  if (p.help) {
    stdout(renderUsage(docUpdateUsage(boardOnly)));
    return;
  }
  assertLeafArity(CLI_LEAVES.docUpdate, p.positionals);

  const rawId = p.positionals[0]?.trim();
  if (!rawId) {
    throw new CliError("USAGE", "doc update requires a concept <id> positional", {
      help: recovery.use(`${cliInvocation()} doc update <id> --title <t>`),
    });
  }
  let id = conceptIdFromCliArgument(rawId);
  // A PRESENT-but-blank `--expected-version` is a USAGE error, not "no CAS" — mirrors `doc
  // delete`'s identical guard. Coercing a blank flag to `undefined` here would SILENTLY downgrade
  // an intended compare-and-swap claim into an unconditional (bounded-retry) update.
  if (p.expectedVersion !== undefined && p.expectedVersion.trim() === "") {
    throw new CliError(
      "USAGE",
      boardOnly
        ? "--expected-version was given an empty value. Pass the head_version from a local doc read."
        : "--expected-version was given an empty value — pass a real version token (from a prior read/write receipt) or omit the flag for a normal (retrying) update.",
      { help: boardOnly ? recovery.read(id, p.dir) : `${cliInvocation()} doc update ${commandToken(id)} --expected-version <v>` },
    );
  }
  if (boardOnly && p.expectedVersion === undefined) {
    const target = scope?.hostedOnboarding ? "A checkout update" : "An existing standalone Git board update";
    throw new CliError("USAGE", `${target} requires --expected-version from a local doc read.`, {
      help: recovery.read(id, p.dir),
    });
  }
  const actor = resolveActor(p.actor, { help: recovery.use(`${cliInvocation()} doc update ${commandToken(id)} --actor <name>`) });
  const staleAfter = parseStaleAfter(p.staleAfter);

  // A scoped command must validate its target before opening any optional input channel.
  const board = scope?.hostedOnboarding ? await existingGitBoardRoute(p.dir) : null;
  const hosted = board ? null : await scopedHostedCheckoutRoute(p.dir);
  const scopedRoute = board ?? hosted?.route ?? (boardOnly ? await resolveExistingGitBoardRoute(p.dir, UPDATE_HELP) : undefined);
  const readHelp = (docId: string) => recovery.read(docId, scopedRoute?.bundle.root);

  // A patchable field OTHER than body, given via a flag — title/description/type/kind fields.
  // Computed BEFORE the stdin read below: a FIELD-ONLY patch (one of these given, no --body/
  // --body-file) must never touch stdin at all. Many agent harnesses hand a spawned process an fd 0
  // that IS a real pipe/socket (so `hasRealStdinInput` correctly says "real data source") but whose
  // write end is held open with nothing ever written and never closed — reading it to EOF then blocks
  // forever, even though the caller plainly gave everything the patch needed via flags. (Live incident:
  // `doc update <id> --title … --description …` hung indefinitely under exactly this stdin shape.)
  const otherFieldGiven =
    p.title !== undefined ||
    p.description !== undefined ||
    p.type !== undefined ||
    staleAfter !== undefined ||
    p.kindFields.size > 0;

  // Body source: --body wins, then --body-file, then piped stdin — but stdin is consulted ONLY as a
  // last resort, when NOTHING else was given either (e.g. `cat body.md | … doc update x` with no
  // other flags) — mirrors `doc write`'s F1 guard's "empty stdin counts as nothing given" rule for the
  // non-empty check itself. Read stdin (if relevant) ONCE, before the CAS retry loop below — the
  // stream can only be consumed once.
  let stdinBody: string | undefined;
  // See STDIN_SILENT_TIMEOUT in common.ts: a real-but-silent stdin reads as "nothing given", but the
  // no-field USAGE error below names the condition so the caller can tell "I gave nothing" apart
  // from "my piped body arrived too late".
  let stdinSilentTimeout = false;
  if (p.body === undefined && !p.bodyFile && !otherFieldGiven) {
    const raw = await readStdin();
    stdinSilentTimeout = raw === STDIN_SILENT_TIMEOUT;
    stdinBody = typeof raw === "string" && raw !== "" ? raw : undefined;
  }

  // A patch verb with nothing to patch has no meaningful effect — reject rather than silently no-op,
  // so a caller who forgot a flag gets an actionable error instead of a doc that looks "updated" but
  // changed nothing (control flags like --keep-timestamp/--strict do not count as a patch by themselves).
  const anyFieldGiven =
    otherFieldGiven ||
    p.body !== undefined ||
    Boolean(p.bodyFile) ||
    stdinBody !== undefined;
  if (!anyFieldGiven) {
    throw new CliError(
      "USAGE",
      `doc update requires at least one field to patch (${DOC_UPDATE_FIELD_FLAGS.map((f) => `--${f}`).join("/")} ` +
        `or a kind-declared --<field>, e.g. --progress_status)` +
        // The same silent-stdin signal doc write's receipt carries (see write.ts): when the probe
        // timed out, "nothing to patch" may really mean "your piped body arrived too late".
        (stdinSilentTimeout ? `. Note: ${STDIN_SILENT_NOTE}.` : ""),
      { help: recovery.use(`${cliInvocation()} doc update ${commandToken(id)} --title <t>`) },
    );
  }

  const route = scopedRoute ?? await resolveLocalBundleRoute(p.dir);
  const bundle = route.bundle;
  await assertResolvedLocalRouteIdentity(route);
  id = await resolveConceptIdCliArgument(bundle, rawId);
  const mode = resolveMode({ json: p.json });

  // Load the kind registry ONCE (it doesn't depend on this doc's version) — used below to validate
  // the RESULT of the patch, mirroring `doc write`'s warn-by-default/--strict contract, AND to
  // authorize any dynamic kind-field flags.
  const registry = await loadKinds(bundle);

  // Fork 2: a patch touching ANY kind-declared field is validated STRICTLY (a non-empty warning set —
  // incl. an out-of-enum value — rejects with USAGE/exit 2 and does NOT write), even without --strict.
  // A patch touching ONLY standard fields keeps the pre-existing warn-by-default behavior (--strict
  // still opts in). See the plan's Fork 2 for the full rationale.
  const strict = p.strict || p.kindFields.size > 0;

  // The body this patch writes, in `doc update`'s precedence: --body, then a hosted checkout's
  // --body-file (read once, here), then --body-file (read on each attempt, re-checking a scoped
  // route), then piped stdin. Absent keeps the stored body.
  const hostedBody = hosted && p.body === undefined && p.bodyFile ? await readExternalTextFile(p.bodyFile) : undefined;
  const bodyFile = p.bodyFile;
  const body: DocUpdateInput["body"] =
    p.body !== undefined ? { text: p.body }
    : hostedBody !== undefined ? { text: hostedBody }
    : bodyFile ? {
      read: async () => {
        const text = await readExternalTextFile(bodyFile);
        if (scopedRoute) await assertResolvedLocalRouteIdentity(scopedRoute);
        return text;
      },
    }
    : stdinBody !== undefined ? { text: stdinBody }
    : undefined;
  // Board self-attribution (PR C): a `changed: false` no-op never records (mutate.ts's
  // post-persist contract), so ambient attribution cannot manufacture a "self" actor.
  const onPersisted = boardPostPersistHook(boardAttributionForRoute(route), actor);
  const persist = async (): Promise<DocUpdated> => {
    await assertResolvedLocalRouteIdentity(route);
    // Run.
    let updated: DocUpdated;
    try {
      updated = await updateDocument(bundle, {
        id,
        registry,
        strict,
        actor,
        expectedVersion: p.expectedVersion?.trim(),
        // The body-replace guards (truncated preview, link drop) are the seam's to enforce; this
        // verb only declares its opt-outs. A field-only patch leaves the body unchanged and never
        // trips either.
        bodyReplace: { acceptTruncatedBody: p.acceptTruncatedBody, replaceLinks: p.replaceLinks },
        title: p.title,
        description: p.description,
        type: p.type,
        staleAfter,
        body,
        kindFields: p.kindFields,
        refreshTimestamp: !p.keepTimestamp,
      });
    } catch (error) {
      throw await docUpdateCliError(error);
    }
    if (updated.result.changed) await firePostPersist(onPersisted);
    return updated;
  };
  /** `doc update`'s wording for what its run step threw. */
  const docUpdateCliError = async (error: unknown): Promise<CliError> => {
    if (error instanceof DocUpdateRefusedError) {
      const refusal = error.refusal;
      switch (refusal.reason) {
        case "stale_after":
          return staleAfterEditionCliError(refusal.refusal);
        case "ungoverned": {
          // A `Convention` doc IS the schema, so its `fields`/`governs`/enum keys are not patchable as
          // "kind fields" — signpost the sanctioned schema-edit path here too (cold-start study r3: the
          // pull→edit→promote route only surfaced on the `doc write` refusal, so an agent that reached
          // for `doc update` first hit this dead-end with no way forward).
          const schemaHint =
            refusal.resultType === "Convention" && !boardOnly
              ? ` To change a kind's SCHEMA (add/remove a declared field or enum value), use ` +
                `\`${cliInvocation()} kind field ${commandToken(refusal.governedKind)} add/remove <name>\` (or edit the convention frontmatter directly).`
              : "";
          return new CliError(
            "USAGE",
            `no kind governs type '${refusal.resultType}', so kind field(s) ${[...p.kindFields.keys()].map((f) => `--${commandToken(f)}`).join(", ")} ` +
              `cannot be patched here — only the standard fields (--title/--description/--type/--body/--body-file) ` +
              `are patchable on an ungoverned doc.` +
              schemaHint,
            { help: recovery.use(`${cliInvocation()} kinds`) },
          );
        }
        case "undeclared": {
          const { governs, unknown, declared } = refusal;
          return new CliError(
            "USAGE",
            `unknown field(s) for kind '${governs}': ${unknown.join(", ")} ` +
              `(declared: ${declared.length > 0 ? declared.join(", ") : "none"}; standard patch flags: ` +
              `title, description, type, body, body-file)` +
              (boardOnly ? "." : ` — to ADD a field to the '${governs}' kind: \`${cliInvocation()} kind field ${commandToken(governs)} add <name>\`.`) +
              ` Flags address declared fields only; an undeclared key written in frontmatter follows the kind's undeclared_fields setting (warn by default).`,
            { help: recovery.use(`${cliInvocation()} kinds`) },
          );
        }
        case "supplied_twice":
          return new CliError(
            "USAGE",
            `'${refusal.logicalField}' was supplied more than once; pass it once`,
            { help: recovery.use(`${cliInvocation()} doc update ${commandToken(id)} --${commandToken(refusal.logicalField)} <value>`) },
          );
        case "typed_list":
          return typedListPatchCliError(refusal.governs, refusal.fieldType, refusal.field, "doc update", boardOnly ? recovery.updateHelp : undefined);
      }
    }
    return mutationCliError(error, {
      bundle,
      id,
      mode: "patch",
      registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      ...(boardOnly && { scopedRecovery: { updateHelp: recovery.updateHelp, readHelp } }),
      errors: {
        notFound: () =>
          new CliError("NOT_FOUND", `no concept document at id '${id}'`, { help: recovery.list(bundle.root) }),
        staleHead: (err) =>
          new CliError(
            "STALE_HEAD",
            `'${id}' has moved since --expected-version ${commandToken(String(err.expected))} was read (current: ` +
              `${err.actual ?? "absent"}) — re-read and retry with the current version.`,
            { help: readHelp(id), details: { expected: err.expected, actual: err.actual } },
          ),
      },
    });
  };
  const { result, prior } = hosted ? await withScopedHostedCheckoutMutation(hosted.binding, persist) : await persist();

  // Print.
  const receipt: Record<string, unknown> = {
    doc: "updated",
    id: result.doc.id,
    type: result.doc.frontmatter.type,
    timestamp: result.doc.frontmatter.timestamp ?? null,
    changed: result.changed,
    // The doc's version AFTER this patch (or its unchanged head on a no-op) — the token for a
    // subsequent `--expected-version` compare-and-swap.
    version: result.version,
  };
  // Post-write findings on a changed write only (see `write-findings.ts`); never fail the write.
  const findings = result.changed ? await writeFindings(bundle, result.doc, registry, prior, boardOnly) : [];
  const warnings = [...result.warnings, ...findings];
  if (warnings.length > 0) receipt.warnings = warnings;
  if (result.guidance.length > 0) receipt.guidance = result.guidance;
  // Legacy-naming nudge (legacy-page.ts): fires on the RESULT doc's type at an authoring moment
  // only — never blocks, never on reads.
  if (isLegacyPageDoc(result.doc.frontmatter)) receipt.hint = LEGACY_PAGE_TYPE_HINT;
  receipt.help = [readHelp(result.doc.id), ...writeFindingsHelp(findings, boardOnly ? recovery.updateHelp : undefined)];
  stdout(render(receipt, mode));
}

/** What `doc update` hands its run step: the resolved patch and this door's write posture. */
interface DocUpdateInput {
  id: ConceptId;
  registry: KindRegistry;
  strict: boolean;
  actor?: string;
  expectedVersion?: string;
  bodyReplace: BodyReplacePosture;
  title?: string;
  description?: string;
  /** The result type, as given (trimmed when applied). */
  type?: string;
  staleAfter?: string;
  /** The body to write, or how to read it on each attempt; absent keeps the stored body. */
  body?: { text: string } | { read: () => Promise<string> };
  /** Kind-declared fields by the name given, each with its one value as text. */
  kindFields: ReadonlyMap<string, string>;
  /** Refresh v0.1's legacy meaningful-change clock (false for --keep-timestamp). */
  refreshTimestamp: boolean;
}

interface DocUpdated {
  result: MutateResult;
  /** The version this patch replaced (the winning attempt's): findings are those it introduced. */
  prior?: OkfDocument;
}

/** A patch the current document, its Kind or the bundle's edition refuses; `doc update` words it. */
type DocUpdateRefusal =
  | { reason: "stale_after"; refusal: StaleAfterEditionRefusal }
  /** No Kind governs the result type, so no kind field can be patched; `governedKind` names the
   * Kind a Convention governs, or a placeholder. */
  | { reason: "ungoverned"; resultType: string; governedKind: string }
  | { reason: "undeclared"; governs: string; unknown: string[]; declared: string[] }
  | { reason: "supplied_twice"; logicalField: string }
  | { reason: "typed_list"; governs: string; fieldType: string; field: string };

class DocUpdateRefusedError extends Error {
  readonly refusal: DocUpdateRefusal;
  constructor(refusal: DocUpdateRefusal) {
    super(refusal.reason);
    this.name = "DocUpdateRefusedError";
    this.refusal = refusal;
  }
}

/**
 * Patch the named fields of an existing document. "patch" mode, onAbsent: "fail": Core does the
 * versioned-read -> build -> idempotency -> validate -> CAS-write-with-bounded-retry itself and
 * throws before the patch is prepared on an absent doc, so `existing` below is defined. Words
 * nothing: Core's errors and this command's refusals reach the caller as thrown.
 */
async function updateDocument(bundle: Bundle, input: DocUpdateInput): Promise<DocUpdated> {
  const { kindFields, staleAfter } = input;
  let prior: OkfDocument | undefined;
  const result = await runMutation({
    bundle,
    id: input.id,
    mode: "patch",
    onAbsent: "fail",
    registry: input.registry,
    strict: input.strict,
    actor: input.actor,
    persistActor: true,
    expectedVersion: input.expectedVersion,
    bodyReplace: input.bodyReplace,
    input: async (existingDoc, context) => {
      const staleAfterRefusal = staleAfterEditionRefusal(staleAfter, context.okfVersion);
      if (staleAfterRefusal !== undefined) throw new DocUpdateRefusedError({ reason: "stale_after", refusal: staleAfterRefusal });
      const existing = existingDoc!;
      prior = existing;
      const nextFrontmatter: Record<string, unknown> = {};
      if (staleAfter !== undefined) nextFrontmatter.stale_after = staleAfter;
      if (input.title !== undefined) nextFrontmatter.title = input.title;
      if (input.description !== undefined) nextFrontmatter.description = input.description;
      if (input.type !== undefined) nextFrontmatter.type = input.type.trim();
      // Actor attribution is applied by the mutation only after this candidate has proven
      // substantive. The spread preserves the previous actor on a no-op; ambient attribution can
      // never turn an identical patch into a write.
      // v0.1's legacy meaningful-change clock is refreshed here; v0.2's `generated.at` clock is
      // owned centrally by `mutateDocument` so every trusted write surface advances it identically.
      // `--keep-timestamp` remains the v0.1 compatibility escape hatch.

      let nextBody = existing.body;
      if (input.body !== undefined) nextBody = "text" in input.body ? input.body.text : await input.body.read();

      // Dynamic kind-field patch (Facet 2): only accepted when a kind governs the RESULT type and
      // declares the field — the ONLY dynamic-field mechanism on this surface (matches `new`'s
      // strictness; no command lets a flag write an arbitrary, undeclared frontmatter key).
      if (kindFields.size > 0) {
        const resultType = input.type !== undefined ? input.type.trim() : String(existing.frontmatter.type);
        const kind = input.registry.kinds.get(resultType);
        if (!kind) {
          const governedKind =
            typeof existing.frontmatter.governs === "string" && existing.frontmatter.governs.trim()
              ? existing.frontmatter.governs
              : "<Kind>";
          throw new DocUpdateRefusedError({ reason: "ungoverned", resultType, governedKind });
        }
        const progressCoordinate = progressStatusCoordinate(context.okfVersion, kind);
        // Core owns which named fields the Kind does not declare; the command words the remedy.
        const undeclared = kindFieldsUndeclaredFinding(
          context.okfVersion,
          kind,
          unknownKindFieldNames(context.okfVersion, kind, kindFields.keys()),
        );
        if (undeclared) {
          const { kind: governs, fields: unknown, declared } = undeclared.details;
          throw new DocUpdateRefusedError({ reason: "undeclared", governs, unknown: [...unknown], declared: [...declared] });
        }
        const resolvedFields = new Map<string, NonNullable<ReturnType<typeof resolveKindFieldCoordinate>>>();
        for (const field of kindFields.keys()) {
          resolvedFields.set(field, resolveKindFieldCoordinate(context.okfVersion, kind, field)!);
        }
        const suppliedByStorageField = new Map<string, string>();
        if (staleAfter !== undefined) suppliedByStorageField.set("stale_after", "stale-after");
        for (const [field, value] of kindFields) {
          const coordinate = resolvedFields.get(field)!;
          const previous = suppliedByStorageField.get(coordinate.storageField);
          if (previous) {
            const logicalField = coordinate.storageField === progressCoordinate?.storageField
              ? progressCoordinate.logicalField
              : coordinate.logicalField;
            throw new DocUpdateRefusedError({ reason: "supplied_twice", logicalField });
          }
          suppliedByStorageField.set(coordinate.storageField, field);
          try {
            assertTypedListPatch(kind, coordinate.storageField);
          } catch (error) {
            if (!(error instanceof TypedListPatchError)) throw error;
            throw new DocUpdateRefusedError({ reason: "typed_list", governs: kind.governs, fieldType: error.fieldType, field });
          }
          nextFrontmatter[coordinate.storageField] = kindFieldInputValue(kind, coordinate.storageField, [value]);
        }
      }

      return { kind: "assign", assignments: nextFrontmatter, body: nextBody, refreshTimestamp: input.refreshTimestamp };
    },
  });
  return { result, prior };
}
