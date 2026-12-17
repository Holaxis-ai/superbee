import assert from "node:assert/strict";
import { test } from "node:test";

import { InvalidInputError } from "../src/errors.js";
import { prepareKindFieldMutation, type KindFieldMutation } from "../src/kind-field-mutation.js";
import type { OkfDocument } from "../src/types.js";

const convention: OkfDocument = {
  id: "conventions/signal",
  body: "",
  frontmatter: { type: "Convention", title: "Signal", governs: "Signal", fields: { required: ["title"], optional: [] } } as never,
};
const add = (input: Omit<KindFieldMutation, "governs" | "action">, edition: "0.1" | "0.2" | "0.3" = "0.3") =>
  prepareKindFieldMutation(convention, { governs: "Signal", action: "add", ...input }, edition);

const legacy: OkfDocument = {
  id: "conventions/legacy-task",
  body: "",
  frontmatter: { type: "Convention", title: "Legacy Task", governs: "Legacy Task", fields: { required: ["title"], values: { status: ["todo", "done"] }, terminal: { status: ["done"] } } } as never,
};

test("a first-edition bundle keeps workflow state in status, so any values are declared there", () => {
  const edited = add({ field: "status", values: ["todo", "doing", "done"] }, "0.1");
  assert.deepEqual((edited.frontmatter.fields as { values: Record<string, string[]> }).values.status, ["todo", "doing", "done"]);
});

test("a convention that already declares status stays editable on every edition", () => {
  for (const edition of ["0.1", "0.2", "0.3"] as const) {
    const edited = prepareKindFieldMutation(legacy, { governs: "Legacy Task", action: "add", field: "status", values: ["todo", "doing", "done", "dropped"] }, edition);
    const fields = edited.frontmatter.fields as { optional: string[]; values: Record<string, string[]> };
    assert.deepEqual(fields.optional, ["status"]);
    assert.deepEqual(fields.values.status, ["todo", "doing", "done", "dropped"]);
  }
});

test("status cannot be newly declared with values the OKF lifecycle refuses on every write", () => {
  for (const edition of ["0.2", "0.3"] as const) {
    assert.throws(
      () => add({ field: "status", values: ["own", "adapted", "not-his"] }, edition),
      (error: unknown) => {
        assert.ok(error instanceof InvalidInputError);
        assert.match(error.message, new RegExp(`'status' is the OKF v${edition} lifecycle field`));
        assert.match(error.message, /draft, stable, deprecated/);
        assert.match(error.message, /'own', 'adapted', 'not-his'/);
        return true;
      },
    );
  }
});

test("status names only the values outside the lifecycle, and refuses a value type", () => {
  assert.throws(() => add({ field: "status", values: ["draft", "open"] }), /the value 'open' for it/);
  assert.throws(() => add({ field: "status", type: "integer" }), /the type 'integer' for it/);
});

test("status stays declarable as the lifecycle field it is", () => {
  const plain = add({ field: "status" });
  assert.deepEqual((plain.frontmatter.fields as { optional: string[] }).optional, ["status"]);
  const narrowed = add({ field: "status", values: ["draft", "stable"], required: true });
  const fields = narrowed.frontmatter.fields as { required: string[]; values: Record<string, string[]> };
  assert.deepEqual(fields.required, ["title", "status"]);
  assert.deepEqual(fields.values.status, ["draft", "stable"]);
});

test("another field keeps any enum, including the lifecycle words", () => {
  const edited = add({ field: "credit", values: ["own", "adapted", "draft"] });
  assert.deepEqual((edited.frontmatter.fields as { values: Record<string, string[]> }).values.credit, ["own", "adapted", "draft"]);
});
