import { renderUsage } from "../output.js";
// `superbee recipes` — list built-in recipes before or after a bundle exists, including
// whether each is already applied when a bundle is available.
//
// Mirrors `kinds.ts` (read-only, --dir, TOON, a `count`). A recipe bundles one or more
// kind-convention docs (with bodies) an agent can install onto a bundle in one shot; `recipe add
// <name-or-path>` is the apply verb (packages/cli/src/commands/recipe.ts). `init` applies the
// default recipe (`context-notes`) via the same generic machinery unless `--recipe none` is
// passed.
//
// Lists BUILT-INS ONLY (approved §B decision 9) — an external (path-addressed) recipe is not
// enumerable, since there is no registry of "every recipe folder that might exist on disk
// somewhere." A `recipes --path <dir>` inspect is reserved, not built.
//
// The catalog is the CLI's own, read locally. What it reads from a bundle, the documents under
// conventions/ and connectors/, it reads through the operations (`documents.query.v1`, then
// `documents.read.v1` for each), and Core's recipe-lifecycle rules judge them, as client code.
import { parseArgs } from "node:util";
import type { Bundle } from "@superbee/core";
import {
  CONVENTIONAL_BUNDLE_DIR_NAME,
  findBundleRoot,
  openBundle,
  resolveProjectBinding,
} from "../bundle.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";
import type { OkfDocument, ConceptId } from "@superbee/core";
import { readBundleOkfVersion, SUPPORTED_OKF_AUTHORING_VERSIONS } from "@superbee/core";
import { CONVENTIONS_PREFIX } from "@superbee/core/kinds";
import { CONNECTORS_PREFIX } from "@superbee/core/system-documents";
import {
  installedRecipes,
  isRecipeApplied,
  recipeDrifts,
  type InstalledRecipeRow,
} from "@superbee/core/recipe-lifecycle";
import { builtinNames, resolveRecipe, type LoadedRecipe } from "../recipe-source.js";
import { readEveryDocument } from "./list.js";

/** The whole documents under `prefix`, by id, read through the operations. */
async function documentsUnder(bundle: Bundle, prefix: string): Promise<Map<ConceptId, OkfDocument>> {
  const { documents } = await readEveryDocument(bundle, { prefix });
  return new Map(documents.map((doc) => [doc.id, doc]));
}
import { commandFragment, commandLiteral, commandQuoted, commandToken, type CommandPrefix, type CommandText } from "../command-text.js";

export const RECIPES_USAGE = `superbee recipes — browse built-in recipes before or after init

Usage:
  superbee recipes [--dir <path>]

A recipe is a folder ('recipe.md' manifest + 'conventions/*.md' docs) that 'recipe add
<name-or-path>' installs onto a bundle in one shot — idempotently (re-adding an already-applied
recipe is a changed:false no-op). A definitions-only portable recipe may also declare static
Reference docs and View registry/HTML pairs without carrying instances. This command lists the
BUILT-IN recipes shipped with the CLI; an external recipe (a path) is not enumerated here, only
path-addressed via 'recipe add <path>'.
'init' applies the default recipe ('context-notes') automatically unless '--recipe none' is
passed. Without a discoverable bundle, this command still lists the offline inventory and exact
commands for safely creating a new bundle ('init --create-only') or adding each recipe to an
existing bundle. See 'superbee kinds' for the LIVE per-bundle registry a recipe's docs feed
into.
With a bundle, 'installed' reports each recipe whose stamp ('x_recipe') a convention or a
Connector under 'connectors/' carries: installed, partial, diverged or unknown, with the version it
is at, and for a recipe with connectors how many Connectors carry its stamp ('connectors') of how
many it declares ('connectors_of'). 'unstamped' lists the conventions and Connectors no recipe
wrote, or conventions written before stamps. On a bundle whose OKF edition this version does not
know, each recipe still lists, with 'cannot_use' saying why it cannot be added there.

Options:
  --dir <path>          Bundle directory (default: discovered from the cwd)
  --json                Emit compact JSON instead of TOON
  -h, --help            Show this help
`;

/** Repeated `unstamped` rows shown before the list is capped (AXI rule 9). */
const UNSTAMPED_CAP = 20;

/**
 * Descriptive, command-free: a declined Kind reads `partial` on purpose, and a diverged convention
 * needs a person, so no single fixing command fits every row.
 */
const STAMP_HELP =
  "partial: the recipe's conventions record different versions or fewer than it declares; a fresh 'recipe evolve <source>' plan (or 'recipe add' for an interrupted install) can reconcile declared targets, except a Kind declined with 'kind dismiss', which is deliberate, and a declared convention another recipe's stamp owns, which stays with that recipe; retained definitions the selected recipe no longer declares are reported as orphaned_ids when its source is known and are never changed or removed by evolve; diverged: a convention changed since its recipe wrote it; an added declaration blocks the next evolve until the recipe adopts it or it is removed by hand, a removed optional one is put back, and a removed required field, section, terminal value or inbound expectation blocks until restored by hand; unknown: no stamp, or stamp rules this version does not read";

/** Appended to {@link STAMP_HELP} only when an unsettled row is a recipe with connectors. */
const CONNECTOR_STAMP_HELP =
  "a Connector a person changed reads diverged and blocks that recipe's evolve until the change is undone or the Connector is removed and added again; connectors counts the Connectors carrying the stamp, connectors_of how many the recipe declares";

/** One installed-recipe row as `recipes` renders it: the core row without its id lists. */
function installedRow(row: InstalledRecipeRow): Record<string, unknown> {
  const { convention_ids: _ids, connector_ids: _connectorIds, ...rendered } = row;
  return rendered;
}

export interface RecipesCliDeps {
  stdout: (s: string) => void;
  cwd: string;
  openBundle: typeof openBundle;
  resolveProjectBinding: typeof resolveProjectBinding;
  findBundleRoot: typeof findBundleRoot;
}

interface RecipeCommandTarget {
  dir?: string;
}

function commandTargetSuffix(target: RecipeCommandTarget): CommandText {
  if (target.dir !== undefined) return commandFragment` --dir ${commandQuoted(target.dir)}`;
  return commandLiteral("");
}

/** Project one LoadedRecipe (+ whether it's applied) into the flat row shape `recipes` renders. */
export function recipeInventoryRow(
  recipe: LoadedRecipe,
  applied: boolean | null,
  inv: CommandPrefix,
  target: RecipeCommandTarget = {},
  drift = false,
): Record<string, unknown> {
  const targetSuffix = commandTargetSuffix(target);
  const commands: Record<string, string> = {};
  // An existing local bundle is add-only: create-only against that same target is guaranteed to
  // refuse.
  if (applied === null) {
    commands.create_bundle = `${inv} init --create-only --recipe ${commandToken(recipe.id)}${commandTargetSuffix({ dir: CONVENTIONAL_BUNDLE_DIR_NAME })}`;
  }
  commands.add_to_bundle = `${inv} recipe add ${commandToken(recipe.id)}${targetSuffix}`;

  return {
    name: recipe.id,
    version: recipe.version,
    applied,
    // Omitted-when-false: only a bundle whose installed docs differ from the recipe source
    // changes shape (the status omitted-when-empty idiom). Descriptive only — see recipeDrifts.
    ...(drift ? { drift: true } : {}),
    summary: recipe.summary,
    docs: recipe.docs.map((d) => d.id),
    assets: {
      kinds: recipe.governs,
      references: recipe.references.map((reference) => reference.doc.id),
      views: recipe.pages.map((page) => page.registry.id),
    },
    commands,
  };
}

/**
 * Resolve a bundle only when the caller selected one or discovery finds one. Explicit targets,
 * malformed bindings, and disappeared bundles retain openBundle's existing failures; only the
 * honest "nothing has been created here yet" state becomes an inventory-only success.
 */
async function optionalBundle(
  values: { dir?: string },
  deps: Pick<
    RecipesCliDeps,
    "cwd" | "openBundle" | "resolveProjectBinding" | "findBundleRoot"
  >,
): Promise<Bundle | undefined> {
  if (values.dir !== undefined) {
    return deps.openBundle(values.dir);
  }

  // A binding is an explicit committed selection. If it is malformed or its target vanished,
  // openBundle must still fail loudly; it is not the bundle-free discovery state.
  const binding = await deps.resolveProjectBinding(deps.cwd);
  if (binding !== null) return deps.openBundle(undefined);

  if ((await deps.findBundleRoot(deps.cwd)) === null) return undefined;
  return deps.openBundle(undefined);
}

export async function recipes(argv: string[], deps: Partial<RecipesCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const resolvedDeps: RecipesCliDeps = {
    stdout,
    cwd: deps.cwd ?? process.cwd(),
    openBundle: deps.openBundle ?? openBundle,
    resolveProjectBinding: deps.resolveProjectBinding ?? resolveProjectBinding,
    findBundleRoot: deps.findBundleRoot ?? findBundleRoot,
  };

  const { values } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.recipes,
  );
  if (values.help) {
    stdout(renderUsage(RECIPES_USAGE));
    return;
  }

  const bundle = await optionalBundle(values, resolvedDeps);
  const installed: Map<ConceptId, OkfDocument> | undefined = bundle ? await documentsUnder(bundle, CONVENTIONS_PREFIX) : undefined;
  const appliedIds = installed === undefined ? undefined : new Set(installed.keys());
  const okfVersion = bundle ? (await readBundleOkfVersion(bundle)) ?? "0.1" : undefined;
  const now = new Date().toISOString();
  const inv = cliInvocation();
  // Listing is a read: an edition this build cannot write still lists, and says why no recipe can be added.
  const cannotUse = okfVersion !== undefined && !(SUPPORTED_OKF_AUTHORING_VERSIONS as readonly string[]).includes(okfVersion)
    ? `this bundle declares OKF edition '${okfVersion}', which this version of Superbee does not know, so it cannot add or evolve recipes here`
    : undefined;

  const rows: Record<string, unknown>[] = [];
  const known: LoadedRecipe[] = [];
  let anyDrift = false;
  for (const name of builtinNames()) {
    const loaded = await resolveRecipe(name);
    // Every built-in name resolves by construction (parseRecipeFiles ran once already at module
    // load to build CONTEXT_NOTES_RECIPE) — but stay defensive rather than assume.
    if (!loaded.ok) continue;
    known.push(loaded.recipe);
    const drift =
      installed !== undefined && okfVersion !== undefined && cannotUse === undefined
        ? recipeDrifts(loaded.recipe, installed, okfVersion, now)
        : false;
    anyDrift ||= drift;
    const row = recipeInventoryRow(
      loaded.recipe,
      appliedIds === undefined ? null : isRecipeApplied(loaded.recipe, appliedIds),
      inv,
      { dir: values.dir },
      drift,
    );
    if (cannotUse !== undefined) {
      const { add_to_bundle: _unusable, ...commands } = row.commands as Record<string, string>;
      if (Object.keys(commands).length > 0) row.commands = commands;
      else delete row.commands;
      row.cannot_use = cannotUse;
    }
    rows.push(row);
  }

  const addHelp = `${inv} recipe add <name-or-path>${commandTargetSuffix({ dir: values.dir })}`;
  const help =
    appliedIds !== undefined
      ? [addHelp]
      : [
          `${inv} init --create-only --recipe <name>${commandTargetSuffix({ dir: CONVENTIONAL_BUNDLE_DIR_NAME })}`,
          addHelp,
        ];

  // With a bundle: each recipe's state, read from the stamps its conventions carry.
  const stamps: Record<string, unknown> = {};
  if (installed !== undefined) {
    const connectors = await documentsUnder(bundle!, CONNECTORS_PREFIX);
    const { rows: installedRows, unstamped } = installedRecipes([...installed.values(), ...connectors.values()], known);
    stamps.installed_count = installedRows.length;
    stamps.installed = installedRows.map(installedRow);
    stamps.unstamped_count = unstamped.length;
    if (unstamped.length > 0) {
      const shown = unstamped.slice(0, UNSTAMPED_CAP);
      stamps.unstamped = shown;
      if (shown.length < unstamped.length) {
        stamps.unstamped_shown = shown.length;
        stamps.conventions_all = `${inv} list --type Convention --prefix conventions/ --limit 0${commandTargetSuffix({ dir: values.dir })}`;
      }
      stamps.unstamped_help =
        "conventions no recipe wrote, or written before recipe stamps; a 'recipe evolve' apply stamps the ones its recipe declares" +
        (unstamped.some((id) => connectors.has(id))
          ? "; an unstamped Connector is stamped only when it equals its recipe's, and otherwise blocks that recipe's evolve"
          : "") +
        (shown.length < unstamped.length ? "; conventions_all lists every convention, and the unstamped ones carry no x_recipe" : "");
    }
    const unsettled = installedRows.filter((row) => row.state !== "installed");
    if (unsettled.length > 0) {
      stamps.stamp_help = unsettled.some((row) => row.connectors !== undefined) ? `${STAMP_HELP}; ${CONNECTOR_STAMP_HELP}` : STAMP_HELP;
    }
  }

  stdout(
    render(
      {
        count: rows.length,
        recipes: rows,
        // Descriptive, deliberately command-free (design appendix O2): the flag also covers a
        // dismissal record at the canonical id and a legitimately evolved kind, and a "fix"
        // pointer here would re-propose exactly what a decline recorded.
        ...(anyDrift
          ? { drift_help: "drift can be deliberate — read the installed convention before treating it as a defect" }
          : {}),
        ...stamps,
        help,
      },
      resolveMode(values),
    ),
  );
}
