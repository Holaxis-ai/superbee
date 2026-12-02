import { renderUsage } from "../output.js";
// `superbee link add|show` — cross-links and derived backlinks.
//
// OKF cross-links are STANDARD markdown links in a concept's body (never wikilinks); backlinks are
// DERIVED by reversing the resolved link graph, never stored. `link add <from> <to>` appends a
// markdown link to `<from>`'s body in the bundle-RELATIVE form (`../<to>.md` — the form VISION, the
// OKF samples, and the reference graph builder use — via core `relativeHref`) with the
// `links.add.v1` operation, the one hosted and the local app run too. The source must satisfy its
// Kind, as every write must. Appending a cross-link is a meaningful change: v0.1 refreshes
// `frontmatter.timestamp`, while v0.2 advances
// `generated.at` without inventing legacy metadata. The idempotent no-op path (source already carries the
// same target + exact text) advances neither clock. `link show <id>` reports
// the concept's
// outbound links and its "cited by" set, both from `documents.edges.v1` (`from`, then `to`), each
// row carrying the link's `text` — the only relationship-type signal OKF's untyped edges carry.
// `link list` is the same operation over --from/--to selectors.
// `link show --text <t>` filters BOTH directions to links whose text EXACTLY matches `<t>` (not a
// substring match) — a reader-side lens over the same edges, never a second derivation.
// `link add`'s SUCCESS envelope (`changed:true` only — the idempotent no-op path never checks) also
// carries a graph-lint `warnings[]` when the link's text matches a bundle-declared typed-edge
// vocabulary entry in its source kind's `links` map but the actual target kind doesn't conform, or when
// the text is a same-spelling-different-case near miss of a declared type — warn-only, never
// blocking, since the link is already written by the time this check runs. The SAME `warnings[]`
// carries a `LINK_TARGET_ABSENT` entry when the target has no document YET (dangling links stay
// LEGAL — forward-declaration by design — this is receipt HONESTY, not a refusal); a present
// target's receipt is unaffected.
//
// The write itself (versioned-read → idempotency check → CAS write → lint) is factored into
// the exported `addLink`, so `new --link` (`commands/new.ts`, one-step create+link) rides the
// EXACT SAME path this file's own `link add` subcommand uses — never a second link-writer.
import { parseArgs } from "node:util";
import {
  readDoc,
  readBundleOkfVersion,
  parseLinks,
  loadKinds,
  FilesystemIdentityAliasError,
  DEPENDENCIES_DOC_ID,
  createLocalResolver,
  isQualifiedHref,
  parseDependencies,
  parseQualifiedLinks,
  planLocalLinkAdd,
  planQualifiedLinkAdd,
  assertLinkTextWritable,
  LinkAddRefusedError,
  type LinkAddRefusal,
  resolveQualifiedLinks,
  linkTargetAbsentFinding,
  linkTypeFinding,
  type LinkTypeFinding,
  type SkippedDoc,
  type QualifiedLink,
  type Bundle,
  type EdgeFilter,
  type KindRegistry,
  type ConceptId,
  type Link,
  type OkfDocument,
  type Version,
  type ValidationWarning,
} from "@superbee/core";
import { openBundle } from "../bundle.js";
import { maybeAutoPull } from "../autopull.js";
import { CliError, classifyBundleError } from "../errors.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";
import { bundleTargetReader } from "../write-findings.js";
import { collectLinkDeclarations, qualifiedEdgeViolation } from "@superbee/core";
import { resolveBundleBindings } from "../bundle-bindings.js";
import { resolveActor } from "../actor.js";
import { conceptIdFromCliArgument, resolveConceptIdCliArgument } from "../concept-id.js";
import { mutationCliError, readStored } from "../mutate.js";
import { backendFor } from "@superbee/core/bundle-ops";
import type { EdgeSource } from "@superbee/core/edges";
import { LocalSearch, type LocalSearchDeps } from "../local-search.js";
import {
  EDGES_MAX_ROWS,
  OperationRefusal,
  documentsEdges,
  documentsRead,
  linksAdd,
  runParsed,
  type LinkAddPorts,
  type SavedWrite,
} from "@superbee/operations";
import { cliOperationContext, guardedForWrites, operationFailure } from "../local-operations.js";
import { commandQuoted, commandToken } from "../command-text.js";
import { linkConnected } from "./link-connected.js";

/** The common flags every `link` subcommand accepts — appended to each verb's focused help. */
const LINK_COMMON_OPTIONS = `Common options:
  --dir <path>         Bundle directory (default: discovered from the cwd)
  --json               Emit compact JSON instead of TOON
  -h, --help           Show this help`;

/** Family index for bare `link`; each subcommand owns its focused help below. */
export const LINK_USAGE = `superbee link — add a cross-link, show a concept's links + backlinks, or query the bundle's whole edge graph

Usage:
  superbee link add  <from> <to> [options]   Add a cross-link (idempotent); --bundle <alias> links into another bundle
  superbee link show <id> [options]          Show a concept's outbound links + derived backlinks
  superbee link list [options]               Query the whole bundle's derived edge list, filtered
  superbee link connected <query> [options]  Search, then follow links up to 3 hops from the matches

Run 'superbee link <verb> --help' for a verb's full options.

${LINK_COMMON_OPTIONS}
`;

export const LINK_ADD_USAGE = `superbee link add — append a cross-link from one concept to another (idempotent)

Usage:
  superbee link add <from> <to> [--text <t>] [--bundle <alias>] [--actor <name>] [options]

Idempotent: re-adding the same target with the same exact display text is a no-op — exit 0,
changed:false, no duplicate link, no timestamp refresh. Different text to the same target is a
distinct semantic edge and is added.

Graph lint: if the source's exact kind declares a 'links' vocabulary (see 'kinds --help') and --text
matches one of its declared types, the just-written link is checked against the actual target kind;
a mismatch or a same-spelling-different-case near miss attaches a 'warnings' array to the success
envelope (exit 0 — the link is already written). An untyped --text (no declared match, any casing)
or a conventions-free bundle never warns.

Target-existence honesty (link add only): dangling links stay LEGAL — a link to
a target with no document yet is a forward-declaration, by design. When the target is absent at link
time, the success envelope attaches a 'warnings' array entry (code LINK_TARGET_ABSENT) so the receipt
tells the truth; a link to an existing target's receipt is unchanged.

Cross-bundle links: with --bundle <alias> (or a <to> written as okf://<alias>/<id>.md), <to> is a
concept id in the bundle declared as <alias> in this bundle's 'docs/dependencies', and the link is
written as [text](okf://<alias>/<to>.md) — the path is relative to THAT bundle's root. A malformed
target is refused (USAGE). An alias this bundle does not declare is still written, with a
LINK_ALIAS_UNDECLARED warning. The other bundle is never read, so no LINK_TARGET_ABSENT check runs.

Options:
  --text <t>           Link display text (default: the target id)
  --bundle <alias>     Link to <to> in the bundle declared as <alias> (okf://<alias>/<to>.md)
  --actor <name>       Attribute a newly-added link in the source doc and backend history.
                       Falls back to SUPERBEE_ACTOR; an existing
                       link remains a true no-op. OKF v0.2 bundles accept only an OKF actor
                       (human:<id>, process:<id>, or <producer>/<version> such as openai/codex).
${LINK_COMMON_OPTIONS}

Examples:
  superbee link add tasks/review tasks/spec --text "depends on"
  superbee link show tasks/review
`;

export const LINK_SHOW_USAGE = `superbee link show — show a concept's outbound links and derived backlinks

Usage:
  superbee link show <id> [--limit <n>] [--text <t>] [--with <alias>=<value>]... [--with-deps] [options]

Reports the concept's outbound links and its "cited by" backlinks (derived from the links, never
stored), each row carrying the link's 'text' — the only relationship-type signal OKF's untyped edges
carry. Both come from the same edge read, so both follow the bundle edition's one rule: on OKF 0.3
only links between typed documents are edges; earlier editions include links to untyped and
not-yet-written documents. More than 1000 links in either direction is refused; narrow with --text.

Cross-bundle (okf://) links are listed separately in 'qualified_outbound' {text, bundle, href}
with 'qualified_outbound_count', both omitted when there are none; 'outbound_count' counts local
links only. With --with or --with-deps (see 'status --help') each row also carries state
(resolved | unresolved | unchecked) and reason; without them nothing outside this bundle is read.

Options:
  --text <t>           Filter outbound links AND backlinks to those whose text is EXACTLY <t>
                       (case-sensitive, not a substring match); empty/missing value is a usage
                       error. outbound_count/backlink_count report the FILTERED totals when set.
                       A filter that matches nothing is a valid empty result, not an error — its
                       help line names the distinct link texts that ARE present, so a near-miss
                       (typo/case) is visible.
  --limit <n>          Cap each of the outbound/backlink lists (default: 50; 0 = unlimited);
                       outbound_count/backlink_count always report the true (post-filter) totals
  --with <alias>=<value>  Bind a copy of a declared dependency (a path or a catalog label; repeatable)
  --with-deps          Bind each declared dependency 'path' inside this bundle's git repository
${LINK_COMMON_OPTIONS}

Examples:
  superbee link show tasks/review
  superbee link show tasks/review --text "depends on"
`;

export const LINK_LIST_USAGE = `superbee link list — query the whole bundle's derived edge list, filtered

Usage:
  superbee link list [--from <id|prefix/>] [--to <id|prefix/>] [--text <t>] [--limit <n>] [options]

Queries the WHOLE bundle's derived edge list (the same edges 'link show' computes per-concept),
filtered — the atom a blast-radius/containment/ontology question reduces to. --from/--to each
accept a single concept id, a trailing-slash prefix ('tasks/' matches every id starting with that
literal string — one rule, no glob), or are repeatable for a union (OR) within that one flag;
giving BOTH --from and --to ANDs them (at most 32 values each). Dangling edges (a link to a doc that
doesn't exist yet) are included before OKF 0.3; on 0.3 only links between typed documents are
edges. More than 1000 matching links is refused, nothing listed: narrow with --from, --to or --text.

Options:
  --from <id|prefix/>  Restrict to edges whose source matches this id or prefix (repeatable —
                       union/OR across repeats)
  --to <id|prefix/>    Restrict to edges whose target matches this id or prefix (repeatable —
                       union/OR across repeats)
  --text <t>           Exact-match filter over the whole filtered edge set (same semantics as
                       'link show --text', scoped to --from/--to instead of one concept)
  --limit <n>          Cap the returned edge rows (default: 100; 0 = all, up to 1000); count
                       always reports the true (post-filter) total
${LINK_COMMON_OPTIONS}

Examples:
  superbee link list --from tasks/
  superbee link list --to tasks/review --text "depends on"
`;

export interface LinkCliDeps {
  stdout: (s: string) => void;
  /**
   * The opportunistic board-freshness trigger `link show` (the READ verb only — never `link add`)
   * runs before serving a LOCAL read (default: autopull.ts's `maybeAutoPull`).
   */
  autoPull?: (dir?: string) => Promise<unknown>;
  /** The home whose private state holds the catalog and hosted bindings `--with` reads, and the
   * local index link reads use unless `local` names another (default: the OS home). */
  home?: string;
  /** The local index `show` and `list` read links through (`LocalSearch`'s deps, as `search` takes them). */
  local?: LocalSearchDeps;
}

/** A doc's `type` field, or "" when absent/non-string (mirrors `status.ts`'s own `docType`). */
function docType(doc: OkfDocument): string {
  return typeof doc.frontmatter.type === "string" ? doc.frontmatter.type : "";
}


/**
 * Write-time type-conformance lint for a just-written link (graph lints unit), worded for the CLI.
 * Core's `linkTypeFinding` owns the rule (exact match checks the target against the source Kind's declaration; a
 * case-only match names the declared spelling; untyped text and conventions-free bundles never
 * warn); this function only renders its details as `link add` flags. A target read failure other
 * than absence is classified as a bundle error, as before.
 */
async function lintLinkType(
  bundle: Bundle,
  args: { sourceType: string; text: string; to: string },
  registry: KindRegistry,
): Promise<ValidationWarning[]> {
  let finding: LinkTypeFinding | undefined;
  try {
    finding = await linkTypeFinding(registry, args, bundleTargetReader(bundle));
  } catch (err) {
    throw classifyBundleError(err);
  }
  if (!finding) return [];
  if (finding.code === "LINK_TYPE_CASE_VARIANT") {
    return [
      {
        code: finding.code,
        message: `'${args.text}' is a case-variant of the declared link type '${finding.details.declaredText}' — did you mean --text ${commandQuoted(finding.details.declaredText)}?`,
        field: "text",
        severity: "warning",
      },
    ];
  }
  const d = finding.details;
  const message = d.targetAlias !== undefined
    ? `'${args.text}' is declared by '${d.declaredBy}' -> ${d.declaredTarget}, a link into the bundle ` +
      `aliased '${d.targetAlias}'; write it with --bundle ${commandToken(d.targetAlias)}.`
    : `'${args.text}' is declared by '${d.declaredBy}' -> ${d.declaredTarget}; this link is ` +
      `${d.sourceType || "(untyped)"} -> ${d.targetType === null ? "(unresolved)" : d.targetType || "(untyped)"}.`;
  return [{ code: finding.code, message, field: "text", severity: "warning" }];
}

/**
 * Pre-write refusal for a target the read of which returns core's alias verdict: an existing
 * document reached by a differently cased or normalized spelling. Core refuses every operation on
 * such a spelling, so the link could never be fulfilled — a forward declaration to an id that can
 * never be created is not a forward declaration, and the href we would store still resolves to the
 * real file for any tool that does not enforce exact identity. Raised as core's own typed alias
 * verdict, which is an `InvalidInputError` and maps to USAGE like every other alias refusal.
 *
 * Scope is exactly what the read reports, and core's observation refuses an alias spelling at ANY
 * segment: an absent leaf under an alias spelling of an existing directory is refused too, so a
 * forward declaration is only ever written for an id that `doc write` can later create.
 *
 * Only the alias verdict blocks. A target that is merely ABSENT stays legal and keeps its
 * post-write `LINK_TARGET_ABSENT` warning, and any other read failure stays non-blocking here:
 * the post-write checks own it, and a degraded read must not refuse a legal link.
 */
async function assertTargetNotAlias(bundle: Bundle, to: string): Promise<void> {
  try {
    await readDoc(bundle, to);
  } catch (err) {
    if (err instanceof FilesystemIdentityAliasError) throw err;
  }
}

/**
 * Warn when a newly linked target is absent (core `linkTargetAbsentFinding`), worded with the CLI
 * command that creates it. Non-absence read failures propagate to the post-write fallback.
 */
async function targetAbsentWarning(
  bundle: Bundle,
  to: string,
): Promise<ValidationWarning | undefined> {
  const finding = await linkTargetAbsentFinding({ to }, bundleTargetReader(bundle));
  if (!finding) return undefined;
  return {
    code: finding.code,
    message:
      `target '${to}' has no document yet — this link is a forward-declaration (dangling links ` +
      `stay allowed); create it with \`${cliInvocation()} doc write ${commandToken(to)} --type <t>\`.`,
    field: "to",
    severity: "warning",
  };
}

export async function link(argv: string[], deps: Partial<LinkCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === "add") return linkAdd(rest, stdout);
  const local = deps.local ?? (deps.home === undefined ? {} : { home: deps.home });
  if (sub === "show") return linkShow(rest, stdout, deps.autoPull, deps.home, local);
  if (sub === "list") return linkList(rest, stdout, local);
  if (sub === "connected") return linkConnected(rest, stdout, local);
  if (sub === "-h" || sub === "--help" || sub === undefined) {
    stdout(renderUsage(LINK_USAGE));
    return;
  }
  throw new CliError("USAGE", `unknown link subcommand: ${sub} (expected add|show|list|connected)`, {
    help: `${cliInvocation()} link --help`,
  });
}

/**
 * The near-miss hint for a `--text` filter that matched nothing: names the distinct link texts
 * that ARE present (sorted), so a typo/case near-miss reads as "here's what's actually here"
 * instead of "empty graph". Shared VERBATIM by `link show` and `link list` — one hint, never a
 * second independently-worded near-miss message (the single-authority rule applied to CLI prose,
 * not just engine code). `scope` supplies the caller-specific qualifier `link show` needs
 * ("in either direction", since it filters two link lists at once) that `link list`'s single
 * filtered edge list has no equivalent for (pass "").
 */
function nearMissTextHint(textFilter: string, textsPresent: string[], scope: string): string {
  if (textsPresent.length === 0) {
    return `no links matched --text ${commandQuoted(textFilter)}${scope} — this is a definitive empty result, not an error`;
  }
  const TEXTS_SHOWN = 8;
  const shown = textsPresent
    .slice(0, TEXTS_SHOWN)
    .map((t) => `'${t}'`)
    .join(", ");
  const more = textsPresent.length > TEXTS_SHOWN ? ` (+${textsPresent.length - TEXTS_SHOWN} more)` : "";
  return `no links matched --text ${commandQuoted(textFilter)}${scope} (exact match) — link texts present here: ${shown}${more}`;
}

/**
 * `link add`'s wording for Core's link-add refusals: all are USAGE. `local` is the resolved pair a
 * same-bundle link names, for the help line; a cross-bundle link has none.
 */
function linkAddRefusal(refusal: LinkAddRefusal, local?: { from: string; to: string }): CliError {
  const qualifiedHelp = `${cliInvocation()} link add <from> <id> --bundle <alias>`;
  switch (refusal.reason) {
    case "reserved_target":
      return new CliError(
        "USAGE",
        `'${refusal.to}' names a reserved OKF file (index.md/log.md), which is never a concept document and cannot be a link target`,
        { help: `${cliInvocation()} list` },
      );
    case "text_not_writable":
      return new CliError(
        "USAGE",
        `link text ${commandQuoted(refusal.text)} must not contain '[', ']', '\\' or a line break`,
        local ? { help: `${cliInvocation()} link add ${commandToken(local.from)} ${commandToken(local.to)} --text <text>` } : undefined,
      );
    case "href_not_readable":
      return new CliError(
        "USAGE",
        `'${refusal.to}' cannot be written as a markdown link from '${refusal.from}' that resolves back to it (href '${refusal.href}')`,
        { help: `${cliInvocation()} list` },
      );
    case "qualified_href_invalid":
      return new CliError("USAGE", `'${refusal.target}' is not a valid cross-bundle target: ${refusal.detail}`, { help: qualifiedHelp });
    case "alias_mismatch":
      return new CliError("USAGE", `the --bundle alias '${refusal.alias}' disagrees with the alias '${refusal.hrefAlias}' in '${refusal.target}'`);
    case "alias_missing":
      return new CliError("USAGE", "--bundle requires a non-empty alias", { help: qualifiedHelp });
    case "qualified_target_invalid":
      return new CliError("USAGE", `'${refusal.target}' in bundle '${refusal.alias}' is not a valid cross-bundle target: ${refusal.detail}`, {
        help: qualifiedHelp,
      });
  }
}

/** Options for {@link addLink} — a subset of `link add`'s own flags, since callers other than
 * the CLI subcommand (e.g. `new --link`) never expose `--dir`/`--json`/etc. themselves. */
export interface AddLinkOptions {
  /** Link display text (default: the target id, mirroring `link add`'s own default). */
  text?: string;
  /** Advisory attribution, already resolved at the CLI boundary. */
  actor?: string;
}

export interface AddLinkResult {
  /** The source doc's id (post-write, or as read on the idempotent no-op path). */
  from: string;
  /** The link's exact canonical target after CLI path-alias resolution. */
  normalizedTo: string;
  href: string;
  text: string;
  /** false when the source already carries this normalized target + exact display text. */
  changed: boolean;
  /** The source document's current version after this call (written head or idempotent no-op head). */
  version: Version;
  /** Advisory type-conformance or local target-existence findings from the successful write. */
  warnings?: ValidationWarning[];
}

/**
 * Link add: idempotent versioned-read → idempotency check → CAS write (bounded retry), run by
 * `links.add.v1` → write-time link guidance. Extracted out of `linkAdd` below (the CLI
 * subcommand, which composes this into its own receipt shape unchanged) so `new --link`
 * (`commands/new.ts` — one-step create+link) rides the EXACT SAME machinery instead of a second
 * hand-rolled link-writer (one link resolver, no parallel implementation).
 *
 * Resolve (the two ids, the text, Core's plan for the href, the registry) → run
 * ({@link appendLink}) → word its failures and lint the written link.
 */
export async function addLink(
  bundle: Bundle,
  from: string,
  to: string,
  opts: AddLinkOptions = {},
): Promise<AddLinkResult> {
  const requestedText = to;
  from = await resolveConceptIdCliArgument(bundle, from);
  to = await resolveConceptIdCliArgument(bundle, to);
  const text = opts.text?.trim() || requestedText;
  // Core's link-add rules (one link resolver, no I/O): a reserved file (index.md/log.md) is never a
  // concept and cannot be a target; link text is written verbatim and refused when it holds
  // brackets, backslashes or line breaks; and a target whose emitted href would not read back as
  // this exact edge is refused, since the idempotency check could never see it.
  let plan: { href: string; normalizedTo: string };
  try {
    plan = planLocalLinkAdd(from, to, text);
  } catch (err) {
    if (err instanceof LinkAddRefusedError) throw linkAddRefusal(err.refusal, { from, to });
    throw err;
  }
  const { href, normalizedTo } = plan;

  await assertTargetNotAlias(bundle, normalizedTo);

  const registry = await loadKinds(bundle);
  // Run.
  let appended: LinkAppended;
  try {
    appended = await appendLink(bundle, {
      from, text, registry, target: { kind: "local", to: normalizedTo }, actor: opts.actor,
    });
  } catch (error) {
    throw await mutationCliError(error, {
      bundle, id: from, mode: "patch", registry, helpOnKindReject: `${cliInvocation()} kinds`, strictWrite: true,
      errors: {
        notFound: () => new CliError("NOT_FOUND", `no source concept at id '${from}'`, {
          help: `${cliInvocation()} list`,
        }),
        staleHead: (error) => new CliError("STALE_HEAD", error.message, {
          help: `${cliInvocation()} link add ${commandToken(from)} ${commandToken(to)}`,
        }),
      },
    });
  }
  const { saved: mutation, sourceType: sourceTypeAtWrite } = appended;

  if (!mutation.changed) {
    return { from: mutation.doc.id, normalizedTo, href, text, changed: false, version: mutation.version };
  }
    // Write-time type-conformance lint (graph lints unit) + target-existence honesty (link-add-
    // target-honesty unit) — both warn-only, never blocking: the link is already written by the
    // time either runs. Both post-write checks are skipped entirely on the idempotent no-op path.
    let warnings: ValidationWarning[];
    try {
      // Keep advisory linting post-write and independently fallible: a successful mutation must
      // retain its truthful receipt even when the current convention registry cannot be read.
      const postWriteRegistry = await loadKinds(bundle);
      warnings = await lintLinkType(bundle, {
        sourceType: sourceTypeAtWrite,
        text,
        to: normalizedTo,
      }, postWriteRegistry);
      const absent = await targetAbsentWarning(bundle, normalizedTo);
      if (absent) warnings.push(absent);
    } catch (err) {
      // The mutation is already durable and its version is known. Both checks above are
      // explicitly advisory, so a registry/target read failure must not erase the successful
      // write outcome or make a caller retry an operation that already landed. Surface the
      // degraded check as a warning while preserving the truthful post-write version.
      warnings = [
        {
          code: "LINK_LINT_UNAVAILABLE",
          message: `link was written, but link-metadata guidance was unavailable: ${err instanceof Error ? err.message : String(err)}`,
          field: "text",
          severity: "warning",
        },
      ];
    }
    return {
      from: mutation.doc.id,
      normalizedTo,
      href,
      text,
      changed: true,
      version: mutation.version,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
}

/** What a link append needs: the resolved source, the text, and its target. */
interface LinkAppendInput {
  from: ConceptId;
  text: string;
  /** What the link points at: a local id, or an alias and an id in that bundle. */
  target: { kind: "local"; to: string } | { kind: "qualified"; alias: string; id: string };
  registry: KindRegistry;
  actor?: string;
}

interface LinkAppended {
  /** What the operation saved: the source document as saved (or as stored, unchanged). */
  saved: SavedWrite;
  /** The source document's type on the winning attempt. */
  sourceType: string;
}

/**
 * Append `[text](href)` to the source's body with `links.add.v1`, idempotent on target plus exact
 * text. Core's read of the source answers first; then Core plans the href again from the same input, appends, checks the result strictly against
 * the source's Kind, and saves it with a compare-and-swap, retried on a concurrent change. The
 * store goes through the checkout guard. Words nothing: the failure behind a refusal (Core's error,
 * or the checkout guard's) reaches the caller as thrown.
 */
async function appendLink(bundle: Bundle, input: LinkAppendInput): Promise<LinkAppended> {
  // Core's read of the source answers first, in its words, as its mutation read it: a safe id,
  // never a bundle's own file, another spelling of an existing document, a file that does not parse.
  await readStored(bundle, input.from);
  let saved: SavedWrite | undefined;
  const ports: LinkAddPorts = {
    store: backendFor(guardedForWrites(bundle)),
    kinds: input.registry,
    ...(input.actor === undefined ? {} : { actor: input.actor }),
    onSaved: (write) => void (saved = write),
  };
  const { target } = input;
  const link = target.kind === "local" ? { to: target.to } : { to: target.id, alias: target.alias };
  try {
    await runParsed(linksAdd, ports, { documentId: input.from, ...link, text: input.text }, cliOperationContext());
  } catch (error) {
    throw operationFailure(error);
  }
  if (saved === undefined) throw new Error("The link was added without reporting what it saved.");
  return { saved, sourceType: docType(saved.doc) };
}

/** The bundle's `docs/dependencies` declaration, or an empty one when the doc is absent. */
async function readDeclaredDependencies(bundle: Bundle) {
  try {
    return parseDependencies(await readDoc(bundle, DEPENDENCIES_DOC_ID));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw classifyBundleError(err);
    return parseDependencies(null);
  }
}

export interface AddQualifiedLinkOptions {
  /** The declared alias of the target bundle (`--bundle`). Optional when `to` is an okf:// href. */
  bundle?: string;
  text?: string;
  actor?: string;
}

export interface AddQualifiedLinkResult {
  from: string;
  /** The concept id inside the target bundle. */
  to: string;
  alias: string;
  href: string;
  text: string;
  changed: boolean;
  version: Version;
  warnings?: ValidationWarning[];
}

/**
 * `link add --bundle <alias>`: append `[text](okf://<alias>/<to>.md)` to `from`. Idempotent on
 * alias + id + exact text, like a local link. The other bundle is never read; the alias is checked
 * against this bundle's own `docs/dependencies` (warn-only, after the write).
 *
 * Resolve (Core's plan for the target, the source id, the text, the registry) → run
 * ({@link appendLink}) → word its failures and lint the written link.
 */
export async function addQualifiedLink(
  bundle: Bundle,
  from: string,
  to: string,
  opts: AddQualifiedLinkOptions = {},
): Promise<AddQualifiedLinkResult> {
  let target: { alias: string; id: string; href: string };
  try {
    target = planQualifiedLinkAdd(to, opts.bundle?.trim());
  } catch (err) {
    if (err instanceof LinkAddRefusedError) throw linkAddRefusal(err.refusal);
    throw err;
  }
  const { alias, id, href } = target;
  from = await resolveConceptIdCliArgument(bundle, from);
  const text = opts.text?.trim() || id;
  try {
    assertLinkTextWritable(text);
  } catch (err) {
    if (err instanceof LinkAddRefusedError) throw linkAddRefusal(err.refusal);
    throw err;
  }
  const finalAlias = alias;

  const registry = await loadKinds(bundle);
  // Run.
  let appended: LinkAppended;
  try {
    appended = await appendLink(bundle, {
      from, text, registry, target: { kind: "qualified", alias: finalAlias, id }, actor: opts.actor,
    });
  } catch (error) {
    throw await mutationCliError(error, {
      bundle, id: from, mode: "patch", registry, helpOnKindReject: `${cliInvocation()} kinds`, strictWrite: true,
      errors: {
        notFound: () => new CliError("NOT_FOUND", `no source concept at id '${from}'`, {
          help: `${cliInvocation()} list`,
        }),
        staleHead: (error) => new CliError("STALE_HEAD", error.message, {
          help: `${cliInvocation()} link add ${commandToken(from)} ${commandToken(id)} --bundle ${commandToken(finalAlias)}`,
        }),
      },
    });
  }
  const { saved: mutation, sourceType: sourceTypeAtWrite } = appended;

  const base = { from: mutation.doc.id, to: id, alias: finalAlias, href, text, version: mutation.version };
  if (!mutation.changed) return { ...base, changed: false };

  const warnings: ValidationWarning[] = [];
  try {
    const declared = await readDeclaredDependencies(bundle);
    if (!declared.dependencies.has(finalAlias)) {
      warnings.push({
        code: "LINK_ALIAS_UNDECLARED",
        message:
          `alias '${finalAlias}' is not declared in docs/dependencies, so this link reads as unknown_alias; ` +
          `declare it with a bundle_id there.`,
        field: "bundle",
        severity: "warning",
      });
    }
    const declarations = collectLinkDeclarations(await loadKinds(bundle));
    const violation = qualifiedEdgeViolation(declarations.get(text), sourceTypeAtWrite, finalAlias);
    if (violation) {
      warnings.push({
        code: "LINK_TYPE_VIOLATION",
        message:
          `'${text}' is declared by '${violation.governs}' -> ${violation.target}; this link is ` +
          `${sourceTypeAtWrite || "(untyped)"} -> ${finalAlias}:(not checked).`,
        field: "text",
        severity: "warning",
      });
    }
  } catch (err) {
    warnings.push({
      code: "LINK_LINT_UNAVAILABLE",
      message: `link was written, but link-metadata guidance was unavailable: ${err instanceof Error ? err.message : String(err)}`,
      field: "text",
      severity: "warning",
    });
  }
  return { ...base, changed: true, ...(warnings.length > 0 ? { warnings } : {}) };
}

/**
 * `link show`'s qualified rows. Without --with/--with-deps nothing outside this bundle is read and
 * rows are {text, bundle, href}; with them, every row also carries state and reason.
 */
async function qualifiedOutboundRows(
  bundle: Bundle,
  links: readonly QualifiedLink[],
  opts: { withValues: readonly string[]; withDeps: boolean; home?: string },
): Promise<Record<string, unknown>[]> {
  const plain = (l: QualifiedLink): Record<string, unknown> => ({ text: l.text, bundle: l.ref?.alias ?? null, href: l.href });
  if (links.length === 0) return [];
  if (opts.withValues.length === 0 && !opts.withDeps) return links.map(plain);
  const declared = await readDeclaredDependencies(bundle);
  const bound = await resolveBundleBindings({
    referringRoot: bundle.root,
    dependencies: declared.dependencies,
    withValues: opts.withValues,
    withDeps: opts.withDeps,
    ...(opts.home === undefined ? {} : { home: opts.home }),
  });
  const isUnchecked = (l: QualifiedLink): boolean =>
    l.ref !== null && declared.dependencies.has(l.ref.alias) && !bound.bindings.has(l.ref.alias);
  const resolver = createLocalResolver({ dependencies: declared.dependencies, rejected: declared.rejected, bindings: bound.bindings });
  const results = await resolveQualifiedLinks(resolver, links.filter((l) => !isUnchecked(l)));
  let next = 0;
  return links.map((l) => {
    if (isUnchecked(l)) return { ...plain(l), state: "unchecked", reason: null };
    const { resolution } = results[next++]!;
    return resolution.state === "resolved"
      ? { ...plain(l), state: "resolved", reason: null }
      : { ...plain(l), state: "unresolved", reason: resolution.reason };
  });
}

async function linkAdd(argv: string[], stdout: (s: string) => void): Promise<void> {
  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          text: { type: "string" },
          bundle: { type: "string" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.linkAdd,
  );
  if (values.help) {
    stdout(renderUsage(LINK_ADD_USAGE));
    return;
  }

  const from = positionals[0]?.trim();
  const to = positionals[1]?.trim();
  if (!from || !to) {
    throw new CliError("USAGE", "link add requires <from> and <to> concept ids", {
      help: `${cliInvocation()} link add <from> <to>`,
    });
  }
  const actor = resolveActor(values.actor, { help: `${cliInvocation()} link add ${commandToken(from)} ${commandToken(to)} --actor <name>` });

  const bundle = await openBundle(values.dir);
  const mode = resolveMode(values);

  if (values.bundle !== undefined || isQualifiedHref(to)) {
    const result = await addQualifiedLink(bundle, from, to, {
      bundle: values.bundle,
      text: values.text,
      actor,
    });
    const receipt: Record<string, unknown> = result.changed
      ? { link: "added", from: result.from, to: result.to, bundle: result.alias, href: result.href, text: result.text, changed: true }
      : { link: "exists", from: result.from, to: result.to, bundle: result.alias, changed: false };
    receipt.help = [`${cliInvocation()} link show ${commandToken(result.from)}`];
    if (result.warnings && result.warnings.length > 0) receipt.warnings = result.warnings;
    stdout(render(receipt, mode));
    return;
  }

  const result = await addLink(bundle, from, to, {
    text: values.text,
    actor,
  });

  if (!result.changed) {
    stdout(
      render(
        {
          link: "exists",
          from: result.from,
          to: result.normalizedTo,
          changed: false,
          help: [`${cliInvocation()} link show ${commandToken(result.normalizedTo)}`],
        },
        mode,
      ),
    );
    return;
  }

  const receipt: Record<string, unknown> = {
    link: "added",
    from: result.from,
    to,
    href: result.href,
    text: result.text,
    changed: true,
    help: [`${cliInvocation()} link show ${commandToken(to)}`],
  };
  if (result.warnings && result.warnings.length > 0) receipt.warnings = result.warnings;
  stdout(render(receipt, mode));
}

async function linkShow(
  argv: string[],
  stdout: (s: string) => void,
  autoPull?: (dir?: string) => Promise<unknown>,
  home?: string,
  local: LocalSearchDeps = {},
): Promise<void> {
  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          limit: { type: "string" },
          text: { type: "string" },
          with: { type: "string", multiple: true },
          "with-deps": { type: "boolean" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.linkShow,
  );
  if (values.help) {
    stdout(renderUsage(LINK_SHOW_USAGE));
    return;
  }

  // Row cap (AXI §9): a heavily-cited hub concept can have a very large "cited by" set — bound both
  // link lists by default like `status`/`list` do, while `outbound_count`/`backlink_count` keep
  // reporting the true (post-filter) totals. Default 50; 0 = unlimited.
  const DEFAULT_LIMIT = 50;
  let limit = DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    const raw = values.limit.trim();
    if (!/^\d+$/.test(raw)) {
      throw new CliError("USAGE", "--limit must be a non-negative integer (0 = unlimited)", {
        help: `${cliInvocation()} link show <id> --limit 50`,
      });
    }
    limit = Number(raw);
  }

  // `--text` is an exact-match filter over BOTH directions' link text — not a second derivation,
  // just a lens over the same edges `parseLinks`/`backlinks` already resolved. An empty/missing
  // value is a usage error (a filter that matches nothing is a valid result; a filter that names
  // nothing is a mistake).
  let textFilter: string | undefined;
  if (values.text !== undefined) {
    textFilter = values.text.trim();
    if (!textFilter) {
      throw new CliError("USAGE", "--text requires a non-empty value to filter on", {
        help: `${cliInvocation()} link show <id> --text <t>`,
      });
    }
  }

  const rawId = positionals[0]?.trim();
  if (!rawId) {
    throw new CliError("USAGE", "link show requires a concept <id>", {
      help: `${cliInvocation()} link show <id>`,
    });
  }
  // A trailing slash is an intentional exact, impossible-doc selector on `link show` (historical
  // contract: zero outbound/backlinks), not the prefix selector that only `link list` supports.
  const impossibleExactId = rawId.endsWith("/");
  let id = impossibleExactId ? rawId : conceptIdFromCliArgument(rawId);

  // Opportunistic board freshness (autopull.ts): silent, fail-soft, detection-gated — see list.ts.
  await (autoPull ?? maybeAutoPull)(values.dir);
  const bundle = await openBundle(values.dir);
  if (!impossibleExactId) id = await resolveConceptIdCliArgument(bundle, rawId);

  // Both directions come from one operation, `documents.edges.v1`: outbound with `from`, backlinks
  // with `to`, so both follow the edition's one rule for which links are edges. Backlinks are valid
  // even for a not-yet-written target. The source document itself is read with `documents.read.v1`,
  // for whether it exists and for its cross-bundle (okf://) links, which are not edges here.
  let qualified: QualifiedLink[] = [];
  let exists = !impossibleExactId;
  if (!impossibleExactId) {
    const source = await readSource(bundle, id);
    if (source === undefined) {
      // No document at this id YET. NOT an error — a concept can be CITED before it is written
      // (backlinks stay meaningful). Report `exists:false` so an agent can distinguish "doc exists,
      // zero outbound links" from "no doc here" — which a bare outbound_count:0 could not.
      exists = false;
    } else {
      qualified = parseQualifiedLinks(source, await readBundleOkfVersion(bundle, { allowMalformedRoot: true }));
    }
  }

  const skipped: SkippedDoc[] = [];
  let outbound: Edge[] = [];
  let inbound: Edge[] = [];
  let textsPresent: string[] = [];
  // A trailing slash names no document: it links nowhere and nothing cites it.
  if (!impossibleExactId) {
    const source = commandEdges(bundle, local, skipped);
    try {
      // Too many in one direction: that direction's links with one other document.
      // Too many in one direction: narrow by one other document; the document itself always reads.
      const tooMany = { narrow: "narrow them to one other document with link list --from <id> --to <id>", help: `${cliInvocation()} doc read ${commandToken(id)}` };
      const read = (selection: EdgeRead) => edgesThroughOperation(source.edges, selection, tooMany);
      const exact = textFilter === undefined ? {} : { text: textFilter };
      outbound = await read({ from: id, ...exact });
      inbound = await read({ to: id, ...exact });
      // Distinct link texts across BOTH directions when `--text` matched nothing — fuel for the
      // near-miss hint below. Exact match means a typo ('contain' for 'contains') would otherwise
      // read as an empty graph; naming what IS there mirrors `doc read --field`'s absent-field behavior.
      if (textFilter !== undefined && outbound.length === 0 && inbound.length === 0) {
        const every = [...(await read({ from: id }).catch(() => [])), ...(await read({ to: id }).catch(() => []))];
        textsPresent = [...new Set([...every, ...qualified].map((l) => l.text))].sort((a, b) => a.localeCompare(b));
      }
    } finally {
      source.close();
    }
  }
  if (textFilter !== undefined) qualified = qualified.filter((l) => l.text === textFilter);
  const qualifiedRows = await qualifiedOutboundRows(bundle, qualified, {
    withValues: values.with ?? [],
    withDeps: values["with-deps"] === true,
    ...(home === undefined ? {} : { home }),
  });
  const qualifiedShown = limit > 0 ? qualifiedRows.slice(0, limit) : qualifiedRows;
  // The operation filtered by `--text`: these are the honest post-filter totals.
  const inboundMatched = inbound;
  const outboundShown = limit > 0 ? outbound.slice(0, limit) : outbound;
  const inboundShown = limit > 0 ? inboundMatched.slice(0, limit) : inboundMatched;
  const payload: Record<string, unknown> = {
    id,
    exists,
    ...(skipped.length ? { skipped } : {}),
    outbound_count: outbound.length,
    outbound: outboundShown.map((l) => ({ to: l.to, text: l.text })),
    backlink_count: inboundMatched.length,
    backlinks: inboundShown.map((l) => ({ from: l.from, text: l.text })),
  };
  if (qualifiedRows.length > 0) {
    payload.qualified_outbound_count = qualifiedRows.length;
    payload.qualified_outbound = qualifiedShown;
  }
  if (textFilter !== undefined) payload.text_filter = textFilter;

  const help: string[] = [];
  if (outboundShown.length < outbound.length || inboundShown.length < inboundMatched.length) {
    help.push(
      `showing ${outboundShown.length}/${outbound.length} outbound + ${inboundShown.length}/${inboundMatched.length} backlinks — run \`${cliInvocation()} link show ${commandToken(id)} --limit 0\` for all`,
    );
  }
  if (qualifiedShown.length < qualifiedRows.length) {
    help.push(
      `showing ${qualifiedShown.length}/${qualifiedRows.length} qualified outbound — run \`${cliInvocation()} link show ${commandToken(id)} --limit 0\` for all`,
    );
  }
  if (textFilter !== undefined && outbound.length === 0 && inboundMatched.length === 0 && qualifiedRows.length === 0) {
    // `exists:false` + zero texts present would otherwise render the plain "definitive empty
    // result" branch of the hint below for a doc that has no document AT ALL — that case gets
    // its own, more specific message from the `!exists` block further down instead.
    if (textsPresent.length > 0 || exists) {
      help.push(nearMissTextHint(textFilter, textsPresent, " in either direction"));
    }
  }
  if (!exists) {
    help.push(
      inboundMatched.length > 0
        ? `'${id}' has no document yet but is cited by ${inboundMatched.length} — run \`${cliInvocation()} doc write ${commandToken(id)} --type <t>\` to create it`
        : `no concept at '${id}': it has no document and nothing links to it${textFilter !== undefined ? ` matching --text ${commandQuoted(textFilter)}` : ""}`,
    );
  }
  if (help.length > 0) payload.help = help;
  stdout(render(payload, resolveMode(values)));
}

/**
 * `link list` (graph-query-v0): the whole-bundle derived edge list, filtered — a thin CLI face
 * over `documents.edges.v1`. Row schema is AXI-minimal (`{from, to, text}` + `count`), no `--fields`
 * hatch (no consumer has asked for one yet). `--from`/`--to` are repeatable (union within the
 * flag, AND across the two flags) and each accept an exact id or a trailing-slash prefix. CLI
 * path aliases are resolved once before entering core's exact canonical selector contract.
 */
async function linkList(argv: string[], stdout: (s: string) => void, local: LocalSearchDeps = {}): Promise<void> {
  const { values } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          from: { type: "string", multiple: true },
          to: { type: "string", multiple: true },
          text: { type: "string" },
          limit: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.linkList,
  );
  if (values.help) {
    stdout(renderUsage(LINK_LIST_USAGE));
    return;
  }

  // Exact match only (never substring/regex) — the same rule `link show --text` already applies,
  // now over the whole filtered edge set instead of one concept's two link lists.
  let textFilter: string | undefined;
  if (values.text !== undefined) {
    textFilter = values.text.trim();
    if (!textFilter) {
      throw new CliError("USAGE", "--text requires a non-empty value to filter on", {
        help: `${cliInvocation()} link list --text <t>`,
      });
    }
  }

  // --from/--to: trim each repeated value and reject a blank/empty selector with USAGE rather than
  // silently matching nothing — an empty string can never be a valid id/prefix selector, so
  // `--from ''` is almost certainly a mistake, not a deliberate "match nothing" request.
  const fromValues = (values.from ?? []).map((v) => v.trim());
  if (fromValues.some((v) => v === "")) {
    throw new CliError("USAGE", "--from requires a non-empty id or prefix (got an empty/blank value)", {
      help: `${cliInvocation()} link list --from <id|prefix/>`,
    });
  }
  const toValues = (values.to ?? []).map((v) => v.trim());
  if (toValues.some((v) => v === "")) {
    throw new CliError("USAGE", "--to requires a non-empty id or prefix (got an empty/blank value)", {
      help: `${cliInvocation()} link list --to <id|prefix/>`,
    });
  }

  // Row cap (AXI §9), mirroring `list`'s own default/semantics (this is a bundle-wide scan, the
  // same shape of question) rather than `link show`'s smaller per-concept default of 50.
  const DEFAULT_LIMIT = 100;
  let limit = DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    const raw = values.limit.trim();
    if (!/^\d+$/.test(raw)) {
      throw new CliError("USAGE", "--limit must be a non-negative integer (0 = unlimited)", {
        help: `${cliInvocation()} link list --help`,
      });
    }
    limit = Number(raw);
  }

  const bundle = await openBundle(values.dir);

  const resolveSelector = async (raw: string): Promise<string> => {
    if (raw.endsWith("/")) return `${conceptIdFromCliArgument(raw.replace(/\/+$/, ""))}/`;
    return resolveConceptIdCliArgument(bundle, raw);
  };
  const [fromSelectors, toSelectors] = await Promise.all([
    Promise.all(fromValues.map(resolveSelector)),
    Promise.all(toValues.map(resolveSelector)),
  ]);

  // One `documents.edges.v1` read: --from/--to as its selectors and --text as its exact text. Only
  // when --text matches nothing is the scope read again without it, for the near-miss hint.
  const scope: EdgeRead = {};
  if (fromSelectors.length > 0) scope.from = fromSelectors;
  if (toSelectors.length > 0) scope.to = toSelectors;
  const skipped: SkippedDoc[] = [];
  const help_ = { narrow: "narrow them to one document with --from <id> or --to <id>", help: `${cliInvocation()} link list --help` };
  const source = commandEdges(bundle, local, skipped);
  let edges: Edge[];
  let scoped: Edge[] = [];
  try {
    const selected: EdgeRead = { ...scope, ...(textFilter === undefined ? {} : { text: textFilter }) };
    edges = await edgesThroughOperation(source.edges, selected, help_);
    if (textFilter !== undefined && edges.length === 0) scoped = await edgesThroughOperation(source.edges, scope, help_).catch(() => []);
  } finally {
    source.close();
  }

  // Print.

  const rows = edges.map((e) => ({ from: e.from, to: e.to, text: e.text }));
  const total = rows.length;
  const shownRows = limit > 0 ? rows.slice(0, limit) : rows;
  const truncated = shownRows.length < total;

  const out: Record<string, unknown> = { count: total, edges: shownRows, ...(skipped.length ? { skipped } : {}) };
  if (truncated) out.shown = shownRows.length;

  const help: string[] = [];
  if (truncated) {
    help.push(
      `showing ${shownRows.length} of ${total} — run \`${cliInvocation()} link list --limit 0\` (or a higher --limit) for all`,
    );
  }
  // Zero-match with --text: name the distinct texts present among the SAME --from/--to-scoped
  // edges already fetched above (no second scan) — the same near-miss hint `link show` gives.
  if (textFilter !== undefined && total === 0) {
    const textsPresent = [...new Set(scoped.map((e) => e.text))].sort((a, b) => a.localeCompare(b));
    help.push(nearMissTextHint(textFilter, textsPresent, ""));
  }
  if (help.length > 0) out.help = help;
  stdout(render(out, resolveMode(values)));
}

/** One link fact as `documents.edges.v1` answers it. */
type Edge = { from: string; to: string; text: string };

/** What a `documents.edges.v1` read selects: ids or `id/` prefixes, and an exact text. */
interface EdgeRead {
  from?: string | string[];
  to?: string | string[];
  text?: string;
}

/**
 * The bundle's edge source for one command: its local index (in memory when the index cannot be
 * used here, `LocalSearch.edges`), the door's port for `documents.edges.v1`. Documents it skips as
 * unreadable are added to `skipped`. `close()` releases the index.
 */
function commandEdges(bundle: Bundle, deps: LocalSearchDeps, skipped: SkippedDoc[]): { edges: EdgeSource; close: () => void } {
  const local = new LocalSearch(bundle, deps);
  return { edges: local.edges(backendFor(bundle), { onSkip: (row) => skipped.push(row) }), close: () => local.close() };
}

/**
 * The edges `selection` matches, from `documents.edges.v1` over `edges`. More rows than the
 * operation answers is its refusal, said with how to narrow and a command that answers (`tooMany`);
 * any other refusal is the operation's.
 */
async function edgesThroughOperation(
  edges: EdgeSource,
  selection: EdgeRead,
  tooMany: { readonly narrow: string; readonly help: string },
): Promise<Edge[]> {
  try {
    return [...(await runParsed(documentsEdges, { edges }, selection, cliOperationContext())).edges];
  } catch (error) {
    if (error instanceof OperationRefusal && error.code === "result_too_large") {
      throw new CliError(
        "USAGE",
        `more than ${EDGES_MAX_ROWS} links match, so none were listed; ${tooMany.narrow}`,
        { help: tooMany.help, details: { reason: "TOO_MANY_LINKS", limit: EDGES_MAX_ROWS } },
      );
    }
    throw classifyBundleError(operationFailure(error));
  }
}

/** The source document through `documents.read.v1`, or `undefined` when there is none yet. */
async function readSource(bundle: Bundle, id: string): Promise<OkfDocument | undefined> {
  try {
    return (await runParsed(documentsRead, { store: backendFor(bundle) }, { documentId: id }, cliOperationContext())).document as OkfDocument;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw classifyBundleError(error);
  }
}
