import assert from "node:assert/strict";
import test from "node:test";
import { captureRemoteFrontmatter, RemoteDocumentValueError } from "../src/remote-document-codec.js";
import { REMOTE_LOSSY_METADATA } from "./remote-metadata-fixtures.js";

for (const row of REMOTE_LOSSY_METADATA) {
  test(`remote metadata refuses ${row.name} at the offending field`, () => {
    assert.throws(() => captureRemoteFrontmatter({ type: "Note", nested: [{ field: row.make() }] }), error => {
      assert.ok(error instanceof RemoteDocumentValueError);
      assert.match(error.path, /^frontmatter\["nested"\]\[0\]\["field"\]/);
      return true;
    });
  });
}

test("remote metadata captures ordinary values and valid Dates without changing JSON bytes", () => {
  const shared = { title: "shared" };
  const frontmatter = Object.assign(Object.create(null), {
    type: "Note", null: null, array: [0, true, "string"], date: new Date("2026-01-02T03:04:05Z"),
    first: shared, second: shared, toJSON: "literal",
  });
  Object.defineProperty(frontmatter, "__proto__", { value: { safe: true }, enumerable: true });
  const expected = JSON.stringify(frontmatter);
  const captured = captureRemoteFrontmatter(frontmatter);
  shared.title = "mutated after capture";
  assert.equal(JSON.stringify(captured), expected);
});

test("remote metadata does not execute accessors or custom serialization hooks", () => {
  let calls = 0;
  const accessor = Object.defineProperty({}, "value", { enumerable: true, get() { calls++; return 1; } });
  const hook = { toJSON() { calls++; return {}; } };
  const date = Object.defineProperty(new Date(0), "toJSON", { value() { calls++; return "different"; } });
  for (const value of [accessor, hook, date]) assert.throws(() => captureRemoteFrontmatter({ type: "Note", value }), RemoteDocumentValueError);
  assert.equal(calls, 0);
});
