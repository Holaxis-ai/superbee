// CLI translation for kind-conformance failures. Core owns timestamp defaulting,
// registry lookup, and validation; this module owns strict-mode CLI presentation.
import {
  assertTypedListPatch,
  TypedListPatchError,
  defaultTimestampAndValidateAgainstRegistry,
  KindConformanceError,
  KIND_FIELD_UNDECLARED,
  isKindFieldValidationWarning,
  projectKindForAuthoring,
  projectKindValidationWarnings,
  progressStatusCoordinate,
  progressStatusStorageField,
  type ConceptId,
  type KindConvention,
  type KindRegistry,
  type OkfDocument,
  type ValidationWarning,
} from "@superbee/core";
import { CliError } from "./errors.js";
import { cliInvocation } from "./invocation.js";
import { commandLiteral, commandToken, joinCommandTokens, type CommandText } from "./command-text.js";

/**
 * Build a literal, ready-to-run command that addresses every FIELD-level violation
 * (missing/out-of-enum/wrong-arity) in `violations` — one `--<field> <placeholder>` per distinct
 * DECLARED field (a member of `kind.fields.required`/`optional`), deduplicated in first-seen order.
 * An enum-restricted field's placeholder lists its allowed values (`<a|b|c>`) instead of the generic
 * `<value>` token, so the agent picks a real one rather than guessing. A violation naming
 * a body heading is excluded by the field-warning code classifier, even when its name equals a
 * declared field. Field warnings must also pass declared-field membership before a patch flag is
 * suggested; the caller falls back to generic help when NOTHING is left.
 *
 * `retype` is the Kind the refused write was changing the type to: the command then sets `--type`
 * first, since it is checked against the stored type otherwise. A list (`tags`, `sources`, or a
 * Kind field typed as a list) is not a `doc update` flag: it is changed by `doc field`, one field per
 * command under the stored type, so only a lone list on an unchanged type gets a command. Returns
 * `undefined` when `kind` is absent or no single command completes the document, so the caller can
 * fall back cleanly.
 */
function buildCompletingCommand(
  id: ConceptId,
  violations: ValidationWarning[],
  kind: KindConvention | undefined,
  okfVersion?: KindConformanceError["okfVersion"],
  retype?: string,
): string | undefined {
  const found = completingFields(violations, kind, okfVersion);
  if (!found) return undefined;
  const { flags, lists } = found;
  if (lists.length > 0) {
    if (lists.length > 1 || flags.length > 0 || retype !== undefined) return undefined;
    const field = lists[0]!;
    if (field === "tags") return `${cliInvocation()} doc field add ${commandToken(id)} tags ${commandLiteral("<value>")}`;
    if (field === "sources") return `${cliInvocation()} doc field add ${commandToken(id)} sources --from-file ${commandLiteral("<source-file>")}`;
    return `${cliInvocation()} doc field replace-all ${commandToken(id)} ${commandToken(field)} --from-file ${commandLiteral("<list-file>")} ` +
      `--expected-version ${commandLiteral("<version>")}`;
  }
  if (flags.length === 0) return undefined;
  const type = retype === undefined ? [] : [joinCommandTokens([commandLiteral("--type"), commandToken(retype)])];
  return `${cliInvocation()} doc update ${commandToken(id)} ${joinCommandTokens([...type, ...flags])}`;
}

/** The declared fields `violations` name, each once in first-seen order (authoring names), split
 * into scalar fields with their `--<field> <placeholder>` flag and list fields. */
function completingFields(violations: ValidationWarning[], kind: KindConvention | undefined, okfVersion?: KindConformanceError["okfVersion"]) {
  if (!kind) return undefined;
  const declaredFields = new Set([...kind.fields.required, ...kind.fields.optional]);
  const seen = new Set<string>();
  const flags: CommandText[] = [];
  const fields: { field: string; placeholder: CommandText }[] = [];
  const lists: string[] = [];
  for (const violation of violations) {
    const field = violation.field;
    if (!isKindFieldValidationWarning(violation) || !field || seen.has(field) || !declaredFields.has(field)) continue;
    seen.add(field);
    if (isListField(kind, field)) { lists.push(field); continue; }
    const allowed = kind.fields.values[field];
    const placeholder = allowed && allowed.length > 0
      ? commandToken(`<${allowed.join("|")}>`)
      : commandLiteral("<value>");
    const authoringField = field === progressStatusStorageField(okfVersion) ? "progress_status" : field;
    fields.push({ field: authoringField, placeholder });
    flags.push(joinCommandTokens([commandToken(`--${authoringField}`), placeholder]));
  }
  return { flags, fields, lists };
}

/** The fields a Kind refusal names that a write could supply: each scalar field with its value
 * placeholder, and the list fields. Undefined when the Kind is not in the registry. */
export function kindRefusalFields(error: KindConformanceError, registry: KindRegistry) {
  const kind = registry.kinds.get(error.governs);
  if (!kind) return undefined;
  const violations = projectKindValidationWarnings(error.okfVersion, kind, error.violations);
  return completingFields(violations, projectKindForAuthoring(error.okfVersion, kind), error.okfVersion);
}

/** Whether a declared field is a list, which `doc update` does not set: `tags`, `sources`, or a list-typed Kind field. */
function isListField(kind: KindConvention, field: string): boolean {
  if (field === "tags" || field === "sources") return true;
  try { assertTypedListPatch(kind, field); return false; }
  catch (error) { if (error instanceof TypedListPatchError) return true; throw error; }
}

/**
 * Translate a typed core rejection into the established strict-mode CLI contract: `help` becomes a
 * literal completing `doc update` (or, for a lone list field, `doc field`) command, placeholder
 * values filled in by the caller, naming every violated field, falling back to `fallbackHelp` (the
 * generic `kinds` pointer) when no violation names a completable field (e.g. only a body-section violation) OR when `docExists` is false — a
 * `doc update <id>` command is only ever runnable against an EXISTING doc (`doc update`'s `onAbsent:
 * "fail"`); a kind refusal on a doc that was never persisted (a rejected CREATE) has no id for
 * `doc update` to patch, so emitting one there would be a completing command that 404s. Callers on a
 * mutation mode that can create (`create-only`/`overwrite`) must determine `docExists` themselves —
 * `patch` mode callers (the doc is a precondition of patching at all) may always pass `true`.
 */
export function kindConformanceCliError(
  error: KindConformanceError,
  registry: KindRegistry,
  fallbackHelp: string,
  docExists: boolean,
  scopedHelp?: string,
  /** Say that nothing was written and how to fix it: the command refuses every Kind finding. */
  strictWrite = false,
  /** The refused document's stored type, when known: a write changing it gets `--type` in its fix. */
  storedType?: unknown,
): CliError {
  const kind = registry.kinds.get(error.governs);
  const authoringKind = kind ? projectKindForAuthoring(error.okfVersion, kind) : undefined;
  const authoringViolations = kind
    ? projectKindValidationWarnings(error.okfVersion, kind, error.violations)
    : error.violations;
  const retype = storedType !== undefined && storedType !== error.governs ? error.governs : undefined;
  const completing = docExists
    ? buildCompletingCommand(error.id, authoringViolations, authoringKind, error.okfVersion, retype)
    : undefined;
  const message = `'${error.id}' does not satisfy the '${error.governs}' kind: ` +
    authoringViolations.map((warning) => warning.message).join("; ");
  // An undeclared key has no completing value to supply; the next step is declaring it.
  // Most undeclared keys are typos, so renaming leads and declaring is the deliberate alternative.
  const undeclared = authoringViolations.find((warning) => warning.code === KIND_FIELD_UNDECLARED && warning.field);
  const progressStorage = kind ? progressStatusCoordinate(error.okfVersion, kind)?.storageField : undefined;
  const declareHelp = !undeclared ? undefined : undeclared.field === "progress_status" && progressStorage
    ? `Rename the key to '${progressStorage}' in the frontmatter` + (docExists
      ? `, or set it with ${cliInvocation()} doc update ${commandToken(error.id)} --progress_status <value>.`
      : ".")
    : `Rename the key to a declared field, or declare it: ${cliInvocation()} kind field ${commandToken(error.governs)} add ${commandToken(undeclared.field!)}`;
  const help = scopedHelp ?? completing ?? declareHelp ?? fallbackHelp;
  // A strict write says what failed (each finding) and how to fix it (the completing command, else
  // where the Kind's declarations are listed).
  const said = strictWrite
    ? `${message.replace(/\.?$/, ".")} Nothing was written: every write must satisfy its Kind. Fix ` +
      `${authoringViolations.length === 1 ? "this" : "these"} and retry` +
      (help === completing ? `, for example with: ${help}` : `; '${cliInvocation()} kinds' lists what the Kind declares.`)
    : message;
  return new CliError("USAGE", said, {
    help,
    details: { violations: authoringViolations },
  });
}

/** Options for {@link defaultTimestampAndValidateKind}. */
export interface KindValidateOptions {
  /** Upgrade a non-empty warning set to a thrown USAGE CliError instead of returning it (no write happens). */
  strict: boolean;
  /** Fallback `help` for a `--strict` rejection whose violations name no completable field (see `kindConformanceCliError`). */
  helpOnReject: string;
  /**
   * Whether `candidate.id` already exists in the bundle — gates whether a `--strict` rejection's
   * `help` may safely be a completing `doc update` command (see `kindConformanceCliError`). Callers
   * writing via an expect-absent CREATE should pass `false`.
   */
  docExists: boolean;
}

/**
 * Default `candidate.frontmatter.timestamp` to now (in place) if it is still absent, look up the
 * kind governing `candidate.frontmatter.type` in `registry`, and validate the candidate against it.
 *
 * Warn-by-default: returns the (possibly empty) warning list for the caller to attach to its
 * receipt. `opts.strict: true` upgrades a non-empty warning list to a thrown `CliError("USAGE", …)`
 * instead — the caller must not write in that case. An ungoverned `type` (no kind declares it, or a
 * conventions-free bundle) is a no-op: `[]`, timestamp still defaulted.
 *
 * Mutates `candidate.frontmatter` in place (matching `doc write`'s original mutation-based style) —
 * callers that pass the SAME object into a subsequent write see the defaulted timestamp too.
 */
export function defaultTimestampAndValidateKind(
  candidate: OkfDocument,
  registry: KindRegistry,
  opts: KindValidateOptions,
): ValidationWarning[] {
  const { kind, warnings } = defaultTimestampAndValidateAgainstRegistry(candidate, registry);
  if (kind && warnings.length > 0 && opts.strict) {
    throw kindConformanceCliError(
      new KindConformanceError(candidate.id, kind.governs, warnings),
      registry,
      opts.helpOnReject,
      opts.docExists,
    );
  }
  return warnings;
}

/**
 * Refuse a patch of a Kind field typed as a list. `doc update` takes one value per flag and
 * `doc field set` never replaces a list, so a typed list is authored whole: at creation with
 * `new` (repeat the flag) or by replacing the complete document.
 */
export function refuseTypedListPatch(
  kind: KindConvention, storageField: string, authoringField: string, command: string, scopedHelp?: string,
): void {
  let type: string;
  try { assertTypedListPatch(kind, storageField); return; }
  catch (error) { if (!(error instanceof TypedListPatchError)) throw error; type = error.fieldType; }
  throw typedListPatchCliError(kind.governs, type, authoringField, command, scopedHelp);
}

/** The wording for a list-typed Kind field a scalar patch verb (`command`) refuses to replace. */
export function typedListPatchCliError(
  governs: string, type: string, authoringField: string, command: string, scopedHelp?: string,
): CliError {
  const message = `'${authoringField}' is a ${type} field, and '${command}' does not replace lists.`;
  const ordinaryRecovery =
    ` Replace the whole list with 'doc field replace-all <id> ${authoringField} --from-file <list> --expected-version <v>', set it when ` +
    `creating the document with 'new' (repeat the flag once per item), or replace the complete document: pull ` +
    `--doc-key <id>.md --out <file>, edit that file, then promote it ('doc write' cannot carry Kind fields).`;
  return new CliError("USAGE", scopedHelp ? message : message + ordinaryRecovery, {
    help: scopedHelp ?? `${cliInvocation()} new ${commandToken(governs)} --help`,
  });
}
