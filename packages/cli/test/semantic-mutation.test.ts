import assert from "node:assert/strict";
import test from "node:test";
import { MemoryBackend, readDocVersioned, writeDocVersioned, type DeleteOptions, type OkfDocument, type WriteOptions, type Version, type Bundle } from "@superbee/core";
import { deleteMutatedDoc, runUpdate, runWholeWrite } from "../src/mutate.js";
import { CliError } from "../src/errors.js";

class RaceBackend extends MemoryBackend {
  race?: OkfDocument;
  override async write(id: string, next: OkfDocument, options: WriteOptions = {}): Promise<Version> {
    if (this.race) { const other = this.race; this.race = undefined; await super.write(id, other, options); }
    return super.write(id, next, options);
  }
}
for (const semantic of [true, false]) test(`${semantic ? "semantic assignment" : "complete-document"} body guard rechecks the fresh head after CAS conflict`, async () => {
  const backend = new RaceBackend();
  const bundle: Bundle = { root: "/unused", backend };
  await writeDocVersioned(bundle, { id: "a", frontmatter: { type: "Note", title: "A" }, body: "old\n" });
  backend.race = { id: "a", frontmatter: { type: "Note", title: "Other" }, body: "[New evidence](b.md)\n" };
  const base = { bundle, id: "a", registry: { kinds: new Map(), warnings: [] } };
  await assert.rejects(() => semantic
    ? runUpdate({ ...base, change: () => ({ setFields: { title: "Mine" }, body: "new\n" }) })
    : runWholeWrite({ ...base, mode: "overwrite", document: () => ({ frontmatter: { type: "Note", title: "Mine" }, body: "new\n" }) }), /link/i);
  const current = await readDocVersioned(bundle, "a");
  assert.equal(current.doc.body, "[New evidence](b.md)\n");
  assert.equal(current.doc.frontmatter.title, "Other");
});

// A delete runs `documents.delete.v1`. Core's edition gate runs first with the caller's version;
// the operation reads the edition again and the target, and removes only at a version: the
// caller's, or for an unconditional delete the one the command read just before. A stale version
// is refused at the operation's read, before the store is asked to remove anything. The store is
// asked with the edition the operation checked (this root declares none: 0.1).
for (const row of ["unconditional", "matching", "stale", "absent-with-token", "backend-failure", "throwing-hook", "unsupported-edition"] as const) {
  test(`document deletion seam: ${row} removes only at a read version and calls hooks for persisted deletes`, async () => {
    class DeleteBackend extends MemoryBackend {
      calls: Array<DeleteOptions | undefined> = [];
      editionReads = 0;
      override async readReserved(...args: Parameters<MemoryBackend["readReserved"]>) {
        assert.deepEqual(args, ["", "index.md"]);
        this.editionReads++;
        return super.readReserved(...args);
      }
      override async delete(id: string, options?: DeleteOptions): Promise<boolean> {
        this.calls.push(options);
        if (row === "backend-failure") throw new Error("backend unavailable");
        return super.delete(id, options);
      }
    }
    const backend = new DeleteBackend();
    const id = "notes/remove";
    const unsupported = row === "unsupported-edition";
    if (unsupported) await backend.writeReserved("", "index.md", "---\nokf_version: '9.9'\n---\n");
    const head = await backend.write(id, { id, frontmatter: { type: "Note" }, body: "preserve until removed" });
    await backend.write(id, { id, frontmatter: { type: "Note", title: "Newest" }, body: "latest" });
    const newest = (await backend.versions(id))[0]!.version;
    if (row === "absent-with-token") await MemoryBackend.prototype.delete.call(backend, id);
    const expectedVersion = row === "unconditional" || row === "throwing-hook" || row === "backend-failure"
      ? undefined : row === "matching" || unsupported ? newest : head;
    let hooks = 0;
    const stale = new CliError("STALE_HEAD", "caller-specific conflict", { help: "caller fix" });
    const run = () => deleteMutatedDoc({ bundle: { root: "/unused", backend }, id, expectedVersion,
      staleHead: error => { assert.equal(error.expected, head); assert.equal(error.actual, newest); return stale; },
      onPersisted: () => { hooks++; if (row === "throwing-hook") throw new Error("bookkeeping unavailable"); },
    });
    if (row === "stale") await assert.rejects(run, error => error === stale);
    else if (row === "backend-failure") await assert.rejects(run, (error: unknown) => error instanceof CliError && error.code === "RUNTIME" && /backend unavailable/.test(error.message));
    else if (unsupported) await assert.rejects(run, { code: "USAGE", message: /declares OKF edition '9.9', which this version of Superbee does not know/ });
    else assert.equal(await run(), row !== "absent-with-token");
    // Core's gate, the operation's gate, and each read of a present document (a memory store reads
    // the edition to parse one): the operation's, and the command's own when the caller gave none.
    const documentReads = row === "absent-with-token" ? 0 : expectedVersion === undefined ? 2 : 1;
    assert.equal(backend.editionReads, unsupported ? 1 : 2 + documentReads);
    assert.deepEqual(backend.calls, unsupported || row === "stale" ? [] : [{ expectedVersion: expectedVersion ?? newest, expectedEdition: "0.1" }]);
    const persisted = row === "unconditional" || row === "matching" || row === "throwing-hook";
    assert.equal(hooks, persisted ? 1 : 0);
    assert.equal((await backend.versions(id)).length, row === "stale" || row === "backend-failure" || unsupported ? 2 : 0);
  });
}
