import assert from "node:assert/strict";
import { test } from "node:test";

import { InvalidInputError } from "../src/errors.js";
import { prepareKindFieldMutation, type KindFieldMutation } from "../src/kind-field-mutation.js";
import type { OkfDocument } from "../src/types.js";

type Edition = "0.1" | "0.2" | "0.3";
const convention = (fields: Record<string, unknown>): OkfDocument => ({
  id: "conventions/signal",
  body: "",
  frontmatter: { type: "Convention", title: "Signal", governs: "Signal", fields } as never,
});
const fresh = convention({ required: ["title"] });
const add = (doc: OkfDocument, input: Omit<KindFieldMutation, "governs" | "action">, edition: Edition = "0.3") =>
  prepareKindFieldMutation(doc, { governs: "Signal", action: "add", ...input }, edition);
const fieldsOf = (candidate: { frontmatter: Record<string, unknown> }) =>
  candidate.frontmatter.fields as { required?: string[]; optional?: string[]; values?: Record<string, string[]> };
const refused = (run: () => unknown, edition: Edition) =>
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof InvalidInputError);
    assert.match(error.message, new RegExp(`values outside the OKF v${edition} lifecycle \\(draft, stable, deprecated\\)`));
    assert.match(error.message, /superbee_progress_status/, "the message names the field that does hold workflow state");
    assert.match(error.message, /Nothing was written\.$/);
    return true;
  });

test("a status enum outside the lifecycle is refused where it would make the Kind unwritable", () => {
  for (const edition of ["0.2", "0.3"] as const) {
    refused(() => add(fresh, { field: "status", values: ["own", "adapted", "not-his"] }, edition), edition);
    refused(() => add(fresh, { field: "status", values: ["draft", "open"], required: true }, edition), edition);
  }
});

test("declaring status first does not open a second command that sets the values", () => {
  const declared = add(fresh, { field: "status" });
  assert.deepEqual(fieldsOf(declared).optional, ["status"]);
  const step = { ...fresh, frontmatter: declared.frontmatter } as OkfDocument;
  refused(() => add(step, { field: "status", values: ["own", "adapted"], required: true }), "0.3");
  // Nor does widening an enum that so far held only lifecycle values.
  const narrowed = { ...fresh, frontmatter: add(fresh, { field: "status", values: ["draft"] }).frontmatter } as OkfDocument;
  refused(() => add(narrowed, { field: "status", values: ["draft", "own"] }), "0.3");
});

test("status stays declarable as the lifecycle field it is", () => {
  assert.deepEqual(fieldsOf(add(fresh, { field: "status" })).optional, ["status"]);
  const narrowed = fieldsOf(add(fresh, { field: "status", values: ["draft", "stable"], required: true }));
  assert.deepEqual(narrowed.required, ["title", "status"]);
  assert.deepEqual(narrowed.values!.status, ["draft", "stable"]);
});

test("a first-edition bundle keeps workflow state in status, so any values are declared there", () => {
  assert.deepEqual(fieldsOf(add(fresh, { field: "status", values: ["todo", "doing", "done"] }, "0.1")).values!.status, ["todo", "doing", "done"]);
});

test("a convention that already carries workflow values in status stays editable on every edition", () => {
  const legacy = convention({ required: ["title"], values: { status: ["todo", "done"] }, terminal: { status: ["done"] } });
  for (const edition of ["0.1", "0.2", "0.3"] as const) {
    const edited = fieldsOf(add(legacy, { field: "status", values: ["todo", "doing", "done", "dropped"] }, edition));
    assert.deepEqual(edited.optional, ["status"]);
    assert.deepEqual(edited.values!.status, ["todo", "doing", "done", "dropped"]);
    assert.deepEqual(fieldsOf(add(legacy, { field: "owner" }, edition)).optional, ["owner"], "an unrelated edit is not blocked by the old collision");
  }
});

test("another field keeps any enum, including the lifecycle words", () => {
  assert.deepEqual(fieldsOf(add(fresh, { field: "credit", values: ["own", "adapted", "draft"] })).values!.credit, ["own", "adapted", "draft"]);
});
