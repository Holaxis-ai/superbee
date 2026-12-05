import { renderUsage } from "../output.js";
// `superbee kind field "<Kind>" <add|remove> <name> …` — EDIT a kind convention's declared
// schema (add/remove a field, restrict it to an enum). The plural `kinds` command LISTS what a bundle
// declares; this SINGULAR `kind` command MUTATES one convention doc — the same plural-lists /
// singular-mutates split as `recipes`/`recipe`.
//
// Before this, evolving a kind's schema meant hand-editing the convention's markdown frontmatter — the recurring maintenance-journey gap the cold-start usability
// study surfaced in every round (C3). This closes it: it reads the governing convention doc (its id
// comes from `loadKinds`), edits the raw `fields.{required,optional,values}` in place while preserving
// everything else (governs/path/sections/body, and any `fields.*` sibling key it doesn't own — e.g.
// `terminal` — carried through verbatim), and writes it back through the ordinary engine. It is just a
// doc read + write. Idempotent: adding an
// already-declared field, or removing an absent one, is a no-op that exits 0.
import { parseArgs } from "node:util";
import {
  isKindFieldType,
  KIND_FIELD_TYPES,
  loadKinds,
  parseConventionDoc,
  PROGRESS_STATUS_FIELD,
  progressStatusStorageField,
  projectKindForAuthoring,
  readBundleEdition,
  RESERVED_KIND_FIELD_NAMES,
  type Bundle,
  type ConceptId,
  type KindConvention,
  type KindFieldMutation,
  type KindRegistry,
} from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import { kindsChangeField, OperationRefusal, type KindChangePorts, type SavedWrite } from "@superbee/operations";
import { openBundle } from "../bundle.js";
import { CliError } from "../errors.js";
import { guardedForWrites, runWhole } from "../local-operations.js";
import { commandFragment, commandLiteral, commandQuoted, commandToken, joinCommandTokens, type CommandText } from "../command-text.js";
import { parseSelectorOrUsage, type SelectorResolution } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";
import { mutationCliError } from "../mutate.js";
import { kindDismissCommand, kindDraftCommand } from "./kind-draft.js";

/** The core parser owns the one authoritative set of field names reserved by mutation surfaces. */
const RESERVED_FIELD_NAMES = new Set<string>(RESERVED_KIND_FIELD_NAMES);

export const KIND_USAGE = `superbee kind — edit, draft, or dismiss a bundle's kind conventions

Usage:
  superbee kind field "<Kind>" add <name> [--required] [--values <a,b,c>] [--type <type>] [options]
  superbee kind field "<Kind>" remove <name> [options]
  superbee kind draft "<Type>" [--apply <plan-token>] [options]
  superbee kind dismiss "<Type>" [--reason <text>] [options]

'kind field' adds or removes a DECLARED field on the '<Kind>' kind's governing convention doc.
The plural 'kinds' command LISTS what a bundle declares; this singular 'kind' command MUTATES one
(mirroring 'recipes'/'recipe'). A field added without --required is OPTIONAL; --values restricts
it to an enumerated set, and --type declares its value type in fields.types. Both change the
declaration only; existing instances are never rewritten. A change that narrows the Kind (a
required field, values or a type) is checked against every existing instance first: if the change
would make any of them invalid, nothing is written and the error names them with a command that
fixes each (exit 2). An instance already out of step on another field does not count. A new
required field is added optional first, set on each instance, then added again with --required.
Idempotent: adding an already-declared field (or removing an absent one)
is a no-op that exits 0. Preserves everything else on the convention (governs/path/sections/body,
and any fields.* sibling key this command does not own — e.g. a declared 'terminal' set).

'kind draft' proposes a Kind for a recurring type with no declared schema. Without --apply it is READ-ONLY:
it infers a candidate convention from the type's existing instances (required = fields present on
every instance; H1 sections at 100% only; a builtin recipe's definition is adopted verbatim when
one governs the type), MEASURES the post-apply warning count by validating every instance, prices
each optional-field/section promotion, and prints one exact apply command bound to a plan token.
Applying requires that token; any instance write, edition change, or schema change in between
refuses with STALE_HEAD and the fresh-draft command. Apply only after the human accepts. After
the save the instances are checked once more; any written meanwhile that fail the saved Kind are
named under instance_warnings.
A type with more than 5,000 instances is not drafted, nor is a type a Kind governs under a
near-miss spelling (case, spaces, hyphens, underscores), nor Convention, Connector, View or Site,
the model's own types.
When a governs-only convention already names the type (a dismissal or a hand-authored record),
draft redrafts it in place: the id, title and every frontmatter key the draft does not own are
kept; any description or body it would replace is listed under replaces_prose, and any other
existing value it changes under replaces_fields, with current and proposed values, before apply.

'kind dismiss' records a deliberate human decline as a declaration-free convention (governs only,
zero validation obligations) so no future session re-proposes a Kind for that type — on any
machine, once the bundle syncs. Reopen later with 'kind draft' (a dismissal is redraftable).
A type already declined, governed (under any near-miss spelling) or one of the model's own types
is refused, and nothing is written.

Options:
  --required            Add the field as REQUIRED (default: optional; 'field add' only)
  --values <a,b,c>      Restrict the field to this comma-separated enum ('field add' only)
  --type <type>         Declare the field's value type ('field add' only), one of:
                        ${KIND_FIELD_TYPES.join(", ")}
  --apply <plan-token>  Apply the exact previously inspected draft plan ('draft' only)
  --reason <text>       Record why the Kind was declined ('dismiss' only)
  --dir <path>          Bundle directory (default: discovered from the cwd)
  --actor <name>        Attribute this write. OKF 0.2 and 0.3 bundles need an OKF actor:
                        human:<id>, process:<id>, or <producer>/<version> (e.g. openai/codex)
  --json                Emit compact JSON instead of TOON
  -h, --help            Show this help
`;

/** Injectable seam so the parse→edit wiring is unit-testable. */
export interface KindCliDeps {
  stdout: (s: string) => void;
}

/** The three `kind` sub-verbs' selector payloads, discriminated on `mode`. */
type KindSelectorPayload =
  | { mode: "draft"; kindName: string | undefined }
  | { mode: "dismiss"; kindName: string | undefined }
  | { mode: "field"; kindName: string | undefined; action: "add" | "remove"; fieldName: string | undefined };

export async function kind(argv: string[], deps: Partial<KindCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));

  const { values, selection } = parseSelectorOrUsage(
    () =>
      parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          required: { type: "boolean" },
          values: { type: "string" },
          type: { type: "string" },
          apply: { type: "string" },
          reason: { type: "string" },
          dir: { type: "string" },
          actor: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      }),
    "kind",
    (positionals): SelectorResolution<KindSelectorPayload> => {
      const sub = positionals[0]?.trim();
      if (sub === "draft" || sub === "dismiss") {
        const kindName = positionals[1];
        const data = [kindName, ...positionals.slice(2)].filter((value): value is string => value !== undefined);
        return {
          kind: "selected",
          leaf: sub === "draft" ? CLI_LEAVES.kindDraft : CLI_LEAVES.kindDismiss,
          data,
          payload: { mode: sub, kindName },
        } as const;
      }
      if (sub !== "field") return { kind: "unknown", token: positionals[0], reason: "subresource" } as const;
      const action = positionals[2]?.trim();
      if (action !== "add" && action !== "remove") return { kind: "unknown", token: action, reason: "action" } as const;
      const kindName = positionals[1];
      const fieldName = positionals[3];
      const data = [kindName, fieldName, ...positionals.slice(4)].filter((value): value is string => value !== undefined);
      return {
        kind: "selected",
        leaf: action === "add" ? CLI_LEAVES.kindFieldAdd : CLI_LEAVES.kindFieldRemove,
        data,
        payload: { mode: "field", kindName, action, fieldName },
      } as const;
    },
  );
  if (selection.kind === "help" || selection.kind === "navigation") {
    stdout(renderUsage(KIND_USAGE));
    return;
  }

  const helpHint = `${cliInvocation()} kind field "<Kind>" add <name>`;
  if (selection.kind === "unknown") {
    const message = selection.reason === "action"
      ? `kind field <Kind> <action>: action must be 'add' or 'remove', got '${selection.token ?? ""}'`
      : `kind: unknown or missing sub-resource '${selection.token ?? ""}' — supported: 'field' (edit a kind's declared fields), 'draft' (propose a Kind for an ungoverned type), 'dismiss' (record a decline)`;
    throw new CliError(
      "USAGE",
      message,
      { help: helpHint },
    );
  }
  const payload = selection.payload!;
  if (payload.mode === "draft" || payload.mode === "dismiss") {
    const typeName = payload.kindName?.trim();
    if (!typeName) {
      throw new CliError("USAGE", `kind ${payload.mode} requires a "<Type>"`, {
        help: `${cliInvocation()} kind ${payload.mode} "<Type>"`,
      });
    }
    if (values.required || values.values !== undefined || values.type !== undefined) {
      throw new CliError("USAGE", "--required/--values/--type apply to 'kind field add', not 'kind draft'/'kind dismiss'", {
        help: helpHint,
      });
    }
    if (payload.mode === "dismiss" && values.apply !== undefined) {
      throw new CliError("USAGE", "--apply applies to 'kind draft', not 'kind dismiss'", {
        help: `${cliInvocation()} kind draft "<Type>" --apply <plan-token>`,
      });
    }
    if (payload.mode === "draft" && values.reason !== undefined) {
      throw new CliError("USAGE", "--reason applies to 'kind dismiss', not 'kind draft'", {
        help: `${cliInvocation()} kind dismiss "<Type>" --reason <text>`,
      });
    }
    if (values.actor !== undefined && values.actor.trim() === "") {
      throw new CliError("USAGE", "--actor was given an empty value — pass an actor identity or omit the flag.", {
        help: helpHint,
      });
    }
    if (payload.mode === "draft") await kindDraftCommand(typeName, values, stdout);
    else await kindDismissCommand(typeName, values, stdout);
    return;
  }
  const kindName = payload.kindName?.trim();
  const action = payload.action;
  const requestedFieldName = payload.fieldName?.trim();
  if (values.apply !== undefined || values.reason !== undefined) {
    throw new CliError("USAGE", "--apply/--reason apply to 'kind draft'/'kind dismiss', not 'kind field'", {
      help: helpHint,
    });
  }
  if (!kindName) {
    throw new CliError("USAGE", 'kind field requires a "<Kind>"', { help: helpHint });
  }
  if (!requestedFieldName) {
    throw new CliError("USAGE", `kind field "${kindName}" ${action} requires a <name>`, { help: helpHint });
  }
  // Reject new collisions, but keep `remove` available as the supported migration path for a
  // convention authored before a name became reserved.
  if (action === "add" && RESERVED_FIELD_NAMES.has(requestedFieldName)) {
    throw new CliError(
      "USAGE",
      `'${requestedFieldName}' is reserved by the CLI and cannot be added as a kind field.`,
      { help: helpHint },
    );
  }
  if (action === "remove" && (values.required || values.values !== undefined || values.type !== undefined)) {
    throw new CliError("USAGE", "--required/--values/--type apply to 'add', not 'remove'", { help: helpHint });
  }
  const fieldType = values.type?.trim();
  if (fieldType !== undefined && !isKindFieldType(fieldType)) {
    throw new CliError("USAGE", `${JSON.stringify(fieldType)} is not a field type; --type takes one of: ${KIND_FIELD_TYPES.join(", ")}`, {
      help: helpHint,
    });
  }
  if (fieldType === "https-url-list" && values.values !== undefined) {
    throw new CliError("USAGE", "--values cannot restrict an https-url-list field", { help: helpHint });
  }
  if (values.actor !== undefined && values.actor.trim() === "") {
    throw new CliError("USAGE", "--actor was given an empty value — pass an actor identity or omit the flag.", {
      help: helpHint,
    });
  }

  let enumVals: string[] | undefined;
  if (values.values !== undefined) {
    enumVals = values.values
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    if (enumVals.length === 0) {
      throw new CliError("USAGE", "--values was empty — pass a comma-separated list (e.g. --values todo,doing,done)", {
        help: helpHint,
      });
    }
  }

  const bundle = await openBundle(values.dir);
  // The edition this command decides on, read once: the registry, the operation and Core use it.
  const okfVersion = await readBundleEdition(bundle);
  const registry = await loadKinds(bundle, { okfVersion });
  const target = registry.kinds.get(kindName);
  if (!target) {
    const known = [...registry.kinds.keys()].sort();
    throw new CliError(
      "USAGE",
      known.length > 0
        ? `unknown kind '${kindName}' (declared: ${known.join(", ")})`
        : `unknown kind '${kindName}' (no kinds declared in this bundle)`,
      { help: `${cliInvocation()} kinds` },
    );
  }
  // Run.
  let saved: SavedWrite;
  try {
    saved = await changeKindField(bundle, {
      registry,
      edition: okfVersion,
      actor: values.actor?.trim(),
      change: { kind: kindName, field: requestedFieldName, action, required: values.required, values: enumVals, ...(fieldType !== undefined ? { type: fieldType } : {}) },
    });
  } catch (error) {
    if (error instanceof OperationRefusal) {
      const dirFlag = values.dir !== undefined ? commandFragment` --dir ${commandQuoted(values.dir)}` : commandLiteral("");
      throw kindChangeRefusal(error, {
        kind: projectKindForAuthoring(okfVersion, target),
        field: requestedFieldName,
        required: values.required === true,
        ...(enumVals ? { values: enumVals } : {}),
        ...(fieldType !== undefined ? { type: fieldType } : {}),
        okfVersion,
        target: dirFlag,
      });
    }
    throw await mutationCliError(error, {
      bundle,
      id: target.id,
      mode: "patch",
      registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      errors: {
        notFound: () =>
          new CliError(
            "NOT_FOUND",
            `the '${kindName}' kind's governing convention doc ('${target.id}') is declared by the registry but missing`,
            { help: `${cliInvocation()} kinds` },
          ),
      },
    });
  }

  // Print.
  const changed = saved.changed;
  // Report the winning attempt, without a later registry read racing the receipt.
  const parsedAfter = parseConventionDoc(saved.doc);
  const authoringAfter = projectKindForAuthoring(okfVersion, parsedAfter.ok ? parsedAfter.kind : target);
  const receipt: Record<string, unknown> = {
    kind: kindName,
    changed,
    action,
    field: requestedFieldName,
    convention: target.id,
    required: authoringAfter.fields.required,
    optional: authoringAfter.fields.optional,
  };
  const resultValues = authoringAfter.fields.values;
  if (Object.keys(resultValues).length > 0) receipt.values = resultValues;
  receipt.help = [`${cliInvocation()} kinds`];
  stdout(render(receipt, resolveMode(values)));
}

interface KindChange {
  kind: string;
  field: string;
  action: KindFieldMutation["action"];
  required?: boolean;
  values?: string[];
  type?: KindFieldMutation["type"];
}

/**
 * Apply one field change to a Kind's governing convention with `kinds.change-field.v1`: Core
 * reapplies the schema change to each fresh compare-and-swap head and asserts its governs, on the
 * edition this command read, and a change that narrows the Kind is first checked against every instance. A Kind that
 * governs Convention, Connector, Site or View is refused: those change through recipe evolution. Words
 * nothing: the failure behind a refusal (Core's error, or the checkout guard's) reaches the caller
 * as thrown; a refusal over existing instances is the operation's `definition_incompatible`.
 */
async function changeKindField(
  bundle: Bundle,
  input: { registry: KindRegistry; edition: string; change: KindChange; actor?: string },
): Promise<SavedWrite> {
  let saved: SavedWrite | undefined;
  const ports: KindChangePorts = {
    store: backendFor(guardedForWrites(bundle)),
    kinds: input.registry,
    edition: input.edition,
    ...(input.actor ? { actor: input.actor } : {}),
    onSaved: (write) => void (saved = write),
  };
  const { required, values, type, ...change } = input.change;
  const optional = { ...(required === undefined ? {} : { required }), ...(values === undefined ? {} : { values }), ...(type === undefined ? {} : { type }) };
  // Existing instances would not satisfy the change: the operation's own finding, said by the command.
  const ownFinding = (error: unknown) => error instanceof OperationRefusal && error.code === "definition_incompatible" && error.cause === undefined;
  await runWhole(kindsChangeField, ports, { ...change, ...optional }, (failure, { error }) => (ownFinding(error) ? error : failure));
  if (saved === undefined) throw new Error("The Kind was changed without reporting what it saved.");
  return saved;
}

/** How many instance ids a refusal names before it counts the rest. */
const REFUSAL_IDS_SHOWN = 5;

/** One finding of a refused Kind change, as the operation reports it. */
interface ChangeFinding {
  rule: string;
  conventionId?: string;
  field?: string;
  detail?: string;
  instances?: { count: number; ids: string[] };
}

/** What a refused Kind change was: the command as run, the Kind as it is, and the bundle. */
interface RefusedChange {
  kind: KindConvention;
  field: string;
  required: boolean;
  values?: string[];
  type?: string;
  okfVersion: string | undefined;
  /** ` --dir <path>` when the command named one, so every suggested command runs as printed. */
  target: CommandText;
}

/** The `kind field` command a refused change suggests: this one, optionally without `--required`. */
function kindFieldCommand(change: RefusedChange, required: boolean): CommandText {
  const flags: CommandText[] = [];
  if (required) flags.push(commandLiteral("--required"));
  if (change.values) flags.push(commandFragment`--values ${commandToken(change.values.join(","))}`);
  if (change.type) flags.push(commandFragment`--type ${commandToken(change.type)}`);
  const tail = flags.length > 0 ? commandFragment` ${joinCommandTokens(flags)}` : commandLiteral("");
  return commandFragment`${cliInvocation()} kind field ${commandToken(change.kind.governs)} add ${commandToken(change.field)}${tail}${change.target}`;
}

/**
 * The CLI error for a Kind change the operation refused. Documents the change would make invalid
 * are named per finding, each with a command that fixes it, and the sequence that lands the change:
 * a new required field is added optional first, set on each named document, then made required by
 * the same command. A check that could not read every document, or a definition that cannot take
 * the change, is said as what it is.
 */
function kindChangeRefusal(refusal: OperationRefusal, change: RefusedChange): CliError {
  const findings = ((refusal.details?.definitionDetails as { findings?: unknown[] } | undefined)?.findings ?? []) as ChangeFinding[];
  const governs = change.kind.governs;
  const rerun = kindFieldCommand(change, change.required);
  if (findings.some((finding) => finding.rule === "instance_bound")) {
    return new CliError(
      "USAGE",
      `Nothing was written: '${governs}' has more documents than a Kind change checks (5,000), so a change that narrows the Kind cannot be checked here.` +
        (change.required ? " Adding the field without --required is not checked and is allowed." : ""),
      { details: { findings }, help: change.required ? kindFieldCommand(change, false) : `${cliInvocation()} kinds` },
    );
  }
  if (!findings.some((finding) => finding.instances !== undefined)) {
    const id = findings.find((finding) => finding.conventionId)?.conventionId ?? change.kind.id;
    return new CliError(
      "USAGE",
      `Nothing was written: the definition of '${governs}' (${id}) cannot take this change; it no longer reads as a Kind that governs '${governs}'.`,
      { details: { findings }, help: `${cliInvocation()} doc read ${commandToken(id)}${change.target}` },
    );
  }
  const declared = (field: string) => change.kind.fields.required.includes(field) || change.kind.fields.optional.includes(field);
  const allowed = change.values ?? change.kind.fields.values[change.field];
  const commands: string[] = [];
  const said = findings.map((finding) => {
    const ids = finding.instances?.ids ?? [];
    const count = finding.instances?.count ?? ids.length;
    const shown = ids.slice(0, REFUSAL_IDS_SHOWN).join(", ");
    const more = count > Math.min(ids.length, REFUSAL_IDS_SHOWN) ? ` and ${count - Math.min(ids.length, REFUSAL_IDS_SHOWN)} more` : "";
    // The field as the CLI names it: progress status by its logical name.
    const named = finding.field !== undefined && finding.field === progressStatusStorageField(change.okfVersion) ? PROGRESS_STATUS_FIELD : finding.field;
    const where = `${finding.detail ?? finding.rule}${named ? ` on '${named}'` : ""}${shown ? `: ${shown}${more}` : ""}`;
    const first = ids[0];
    if (named === undefined || first === undefined) return where;
    if (finding.detail === "KIND_FIELD_MISSING" || finding.detail === "KIND_FIELD_VALUE") {
      const placeholder = finding.field === change.field && allowed ? commandToken(`<${allowed.join("|")}>`) : commandLiteral("<value>");
      const fix = commandFragment`${cliInvocation()} doc update ${commandToken(first)} ${commandToken(`--${named}`)} ${placeholder}${change.target}`;
      commands.push(fix);
      return `${where} (fix each, for example: ${fix})`;
    }
    // A value of the wrong type or shape: 'doc update' stores text, so the document is edited whole.
    const key = `${first}.md`;
    const pull = commandFragment`${cliInvocation()} pull --doc-key ${commandToken(key)} --out ${commandLiteral("<file>")}${change.target}`;
    const promote = commandFragment`${cliInvocation()} promote ${commandLiteral("<file>")} --doc-key ${commandToken(key)} --expected-version ${commandLiteral("<version>")}${change.target}`;
    commands.push(pull, promote);
    return `${where} (fix each, for example: ${pull}, correct '${named}' in <file>, then ${promote} with the version pull printed)`;
  });
  // A new field cannot be set on a document until the Kind declares it: declare it optional first.
  const declareFirst = change.required && !declared(change.field) ? kindFieldCommand(change, false) : undefined;
  const sequence = declareFirst
    ? ` '${change.field}' is not declared yet, so: add it as optional with ${declareFirst}, set it on each document named, then run ${rerun} again.`
    : ` Fix each document named, then run ${rerun} again.`;
  return new CliError(
    "USAGE",
    `Nothing was written: this change to '${governs}' would make existing documents invalid (${said.join("; ")}).${sequence}`,
    {
      details: { findings, commands: [...(declareFirst ? [declareFirst] : []), ...commands, rerun] },
      help: declareFirst ?? commands[0] ?? `${cliInvocation()} kinds`,
    },
  );
}
