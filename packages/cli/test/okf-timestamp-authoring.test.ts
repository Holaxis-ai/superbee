import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initBundle, readDoc } from "@superbee/core";
import { promote } from "../src/commands/promote.js";

// promote writes through documents.create.v1: clocks and verification are the store's, so the
// file's own (well formed or not) are left out, listed in the receipt, and the store stamps its clock.
test("promote: the file's clocks and verification are left out and listed; the store stamps its own", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "superbee-timestamp-authoring-"));
  const dir = path.join(scratch, "bundle");
  const source = path.join(scratch, "source.md");
  try {
    const bundle = await initBundle(dir, { okfVersion: "0.2" });
    const sources: [string, string][] = [
      ["verified: {by: 'human:reader', at: '2026-09-08T12:30:00'}", "verified"],
      ["generated: {at: '2026-09-08'}", "generated"],
      ...["2026-09-08", "2026-09-08T12:30:00", "September 8, 2026", ""].map((value): [string, string] => [`timestamp: ${JSON.stringify(value)}`, "timestamp"]),
    ];
    for (const [index, [line, field]] of sources.entries()) {
      await writeFile(source, `---\ntype: Note\n${line}\n---\nBody.\n`);
      let output = "";
      await promote([source, "--doc-key", `note-${index}.md`, "--dir", dir, "--json"], { stdout: (value) => { output += value; } });
      assert.deepEqual((JSON.parse(output) as Record<string, unknown>).managed_fields_ignored, [field]);
      const saved = await readDoc(bundle, `note-${index}`);
      assert.equal(saved.frontmatter.verified, undefined);
      assert.equal(saved.frontmatter.timestamp, undefined);
      assert.equal(typeof (saved.frontmatter.generated as { at?: unknown } | undefined)?.at, "string");
      assert.notEqual((saved.frontmatter.generated as { at: string }).at, "2026-09-08");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
