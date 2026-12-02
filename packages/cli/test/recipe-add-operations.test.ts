// `recipe add` runs the recipe install operations: the recipe the command loaded is offered to
// them alone, a lost race between the preview and the apply plans again, and a write the hosted
// checkout guard holds reaches the command as the guard's own error, with nothing written.
import test from "node:test";
import assert from "node:assert/strict";

import { MemoryBackend } from "@superbee/core/memory-backend";
import { parseRecipeFiles, type LoadedRecipe } from "@superbee/core/recipes";
import type { StorageBackend } from "@superbee/core/storage";

import { CliError } from "../src/errors.js";
import { installRecipeThroughOperations } from "../src/recipe-add-operations.js";

const manifest = `---\ntype: Recipe\nid: widget-workflow\ntitle: Widget workflow\nversion: "1"\nsummary: Widget definitions.\n---\n`;
const convention = (kind: string) =>
  `---\ntype: Convention\ntitle: ${kind}\ngoverns: ${kind}\npath: ${kind.toLowerCase()}s/\nfields:\n  required: [title]\n---\n# ${kind}\n`;

function widgets(): LoadedRecipe {
  const loaded = parseRecipeFiles(
    [
      { path: "recipe.md", bytes: manifest },
      { path: "conventions/gadget.md", bytes: convention("Gadget") },
      { path: "conventions/widget.md", bytes: convention("Widget") },
    ],
    "test:widget-workflow",
    { okfVersion: "0.2" },
  );
  assert.ok(loaded.ok);
  return loaded.recipe;
}

async function store(): Promise<MemoryBackend> {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Widgets\n");
  return backend;
}

/** `backend`, running `before(id)` ahead of each document write. */
function hooked(backend: MemoryBackend, before: (id: string) => Promise<void>): StorageBackend {
  return new Proxy(backend, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "write") return value.bind(target);
      return async (id: string, ...rest: unknown[]) => {
        await before(id);
        return value.call(target, id, ...rest);
      };
    },
  }) as StorageBackend;
}

test("a target another writer creates between the preview and the apply plans again, and then stops at their copy", async () => {
  const backend = await store();
  let raced = false;
  const racing = hooked(backend, async (id) => {
    if (raced || id !== "conventions/widget") return;
    raced = true;
    await backend.write(id, { id, frontmatter: { type: "Convention", title: "Widget", governs: "Widget" }, body: "# Theirs\n" });
  });
  await assert.rejects(installRecipeThroughOperations({ root: "/bundle", backend: racing }, widgets(), undefined), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.code, "ALREADY_EXISTS");
    assert.match(error.message, /different conventions\/widget .*nothing was written/);
    return true;
  });
  assert.ok(raced);
  assert.equal((await backend.read("conventions/widget")).doc.body, "# Theirs\n");
});

test("a target the bundle already installed is answered as Core's result, writing nothing", async () => {
  const backend = await store();
  await installRecipeThroughOperations({ root: "/bundle", backend }, widgets(), undefined);
  const result = await installRecipeThroughOperations({ root: "/bundle", backend }, widgets(), undefined);
  assert.equal(result.changed, false);
  assert.deepEqual(result.docs, [
    { id: "conventions/gadget", changed: false },
    { id: "conventions/widget", changed: false },
  ]);
});

test("a write the checkout guard holds is the guard's own error, and nothing is written", async () => {
  const backend = await store();
  const held = hooked(backend, async () => {
    throw new CliError("FORBIDDEN", "held by the checkout guard");
  });
  await assert.rejects(installRecipeThroughOperations({ root: "/bundle", backend: held }, widgets(), undefined), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.deepEqual([error.code, error.message], ["FORBIDDEN", "held by the checkout guard"]);
    return true;
  });
  assert.deepEqual(await backend.list(), []);
});
