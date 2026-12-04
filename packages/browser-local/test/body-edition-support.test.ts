/**
 * Governed body delivery in the browser takes OKF 0.1 and 0.2 bundles only, like Core's delivery
 * envelope: the delivery mode, and the edition a working copy or authority declares.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { assertBodyRemoteEdition, bodyMode } from "../src/body-journal.ts";

const values: Record<string, string | undefined> = { "0.1": "0.1", "0.2": "0.2", "0.3": "0.3", undeclared: undefined, unknown: "0.4" };

test("edition support: a body delivery mode names OKF 0.1 or 0.2", () => {
  const expected: Record<string, string> = { "0.1": "ok", "0.2": "ok", "0.3": "Invalid body delivery scope or edition.", undeclared: "Invalid body delivery fields.", unknown: "Invalid body delivery scope or edition." };
  for (const [edition, okfVersion] of Object.entries(values)) {
    let got = "ok";
    try { bodyMode(okfVersion === undefined ? { scope: "s" } as never : { scope: "s", okfVersion: okfVersion as "0.2" }); } catch (error) { got = (error as Error).message; }
    assert.equal(got, expected[edition], edition);
  }
});

test("edition support: the authority's declared edition must be OKF 0.1 or 0.2 and match the mode", async () => {
  const roots: Record<string, string> = { "0.1": "---\nokf_version: '0.1'\n---\n", "0.2": "---\nokf_version: '0.2'\n---\n", "0.3": "---\nokf_version: '0.3'\n---\n",
    undeclared: "---\ntitle: Root\n---\n", unknown: "---\nokf_version: '0.4'\n---\n" };
  const differs = "Authority edition differs from delivery mode.", invalid = "Invalid or unsupported declared edition.";
  const expected: Record<string, [mode01: string, mode02: string]> = {
    "0.1": ["ok", differs], "0.2": [differs, "ok"], "0.3": [invalid, invalid], undeclared: ["ok", differs], unknown: [invalid, invalid],
  };
  for (const [edition, root] of Object.entries(roots)) {
    const remote = new MemoryBackend();
    await remote.writeReserved("", "index.md", root);
    const got: string[] = [];
    for (const okfVersion of ["0.1", "0.2"] as const) {
      try { await assertBodyRemoteEdition(remote, bodyMode({ scope: "s", okfVersion })); got.push("ok"); } catch (error) { got.push((error as Error).message); }
    }
    assert.deepEqual(got, expected[edition], edition);
  }
});
