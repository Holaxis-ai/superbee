/**
 * Running one operation, as four steps a door can also call one at a time:
 *
 *   parseInput -> (the door admits the caller) -> runParsed -> (the door adds its keys) -> seal
 *
 * and `refusalFor` for anything thrown on the way. `runOperation` is those steps with no door in
 * between. A door that adds keys seals with its own answer schema, so the self-check and the byte
 * bound see the whole answer it sends.
 */
import type { z } from "zod";
import { InvalidInputError, MalformedDocumentError } from "@superbee/core/storage";
import { ResultTooLargeError, canonicalJson } from "./canonical-json.js";
import {
  OperationRefusal,
  answerSchema,
  refusal,
  type Operation,
  type OperationAnswer,
  type OperationContext,
  type OperationContract,
  type RefusalAnswer,
  type StorePorts,
} from "./operation.js";

type AnyContract = OperationContract<string, z.ZodObject, z.ZodObject, string>;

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
export function engineRefusal(error: unknown): "document_not_found" | "invalid_input" | "validation_failed" | undefined {
  if (error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT") return "document_not_found";
  if (error instanceof InvalidInputError) return "invalid_input";
  if (error instanceof MalformedDocumentError) return "validation_failed";
  return undefined;
}

const requestState = (context: OperationContext) =>
  context.signal.aborted ? "cancelled" : Date.now() >= context.deadline.getTime() ? "deadline_exceeded" : undefined;

/**
 * Step 1. Bounds and parses the input. A door that accepts keys of its own passes its whole
 * input `schema` (and its bound); the parsed value then carries the door's keys too.
 */
export function parseInput<C extends AnyContract, S extends z.ZodType = C["input"]>(
  operation: C,
  input: unknown,
  context: OperationContext,
  door: { readonly schema?: S; readonly maximumInputBytes?: number } = {},
): { readonly ok: true; readonly input: z.output<S> } | { readonly ok: false; readonly answer: RefusalAnswer } {
  try {
    if (byteLength(input) > (door.maximumInputBytes ?? operation.maximumInputBytes))
      return { ok: false, answer: refusal(operation, "invalid_input") };
    const parsed = (door.schema ?? operation.input).parse(input) as z.output<S>;
    checkActive(context);
    return { ok: true, input: parsed };
  } catch {
    return { ok: false, answer: refusal(operation, requestState(context) ?? "invalid_input") };
  }
}

/** Step 2. Runs the operation on its bare input. Throws; map what it throws with `refusalFor`. A
 * door seals the data of an operation that writes with `saved` (see `seal`). */
export async function runParsed<Input extends z.ZodObject, Data extends z.ZodObject, Ports extends object>(
  operation: Operation<string, Input, Data, Ports, string>,
  ports: Ports,
  input: z.output<Input>,
  context: OperationContext,
): Promise<z.output<Data>> {
  const data = await operation.run(ports, input, context);
  // An operation that writes has saved by now; stopping here would answer as if it had not.
  if (!operation.write) checkActive(context);
  return data;
}

/**
 * Step 3. Checks the answer against its schema and the byte bound, then builds the envelope. A
 * door that added keys passes its own answer `schema` and bound. After a write has saved, pass
 * `saved`: a failing check then answers `saved.code` (an outcome the operation cannot vouch for)
 * instead of a refusal that says nothing was saved, after trying `saved.receipt` once to fit the
 * bound.
 */
export function seal<Data>(
  operation: AnyContract,
  data: Data,
  door: {
    readonly schema?: z.ZodType;
    readonly maximumOutputBytes?: number;
    readonly saved?: { readonly code: string; readonly receipt?: (data: Data) => unknown };
  } = {},
): OperationAnswer<Data> {
  const answer = { ok: true as const, operationId: operation.id, data };
  const schema = door.schema ?? answerSchema(operation);
  const limit = door.maximumOutputBytes ?? operation.maximumOutputBytes;
  const fits = (value: unknown) => {
    try {
      return byteLength(value) <= limit;
    } catch (error) {
      if (error instanceof ResultTooLargeError) return false;
      throw error;
    }
  };
  if (!schema.safeParse(answer).success) return refusal(operation, door.saved?.code ?? "internal_error");
  if (fits(answer)) return answer;
  if (door.saved) {
    const receipt = door.saved.receipt && { ok: true as const, operationId: operation.id, data: door.saved.receipt(data) };
    return receipt && schema.safeParse(receipt).success && fits(receipt)
      ? (receipt as OperationAnswer<Data>)
      : refusal(operation, door.saved.code);
  }
  return refusal(operation, "result_too_large");
}

/**
 * Step 4. The refusal for anything thrown while running, in this order: the request's own state;
 * `OperationRefusal` with one of the operation's codes; Core's errors the operation lists; then
 * the door's own mapping (`refuse`, for its admission, its ports and its stores); otherwise
 * `internal_error`. After a write has saved, a door passes `saved` instead of letting the failure
 * read as nothing saved. An operation that writes has its own refusal answered before the
 * request's state, because that refusal says what was saved.
 */
export function refusalFor(
  operation: AnyContract,
  error: unknown,
  context: OperationContext,
  door: { readonly refuse?: (error: unknown) => RefusalAnswer | undefined; readonly saved?: string } = {},
): RefusalAnswer {
  const listed = (code: string | undefined) => code !== undefined && operation.refusals.includes(code);
  const state = requestState(context) ?? (error instanceof OperationStopped ? error.code : undefined);
  const own = error instanceof OperationRefusal && listed(error.code) ? error : undefined;
  const ownRefusal = (refused: OperationRefusal) =>
    refusal(operation, refused.code, {
      ...(refused.answerMessage === undefined ? {} : { message: refused.answerMessage }),
      ...(refused.details === undefined ? {} : { details: refused.details }),
    });
  if (door.saved) return refusal(operation, door.saved);
  // A write's own refusal says what it saved, which a stopped request must not hide.
  if (own && operation.write) return ownRefusal(own);
  if (state) return refusal(operation, state);
  if (error instanceof ResultTooLargeError) return refusal(operation, "result_too_large");
  if (own) return ownRefusal(own);
  const engine = engineRefusal(error);
  if (listed(engine)) return refusal(operation, engine!);
  return door.refuse?.(error) ?? refusal(operation, "internal_error");
}

/**
 * Runs `operation` for a caller a door has already admitted, against ports already scoped to that
 * caller: the four steps with nothing in between. Always resolves, never throws.
 */
export async function runOperation<Input extends z.ZodObject, Data extends z.ZodObject, Ports extends object = StorePorts>(
  operation: Operation<string, Input, Data, Ports, string>,
  input: unknown,
  ports: Ports,
  context: OperationContext,
): Promise<OperationAnswer<z.output<Data>>> {
  const parsed = parseInput(operation, input, context);
  if (!parsed.ok) return parsed.answer;
  try {
    const data = await runParsed(operation, ports, parsed.input, context);
    return seal(operation, data, operation.write ? { saved: { code: operation.write.unknownOutcome } } : {});
  } catch (error) {
    return refusalFor(operation, error, context);
  }
}
