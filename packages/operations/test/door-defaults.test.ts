// A door that sets none of the write settings added for the CLI's `doc write` (`managed`,
// `bodyOmitted`, `bundleRules`) answers every write as the package did before them, byte for
// byte, and saves the same version. The literal answers were recorded from the package before
// those settings existed (`fixtures/door-defaults-answers.json`); the writes are in
// `fixtures/door-defaults-cases.ts`.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answers } from "./fixtures/door-defaults-cases.ts";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/door-defaults-answers.json", import.meta.url), "utf8")) as Record<string, string>;

test("a door that sets nothing answers each write and saves each version as before the settings", async () => {
  const now = await answers();
  assert.deepEqual(Object.keys(now), Object.keys(recorded));
  for (const [name, answer] of Object.entries(recorded)) assert.equal(now[name], answer, name);
});
