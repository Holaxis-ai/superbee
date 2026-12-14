/**
 * Running one operation, as four steps a door can also call one at a time:
 *
 *   parseInput -> (the door admits the caller) -> runParsed -> (the door adds its keys) -> seal
 *
 * and `refusalFor` for anything thrown on the way. `runOperation` is those steps with no door in
 * between. A door that adds keys seals with its own answer schema, so the self-check and the byte
 * bound see the whole answer it sends.
 */
import { z } from "zod";
import { InvalidInputError, MalformedDocumentError } from "@superbee/core/storage";
import { ResultTooLargeError, canonicalGraphJson, canonicalJson } from "./canonical-json.js";
import { inputIssuesOf } from "./input-issues.js";
import {
  OperationRefusal,
  WRITE_STATES,
  answerSchema,
  refusal,
  retryableFor,
  type Operation,
  type OperationAnswer,
  type OperationContext,
  type OperationContract,
  type RefusalAnswer,
  type RunDetails,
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

/** A refusal given before the operation ran: for a write, nothing was written. A contract whose
 * refusals carry `inputIssues` gets them for a schema failure. */
const unrun = (operation: AnyContract, code: string, error?: unknown) => {
  const issues =
    code === "invalid_input" && error instanceof z.ZodError && operation.error && Object.hasOwn(operation.error, "inputIssues")
      ? inputIssuesOf(error)
      : undefined;
  const details = { ...(operation.writes ? { writeState: "not_applied" } : {}), ...(issues ? { inputIssues: issues } : {}) };
  return refusal(operation, code, Object.keys(details).length ? { details } : {});
};

/**
 * Step 1. Bounds and parses the input. A door that accepts keys of its own passes its whole
 * input `schema` (and its bound); the parsed value then carries the door's keys too. A bound of
 * `Infinity` is not measured.
 */
export function parseInput<C extends AnyContract, S extends z.ZodType = C["input"]>(
  operation: C,
  input: unknown,
  context: OperationContext,
  door: { readonly schema?: S; readonly maximumInputBytes?: number } = {},
): { readonly ok: true; readonly input: z.output<S> } | { readonly ok: false; readonly answer: RefusalAnswer } {
  const limit = door.maximumInputBytes ?? operation.maximumInputBytes;
  try {
    if (limit !== Infinity && byteLength(input) > limit) return { ok: false, answer: unrun(operation, "invalid_input") };
    const parsed = (door.schema ?? operation.input).parse(input) as z.output<S>;
    checkActive(context);
    return { ok: true, input: parsed };
  } catch (error) {
    return { ok: false, answer: unrun(operation, requestState(context) ?? "invalid_input", error) };
  }
}

/** Step 2. Runs the operation on its bare input. Throws; map what it throws with `refusalFor`. */
export async function runParsed<Input extends z.ZodObject, Data extends z.ZodObject, Ports extends object>(
  operation: Operation<string, Input, Data, Ports, string>,
  ports: Ports,
  input: z.output<Input>,
  context: OperationContext,
): Promise<z.output<Data>> {
  const data = await operation.run(ports, input, context);
  // An operation that writes has saved by now; stopping here would answer as if it had not.
  if (!operation.writes) checkActive(context);
  return data;
}

/**
 * Step 3. Checks the answer against its schema and the byte bound, then builds the envelope. A
 * door that added keys passes its own answer `schema` and bound. The data of a write has been
 * saved: a failing check then answers `write_outcome_unknown` (or `saved.code`, an outcome the
 * operation cannot vouch for) instead of a refusal that says nothing was saved, after trying
 * `saved.receipt` once to fit the bound. A door after its own write passes `saved` likewise. A
 * bound of `Infinity` is not measured.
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
  const saved = door.saved ?? (operation.writes ? { code: "write_outcome_unknown" } : undefined);
  const schema = door.schema ?? answerSchema(operation);
  const limit = door.maximumOutputBytes ?? operation.maximumOutputBytes;
  const measure = operation.largeAnswer ? canonicalGraphJson : canonicalJson;
  const fits = (value: unknown) => {
    try {
      return encoder.encode(measure(value)).byteLength <= limit;
    } catch (error) {
      if (error instanceof ResultTooLargeError) return false;
      throw error;
    }
  };
  if (!schema.safeParse(answer).success) return refusal(operation, saved?.code ?? "internal_error");
  if (limit === Infinity || fits(answer)) return answer;
  if (saved) {
    const receipt = saved.receipt && { ok: true as const, operationId: operation.id, data: saved.receipt(data) };
    return receipt && schema.safeParse(receipt).success && fits(receipt)
      ? (receipt as OperationAnswer<Data>)
      : refusal(operation, saved.code);
  }
  return refusal(operation, "result_too_large");
}

/**
 * Step 4. The refusal for anything thrown while running, in this order: the request's own state;
 * `OperationRefusal` with one of the operation's codes; Core's errors the operation lists; then
 * the door's own mapping (`refuse`, for its admission, its ports and its stores); otherwise
 * `internal_error`. After a write has saved, a door passes `saved` instead of letting the failure
 * read as nothing saved. For a write: its own refusal comes before the request's state, because
 * it says what was saved; every other refusal, the door's included, says `writeState: "unknown"`
 * unless the door's answer, or an `OperationRefusal` the write threw, says otherwise, and is not
 * retryable unless the contract names its code.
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
  if (own && operation.writes) return ownRefusal(own);
  if (state) return refusal(operation, state);
  if (error instanceof ResultTooLargeError) return refusal(operation, "result_too_large");
  if (own) return ownRefusal(own);
  const engine = engineRefusal(error);
  if (listed(engine)) return refusal(operation, engine!);
  const mapped = door.refuse?.(error);
  if (!mapped) return refusal(operation, "internal_error");
  if (!operation.writes) return mapped;
  // The door's own code for a failure the operation did not classify: it may have followed a save,
  // unless the door's answer or the refusal the write threw says what was saved.
  const { code, message, retryable: _retryable, writeState, ...rest } = mapped.error;
  const said = error instanceof OperationRefusal ? error.details?.writeState : undefined;
  const states: readonly unknown[] = operation.writeStates ?? WRITE_STATES;
  return {
    ...mapped,
    error: {
      code,
      message,
      retryable: retryableFor(operation, code),
      writeState: writeState ?? (states.includes(said) ? said : "unknown"),
      ...rest,
    },
  };
}

type RunOptions = {
  readonly maximumInputBytes?: number;
  readonly maximumOutputBytes?: number;
  /** Must not throw: it runs while the failure is being turned into a refusal. */
  readonly thrown?: (error: unknown) => void;
};

/**
 * Runs `operation` for a caller a door has already admitted, against ports already scoped to that
 * caller: the four steps with nothing in between. Always resolves, never throws. A door may pass
 * its own byte bounds, and `thrown` to be handed what the operation threw before it becomes the
 * refusal: a door in the same process that says failures its own way.
 */
export function runOperation<
  Input extends z.ZodObject,
  Data extends z.ZodObject,
  Ports extends object = StorePorts,
  Op extends AnyContract = OperationContract<string, Input, Data>,
>(
  operation: Operation<string, Input, Data, Ports> & Op,
  input: unknown,
  ports: Ports,
  context: OperationContext,
  door?: RunOptions,
): Promise<OperationAnswer<z.output<Data>, Op["refusals"][number], RunDetails<Op>>>;
export async function runOperation<Input extends z.ZodObject, Data extends z.ZodObject, Ports extends object = StorePorts>(
  operation: Operation<string, Input, Data, Ports, string>,
  input: unknown,
  ports: Ports,
  context: OperationContext,
  door: RunOptions = {},
): Promise<OperationAnswer<z.output<Data>>> {
  const parsed = parseInput(operation, input, context, door);
  if (!parsed.ok) return parsed.answer;
  try {
    const data = await runParsed(operation, ports, parsed.input, context);
    return seal(operation, data, door);
  } catch (error) {
    door.thrown?.(error);
    return refusalFor(operation, error, context);
  }
}
