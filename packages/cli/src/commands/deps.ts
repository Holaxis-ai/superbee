// `superbee deps add|remove|list` — the bundles this bundle links into, declared in ONE document,
// `docs/dependencies` (type `Bundle Dependencies`). Every write is checked by core's
// `parseDependencies`, the same parser `status` and the resolver read the document with, so a
// declaration this command accepts is one they accept. `add` and `remove` are a composition of the
// write operations: the stored document is read, the entry changed in it, and the whole document
// saved with `documents.replace.v1` at the version read, or created with `documents.create.v1` when
// there is none. Each write operation runs the same dependency rules again, on every door. An entry's
// unknown keys may hold lists, which `documents.update.v1` does not take, so the save is a replace.
// `list`, and the reads `add` and `remove` decide with, run `documents.read.v1`.
import { parseArgs } from "node:util";
import {
  addDependencyDeclaration,
  assertDependencyEntry,
  BUNDLE_NAME_DOC_ID,
  DEPENDENCIES_DOC_ID,
  DEPENDENCIES_DOC_TYPE,
  DependencyDeclarationRefusedError,
  declaredBundleId,
  loadKinds,
  parseDependencies,
  DocumentNotFoundError,
  readBundleOkfVersion,
  removeDependencyDeclaration,
  type Bundle,
  type DependencyDeclarationRefusal,
  type DependencyProblem,
  type Frontmatter,
  type OkfDocument,
  type ValidationWarning,
} from "@superbee/core";

import { resolveActor } from "../actor.js";
import { parseLeafOrUsage } from "../args.js";
import { maybeAutoPull } from "../autopull.js";
import type { ReadAutoPull } from "../read-bundle.js";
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
import { CliError, classifyBundleError } from "../errors.js";
import { cliInvocation } from "../invocation.js";
import { firePostPersist, mutationCliError, runWholeWrite, type MutateResult } from "../mutate.js";
import { backendFor } from "@superbee/core/bundle-ops";
import { MANAGED_FIELDS, documentsRead } from "@superbee/operations";
import { cliOperationContext, runLenient } from "../local-operations.js";
import { render, renderUsage, resolveMode } from "../output.js";

const READ_OPTIONS = `  --dir <path>         Bundle directory (default: discovered from the cwd)
  --json               Emit compact JSON instead of TOON
  -h, --help           Show this help`;

export const DEPS_USAGE = `superbee deps — declare the bundles this bundle links into (docs/dependencies)

Usage:
  superbee deps add <alias> --bundle-id <id> [--source <s>] [--pin <commit|sha256:digest>] [--path <rel>] [--replace]
  superbee deps remove <alias>
  superbee deps list [--limit <n>]

A declared alias is the <alias> in okf://<alias>/<path>.md links; 'link add --bundle <alias>'
writes them and 'status --with <alias>=<path>' or '--with-deps' checks them.

Run 'superbee deps <verb> --help' for a verb's full options.
`;

export const DEPS_ADD_USAGE = `superbee deps add — declare one bundle this bundle links into

Usage:
  superbee deps add <alias> --bundle-id <id> [--source <s>] [--pin <commit|sha256:digest>] [--path <rel>] [--replace] [options]

Writes the entry <alias>: {bundle_id, source, pin, path} into docs/dependencies, creating the
document (type '${DEPENDENCIES_DOC_TYPE}') when it is missing. Every other entry, every other
field and the body are kept as they are, including keys this version does not know.

The entry is checked by the same rules 'status' reads it with, and refused (USAGE) when:
  <alias>        does not match ^[a-z][a-z0-9-]{0,62}$                         (DEP_ALIAS)
  --bundle-id    is not a portable bundle id                                   (DEP_BUNDLE_ID)
  --pin          is not 7-40 lower-case hex (a commit) or sha256:<64 hex>       (DEP_PIN)
  --path         is absolute (POSIX or Windows) or uses '\\' separators         (DEP_PATH_ABSOLUTE)
  --source/--path  is empty                                                    (DEP_SHAPE)
and refused (CONFLICT) when the bundle's own state forbids it:
  the id is this bundle's own bundle_id (docs/bundle)                          (DEP_SELF)
  another alias already declares the id                                         (DEP_DUPLICATE_BUNDLE)
  the replaced entry keeps a key reserved for recipe dependencies (use, version, channel)
                                                                                (DEP_RESERVED_KEY)
  <alias> is already declared differently and --replace was not given            (DEP_ALIAS_EXISTS)
  docs/dependencies has another type, or its dependencies field is not a mapping  (DEP_TYPE, DEP_SHAPE)

Adding an identical entry again is a no-op (changed:false). --replace sets the entry's bundle_id,
source, pin and path to exactly the flags given and keeps any other key it carries.

The document is re-serialized on write: YAML comments and formatting in its frontmatter are not
preserved (the entries, keys and values are).

Options:
  --bundle-id <id>     The target bundle's portable id (its docs/bundle bundle_id) [required]
  --source <s>         Where to get the bundle (a git URL or hosted:<host>/<bundle_id>); informational
  --pin <pin>          A commit (7-40 lower-case hex) the bound copy's subtree must match, or a
                       sha256:<64 lower-case hex> digest (only a hosted resolver can check one)
  --path <rel>         The target bundle's root relative to this bundle's root, for --with-deps
  --replace            Replace an alias that is already declared differently
${DECLARATION_COMMON_OPTIONS}
`;

export const DEPS_REMOVE_USAGE = `superbee deps remove — remove one declared alias from docs/dependencies

Usage:
  superbee deps remove <alias> [options]

Removes the entry and keeps everything else in the document. Removing an alias that is not
declared, or from a bundle with no docs/dependencies, is a no-op (removed:false, exit 0).
Links under the alias then read as unknown_alias in 'status'. The document is re-serialized on
write: YAML comments and formatting in its frontmatter are not preserved.

Options:
${DECLARATION_COMMON_OPTIONS}
`;

export const DEPS_LIST_USAGE = `superbee deps list — list the declared dependencies

Usage:
  superbee deps list [--limit <n>] [options]

Reads docs/dependencies only: nothing outside this bundle. 'status --with-deps' also checks each
declared bundle can be reached. Each row is alias, bundle_id, source, pin, path; an entry the
parser rejects is absent from the rows and named in problems.

Options:
  --limit <n>          Rows to show (default 50; 0 = all); counts stay the true totals
${READ_OPTIONS}
`;

const DEFAULT_LIMIT = 50;

export interface DepsCliDeps {
  stdout: (s: string) => void;
  autoPull: (dir?: string) => Promise<unknown>;
}

export async function deps(argv: string[], partial: Partial<DepsCliDeps> = {}): Promise<void> {
  const stdout = partial.stdout ?? ((s: string) => void process.stdout.write(s));
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === "add") return depsAdd(rest, stdout);
  if (sub === "remove") return depsRemove(rest, stdout);
  if (sub === "list") return depsList(rest, stdout, partial.autoPull ?? maybeAutoPull);
  if (sub === undefined || sub === "-h" || sub === "--help") {
    stdout(renderUsage(DEPS_USAGE));
    return;
  }
  throw new CliError("USAGE", `unknown deps subcommand: ${sub} (expected add|remove|list)`, {
    help: `${cliInvocation()} deps --help`,
  });
}

/**
 * `deps`' wording for Core's declaration refusals. An entry defect alone is USAGE; a refusal the
 * bundle's own state causes is CONFLICT. `aliasExistsHelp` is the re-run with --replace.
 */
function dependencyRefusal(refusal: DependencyDeclarationRefusal, aliasExistsHelp?: string): CliError {
  const docHelp = `${cliInvocation()} doc read ${DEPENDENCIES_DOC_ID}`;
  switch (refusal.reason) {
    case "entry_invalid":
      return new CliError("USAGE", `cannot declare '${refusal.alias}': ${refusal.detail}`, {
        help: `${cliInvocation()} deps add --help`,
        details: { reason: refusal.code, alias: refusal.alias },
      });
    case "document_type":
      return new CliError(
        "CONFLICT",
        `${DEPENDENCIES_DOC_ID} exists with type ${JSON.stringify(refusal.type ?? null)}; give it type '${DEPENDENCIES_DOC_TYPE}' or move it, then retry`,
        { help: docHelp, details: { reason: "DEP_TYPE", type: refusal.type ?? null } },
      );
    case "document_shape":
      return new CliError(
        "CONFLICT",
        `${DEPENDENCIES_DOC_ID}'s dependencies field is not a mapping of alias to entry; fix it by hand, then retry`,
        { help: docHelp, details: { reason: "DEP_SHAPE" } },
      );
    case "alias_exists":
      return new CliError(
        "CONFLICT",
        `'${refusal.alias}' is already declared with a different entry; pass --replace to replace it`,
        { ...(aliasExistsHelp === undefined ? {} : { help: aliasExistsHelp }), details: { reason: "DEP_ALIAS_EXISTS", alias: refusal.alias, current: refusal.current } },
      );
    case "problem_introduced":
      return new CliError("CONFLICT", `cannot declare '${refusal.alias}': ${refusal.detail}`, {
        help: `${cliInvocation()} deps list`,
        details: { reason: refusal.code, alias: refusal.problemAlias },
      });
  }
}

/** Run one Core declaration rule, converting its refusal at this command's edge. */
function declaring<T>(rule: () => T, aliasExistsHelp?: string): T {
  try {
    return rule();
  } catch (err) {
    if (err instanceof DependencyDeclarationRefusedError) throw dependencyRefusal(err.refusal, aliasExistsHelp);
    throw err;
  }
}

function problemRows(problems: readonly DependencyProblem[]): Record<string, unknown>[] {
  return problems.map((p) => ({ code: p.code, alias: p.alias ?? null, detail: p.detail }));
}

/** A declaration document and its version, read with `documents.read.v1`; `undefined` when absent. */
async function readDeclaration(bundle: Bundle, id: string): Promise<{ doc: OkfDocument; version: string } | undefined> {
  try {
    const { document, version } = await runLenient(documentsRead, { store: backendFor(bundle) }, { documentId: id }, cliOperationContext());
    return { doc: document as OkfDocument, version };
  } catch (err) {
    // `runLenient` hands Core's failure through: an absent file is its ENOENT.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw classifyBundleError(err);
  }
}

async function selfBundleId(bundle: Bundle): Promise<string | undefined> {
  const stored = await readDeclaration(bundle, BUNDLE_NAME_DOC_ID);
  return stored === undefined ? undefined : declaredBundleId(stored.doc);
}

export interface DepsAddFlags {
  "bundle-id"?: string;
  source?: string;
  pin?: string;
  path?: string;
  replace?: boolean;
  actor?: string;
  dir?: string;
}

/**
 * The re-run command for one `deps add`: every flag the caller gave, values shell-quoted, so the
 * printed command declares the identical entry against the identical bundle. `base` is the entry
 * alone, `scope` the actor and bundle selection, `retry` the whole invocation.
 */
export function depsAddRerun(alias: string, values: DepsAddFlags): { base: string; scope: string; retry: string } {
  const entry = givenFlags([
    ["bundle-id", values["bundle-id"]],
    ["source", values.source],
    ["pin", values.pin],
    ["path", values.path],
  ]);
  const scope = givenFlags([["actor", values.actor], ["dir", values.dir]]);
  const base = `${cliInvocation()} deps add ${commandToken(alias)}${entry}`;
  return { base, scope, retry: `${base}${givenFlags([["replace", values.replace]])}${scope}` };
}

async function dependencyHead(bundle: Bundle): Promise<string | undefined> {
  return (await readDeclaration(bundle, DEPENDENCIES_DOC_ID))?.version;
}

/** The document a declaration saves, without its managed frontmatter: the write keeps the stored
 * clocks and attribution, and records this write's actor. */
function authored(doc: { frontmatter: Frontmatter; body: string }): { frontmatter: Frontmatter; body: string } {
  return { frontmatter: Object.fromEntries(Object.entries(doc.frontmatter).filter(([field]) => !MANAGED_FIELDS.has(field))) as Frontmatter, body: doc.body };
}

/** `docs/dependencies` is absent: under --expected-version there is no version to match; without
 * one it was deleted while the command ran, and a re-run sees what is there now. */
function missingAtVersion(expectedVersion: string | undefined, retry: string): CliError {
  return new CliError(
    "STALE_HEAD",
    expectedVersion === undefined
      ? `${DEPENDENCIES_DOC_ID} was deleted while this command ran; re-run it`
      : `${DEPENDENCIES_DOC_ID} does not exist, so it is not at --expected-version ${commandToken(expectedVersion)}`,
    { help: retry, details: { expected: expectedVersion ?? null, actual: null } },
  );
}

async function depsAdd(argv: string[], stdout: (s: string) => void): Promise<void> {
  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          "bundle-id": { type: "string" },
          source: { type: "string" },
          pin: { type: "string" },
          path: { type: "string" },
          replace: { type: "boolean" },
          "expected-version": { type: "string" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.depsAdd,
  );
  if (values.help) {
    stdout(renderUsage(DEPS_ADD_USAGE));
    return;
  }
  const alias = positionals[0]!.trim();
  if (values["bundle-id"] === undefined) {
    throw new CliError("USAGE", "deps add requires --bundle-id <id>", { help: `${cliInvocation()} deps add ${commandToken(alias)} --bundle-id <id>` });
  }

  // The entry exactly as the flags give it. Validated alone first, by the one parser, so an input
  // defect is a USAGE error before any bundle is opened.
  const given: Record<string, unknown> = { bundle_id: values["bundle-id"] };
  if (values.source !== undefined) given.source = values.source;
  if (values.pin !== undefined) given.pin = values.pin;
  if (values.path !== undefined) given.path = values.path;
  declaring(() => assertDependencyEntry(alias, given));

  const { base, scope, retry } = depsAddRerun(alias, values);
  const expectedVersion = expectedVersionFlag(values["expected-version"], `${base} --expected-version <v>`);
  const actor = resolveActor(values.actor, { help: `${base} --actor <name>` });
  const target = await openDeclarationTarget(values.dir);
  const self = await selfBundleId(target.bundle);
  const observeHead = expectedVersion === undefined && await readBundleOkfVersion(target.bundle) === "0.3";
  const writeVersion = observeHead ? await dependencyHead(target.bundle) : expectedVersion;

  let created = false;
  let replaced = false;
  let warnings: ValidationWarning[] = [];
  const errors = declarationErrorHooks(DEPENDENCIES_DOC_ID, { expectedVersion, retry });
  const registry = await loadKinds(target.bundle);
  // OKF 0.3 writes only at a version read: replace at the head read above, or create when none.
  const mode = observeHead && writeVersion === undefined ? "create-only" : "overwrite";
  let result: MutateResult;
  try {
    ({ result } = await runWholeWrite({
      bundle: target.bundle,
      id: DEPENDENCIES_DOC_ID,
      registry,
      ...(actor === undefined ? {} : { actor }),
      mode,
      ...(writeVersion === undefined ? {} : { expectedVersion: writeVersion }),
      document: (existing) => {
        created = existing === undefined;
        replaced = false;
        warnings = [];
        const declared = declaring(
          () => addDependencyDeclaration(existing, alias, given, { replace: Boolean(values.replace), ...(self === undefined ? {} : { selfBundleId: self }) }),
          `${base} --replace${scope}`,
        );
        replaced = declared.outcome === "replaced";
        warnings = declared.warnings;
        return authored(declared);
      },
    }));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw await mutationCliError(error, {
      bundle: target.bundle,
      id: DEPENDENCIES_DOC_ID,
      mode: mode === "create-only" ? "create-only" : "replace-document",
      registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      errors: { ...errors, alreadyExists: errors.staleHead, notFound: () => missingAtVersion(expectedVersion, retry) },
    });
  }
  if (result.changed) await firePostPersist(declarationPersistHook(target, actor));

  const stored = parseDependencies(result.doc).dependencies.get(alias);
  const receipt: Record<string, unknown> = {
    dependency: !result.changed ? "unchanged" : replaced ? "replaced" : "added",
    alias,
    bundle_id: stored?.bundle_id ?? given.bundle_id,
    source: stored?.source ?? null,
    pin: stored?.pin?.value ?? null,
    path: stored?.path ?? null,
    doc: DEPENDENCIES_DOC_ID,
    created: result.changed && created,
    changed: result.changed,
    version: result.version,
  };
  const allWarnings = [...(result.changed ? warnings : []), ...result.warnings];
  if (allWarnings.length > 0) receipt.warnings = allWarnings;
  receipt.help = [`${cliInvocation()} status --with ${commandToken(alias)}=<path>`, `${cliInvocation()} link add <from> <id> --bundle ${commandToken(alias)}`];
  stdout(render(receipt, resolveMode(values)));
}

async function depsRemove(argv: string[], stdout: (s: string) => void): Promise<void> {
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
    CLI_LEAVES.depsRemove,
  );
  if (values.help) {
    stdout(renderUsage(DEPS_REMOVE_USAGE));
    return;
  }
  const alias = positionals[0]!.trim();
  if (alias === "") {
    throw new CliError("USAGE", "deps remove requires a non-empty <alias>", { help: `${cliInvocation()} deps list` });
  }
  const bare = `${cliInvocation()} deps remove ${commandToken(alias)}`;
  const retry = `${bare}${givenFlags([["actor", values.actor], ["dir", values.dir]])}`;
  const expectedVersion = expectedVersionFlag(values["expected-version"], `${bare} --expected-version <v>`);
  const actor = resolveActor(values.actor, { help: `${bare} --actor <name>` });
  const target = await openDeclarationTarget(values.dir);
  const mode = resolveMode(values);

  const absent = (): void => {
    stdout(render({ dependency: "absent", alias, doc: DEPENDENCIES_DOC_ID, removed: false, changed: false, help: [`${cliInvocation()} deps list`] }, mode));
  };
  const head = await dependencyHead(target.bundle);
  if (head === undefined && expectedVersion === undefined) {
    absent();
    return;
  }

  const writeVersion = expectedVersion ?? (await readBundleOkfVersion(target.bundle) === "0.3" ? head : undefined);
  const registry = await loadKinds(target.bundle);
  let removed = false;
  let result: MutateResult;
  try {
    ({ result } = await runWholeWrite({
      bundle: target.bundle,
      id: DEPENDENCIES_DOC_ID,
      registry,
      ...(actor === undefined ? {} : { actor }),
      mode: "overwrite",
      ...(writeVersion === undefined ? {} : { expectedVersion: writeVersion }),
      document: (existing) => {
        // Deleted between the probe and the write: a re-run reports the no-op.
        if (existing === undefined) throw new DocumentNotFoundError(DEPENDENCIES_DOC_ID);
        const next = declaring(() => removeDependencyDeclaration(existing, alias));
        removed = next.removed;
        return authored(next);
      },
    }));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw await mutationCliError(error, {
      bundle: target.bundle,
      id: DEPENDENCIES_DOC_ID,
      mode: "replace-document",
      registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      errors: { ...declarationErrorHooks(DEPENDENCIES_DOC_ID, { expectedVersion, retry }), notFound: () => missingAtVersion(expectedVersion, retry) },
    });
  }
  if (result.changed) await firePostPersist(declarationPersistHook(target, actor));

  if (!result.changed) {
    absent();
    return;
  }
  const receipt: Record<string, unknown> = {
    dependency: "removed",
    alias,
    doc: DEPENDENCIES_DOC_ID,
    removed,
    changed: true,
    version: result.version,
  };
  if (result.warnings.length > 0) receipt.warnings = result.warnings;
  receipt.help = [`${cliInvocation()} deps list`];
  stdout(render(receipt, mode));
}

async function depsList(argv: string[], stdout: (s: string) => void, autoPull: ReadAutoPull): Promise<void> {
  const { values } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          limit: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.depsList,
  );
  if (values.help) {
    stdout(renderUsage(DEPS_LIST_USAGE));
    return;
  }
  let limit = DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    if (!/^\d+$/.test(values.limit.trim())) {
      throw new CliError("USAGE", "--limit must be a non-negative integer (0 = all)", { help: `${cliInvocation()} deps list --limit 0` });
    }
    limit = Number(values.limit.trim());
  }
  const target = await openDeclarationTarget(values.dir);
  await autoPull(values.dir, { resolveRoute: async () => target.route });

  const doc = (await readDeclaration(target.bundle, DEPENDENCIES_DOC_ID))?.doc ?? null;
  const self = await selfBundleId(target.bundle);
  const parsed = parseDependencies(doc, self === undefined ? {} : { selfBundleId: self });
  const rows = [...parsed.dependencies.values()].map((entry) => ({
    alias: entry.alias,
    bundle_id: entry.bundle_id,
    source: entry.source ?? null,
    pin: entry.pin?.value ?? null,
    path: entry.path ?? null,
  }));
  const shown = limit > 0 ? rows.slice(0, limit) : rows;
  const out: Record<string, unknown> = {
    doc: DEPENDENCIES_DOC_ID,
    exists: doc !== null,
    bundle_id: self ?? null,
    count: rows.length,
    shown: shown.length,
    dependencies: shown,
  };
  if (parsed.problems.length > 0) out.problems = problemRows(parsed.problems);
  const help: string[] = [];
  if (shown.length < rows.length) help.push(`${cliInvocation()} deps list --limit 0`);
  help.push(rows.length === 0 ? `${cliInvocation()} deps add <alias> --bundle-id <id>` : `${cliInvocation()} status --with-deps`);
  out.help = help;
  stdout(render(out, resolveMode(values)));
}
