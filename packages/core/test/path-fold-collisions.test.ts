/**
 * `FoldedPaths` (`@superbee/core/path-fold`): the collision index the portable export's check is
 * built on. It names every path a new one meets, and the export check reaches the same verdict, and
 * the same pair, as before it was rebuilt on the index.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { FoldedPaths, foldPath } from "../src/path-fold.js";
import { findEntryCollision } from "../src/portable-export.js";
import { PATH_COLLISION_ROWS, PATH_FOLD_ROWS } from "../src/string-identity-agreement.js";

const label = (...parts: string[]) => JSON.stringify(parts);

/** The export check as it stood before it was rebuilt on `FoldedPaths`: the oracle for the pair it names. */
function previousFindEntryCollision(paths: readonly string[]): readonly [string, string] | null {
  const files = new Map<string, string>();
  const dirs = new Map<string, { spelling: string; by: string }>();
  for (const entryPath of paths) {
    const segments = entryPath.split("/");
    const key = segments.map(foldPath).join("/");
    const file = files.get(key) ?? dirs.get(key)?.by;
    if (file !== undefined) return [file, entryPath];
    files.set(key, entryPath);
    for (let depth = 1; depth < segments.length; depth += 1) {
      const spelling = segments.slice(0, depth).join("/");
      const dirKey = segments.slice(0, depth).map(foldPath).join("/");
      const asFile = files.get(dirKey);
      if (asFile !== undefined) return [asFile, entryPath];
      const seen = dirs.get(dirKey);
      if (seen === undefined) dirs.set(dirKey, { spelling, by: entryPath });
      else if (seen.spelling !== spelling) return [seen.by, entryPath];
    }
  }
  return null;
}

test("FoldedPaths names every owner a path meets, in the order they were added", () => {
  const index = new FoldedPaths<string>();
  index.add("Notes/a.md", "first");
  index.add("Notes/b.md", "second");
  index.add("other/c.md", "third");
  index.add("notes.md", "fourth");
  // One folder spelled two ways meets the first owner under that spelling; the same file meets its owner.
  assert.deepEqual(index.meets("notes/b.md"), ["first", "second"]);
  // A file where a folder must be meets the first owner under the folder.
  assert.deepEqual(index.meets("NOTES"), ["first"]);
  assert.deepEqual(index.meets("Notes/c.md"), []);
  assert.deepEqual(index.meets("other/c.md/d.md"), ["third"]);
  assert.deepEqual(index.meets("Notes.md"), ["fourth"]);
  assert.deepEqual(index.meets("Straße.md"), []);
});

test("FoldedPaths and the export check agree on every pair of the agreement corpus", () => {
  const words = [...new Set([
    ...PATH_FOLD_ROWS.flatMap((row) => [row.input, row.fold]),
    ...PATH_COLLISION_ROWS.flatMap((row) => [row.a, row.b]),
    "Straße", "strasse", "ﬁle", "file", "referenceſ", "references",
  ])];
  const paths = words.flatMap((word) => [`${word}.md`, `${word}/a.md`, `d/${word}.md`, `${word}.md/a.md`]);
  let collisions = 0;
  for (const first of paths) {
    for (const second of paths) {
      const index = new FoldedPaths<string>();
      index.add(first, first);
      const met = index.meets(second).length > 0;
      assert.equal(met, findEntryCollision([first, second]) !== null, label(first, second));
      if (met) collisions += 1;
    }
  }
  assert.ok(collisions > paths.length, "the corpus exercises collisions beyond each path with itself");
});

test("the export check names the same pair as before it was rebuilt on FoldedPaths", () => {
  const segments = ["a", "A", "b", "B", "ß", "ss", "x.md", "X.md"];
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const randomPath = () => Array.from({ length: 1 + next(3) }, () => segments[next(segments.length)]!).join("/");
  let collided = 0;
  for (let round = 0; round < 5000; round += 1) {
    const paths = Array.from({ length: 1 + next(6) }, randomPath);
    const expected = previousFindEntryCollision(paths);
    assert.deepEqual(findEntryCollision(paths), expected, label(...paths));
    if (expected !== null) collided += 1;
  }
  assert.ok(collided > 1000 && collided < 5000, `the corpus mixes collisions and clean lists (${collided})`);
});
