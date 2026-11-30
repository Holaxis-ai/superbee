/** Running one operation: parse, run, check the answer, bound it, and map failures to refusals. */
import type { z } from "zod";
import { InvalidInputError, MalformedDocumentError } from "@superbee/core/storage";
import { ResultTooLargeError, canonicalJson } from "./canonical-json.js";
import {
  REFUSAL_CODES,
  refusal,
  type Operation,
  type OperationAnswer,
  type OperationContext,
  type OperationPorts,
  type RefusalCode,
} from "./operation.js";

const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(canonicalJson(value)).byteLength;

/** Thrown by `checkActive` when the request was cancelled or ran past its deadline. */
export class OperationStopped extends Error {
  constructor(readonly code: "cancelled" | "deadline_exceeded") {
    super(code);
    this.name = "OperationStopped";
  }
}

/** Stops a running operation whose caller went away or whose deadline passed. */
export function checkActive(context: OperationContext): void {
  if (context.signal.aborted) throw new OperationStopped("cancelled");
  if (Date.now() >= context.deadline.getTime()) throw new OperationStopped("deadline_exceeded");
}

/** The refusal an engine failure means, or `undefined` for a failure that is not the engine's. */
export function engineRefusal(error: unknown): RefusalCode | undefined {
  if (error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT") return "document_not_found";
  if (error instanceof InvalidInputError) return "invalid_input";
  if (error instanceof MalformedDocumentError) return "validation_failed";
  return undefined;
}

/** The refusal for a failure: the request's own state first, then the engine's meaning. */
function failureRefusal(error: unknown, context: OperationContext, own: readonly RefusalCode[]): RefusalCode {
  if (context.signal.aborted) return "cancelled";
  if (Date.now() >= context.deadline.getTime()) return "deadline_exceeded";
  if (error instanceof OperationStopped) return error.code;
  if (error instanceof ResultTooLargeError) return "result_too_large";
  const code = engineRefusal(error);
  return code && own.includes(code) ? code : "internal_error";
}

/**
 * Runs `operation` for a caller a door has already admitted, against ports already scoped to that
 * caller. Always resolves: an answer or a refusal, never a throw.
 */
export async function runOperation<Id extends string, Input extends z.ZodObject, Data extends z.ZodObject>(
  operation: Operation<Id, Input, Data>,
  input: unknown,
  ports: OperationPorts,
  context: OperationContext,
): Promise<OperationAnswer<z.output<Data>>> {
  const id = operation.id;
  let parsed: z.output<Input>;
  try {
    if (byteLength(input) > operation.maximumInputBytes) return refusal(id, "invalid_input");
    parsed = operation.input.parse(input);
    checkActive(context);
  } catch (error) {
    const code = failureRefusal(error, context, REFUSAL_CODES);
    return refusal(id, code === "cancelled" || code === "deadline_exceeded" ? code : "invalid_input");
  }
  try {
    const data = await operation.run(ports, parsed, context);
    checkActive(context);
    if (!operation.data.safeParse(data).success) return refusal(id, "internal_error");
    const answer = { ok: true as const, operationId: id, data };
    if (byteLength(answer) > operation.maximumOutputBytes) return refusal(id, "result_too_large");
    return answer;
  } catch (error) {
    return refusal(id, failureRefusal(error, context, operation.refusals));
  }
}
