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
  readBundleOkfVersion,
  resolveKindFieldCoordinate,
  RESERVED_KIND_FIELD_NAMES,
  type Bundle,
  type ConceptId,
  type KindFieldMutation,
  type KindRegistry,
} from "@superbee/core";
import { openBundle } from "../bundle.js";
import { CliError } from "../errors.js";
import { parseSelectorOrUsage, type SelectorResolution } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";
import { mutationCliError, runMutation, type MutateResult } from "../mutate.js";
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
declaration only; existing instances are not rewritten or checked. Idempotent: adding an already-declared field (or removing an absent one)
is a no-op that exits 0. Preserves everything else on the convention (governs/path/sections/body,
and any fields.* sibling key this command does not own — e.g. a declared 'terminal' set).

'kind draft' proposes a Kind for a recurring type with no declared schema. Without --apply it is READ-ONLY:
it infers a candidate convention from the type's existing instances (required = fields present on
every instance; H1 sections at 100% only; a builtin recipe's definition is adopted verbatim when
one governs the type), MEASURES the post-apply warning count by validating every instance, prices
each optional-field/section promotion, and prints one exact apply command bound to a plan token.
Applying requires that token; any instance write, edition change, or schema change in between
refuses with STALE_HEAD and the fresh-draft command. Apply only after the human accepts.
When a governs-only convention already names the type (a dismissal or a hand-authored record),
draft redrafts it in place: the id, title and every frontmatter key the draft does not own are
kept; any description or body it would replace is listed under replaces_prose, and any other
existing value it changes under replaces_fields, with current and proposed values, before apply.

'kind dismiss' records a deliberate human decline as a declaration-free convention (governs only,
zero validation obligations) so no future session re-proposes a Kind for that type — on any
machine, once the bundle syncs. Reopen later with 'kind draft' (a dismissal is redraftable).

Options:
  --required            Add the field as REQUIRED (default: optional; 'field add' only)
  --values <a,b,c>      Restrict the field to this comma-separated enum ('field add' only)
  --type <type>         Declare the field's value type ('field add' only), one of:
                        ${KIND_FIELD_TYPES.join(", ")}
  --apply <plan-token>  Apply the exact previously inspected draft plan ('draft' only)
  --reason <text>       Record why the Kind was declined ('dismiss' only)
  --dir <path>          Bundle directory (default: discovered from the cwd)
  --actor <name>        Attribute this write. OKF v0.2 bundles accept only an OKF actor:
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
  const [registry, okfVersion] = await Promise.all([loadKinds(bundle), readBundleOkfVersion(bundle)]);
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
  const existingCoordinate = resolveKindFieldCoordinate(okfVersion, target, requestedFieldName);
  const preparedEdition = okfVersion?.trim() || "0.1";
  const fieldName = existingCoordinate?.storageField ?? (
    requestedFieldName === PROGRESS_STATUS_FIELD
      ? (progressStatusStorageField(okfVersion) ?? requestedFieldName)
      : requestedFieldName
  );

  // Run.
  let result: MutateResult;
  try {
    result = await editKindField(bundle, {
      conventionId: target.id,
      registry,
      actor: values.actor?.trim(),
      mutation: { governs: kindName, field: fieldName, action, required: values.required, values: enumVals, ...(fieldType !== undefined ? { type: fieldType } : {}), okfVersion: preparedEdition as "0.1" | "0.2" },
    });
  } catch (error) {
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
  const changed = result.changed ?? false;
  // Report the winning attempt, without a later registry read racing the receipt.
  const parsedAfter = parseConventionDoc(result.doc);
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

/**
 * Apply one field change to a Kind's governing convention. Core reapplies the schema operation to
 * each fresh CAS head and asserts its governs/edition. The command EDITS the schema itself, so it
 * never validates against one. Words nothing: Core's errors reach the caller as thrown.
 */
async function editKindField(
  bundle: Bundle,
  input: { conventionId: ConceptId; registry: KindRegistry; mutation: KindFieldMutation; actor?: string },
): Promise<MutateResult> {
  return runMutation({
    bundle,
    id: input.conventionId,
    mode: "patch",
    registry: input.registry,
    strict: false,
    actor: input.actor,
    input: { kind: "kind-field", mutation: input.mutation },
  });
}
