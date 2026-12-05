import { kindTitleCandidates } from "../../kind-title-candidates.js";
import { renderUsage } from "../../output.js";
// `doc write <id>` — see `../doc.ts`'s header comment for the full F1 (P1, data loss) rationale and
// the stdin-detection rule this verb's body-source guard depends on.
import { parseArgs } from "node:util";
import {
  DocumentReplaceRefusedError,
  KindConformanceError,
  loadKinds,
  readDoc,
  readBundleEdition,
  type Bundle,
  type ConceptId,
  type DocumentReplaceRefusal,
  type Frontmatter,
  type KindRegistry,
  type OkfDocument,
} from "@superbee/core";
import { assertResolvedLocalRouteIdentity, boardAttributionForRoute, resolveLocalBundleRoute } from "../../bundle.js";
import { CliError } from "../../errors.js";
import { parseLeafOrUsage } from "../../args.js";
import { MANAGED_FIELDS } from "@superbee/operations";
import { CLI_LEAVES } from "../../command-spec.js";
import { render, resolveMode } from "../../output.js";
import { cliInvocation } from "../../invocation.js";
import { writeFindings, writeFindingsHelp } from "../../write-findings.js";
import { firePostPersist, mutationCliError, runWholeWrite, type MutateResult } from "../../mutate.js";
import { isLegacyPageDoc, LEGACY_PAGE_TYPE_HINT } from "../../legacy-page.js";
import { boardPostPersistHook } from "../../board-attribution.js";
import { resolveActor } from "../../actor.js";
import { conceptIdFromCliArgument, resolveConceptIdCliArgument } from "../../concept-id.js";
import { readExternalTextFile } from "../../external-file.js";
import {
  DOC_WRITE_USAGE,
  type DocCliDeps,
  defaultReadStdin,
  STDIN_SILENT_NOTE,
  STDIN_SILENT_TIMEOUT,
} from "./common.js";
import { currentExistingGitBoard } from "../../runtime-context.js";
import { resolveOnboardingRoute } from "../../local-onboarding.js";
import { docReadCommand } from "../../doc-read-command.js";
import { commandLiteral, commandToken, joinCommandTokens, type CommandText } from "../../command-text.js";
import { kindConformanceCliError, kindRefusalFields } from "../../kind-write.js";
import { parseStaleAfter, staleAfterEditionCliError, staleAfterEditionRefusal, type StaleAfterEditionRefusal } from "../../stale-after.js";

/** `doc write`'s wording for the refusal of a Convention whose schema the write would drop. */
function docWriteRefusal(refusal: DocumentReplaceRefusal): CliError {
  const id = refusal.id;
  const governs = (refusal.reason === "convention_overwrite" ? refusal.governs : undefined) ?? "(unknown)";
  return new CliError(
    "USAGE",
    `refusing to overwrite kind convention '${id}' with 'doc write' — it replaces the whole document and ` +
      `would drop the convention's schema (governs/fields/path), un-declaring the '${governs}' kind. To change ` +
      `its title/body, use 'doc update' (it preserves the schema). To change the schema fields, use ` +
      `'${cliInvocation()} kind field ${commandToken(governs)} add/remove <name>' (or edit the convention's markdown frontmatter directly).`,
    { help: `${cliInvocation()} doc update ${commandToken(id)} --title <t>` },
  );
}

/** What `doc write` hands its run step: the resolved document and this door's write posture. */
interface DocWriteInput {
  id: ConceptId;
  mode: "create-only" | "overwrite";
  registry: KindRegistry;
  /** The edition the mode was chosen on. */
  edition: string;
  actor?: string;
  /** The person approved dropping links (`--replace-links`). */
  replaceLinks: boolean;
  frontmatter: Frontmatter;
  body: string;
  /** False when no body source was given (an empty stdin counts as none). */
  bodySupplied: boolean;
  staleAfter?: string;
}

interface DocWritten {
  result: MutateResult;
  /** Frontmatter fields the winning attempt's replaced document carried and this write did not. */
  droppedFields: string[];
  /** The version this write replaced, from the winning attempt: findings are those it introduced. */
  prior?: OkfDocument;
}

/** An input the bundle's edition refuses, judged on each attempt; `doc write` words it. */
type DocWriteInputRefusal =
  | { reason: "stale_after"; refusal: StaleAfterEditionRefusal }
  | { reason: "body_missing" };

class DocWriteInputRefusedError extends Error {
  readonly refusal: DocWriteInputRefusal;
  constructor(refusal: DocWriteInputRefusal) {
    super(refusal.reason);
    this.name = "DocWriteInputRefusedError";
    this.refusal = refusal;
  }
}

/**
 * Create or wholly replace one document with the write operations (`runWholeWrite`): a create, or
 * in "overwrite" mode a replace at the version read, which keeps the stored managed frontmatter.
 * Every read-dependent decision (this command's edition refusals, dropped fields, an existing doc
 * written with no body source, F1, P1 data loss) and the operation's Convention rule (`doc write`
 * has no governs/fields flags, so it would drop the schema and un-declare the kind) are judged
 * against EACH attempt's read, never a stale one from before a concurrent writer's change. A new
 * doc always passes them.
 *
 * Words nothing: Core's errors, the whole-replace refusals and this command's edition refusals
 * reach the caller as thrown.
 */
async function writeDocument(bundle: Bundle, input: DocWriteInput): Promise<DocWritten> {
  const { id, frontmatter, actor } = input;
  // Set on each attempt; the last one read the document the write replaced.
  let droppedFields: string[] = [];
  const { result, prior } = await runWholeWrite({
    bundle,
    id,
    registry: input.registry,
    edition: input.edition,
    ...(actor === undefined ? {} : { actor }),
    mode: input.mode,
    ...(input.replaceLinks ? { links: "replace" as const } : {}),
    document: (fresh, okfVersion) => {
      const staleAfter = staleAfterEditionRefusal(input.staleAfter, okfVersion);
      if (staleAfter !== undefined) throw new DocWriteInputRefusedError({ reason: "stale_after", refusal: staleAfter });
      // Replacing an existing doc needs a body source: `--body ""` blanks it on purpose.
      if (fresh && !input.bodySupplied) throw new DocWriteInputRefusedError({ reason: "body_missing" });

      // Dropped-frontmatter warning (cold-start study r3): `doc write` replaces the WHOLE document, so
      // an overwrite (e.g. re-running the "same" write, expecting idempotency) silently REGRESSES
      // frontmatter fields the existing doc carried that this write didn't re-supply — e.g. a `status`
      // a prior `doc update`/`new` set. Computed fresh on EVERY attempt (never a stale upfront peek),
      // so a competing writer's concurrent field addition is honestly reported too, not misreported
      // from a snapshot the write is about to clobber. (Conventions are REFUSED by the replace; this
      // only reaches ordinary docs / kind instances.)
      // The replace keeps the managed fields as stored, so none of them is dropped.
      droppedFields = fresh ? Object.keys(fresh.frontmatter).filter((k) => !MANAGED_FIELDS.has(k) && !(k in frontmatter)) : [];
      return { frontmatter, body: input.body };
    },
  });
  return { result, droppedFields, prior };
}

/** What a Kind refusal's fix repeats of the refused write: its arguments (without where it ran and
 * how it prints), whether its body can be given again (not one piped on stdin), and its values
 * that `new` also takes. */
interface DocWriteRetry {
  argv: readonly string[];
  repeatable: boolean;
  fields: Record<string, string | undefined>;
  tags: readonly string[];
  options: Record<string, string | undefined>;
}

/** The Kind fields `doc write` itself sets, and its flag for each. */
const DOC_WRITE_FIELD_FLAGS: Readonly<Record<string, string>> = {
  title: "--title",
  description: "--description",
  resource: "--resource",
  actor: "--actor",
  stale_after: "--stale-after",
};

/**
 * `doc write`'s wording for a Kind refusal: what failed, that nothing was written, and a command
 * that completes the write. When `doc write` has a flag for every field to fix, the same write with
 * those flags added (not for a body piped on stdin, which a command cannot repeat). Otherwise
 * `doc write` cannot set them: for an existing document, `doc update`, which changes those fields
 * and keeps the rest; for a new one, `new`, which creates it with them. Else `kinds`.
 */
async function kindRefusalCliError(
  error: KindConformanceError,
  bundle: Bundle,
  registry: KindRegistry,
  retry: DocWriteRetry,
): Promise<CliError> {
  const id = error.id;
  const stored = await readDoc(bundle, id).then((doc) => doc, () => undefined);
  const generic = kindConformanceCliError(error, registry, `${cliInvocation()} kinds`, stored !== undefined, undefined, false, stored?.frontmatter.type ?? null);
  const found = kindRefusalFields(error, registry);
  const said = (fix: string, help: string) =>
    new CliError("USAGE", `${generic.message.replace(/\.?$/, ".")} Nothing was written: every write must satisfy its Kind. ${fix}, for example: ${help}`, {
      help,
      details: generic.details,
    });
  if (found && found.lists.length === 0 && found.fields.length > 0) {
    const names = found.fields.map(({ field }) => `'${field}'`).join(", ");
    if (retry.repeatable && found.fields.every(({ field }) => Object.hasOwn(DOC_WRITE_FIELD_FLAGS, field))) {
      const flags = found.fields.map(({ field, placeholder }) => joinCommandTokens([commandToken(DOC_WRITE_FIELD_FLAGS[field]!), placeholder]));
      const command = `${cliInvocation()} doc write ${joinCommandTokens([...retry.argv.map((arg) => commandToken(arg)), ...flags])}`;
      return said(`Retry with ${found.fields.map(({ field }) => DOC_WRITE_FIELD_FLAGS[field]).join(", ")}`, command);
    }
    if (stored !== undefined && generic.help?.startsWith(`${cliInvocation()} doc update `)) {
      return said(`'doc write' replaces the whole document and cannot set ${names}; to change some fields and keep the rest, use 'doc update' instead`, generic.help);
    }
    if (stored === undefined && retry.repeatable) {
      // The write's own values that 'new' takes: the Kind's declared fields and its standard options.
      const kind = registry.kinds.get(error.governs);
      const declared = new Set([...(kind?.fields.required ?? []), ...(kind?.fields.optional ?? [])]);
      const carried: CommandText[] = [];
      for (const [field, value] of Object.entries(retry.fields))
        if (value !== undefined && declared.has(field)) carried.push(commandToken(`--${field}`), commandToken(value));
      if (declared.has("tags")) for (const tag of retry.tags) carried.push(commandLiteral("--tags"), commandToken(tag));
      for (const [flag, value] of Object.entries(retry.options)) if (value !== undefined) carried.push(commandToken(flag), commandToken(value));
      const command = `${cliInvocation()} new ${joinCommandTokens([commandToken(error.governs), commandToken(id), ...carried, ...found.flags])}`;
      return said(`'doc write' cannot set ${names}; create it with 'new' instead`, command);
    }
  }
  return kindConformanceCliError(error, registry, `${cliInvocation()} kinds`, false, undefined, true);
}

/** `doc write`'s wording for what its run step threw. */
async function docWriteCliError(
  error: unknown,
  bundle: Bundle,
  id: ConceptId,
  mode: DocWriteInput["mode"],
  registry: KindRegistry,
  retry: DocWriteRetry,
): Promise<CliError> {
  if (error instanceof KindConformanceError) return kindRefusalCliError(error, bundle, registry, retry);
  if (error instanceof DocWriteInputRefusedError) {
    const refusal = error.refusal;
    if (refusal.reason === "stale_after") return staleAfterEditionCliError(refusal.refusal);
    return new CliError(
      "USAGE",
      `'${id}' already exists and no body source was given (--body, --body-file, or piped stdin): ` +
        `'doc write' replaces the whole document, body included. Send the body, pass --body "" to blank it, ` +
        `or run '${cliInvocation()} doc update ${commandToken(id)}' to change other fields and keep the body.`,
      { help: `${cliInvocation()} doc update ${commandToken(id)}` },
    );
  }
  if (error instanceof DocumentReplaceRefusedError) return docWriteRefusal(error.refusal);
  return mutationCliError(error, {
    bundle,
    id,
    mode,
    registry,
    helpOnKindReject: `${cliInvocation()} kinds`,
    errors: {
      alreadyExists: () => new CliError("ALREADY_EXISTS", `'${id}' already exists`, {
        help: `${cliInvocation()} doc update ${commandToken(id)}`,
      }),
      staleHead: (err) =>
        new CliError(
          "STALE_HEAD",
          `'${id}' changed concurrently while re-checking outbound links (moved since ${err.expected ?? "absent"}; ` +
            `now ${err.actual ?? "absent"}) — retries exhausted; re-run the write.`,
          { help: `${cliInvocation()} doc read ${commandToken(id)}` },
        ),
    },
  });
}

const LOCAL_WRITE_USAGE = "superbee doc write <id> --type <type> --create-only --dir <local-bundle> --body <markdown> [--title <title>] [--actor <actor>] [--json]";

export async function docWrite(argv: string[], deps: Partial<DocCliDeps>): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const readStdin = deps.readStdin ?? defaultReadStdin;

  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          type: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          resource: { type: "string" },
          tag: { type: "string", multiple: true },
          "stale-after": { type: "string" },
          body: { type: "string" },
          "body-file": { type: "string" },
          "replace-links": { type: "boolean" },
          "create-only": { type: "boolean" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.docWrite,
  );
  const scoped = currentExistingGitBoard()?.localOnboarding;
  if (values.help) {
    stdout(renderUsage(scoped ? LOCAL_WRITE_USAGE : DOC_WRITE_USAGE));
    return;
  }

  const rawId = positionals[0]?.trim();
  if (!rawId) {
    throw new CliError("USAGE", "doc write requires a concept <id> positional", {
      help: `${cliInvocation()} doc write <id> --type <t>`,
    });
  }
  let id = conceptIdFromCliArgument(rawId);
  const type = values.type?.trim();
  if (!type) {
    throw new CliError("USAGE", "--type <t> is required (OKF concepts must carry a non-empty type)", {
      help: `${cliInvocation()} doc write ${commandToken(id)} --type <t>`,
    });
  }
  const actor = resolveActor(values.actor, { help: `${cliInvocation()} doc write ${commandToken(id)} --actor <name>` });
  const staleAfter = parseStaleAfter(values["stale-after"]);

  let localRoute;
  if (scoped) {
    const supported = ["create-only", "dir", "body", "type", "title", "actor", "json"];
    if (!values["create-only"] || values.body === undefined || Object.keys(values).some(key => !supported.includes(key))) {
      throw new CliError("USAGE", "Local document creation requires --create-only and an inline --body.", { help: LOCAL_WRITE_USAGE });
    }
    localRoute = await resolveOnboardingRoute(values.dir);
    if (localRoute.kind !== "scoped-local") throw new CliError("USAGE", "Create documents in an ordinary local bundle. Git board edits require a guarded update.");
  }

  // Body source: --body wins, then --body-file, then piped stdin. `bodySourceGiven` tracks whether
  // the caller supplied a body source at all: --body (even --body "") and --body-file always count,
  // even when their content is empty; piped stdin counts ONLY when its content is non-empty
  // (belt-and-braces: an empty stdin read is treated the same as no input at all, since an agent
  // harness's redirected-but-dataless stdin can otherwise be indistinguishable from a deliberate
  // empty pipe). This is the F1 guard below's load-bearing distinction.
  let body: string;
  let bodySourceGiven: boolean;
  // The probe found a real-but-silent stdin (see STDIN_SILENT_TIMEOUT in common.ts): same "nothing
  // given" body decision as `undefined`, but surfaced as a receipt `note` below — a NEW doc created
  // with an empty body while a slow producer's bytes arrive too late must not be silent.
  let stdinSilentTimeout = false;
  if (values.body !== undefined) {
    body = values.body;
    bodySourceGiven = true;
  } else if (values["body-file"]) {
    body = await readExternalTextFile(values["body-file"]);
    bodySourceGiven = true;
  } else {
    const stdinRead = await readStdin();
    stdinSilentTimeout = stdinRead === STDIN_SILENT_TIMEOUT;
    const stdinBody = typeof stdinRead === "string" ? stdinRead : undefined;
    bodySourceGiven = stdinBody !== undefined && stdinBody !== "";
    body = stdinBody ?? "";
  }

  const frontmatter: Frontmatter = { type };
  if (staleAfter !== undefined) frontmatter.stale_after = staleAfter;
  if (values.title !== undefined) frontmatter.title = values.title;
  if (values.description !== undefined) frontmatter.description = values.description;
  if (values.resource !== undefined) frontmatter.resource = values.resource;
  if (values.tag && values.tag.length > 0) frontmatter.tags = values.tag;

  const route = localRoute ?? await resolveLocalBundleRoute(values.dir);
  const bundle = route.bundle;
  await assertResolvedLocalRouteIdentity(route);
  id = await resolveConceptIdCliArgument(bundle, rawId);

  // `--replace-links` is the person saying yes to dropping links their new body leaves out; the
  // link-drop and truncated-preview guards are the operation's to enforce.
  const replaceLinks = Boolean(values["replace-links"]);

  // If a kind convention governs `type`, the write validates strictly against it: a finding is a
  // USAGE error (exit 2) that does NOT write. The operation runs this decision before writing,
  // defaulting `frontmatter.timestamp` first so a kind that requires `timestamp` validates against
  // the value that will actually be persisted. A conventions-free
  // bundle (no Convention docs) loads an empty registry, so this is a no-op.
  const edition = await readBundleEdition(bundle);
  const registry = await loadKinds(bundle, { okfVersion: edition });
  const createOnly = values["create-only"] || edition === "0.3";
  const mode = createOnly ? "create-only" : "overwrite";

  await assertResolvedLocalRouteIdentity(route);
  // Board self-attribution (PR C): fires only after a substantive persisted write — never a
  // refused/failed one — and only for the conventional board bundle (see board-attribution.ts).
  const onPersisted = route.kind === "scoped-local" ? undefined : boardPostPersistHook(boardAttributionForRoute(route), actor);

  // Run.
  let written: DocWritten;
  try {
    written = await writeDocument(bundle, {
      id,
      mode,
      registry,
      edition,
      actor,
      replaceLinks,
      frontmatter,
      body,
      bodySupplied: bodySourceGiven,
      staleAfter,
    });
  } catch (error) {
    // The same write again, as typed, without where it ran and how it prints (as every hint here).
    const retryArgv = argv.filter((arg, at) => arg !== "--json" && arg !== "--dir" && argv[at - 1] !== "--dir" && !arg.startsWith("--dir="));
    const repeatable = values.body !== undefined || values["body-file"] !== undefined || !bodySourceGiven;
    throw await docWriteCliError(error, bundle, id, mode, registry, {
      argv: retryArgv,
      repeatable,
      fields: { title: values.title, description: values.description, resource: values.resource },
      tags: values.tag ?? [],
      options: { "--stale-after": values["stale-after"], "--actor": values.actor, "--body": values.body, "--body-file": values.body !== undefined ? undefined : values["body-file"] },
    });
  }
  const { result, droppedFields, prior } = written;
  if (result.changed) await firePostPersist(onPersisted);

  // Print.
  const saved = result.doc;
  const receipt: Record<string, unknown> = {
    doc: "written",
    changed: result.changed,
    id: saved.id,
    type: saved.frontmatter.type,
    timestamp: saved.frontmatter.timestamp ?? null,
    // The content-addressed version token of this write — pass it back as `--expected-version` for a
    // later optimistic doc update/delete (see also `doc history`).
    version: result.version,
  };
  if (result.changed && droppedFields.length > 0) {
    receipt.dropped_fields = droppedFields;
    receipt.note =
      `'doc write' is a FULL replace and dropped ${droppedFields.length} frontmatter field(s) not re-supplied: ` +
      `${droppedFields.join(", ")}. To change fields while preserving the rest (e.g. a status set by 'doc update' ` +
      `or 'new'), use '${cliInvocation()} doc update ${commandToken(id)}' instead.`;
  }
  // ONLY on the silent-timeout path (never for /dev/null-shaped stdin, an explicit --body, or a
  // delivered pipe): the write proceeded with an empty body after fd 0 — a real open pipe — stayed
  // silent past the probe bound. Joined after a dropped-fields note when both apply (both are true).
  if (stdinSilentTimeout) {
    receipt.note = receipt.note ? `${receipt.note}\n${STDIN_SILENT_NOTE}` : STDIN_SILENT_NOTE;
  }
  // Post-write findings (links that will not register, absent targets, an undeclared type) on
  // a changed write only; advisory, so they never fail the write and print nothing when empty.
  // Title-selection guidance also explains unchanged writes: no matching titled schema was used.
  const findings = result.changed ? await writeFindings(bundle, saved, registry, prior, scoped) : [];
  const candidates = typeof saved.frontmatter.type === "string" ? kindTitleCandidates(registry, saved.frontmatter.type) : undefined;
  const warnings = [...result.warnings, ...findings].filter((warning) => !candidates || warning.code !== "KIND_TYPE_UNDECLARED");
  if (candidates) warnings.push({
    code: "KIND_TYPE_UNDECLARED",
    message: `'${saved.frontmatter.type}' has no declared Kind. This document remains ungoverned; schemas with that display title were not used. Choose an exact governs value to use a listed schema.`,
    field: "type",
    severity: "warning",
    details: { kind_candidates: candidates },
  });
  if (warnings.length > 0) receipt.warnings = warnings;
  if (result.guidance.length > 0) receipt.guidance = result.guidance;
  // Retired-kind hint: authoring-moment only, never blocks, never on reads.
  if (isLegacyPageDoc(saved.frontmatter)) receipt.hint = LEGACY_PAGE_TYPE_HINT;
  const readHelp = scoped
    ? docReadCommand(cliInvocation(), saved.id, bundle.root)
    : `${cliInvocation()} doc read ${commandToken(saved.id)}`;
  receipt.help = [readHelp, ...writeFindingsHelp(findings, scoped ? LOCAL_WRITE_USAGE : undefined)];

  stdout(render(receipt, resolveMode(values)));
}
