/**
 * `runWhole` runs an operation as every door runs it and says a refusal as the CLI always has: the
 * failure behind it through the command's words, and one CLI code per refusal code otherwise.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { MemoryBackend } from "@superbee/core/memory-backend";
import { InvalidInputError } from "@superbee/core/storage";
import { OperationRefusal, documentsRead, type RefusalAnswer } from "@superbee/operations";
import { CliError, EXIT } from "../src/errors.js";
import { cliErrorFor, refusalCliCode, runWhole } from "../src/local-operations.js";

const refused = (code: string, extra: Record<string, unknown> = {}): RefusalAnswer =>
  ({ ok: false, operationId: "example.v1", error: { code, message: `The ${code} message.`, retryable: false, ...extra } }) as RefusalAnswer;

test("one CLI code, and so one exit, per refusal code", () => {
  const exits = Object.fromEntries(
    [
      "invalid_input",
      "result_too_large",
      "validation_failed",
      "field_action_refused",
      "body_edit_mismatch",
      "document_id_not_canonical",
      "document_id_collision",
      "document_not_found",
      "version_conflict",
      "definition_incompatible",
      "document_exists",
      "write_outcome_unknown",
      "internal_error",
      "cancelled",
      "constructor",
    ].map((code) => [code, new CliError(refusalCliCode(code), code).exitCode]),
  );
  assert.deepEqual(exits, {
    invalid_input: EXIT.USAGE,
    result_too_large: EXIT.USAGE,
    validation_failed: EXIT.USAGE,
    field_action_refused: EXIT.USAGE,
    body_edit_mismatch: EXIT.USAGE,
    document_id_not_canonical: EXIT.USAGE,
    document_id_collision: EXIT.USAGE,
    document_not_found: EXIT.NOT_FOUND,
    version_conflict: EXIT.CONFLICT,
    definition_incompatible: EXIT.CONFLICT,
    document_exists: EXIT.CONFLICT,
    write_outcome_unknown: EXIT.RUNTIME,
    internal_error: EXIT.RUNTIME,
    cancelled: EXIT.RUNTIME,
    constructor: EXIT.RUNTIME,
  });
});

test("a refusal is said from the failure behind it, else with the operation's words and the table's code", () => {
  const core = new InvalidInputError("Core's own words.");
  // Thrown with a cause: the cause, as the command has always worded it.
  assert.equal(cliErrorFor(refused("invalid_input"), { error: new OperationRefusal("invalid_input", undefined, undefined, { cause: core }) }), core);
  // A read's own error, thrown as it is.
  assert.equal(cliErrorFor(refused("document_not_found"), { error: core }), core);
  // The operation's own rule: its message and the table's code.
  const rule = cliErrorFor(refused("version_conflict"), { error: new OperationRefusal("version_conflict", "Changed meanwhile.") }) as CliError;
  assert.deepEqual([rule.code, rule.message], ["STALE_HEAD", "Changed meanwhile."]);
  // A refused input names what was refused; nothing was thrown.
  const input = cliErrorFor(refused("invalid_input", { inputIssues: [{ path: "planToken", message: "Invalid value." }] }), undefined) as CliError;
  assert.deepEqual([input.code, input.message], ["USAGE", "The invalid_input message. (planToken)"]);
  // The command's words see the failure and the refusal.
  const seen: unknown[] = [];
  cliErrorFor(refused("document_exists"), undefined, (failure, refusal) => seen.push((failure as CliError).code, refusal.code, refusal.thrown));
  assert.deepEqual(seen, ["ALREADY_EXISTS", "document_exists", false]);
});

test("runWhole answers the data whatever its size, and throws what the words make of a refusal", async () => {
  const store = new MemoryBackend();
  const body = "x".repeat(1024 * 1024 + 1);
  await store.write("notes/big", { id: "notes/big", frontmatter: { type: "Note" }, body });
  const { document } = await runWhole(documentsRead, { store }, { documentId: "notes/big" });
  assert.ok(document.body.startsWith(body));
  await assert.rejects(
    runWhole(documentsRead, { store }, { documentId: "notes/absent" }, (failure, { code }) => new Error(`${code}: ${(failure as { code?: string }).code}`)),
    { message: "document_not_found: ENOENT" },
  );
});
