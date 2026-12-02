import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { isHostedBundleId } from "@superbee/core/dependencies";
import {
  answerSchema,
  bundlesFolder,
  bundlesModel,
  documentsEdges,
  documentsHistory,
  documentsQuery,
  documentsRead,
  documentsSearch,
  jsonSchema,
  utcTimestamp,
  versionSchema,
} from "../dist/index.js";

/*
 * operations-200.json, the shared sync fixture, is what a hosted door advertises for the composed
 * read (its own keys added). A door composing this package's definition must reproduce it. It is
 * compared as JSON text, so key order counts.
 */
const advertisedOperation = (operationId: string) => {
  const exchange = JSON.parse(
    readFileSync(new URL("../../core/test/fixtures/hosted-sync-v1/operations-200.json", import.meta.url), "utf8"),
  ) as { response: { body: string } };
  const { operations } = JSON.parse(exchange.response.body) as { operations: Array<Record<string, unknown>> };
  return operations.find((operation) => operation.operationId === operationId)!;
};
const advertised = advertisedOperation("documents.read.v1");
const same = (actual: unknown, wanted: unknown) => assert.equal(JSON.stringify(actual), JSON.stringify(wanted));

/** Every refusal a hosted door's read answer advertises, in its wire order. */
const DOOR_REFUSALS = [
  "invalid_input",
  "insufficient_scope",
  "bundle_not_found",
  "backend_unavailable",
  "synchronization_pending",
  "document_not_found",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "internal_error",
  "ambiguous",
  "links_unavailable",
] as const;

test("the bare answer advertises only the operation's own refusals", () => {
  const schema = jsonSchema(answerSchema(documentsRead)) as { anyOf: Array<{ properties: Record<string, any> }> };
  assert.deepEqual(schema.anyOf[1]!.properties.error.properties.code.enum, documentsRead.refusals);
});

test("a door may not drop one of the operation's own refusals", () => {
  assert.throws(() => answerSchema(documentsRead, { refusals: ["invalid_input"] }), /document_not_found/);
});

test("a door adds its own keys without forking the definition, and the wire equals the shared fixture", () => {
  // The additions a hosted door makes: a bundle key first, a confirmation key it accepts but does
  // not advertise, and two answer keys after the bare data.
  const bundleId = z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
    .refine(isHostedBundleId);
  const advertisedInput = z.object({ bundleId, ...documentsRead.input.shape }).strict();
  const accepted = z
    .object({ ...advertisedInput.shape, includeViewActionContext: z.literal(true).optional() })
    .strict();
  const data = z
    .object({
      ...documentsRead.data.shape,
      viewActionContext: versionSchema.optional(),
      readSnapshot: z
        .object({
          generation: versionSchema,
          sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
          observedAt: utcTimestamp(),
          consistency: z.literal("observed_current"),
        })
        .strict()
        .optional(),
    })
    .strict();
  same(jsonSchema(advertisedInput), advertised.inputJsonSchema);
  same(jsonSchema(answerSchema(documentsRead, { data, refusals: DOOR_REFUSALS })), advertised.resultJsonSchema);
  same(jsonSchema(data), advertised.dataJsonSchema);
  assert.equal(advertised.maximumOutputBytes, documentsRead.maximumOutputBytes);
  assert.equal(accepted.safeParse({ bundleId: "notes.a", documentId: "notes/one" }).success, true);
  assert.equal(accepted.safeParse({ documentId: "notes/one" }).success, false);
});

test("the history read with a door's bundle key equals what the shared fixture advertises", () => {
  const history = advertisedOperation("documents.history.v1");
  const bundleId = z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
    .refine(isHostedBundleId);
  same(jsonSchema(z.object({ bundleId, ...documentsHistory.input.shape }).strict()), history.inputJsonSchema);
  same(jsonSchema(answerSchema(documentsHistory, { refusals: DOOR_REFUSALS })), history.resultJsonSchema);
  same(jsonSchema(documentsHistory.data), history.dataJsonSchema);
  assert.equal(history.maximumOutputBytes, documentsHistory.maximumOutputBytes);
});

test("every operation's input, data and answer has an inline JSON Schema the generator accepts", () => {
  for (const operation of [
    documentsRead,
    documentsSearch,
    documentsQuery,
    documentsEdges,
    bundlesModel,
    bundlesFolder,
    documentsHistory,
  ]) {
    for (const schema of [operation.input, operation.data, answerSchema(operation)]) {
      const text = JSON.stringify(jsonSchema(schema));
      assert.equal(text.includes('"$ref"'), false, operation.id);
    }
    // A door's whole refusal list keeps every refusal the operation gives.
    assert.ok(operation.refusals.every((code) => (DOOR_REFUSALS as readonly string[]).includes(code)), operation.id);
  }
});
