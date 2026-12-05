// The operations doors (the typed tools a local MCP app runs, the catalog, `op run`) name recipes:
// a built-in or a registered source plugin's recipe. A recipe reference that reads as a path or URL
// is not found, nothing outside the bundle is read or copied, and the answer names no folder. The
// CLI's own `recipe add <path>` still reads a folder: that is a person's own shell.
import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { initBundle } from "@superbee/core";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { localOperations, localPorts } from "@superbee/operations/local";

import { addCatalogEntry } from "../src/catalog.js";
import { CliError } from "../src/errors.js";
import { op } from "../src/commands/op.js";
import { recipe } from "../src/commands/recipe.js";
import { cliOperationContext } from "../src/local-operations.js";
import { DEFAULT_SOURCES } from "../src/recipe-resolver.js";
import { openViewWorkspace } from "../src/view-workspace.js";
import { createCatalogWorkspaceResolver } from "../src/workspace-resolver.js";
import { withIsolatedUserEnv } from "./support/user-env.js";

const RECIPE_OPERATIONS = [
  "recipes.preview-install.v1",
  "recipes.apply-install.v1",
  "recipes.preview-evolution.v1",
  "recipes.apply-evolution.v1",
] as const;

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly dir: string;
  /** A recipe-shaped folder outside the bundle, under the home folder. */
  readonly outside: string;
}

async function fixture(t: test.TestContext): Promise<Fixture> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "sb-door-recipe-sources-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const dir = path.join(base, "bundle");
  const outside = path.join(home, "outside-recipe");
  await initBundle(dir, { okfVersion: "0.2" });
  await mkdir(path.join(outside, "conventions"), { recursive: true });
  await writeFile(path.join(outside, "recipe.md"), '---\ntype: Recipe\nid: widgets\ntitle: Widgets\nversion: "1"\nsummary: Widgets.\n---\n');
  await writeFile(
    path.join(outside, "conventions", "widget.md"),
    "---\ntype: Convention\ntitle: Widget\ngoverns: Widget\nfields:\n  required: [title]\n---\n# Widget\n",
  );
  return { base, home, dir, outside };
}

/** Every spelling of the outside folder a caller could send: relative, absolute, `..`, a file URL
 * and home-relative. Each one names the real folder, so a folder source would read it. */
function placeReferences({ dir, outside }: Fixture): Record<string, string> {
  return {
    relative: path.relative(process.cwd(), outside),
    absolute: outside,
    dotdot: `${dir}${path.sep}..${path.sep}home${path.sep}outside-recipe`,
    fileUrl: pathToFileURL(outside).href,
    home: "~/outside-recipe",
  };
}

/**
 * The input each recipe operation takes for `reference`. An apply carries the plan a folder source
 * would have made for it, so before the fix the apply would have copied the folder in.
 */
async function inputFor(where: Fixture, operationId: string, reference: string): Promise<Record<string, unknown>> {
  if (!operationId.includes(".apply-")) return { recipe: reference };
  const preview = operationId === "recipes.apply-install.v1" ? "recipes.preview-install.v1" : "recipes.preview-evolution.v1";
  const ports = localPorts(new FilesystemBackend(where.dir), { recipeSources: DEFAULT_SOURCES });
  const answer = await localOperations.find(({ contract }) => contract.id === preview)!.answer({ recipe: reference }, ports, cliOperationContext());
  // A folder source reads every spelling but a URL; a URL gets a well-formed plan of its own.
  if (!answer.ok) {
    assert.match(reference, /^file:/, `a folder source reads ${reference}: ${JSON.stringify(answer)}`);
    return { recipe: reference, planToken: `sha256:${"0".repeat(64)}`, ...(preview.includes("install") ? { preparedAt: new Date().toISOString() } : {}) };
  }
  const data = answer.data as { planToken: string; preparedAt?: string };
  return { recipe: reference, planToken: data.planToken, ...(data.preparedAt === undefined ? {} : { preparedAt: data.preparedAt }) };
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

/** The refusal names no folder: not the fixture's, not the temp folder's, no absolute path at all. */
function assertNoPath(where: Fixture, answer: unknown, label: string): void {
  const text = JSON.stringify(answer);
  for (const place of [where.base, where.home, where.outside, tmpdir(), "/private/"]) assert.ok(!text.includes(place), `${label} names ${place}: ${text}`);
  assert.doesNotMatch(text, /'\/|'[A-Za-z]:\\|file:\/\//, `${label} names an absolute path: ${text}`);
}

async function opRun(where: Fixture, operationId: string, input: unknown): Promise<unknown> {
  const out: string[] = [];
  try {
    await op(["run", operationId, "--input", JSON.stringify(input), "--dir", where.dir, "--json"], { stdout: (text) => void out.push(text) });
  } catch (error) {
    assert.ok(error instanceof CliError, String(error));
  }
  return JSON.parse(out.join(""));
}

type Door = (where: Fixture, operationId: string, input: Record<string, unknown>) => Promise<{ ok: boolean; code?: string; answer: unknown }>;

const DOORS: Record<string, Door> = {
  "typed tools": async (where, operationId, input) => {
    const workspace = await openViewWorkspace("directory", where.dir, { actor: "process:door-test" });
    const answer = await workspace.runOperation(operationId, input);
    return { ok: answer.ok, ...(answer.ok ? {} : { code: answer.error.code }), answer };
  },
  catalog: async (where, operationId, input) => {
    const resolver = createCatalogWorkspaceResolver({ home: where.home, actor: "process:door-test" });
    const answer = (await resolver.runOperation!("door", operationId, input as never)) as { ok: boolean; refusal?: { code: string } };
    return { ok: answer.ok, ...(answer.refusal === undefined ? {} : { code: answer.refusal.code }), answer };
  },
  "op run": async (where, operationId, input) => {
    const answer = (await opRun(where, operationId, input)) as { ok: boolean; error?: { code: string } };
    return { ok: answer.ok, ...(answer.error === undefined ? {} : { code: answer.error.code }), answer };
  },
};

for (const [door, run] of Object.entries(DOORS)) {
  test(`${door}: a recipe reference that is a path or URL is not found, reads nothing outside the bundle and names no folder`, async (t) => {
    const where = await fixture(t);
    await addCatalogEntry("door", where.dir, { home: where.home });
    await withIsolatedUserEnv(where.home, async () => {
      for (const operationId of RECIPE_OPERATIONS) {
        for (const [label, reference] of Object.entries(placeReferences(where))) {
          const input = await inputFor(where, operationId, reference);
          const ran = await run(where, operationId, input);
          const what = `${door} ${operationId} with a ${label} reference`;
          assert.equal(ran.ok, false, `${what} is refused: ${JSON.stringify(ran.answer)}`);
          // The catalog runs reads only: its writes are refused before any recipe is resolved.
          const expected = door === "catalog" && operationId.includes(".apply-") ? "unknown_operation" : "recipe_not_found";
          assert.equal(ran.code, expected, `${what}: ${JSON.stringify(ran.answer)}`);
          assertNoPath(where, ran.answer, what);
        }
      }
    });
    assert.equal(await exists(path.join(where.dir, "conventions", "widget.md")), false, "the outside recipe was not copied in");
  });

  test(`${door}: a built-in recipe name still previews`, async (t) => {
    const where = await fixture(t);
    await addCatalogEntry("door", where.dir, { home: where.home });
    await withIsolatedUserEnv(where.home, async () => {
      for (const operationId of ["recipes.preview-install.v1", "recipes.preview-evolution.v1"]) {
        const ran = await run(where, operationId, { recipe: "work-tracking" });
        assert.equal(ran.ok, true, `${door} ${operationId}: ${JSON.stringify(ran.answer)}`);
      }
      const unknown = await run(where, "recipes.preview-install.v1", { recipe: "no-such-recipe" });
      assert.equal(unknown.code, "recipe_not_found");
    });
  });
}

test("recipe add <path> in the CLI still installs a recipe folder", async (t) => {
  const where = await fixture(t);
  await withIsolatedUserEnv(where.home, async () => {
    await recipe(["add", where.outside, "--dir", where.dir, "--json"], { stdout: () => {} });
  });
  assert.equal(await exists(path.join(where.dir, "conventions", "widget.md")), true);
});
