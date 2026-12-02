import { CliError } from "../errors.js";
import { renderUsage } from "../output.js";
// `superbee kinds` — list the kind conventions declared by this bundle.
//
// Phase-0 experiment result (binding — see `docs/plan-kind-conventions.md` Part B): agents given NO
// enumeration path scored 0/3 on discovery of a bundle's declared kinds (~49-command probe spirals,
// one silently-wrong artifact); agents given a dedicated `kinds` verb scored 3/3, zero failures, 3
// commands. This command IS that verb — the live-registry counterpart to `--help`/`home`'s static
// pointer line (reference.ts kindsPointer()), which stays offline/no-I/O by AXI contract.
//
// The Kinds come from `bundles.model.v1`, the model every door reads; each row is the model's Kind
// (camelCase, Core's shape) with the authoring vocabulary applied, mapped to the CLI's snake_case row
// here at the edge. `--coverage` measures with Core over that model and the documents the
// operations read: every head through `documents.query.v1`, each whole document through
// `documents.read.v1`.
import { parseArgs } from "node:util";
import {
  compareReadingOrder,
  KIND_FIELD_TYPES,
  kindCoverage,
  parseTimestamp,
  projectKindForAuthoring,
  type Bundle,
  type KindConvention,
  type KindRegistry,
  type OkfDocument,
  type ValidationWarning,
} from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import { OperationRefusal, bundlesModel, documentsRead, runParsed } from "@superbee/operations";
import { openBundle } from "../bundle.js";
import { cliOperationContext, operationFailure } from "../local-operations.js";
import { queryEveryHead } from "./list.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";

export const KINDS_USAGE = `superbee kinds — list the kind conventions declared by this bundle

Usage:
  superbee kinds [--dir <path>]
  superbee kinds --coverage [--kind <Kind>] [--now <ISO instant or date>] [--dir <path>] [--json]

A kind convention is a plain OKF doc (type: Convention) under conventions/ declaring a document
kind's purpose, required/optional fields and their descriptions, allowed enum values, value types, typed-link vocabulary, expected body
sections, and an optional freshness horizon. See 'superbee new --help' to create an
instance of a declared kind.

Rows use Superbee's logical authoring vocabulary. For example, workflow state is always named
progress_status even when a legacy bundle stores that value under an older coordinate.

Kind schema vocabulary (the product-facing projection; raw document reads remain raw):
  governs              string   required — the 'type' value this convention governs
  title                string   optional — display title (defaults to governs)
  description          string   optional — the kind's purpose and intended use
  path                 string   optional — bundle-relative path prefix for instances
  fields.required      list     field names an instance MUST carry
  fields.optional      list     field names an instance MAY carry
  fields.descriptions  map      field name -> human guidance for a declared field
  fields.values        map      field name -> list of allowed values — the ONLY place an enum
                                 constraint goes; never a top-level enum/enums/values/constraints key
  fields.value_descriptions
                        map      enum field -> allowed value -> human guidance. Guidance only; it
                                 does not add transitions, guards, aliases, or validation behavior
  fields.terminal      map      field name -> subset of that field's values marking an instance
                                 "done" (e.g. progress_status: [done, canceled]). A field named here SHOULD
                                 also be declared in fields.values (a coherence warning otherwise);
                                 a value named here that isn't one of that field's allowed values
                                 also warns. Drives 'list --open' (excludes terminal instances) and
                                 the 'status' command's missing_expected_links sweep (excludes them
                                 from the count/rows and its sort)
  deprecated           map      fields: optional domain names; values: field -> deprecated members;
                                 links: outbound labels. Admitted-registry writes refuse new usage
                                 even when lenient; unchanged legacy usage can be preserved/removed.
                                 Reads remain permissive. Invalid policy refuses admitted writes.
                                 Recipe asset/raw imports retain their existing registry posture.
                                 This does not authorize declaration removal or scan/write closure.
  fields.types         map      field name -> value type, one of: ${KIND_FIELD_TYPES.join(", ")}.
                                 date is YYYY-MM-DD; datetime requires an explicit UTC offset;
                                 https-url is an https URL (max 2048 chars, no credentials); slug is
                                 lowercase a-z0-9 words joined by single hyphens (max 200 chars);
                                 both list types take distinct items; latitude and longitude are
                                 numbers within +/-90 and +/-180, inclusive. A wrong value, or null,
                                 is a KIND_FIELD_TYPE violation, rejected by 'new' and strict writes
                                 like an enum violation; an absent field is not checked (presence
                                 is fields.required). fields.values on a string-list checks each
                                 item. An unknown type is a registry warning
  links                map      link type name -> allowed TARGET kind, for typed edges instances
                                 of this kind may carry as link SOURCE (e.g. contains: Task). A
                                 link whose display text exactly matches a type declared by its source kind is a
                                 typed edge; every other link is an untyped citation. Write typed
                                 edges with 'link add <from> <to> --text <type>' and query them
                                 with 'link show <id> --text <type>'
  link_descriptions    map      link type name -> human guidance for a relationship declared in
                                 this kind's links map. Guidance only; it adds no link requirement
                                 or graph-validation behavior
  expects_inbound      map      link type name -> expected SOURCE kind, declared on the kind the
                                 expectation is ABOUT (the link TARGET) — e.g. a 'Task' declaring
                                 {contains: "Roadmap Item"} expects every Task to have an inbound
                                 'contains' edge from a Roadmap Item. Drives the 'status' command's
                                 missing_expected_links lint; 'link add' also warns on a
                                 type-mismatched edge against any declared 'links'/'expects_inbound'
                                 vocabulary. Write-time is never blocked by this key.
  sections             list     expected body-section names; 'kinds' preserves these names in its
                                 sections output and also emits required_headings with the exact
                                 level-1 Markdown syntax (for example '# Requested decision')
  freshness_horizon    string   '<n>(m|h|d)', e.g. 24h, 30d, 15m
  order                number   optional: the kind's place in the bundle's reading order (for
                                 example 10, 20, 30). Kinds declaring one list first, ascending,
                                 ties by convention id; kinds without one follow by id. When no
                                 kind declares an order, this listing sorts by governs as before.
                                 A convention field only: it never appears on instances
  undeclared_fields    string   warn (default) or error. A write that adds or changes a frontmatter
                                 key this kind does not declare gets a KIND_FIELD_UNDECLARED
                                 warning naming the key; with error, a --strict write is refused
                                 instead (exit 2, nothing written). Keys that never count: type,
                                 title, description, resource, tags, status, sources, generated,
                                 verified, timestamp, actor, the other OKF standard keys and
                                 superbee_* keys. Keys a write leaves unchanged are not checked;
                                 'kinds --coverage' reports existing ones. Declare a key with
                                 'kind field <Kind> add <name>'
A misshaped or misplaced key here is a non-fatal registry warning (visible in 'kinds'/'status'
output), never a silent no-op. See 'superbee doc read conventions/context-note' on any
--init'd bundle for a full worked example with a values: enum and sections:.

Coverage is local and read-only: group all readable concepts by actual type, using the same
registry, logical field aliases and concept-link resolver. Filled excludes null, blank strings,
empty lists/maps and case-insensitive unknown/n/a/na/none/tbd/null/-/? sentinels; it is a measurement,
not required-field validation. Zero-record rates are null. Body prose excludes headings, standalone
links and Related sections at any ATX heading level (including descendants until the next same
or higher-level heading). This is line measurement, not Markdown rendering. Drift separates standard/envelope fields. Typed links use exact
Kind-declared labels; other concept links are untyped citations, not undeclared relation violations.
Freshness measures checked_on domain date metadata against the Kind's minute/hour/day horizon,
not its meaningful-change clock. Missing/invalid dates and absent horizons remain explicit.
Examples are capped at 3 per drift field; source domains at 15 with total/shown counts. A skipped
malformed document makes coverage partial; no remote, sync or network access is performed.

Options:
  --coverage           Add per-Kind field, drift, link, freshness and source measurements
  --kind <Kind>        Select one exact declared type (requires --coverage)
  --now <ISO>          Fixed UTC date or explicit-zone instant for coverage (requires --coverage)
  --dir <path>          Bundle directory (default: discovered from the cwd)
  --json                Emit compact JSON instead of TOON
  -h, --help            Show this help
`;

export interface KindsCliDeps {
  stdout: (s: string) => void;
}

/** One Kind as `bundles.model.v1` answers it: Core's Kind shape, with Core's horizon parse and
 * deprecation problems beside it. */
type ModelKind = KindConvention & {
  readonly freshnessHorizonMs?: number;
};

/** Map one model Kind to the flat snake_case row `kinds` renders, in the bundle's authoring vocabulary. */
function toRow(model: ModelKind, okfVersion: string | undefined): Record<string, unknown> {
  const kind = projectKindForAuthoring(okfVersion, model);
  const row: Record<string, unknown> = {
    governs: kind.governs,
    ...(kind.title !== kind.governs ? { title: kind.title } : {}),
    required: kind.fields.required,
    optional: kind.fields.optional,
  };
  if (kind.order !== undefined) row.order = kind.order;
  if (kind.undeclaredFields !== undefined) row.undeclared_fields = kind.undeclaredFields;
  if (kind.deprecated) {
    row.deprecated = { fields: kind.deprecated.fields, values: kind.deprecated.values, links: kind.deprecated.links };
    if (kind.deprecated.problems?.length) row.deprecation_problems = kind.deprecated.problems;
  }
  if (kind.description) row.description = kind.description;
  if (Object.keys(kind.fields.descriptions).length > 0) row.descriptions = kind.fields.descriptions;
  if (Object.keys(kind.fields.values).length > 0) row.values = kind.fields.values;
  if (Object.keys(kind.fields.valueDescriptions ?? {}).length > 0) {
    row.value_descriptions = kind.fields.valueDescriptions;
  }
  if (Object.keys(kind.fields.terminal).length > 0) row.terminal = kind.fields.terminal;
  if (Object.keys(kind.fields.types ?? {}).length > 0) row.types = kind.fields.types;
  if (kind.links && Object.keys(kind.links).length > 0) row.links = kind.links;
  if (kind.linkDescriptions && Object.keys(kind.linkDescriptions).length > 0) {
    row.link_descriptions = kind.linkDescriptions;
  }
  if (kind.expectsInbound && Object.keys(kind.expectsInbound).length > 0) row.expects_inbound = kind.expectsInbound;
  if (kind.path) row.path = kind.path;
  if (kind.sections && kind.sections.length > 0) {
    // Keep `sections` as the stable semantic names and also project the exact Markdown an author
    // must write. The latter prevents a bare name such as "Requested decision" from leaving the
    // required heading level implicit to an agent or human composing a body outside `new`.
    row.sections = kind.sections;
    row.required_headings = kind.sections.map((section) => `# ${section}`);
  }
  if (kind.freshnessHorizon) {
    row.horizon = kind.freshnessHorizon;
    if (model.freshnessHorizonMs !== undefined) row.horizon_ms = model.freshnessHorizonMs;
  }
  return row;
}

export async function kinds(argv: string[], deps: Partial<KindsCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));

  const { values } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          coverage: { type: "boolean" },
          kind: { type: "string" },
          now: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.kinds,
  );
  if (values.help) {
    stdout(renderUsage(KINDS_USAGE));
    return;
  }

  if (!values.coverage && (values.kind !== undefined || values.now !== undefined)) {
    throw new CliError("USAGE", "--kind and --now require --coverage");
  }
  const nowText = values.now;
  const nowMs = nowText === undefined ? Date.now() : parseTimestamp(/^\d{4}-\d{2}-\d{2}$/.test(nowText) ? `${nowText}T00:00:00Z` : nowText, "0.2");
  if (nowMs === null) throw new CliError("USAGE", "--now requires a valid ISO date or explicit-zone instant");

  const bundle = await openBundle(values.dir);
  // Run.
  let listed: KindsListed;
  try {
    listed = await listKinds(bundle, values.coverage ? { coverage: { now: new Date(nowMs), kind: values.kind } } : {});
  } catch (error) {
    if (error instanceof KindsRefusedError) throw new CliError("USAGE", "--kind must name an exact declared Kind");
    throw await modelRefusal(bundle, error);
  }

  // Print.
  const rows = listed.kinds.map((kind) => toRow(kind, listed.okfVersion));
  const out: Record<string, unknown> = { count: rows.length, kinds: rows };
  if (listed.coverage) {
    const { measurements, skipped } = listed.coverage;
    const byKind = new Map(measurements.kinds.map((row) => [row.governs, row]));
    const selected = rows.filter((row) => byKind.has(String(row.governs))).map((row) => ({ ...row, ...byKind.get(String(row.governs))! }));
    out.count = selected.length;
    out.kinds = selected;
    out.coverage = { now: measurements.now, documents: measurements.documents, complete: skipped.length === 0, skipped_documents: skipped.length, skipped_examples: skipped.sort().slice(0, 3), undeclared_kinds: measurements.undeclared_kinds };
  }
  if (listed.warnings.length > 0) out.warnings = listed.warnings;
  if (rows.length === 0) {
    out.help = [`${cliInvocation()} new "<Kind>" <id> --<field> <value>  (once a kind is declared)`];
  }
  stdout(render(out, resolveMode(values)));
}

/**
 * What a refused model read means here: a folder with no root `index.md` is not a bundle the model
 * reads (it names the bundle's edition); anything else is the operation's own refusal.
 */
async function modelRefusal(bundle: Bundle, error: unknown): Promise<unknown> {
  if (!(error instanceof OperationRefusal) || error.code !== "validation_failed") return operationFailure(error);
  const root = await backendFor(bundle).readReserved("", "index.md").catch(() => undefined);
  if (root === null) {
    return new CliError(
      "NOT_FOUND",
      `${bundle.root} has no index.md, so it is not a bundle root: a bundle's Kinds are read with its root index, which names its OKF edition. Nothing was read`,
      { details: { reason: "NO_BUNDLE_ROOT" } },
    );
  }
  return new CliError(
    "RUNTIME",
    "this bundle's Kinds could not be read as its model: its index.md names an OKF edition this version does not read, or its declarations do not fit the model. Nothing was read",
    { details: { reason: "MODEL_UNREADABLE" } },
  );
}

/** How many whole-document reads `--coverage` keeps in flight. */
const COVERAGE_READS = 16;

interface KindsListed {
  /** The declared Kinds in the bundle's reading order. */
  kinds: ModelKind[];
  okfVersion: string;
  warnings: ValidationWarning[];
  coverage?: { measurements: ReturnType<typeof kindCoverage>; skipped: string[] };
}

/** `--kind` names no declared Kind; `kinds` words it. */
class KindsRefusedError extends Error {
  readonly reason = "unknown_kind";
  constructor() {
    super("unknown_kind");
    this.name = "KindsRefusedError";
  }
}

/**
 * The Kinds this bundle declares (`bundles.model.v1`) and, when asked, their coverage over every
 * document at `now`, for one Kind or all. Words nothing: a `kind` the model does not declare is a
 * KindsRefusedError, and the operations' failures reach the caller as thrown.
 */
async function listKinds(bundle: Bundle, input: { coverage?: { now: Date; kind?: string } }): Promise<KindsListed> {
  const store = backendFor(bundle);
  const { okfVersion, model } = await runParsed(bundlesModel, { store }, {}, cliOperationContext());
  const declared = model.kinds as unknown as ModelKind[];
  // With a declared `order` anywhere, the bundle's reading order (Core's); with none, this listing
  // keeps its sort by `governs`.
  const kinds = declared.some((kind) => kind.order !== undefined)
    ? [...declared].sort(compareReadingOrder)
    : [...declared].sort((a, b) => a.governs.localeCompare(b.governs));
  const warnings = model.registryWarnings as ValidationWarning[];
  const result: KindsListed = { kinds, okfVersion, warnings };
  if (input.coverage) {
    const { now, kind } = input.coverage;
    const registry: KindRegistry = { kinds: new Map(kinds.map((k) => [k.governs, k])), warnings };
    if (kind !== undefined && !registry.kinds.has(kind)) throw new KindsRefusedError();
    // Every document id: the heads the query answers, and the ones it leaves out, which a whole read
    // may still answer (a head over the query's frontmatter bound); only an unreadable one is skipped.
    const left: { id: string; reason: string }[] = [];
    const walked = await queryEveryHead(bundle, {}, left);
    const heads = [...walked.heads, ...left];
    const skipped: { id: string }[] = [];
    const documents: OkfDocument[] = [];
    const context = cliOperationContext();
    // A few reads at a time: each is its own operation run over the folder.
    let next = 0;
    const reader = async (): Promise<void> => {
      for (let i = next++; i < heads.length; i = next++) {
        const { id } = heads[i]!;
        try {
          const { document } = await runParsed(documentsRead, { store }, { documentId: id }, context);
          documents.push(document as OkfDocument);
        } catch {
          // A document that does not read whole (its frontmatter does not parse) is skipped.
          skipped.push({ id });
        }
      }
    };
    await Promise.all(Array.from({ length: COVERAGE_READS }, reader));
    result.coverage = { measurements: kindCoverage(registry, documents, { now, okfVersion, kind }), skipped: skipped.map(({ id }) => id) };
  }
  return result;
}
