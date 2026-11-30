/**
 * What an operation is, what it may touch, and the envelope every answer travels in.
 *
 * An operation knows its id, its input and answer schemas, the refusals it can give, its bounds,
 * and the code that runs it against ports. It never decides who may call it: a door admits the
 * caller first and hands in ports already scoped to what that caller may touch.
 */
import { z } from "zod";
import type { StorageBackend } from "@superbee/core/storage";

/** What every caller has, whoever it is and whichever door it came through. */
export interface OperationContext {
  readonly requestId: string;
  readonly now: Date;
  readonly deadline: Date;
  readonly signal: AbortSignal;
}

/** What an operation may touch, handed in by the door already scoped to the caller. */
export interface OperationPorts {
  /** The bundle the caller is reading or writing. */
  readonly store: StorageBackend;
}

/** The refusals this package can give, in the order every answer schema lists them. */
export const REFUSAL_CODES = [
  "invalid_input",
  "document_not_found",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "internal_error",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** The refusals the runner itself can give for any operation. Every operation lists them. */
export const RUN_REFUSALS = [
  "invalid_input",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "internal_error",
] as const satisfies readonly RefusalCode[];

export const REFUSAL_MESSAGES: Readonly<Record<RefusalCode, string>> = Object.freeze({
  invalid_input: "The operation input is invalid.",
  document_not_found: "The document was not found.",
  validation_failed: "Stored bundle data failed validation.",
  result_too_large: "The operation result exceeds its safe size limit.",
  cancelled: "The operation was cancelled.",
  deadline_exceeded: "The operation deadline was exceeded.",
  internal_error: "The operation could not be completed.",
});

/** An operation's contract: everything but the code that runs it. Imports no engine code, so a
 * client can validate and advertise without bundling Core's engine. */
export interface OperationContract<
  Id extends string = string,
  Input extends z.ZodObject = z.ZodObject,
  Data extends z.ZodObject = z.ZodObject,
> {
  readonly id: Id;
  /** The bare input: a strict object. A door may add keys around it. */
  readonly input: Input;
  /** The bare `data` of an ok answer: a strict object. A door may add keys after it. */
  readonly data: Data;
  /** Every refusal this operation can give, the runner's included, in wire order. */
  readonly refusals: readonly RefusalCode[];
  /** Bounds on the canonical JSON of the input and of the whole answer, in UTF-8 bytes. */
  readonly maximumInputBytes: number;
  readonly maximumOutputBytes: number;
}

export interface Operation<
  Id extends string = string,
  Input extends z.ZodObject = z.ZodObject,
  Data extends z.ZodObject = z.ZodObject,
> extends OperationContract<Id, Input, Data> {
  /** Runs the parsed input against the ports. Throw an engine error to refuse. */
  readonly run: (ports: OperationPorts, input: z.output<Input>, context: OperationContext) => Promise<z.output<Data>>;
}

/** Checks a contract once, when its module loads, and keeps its types. */
export function defineContract<Id extends string, Input extends z.ZodObject, Data extends z.ZodObject>(
  operation: OperationContract<Id, Input, Data>,
): OperationContract<Id, Input, Data> {
  const missing = RUN_REFUSALS.filter((code) => !operation.refusals.includes(code));
  if (missing.length) throw new Error(`${operation.id} must list the runner's refusals: ${missing.join(", ")}`);
  const order = operation.refusals.map((code) => REFUSAL_CODES.indexOf(code));
  if (order.some((index, at) => index < 0 || (at > 0 && index <= order[at - 1]!)))
    throw new Error(`${operation.id} must list its refusals once each, in REFUSAL_CODES order`);
  return Object.freeze(operation);
}

/** An operation: its contract and the code that runs it. */
export function defineOperation<Id extends string, Input extends z.ZodObject, Data extends z.ZodObject>(
  contract: OperationContract<Id, Input, Data>,
  run: Operation<Id, Input, Data>["run"],
): Operation<Id, Input, Data> {
  return Object.freeze({ ...defineContract(contract), run });
}

export type OperationAnswer<Data = unknown, Code extends string = RefusalCode> =
  | { readonly ok: true; readonly operationId: string; readonly data: Data }
  | {
      readonly ok: false;
      readonly operationId: string;
      readonly error: { readonly code: Code; readonly message: string; readonly retryable: boolean };
    };

/** The envelope every answer travels in: `{ok, operationId, data}` or `{ok, operationId, error}`. */
export function envelopeSchema<I extends string, D extends z.ZodType, const C extends readonly [string, ...string[]]>(
  operationId: I,
  data: D,
  refusals: C,
) {
  const error = z.object({ code: z.enum(refusals), message: z.string(), retryable: z.boolean() }).strict();
  return z.union([
    z.object({ ok: z.literal(true), operationId: z.literal(operationId), data }).strict(),
    z.object({ ok: z.literal(false), operationId: z.literal(operationId), error }).strict(),
  ]);
}

/**
 * An operation's answer schema. A door that adds its own answer keys passes `data` (the bare
 * `data` shape spread first, its keys after), and one that gives refusals of its own passes its
 * whole `refusals` list in its wire order; that list must keep every refusal the operation gives.
 */
export function answerSchema<
  Id extends string,
  Data extends z.ZodObject,
  D extends z.ZodType = Data,
  const C extends readonly [string, ...string[]] = readonly [RefusalCode, ...RefusalCode[]],
>(operation: OperationContract<Id, z.ZodObject, Data>, door: { readonly data?: D; readonly refusals?: C } = {}) {
  const refusals = (door.refusals ?? operation.refusals) as C;
  const dropped = operation.refusals.filter((code) => !refusals.includes(code));
  if (dropped.length) throw new Error(`a door's refusals must keep ${operation.id}'s own: ${dropped.join(", ")}`);
  return envelopeSchema(operation.id, (door.data ?? operation.data) as D, refusals);
}

/** A refusal answer with the package's message and retry hint for its code. */
export function refusal<Id extends string>(operationId: Id, code: RefusalCode): OperationAnswer<never> {
  return {
    ok: false,
    operationId,
    error: { code, message: REFUSAL_MESSAGES[code], retryable: code === "deadline_exceeded" },
  };
}
