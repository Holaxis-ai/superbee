/**
 * `recipe evolve` runs the recipe evolution operations and prints Core's plan and apply result
 * key for key: the receipts built from the operations' answers equal what Core returns for the same
 * bundle, with References, a replaced field description and orphaned definitions in play.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { MemoryBackend } from "@superbee/core/memory-backend";
import { applyRecipeEvolution, installRecipe, planRecipeEvolution } from "@superbee/core/recipe-lifecycle";
import { parseRecipeFiles, type LoadedRecipe } from "../src/recipe-source.js";
import { applyRecipeEvolutionPlan, previewRecipeEvolution } from "../src/recipe-evolution-operations.js";
import { CliError } from "../src/errors.js";

const NOW = "2026-11-30T12:00:00.000Z";

function recipe(version: "1" | "2", source = "/home/someone/recipes/library"): LoadedRecipe {
  const v1 = version === "1";
  const references = v1 ? "[references/guide.md, references/retired.md]" : "[references/guide.md]";
  const files = [
    {
      path: "recipe.md",
      bytes: `---\ntype: Recipe\nid: library\ntitle: Library\nversion: "${version}"\nsummary: Books.\ncontent_policy: definitions-only\nreferences: ${references}\n---\n`,
    },
    {
      path: "conventions/book.md",
      bytes: `---\ntype: Convention\ntitle: Book\ngoverns: Book\nfields:\n  required: [title]\n  optional: [${v1 ? "isbn" : "isbn, shelf"}]\n  descriptions:\n    isbn: "${v1 ? "The ISBN." : "The 13-digit ISBN."}"\n---\n# Book\n`,
    },
    { path: "references/guide.md", bytes: `---\ntype: Reference\ntitle: Guide\n---\n# Guide\n${v1 ? "" : "\nShelve by author.\n"}` },
    ...(v1
      ? [
          { path: "conventions/pamphlet.md", bytes: "---\ntype: Convention\ntitle: Pamphlet\ngoverns: Pamphlet\nfields:\n  required: [title]\n---\n# Pamphlet\n" },
          { path: "references/retired.md", bytes: "---\ntype: Reference\ntitle: Retired\n---\n# Retired\n" },
        ]
      : []),
  ];
  const loaded = parseRecipeFiles(files, source, { okfVersion: "0.2" });
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
  return loaded.recipe;
}

async function installedBundle(name: string) {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Library\n");
  const bundle = { root: `mem://${name}`, backend };
  await installRecipe(bundle, recipe("1"), { now: NOW });
  await backend.write("books/one", { id: "books/one", frontmatter: { type: "Book", title: "One", isbn: "978" }, body: "On loan.\n" });
  return bundle;
}

test("the preview receipt equals Core's plan, key for key", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const bundle = await installedBundle("preview");
  const core = await planRecipeEvolution(bundle, recipe("2"));
  // The scenario exercises every optional part of the plan.
  assert.ok(core.reference_assets && core.orphaned_definitions && core.definitions[0]!.description_replacements, JSON.stringify(core));
  assert.equal(core.ready, true, JSON.stringify(core.blockers));
  const receipt = await previewRecipeEvolution(bundle.backend, "library", recipe("2"));
  assert.equal(JSON.stringify(receipt), JSON.stringify(core));
});

test("the apply receipt equals Core's apply result, key for key", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const viaCore = await installedBundle("core");
  const viaOperation = await installedBundle("operation");
  const token = (await planRecipeEvolution(viaCore, recipe("2"))).plan_token;
  const core = await applyRecipeEvolution(viaCore, recipe("2"), token, { actor: "process:library" });
  assert.ok(core.reference_assets && core.orphaned_definitions, JSON.stringify(core));
  const receipt = await applyRecipeEvolutionPlan(viaOperation.backend, "library", recipe("2"), token, "process:library");
  assert.equal(JSON.stringify(receipt), JSON.stringify(core));
  assert.deepEqual(await viaOperation.backend.read("conventions/book"), await viaCore.backend.read("conventions/book"));
});

test("a failed apply keeps the CLI's error for Core's failure, and a malformed token is a usage error", async () => {
  const bundle = await installedBundle("errors");
  const stale = `sha256:${"0".repeat(64)}`;
  await assert.rejects(
    applyRecipeEvolutionPlan(bundle.backend, "library", recipe("2"), stale, undefined),
    (error: unknown) =>
      error instanceof CliError &&
      error.code === "STALE_HEAD" &&
      /recipe evolution plan changed \(expected sha256:0{64}, current sha256:[0-9a-f]{64}\)/.test(error.message) &&
      (error.details as { expected_plan: string }).expected_plan === stale,
  );
  await assert.rejects(
    applyRecipeEvolutionPlan(bundle.backend, "library", recipe("2"), "not-a-token", undefined),
    (error: unknown) => error instanceof CliError && error.code === "USAGE" && /--apply requires the exact plan_token/.test(error.message),
  );
});

test("a plan over the operation's 1 MiB answer bound still prints locally", async () => {
  // Five Kinds whose recipe-owned descriptions are replaced: the plan carries both texts of each.
  const kinds = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"];
  const described = (version: string, text: string) => {
    const loaded = parseRecipeFiles(
      [
        { path: "recipe.md", bytes: `---\ntype: Recipe\nid: large\ntitle: Large\nversion: "${version}"\nsummary: Large.\n---\n` },
        ...kinds.map((kind) => ({
          path: `conventions/${kind.toLowerCase()}.md`,
          bytes: `---\ntype: Convention\ntitle: ${kind}\ngoverns: ${kind}\nfields:\n  required: [title]\n  optional: [size]\n  descriptions:\n    size: "${text}"\n---\n# ${kind}\n`,
        })),
      ],
      "test:large",
      { okfVersion: "0.2" },
    );
    assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
    return loaded.recipe;
  };
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Large\n");
  await installRecipe({ root: "mem://large", backend }, described("1", "o".repeat(120 * 1024)), { now: NOW });
  const plan = await previewRecipeEvolution(backend, "large", described("2", "n".repeat(120 * 1024)));
  assert.ok(JSON.stringify(plan).length > 1024 * 1024);
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
});
