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

/** The ports most operations use: the bundle the caller is reading or writing, already scoped
 * to that caller. An operation that needs another port names its own ports type instead. */
export interface StorePorts {
  readonly store: StorageBackend;
}

/** The refusals this package has a message for. An operation may list others with its own. */
export const REFUSAL_CODES = [
  "invalid_input",
  "document_not_found",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "internal_error",
  "write_outcome_unknown",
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
  write_outcome_unknown: "A write may or may not have been saved. Read the bundle before trying again.",
});

/** The codes a caller may retry unchanged, for a read that names none of its own. A write retries
 * nothing unless its contract names the code. */
export const RETRYABLE_BY_DEFAULT: readonly string[] = Object.freeze(["deadline_exceeded"]);

/**
 * What a write's refusal says was saved. Every refusal of an operation with `writes: true`
 * carries one, as `writeState`, first after `retryable`:
 * - `not_applied`: nothing was written;
 * - `partial`: some of the operation's writes were made and the rest were not;
 * - `applied`: every write was made, but the operation could not finish (a check after them failed);
 * - `unknown`: a write may or may not have been saved.
 * A write that saves one document can only answer `not_applied` or `unknown`, and narrows the
 * list with `writeStates`.
 */
export const WRITE_STATES = ["not_applied", "partial", "applied", "unknown"] as const;
export type WriteState = (typeof WRITE_STATES)[number];

/** The refusals the runner can give for any write: the runner's, and the unknown outcome. */
export const WRITE_REFUSALS = [...RUN_REFUSALS, "write_outcome_unknown"] as const;

/** An operation's contract: everything but the code that runs it. Imports no engine code, so a
 * client can validate and advertise without bundling Core's engine. */
export interface OperationContract<
  Id extends string = string,
  Input extends z.ZodObject = z.ZodObject,
  Data extends z.ZodObject = z.ZodObject,
  Code extends string = string,
> {
  readonly id: Id;
  /** The bare input: a strict object with no object-level checks, so a door can spread its
   * `.shape` without losing a rule. Rules across fields belong in `run`. */
  readonly input: Input;
  /** The bare `data` of an ok answer: a strict object. A door may add keys after it. */
  readonly data: Data;
  /** Every refusal this operation can give, the runner's included, in its wire order. */
  readonly refusals: readonly Code[];
  /** Messages for codes the package has none for, or that this operation words its own way. */
  readonly messages?: Readonly<Partial<Record<Code, string>>>;
  /** The codes a caller may retry unchanged. Defaults to `RETRYABLE_BY_DEFAULT` for a read and to
   * none for a write. */
  readonly retryable?: readonly Code[];
  /** Keys a refusal may carry after `code`, `message` and `retryable`, such as a write's state. */
  readonly error?: z.ZodRawShape;
  /** Set on an operation that changes the bundle. Absent, the operation only reads. */
  readonly writes?: true;
  /**
   * A write's own subset of `WRITE_STATES`, in that order; all of them by default. A write lists
   * `WRITE_REFUSALS`, and every refusal it gives carries `writeState`: what the operation says, else
   * `not_applied` for a refusal of its input, else `unknown`. It retries nothing unless `retryable`
   * names the code. The runner never answers a stopped request, a failed seal or an unexpected
   * error of a write as if nothing was written.
   */
  readonly writeStates?: readonly WriteState[];
  /** Bounds on the canonical JSON of the input and of the whole answer, in UTF-8 bytes. */
  readonly maximumInputBytes: number;
  readonly maximumOutputBytes: number;
  /** Set on an answer that gathers many bounded records (a whole bundle's graph): its bytes are
   * measured with `canonicalGraphJson`, whose traversal bound is wider, not `canonicalJson`. */
  readonly largeAnswer?: true;
}

export interface Operation<
  Id extends string = string,
  Input extends z.ZodObject = z.ZodObject,
  Data extends z.ZodObject = z.ZodObject,
  Ports extends object = StorePorts,
  Code extends string = string,
> extends OperationContract<Id, Input, Data, Code> {
  /** Runs the parsed input against the ports. Refuse by throwing `OperationRefusal` or one of
   * Core's errors. */
  readonly run: (ports: Ports, input: z.output<Input>, context: OperationContext) => Promise<z.output<Data>>;
}

/** Thrown by an operation (or by a port it calls) to refuse with one of the operation's codes. */
export class OperationRefusal extends Error {
  constructor(
    readonly code: string,
    /** The answer's message; the operation's message for the code when absent. */
    readonly answerMessage?: string,
    /** Keys the refusal carries after `retryable`; they must be in the contract's `error`. */
    readonly details?: Readonly<Record<string, unknown>>,
    /** `cause`: the failure behind the refusal, for a door in the same process that presents
     * failures its own way. It never reaches the answer. */
    options?: { readonly cause?: unknown },
  ) {
    super(answerMessage ?? code, options);
    this.name = "OperationRefusal";
  }
}

// Preserve concrete refusal schemas without narrowing unrelated metadata such as messages.
type RefusalFields = "error" | "writes" | "writeStates";
type DefinedContract<Base, C> = Omit<Base, RefusalFields & keyof C> & Readonly<Pick<C, RefusalFields & keyof C>>;

/** Checks a contract once, when its module loads, and keeps its types. */
export function defineContract<
  Id extends string,
  Input extends z.ZodObject,
  Data extends z.ZodObject,
  const Code extends string,
  const C extends OperationContract = OperationContract<Id, Input, Data, Code>,
>(contract: OperationContract<Id, Input, Data, Code> & C): DefinedContract<OperationContract<Id, Input, Data, Code>, C> {
  const fail = (why: string): never => {
    throw new Error(`${contract.id}: ${why}`);
  };
  const missing = RUN_REFUSALS.filter((code) => !(contract.refusals as readonly string[]).includes(code));
  if (missing.length) fail(`must list the runner's refusals: ${missing.join(", ")}`);
  if (new Set(contract.refusals).size !== contract.refusals.length) fail("lists a refusal twice");
  const silent = contract.refusals.filter((code) => messageFor(contract, code) === undefined);
  if (silent.length) fail(`has no message for ${silent.join(", ")}`);
  const unlisted = (contract.retryable ?? []).filter((code) => !contract.refusals.includes(code));
  if (unlisted.length) fail(`retries a code it does not list: ${unlisted.join(", ")}`);
  // A door composes by spreading `.shape`, which would drop an object-level check silently.
  if (contract.input.def.checks?.length) fail("input has an object-level check; put rules across fields in run");
  if (contract.writes !== undefined && contract.writes !== true) fail("writes is true or absent");
  if (contract.largeAnswer !== undefined && contract.largeAnswer !== true) fail("largeAnswer is true or absent");
  if (contract.error && Object.hasOwn(contract.error, "writeState")) fail("names writeState, which the runner owns");
  if (contract.writes) {
    const absent = WRITE_REFUSALS.filter((code) => !(contract.refusals as readonly string[]).includes(code));
    if (absent.length) fail(`writes, so it must list ${absent.join(", ")}`);
    const states = contract.writeStates ?? WRITE_STATES;
    const ranks = states.map((state) => WRITE_STATES.indexOf(state));
    if (!ranks.length || ranks.some((rank, index) => rank < 0 || (index > 0 && rank <= ranks[index - 1]!)))
      fail("writeStates must be a subset of WRITE_STATES, in its order");
  } else if (contract.writeStates) fail("only a write has writeStates");
  return Object.freeze(contract);
}

/** An operation: its contract and the code that runs it. */
export function defineOperation<
  Id extends string,
  Input extends z.ZodObject,
  Data extends z.ZodObject,
  const Code extends string,
  Ports extends object = StorePorts,
  const C extends OperationContract = OperationContract<Id, Input, Data, Code>,
>(
  contract: OperationContract<Id, Input, Data, Code> & C,
  run: Operation<Id, Input, Data, Ports, Code>["run"],
): Readonly<DefinedContract<OperationContract<Id, Input, Data, Code>, C> & { run: typeof run }> {
  return Object.freeze({ ...defineContract<Id, Input, Data, Code, C>(contract), run });
}

type RefusalError<Code extends string> = { code: Code; message: string; retryable: boolean };

export type RefusalAnswer<Code extends string = string, Details = {}> = {
  readonly ok: false;
  readonly operationId: string;
  readonly error: Readonly<RefusalError<Code> & Record<string, unknown> & Details>;
};
export type OperationAnswer<Data = unknown, Code extends string = string, Details = {}> =
  | { readonly ok: true; readonly operationId: string; readonly data: Data }
  | RefusalAnswer<Code, Details>;

// Later fields replace earlier schemas (for example, a write can require retryable: false).
type Merge<Shape, Extra> = Omit<Shape, keyof Extra> & Extra;

/** The envelope every answer travels in: `{ok, operationId, data}` or `{ok, operationId, error}`.
 * `error` adds keys after `code`, `message` and `retryable`. */
export function envelopeSchema<
  I extends string,
  D extends z.ZodType,
  const C extends readonly [string, ...string[]],
  E extends z.ZodRawShape = {},
>(operationId: I, data: D, refusals: C, error?: E) {
  const base = { code: z.enum(refusals), message: z.string(), retryable: z.boolean() };
  const refused = z.object({ ...base, ...(error ?? ({} as E)) } as Merge<typeof base, E>).strict();
  // Zod cannot reduce a generic operation's conditional error shape to the shared keys.
  type Refused = typeof refused & z.ZodType<RefusalError<C[number]>>;
  return z.union([
    z.object({ ok: z.literal(true), operationId: z.literal(operationId), data }).strict(),
    z.object({ ok: z.literal(false), operationId: z.literal(operationId), error: refused as Refused }).strict(),
  ]);
}

type States<C> = C extends { writeStates: readonly (infer S extends WriteState)[] } ? S : WriteState;
type Extras<C> = C extends { error: infer E extends z.ZodRawShape } ? E : {};
type ErrorShape<C extends OperationContract> = Extras<C> &
  (C extends { writes: true } ? { writeState: ReturnType<typeof writeStateSchema<C>> } : {});

// The runner returns unparsed details. It can refuse before the operation supplies any,
// and always reports not_applied or unknown when it classifies a write itself.
export type RunDetails<C extends OperationContract> = Partial<z.input<z.ZodObject<Extras<C>>>> &
  (C extends { writes: true } ? { writeState: States<C> | "not_applied" | "unknown" } : {});

/**
 * An operation's answer schema. A door that adds its own answer keys passes `data` (the bare
 * `data` shape spread first, its keys after); one that gives refusals of its own passes its whole
 * `refusals` list in its wire order, which must keep every refusal the operation gives; and one
 * whose refusals carry keys of their own passes `error`, after the operation's.
 */
export function answerSchema<
  Id extends string,
  Data extends z.ZodObject,
  D extends z.ZodType = Data,
  const C extends readonly [string, ...string[]] = never,
  E extends z.ZodRawShape = {},
  Op extends OperationContract = OperationContract,
>(
  operation: OperationContract<Id, z.ZodObject, Data> & Op,
  door: { readonly data?: D; readonly refusals?: C; readonly error?: E } = {},
) {
  type Code = [C] extends [never] ? Op["refusals"][number] : C[number];
  const refusals = (door.refusals ?? operation.refusals) as readonly [Code, ...Code[]];
  const dropped = operation.refusals.filter((code) => !refusals.includes(code));
  if (dropped.length) throw new Error(`a door's refusals must keep ${operation.id}'s own: ${dropped.join(", ")}`);
  return envelopeSchema(operation.id, (door.data ?? operation.data) as D, refusals, {
    ...(operation.writes ? { writeState: writeStateSchema(operation) } : {}),
    ...operation.error,
    ...door.error,
  } as Merge<ErrorShape<Op>, E>);
}

/** A write's `writeState` schema: `WRITE_STATES`, or the contract's subset of it. */
export function writeStateSchema<const C extends Pick<OperationContract, "writeStates">>(operation: C) {
  return z.enum((operation.writeStates ?? WRITE_STATES) as readonly States<C>[]);
}

/** Whether a caller may retry a refusal unchanged: a code the contract names, else for a read the
 * package default, and for a write nothing. */
export function retryableFor(operation: Pick<OperationContract, "writes" | "retryable">, code: string): boolean {
  return (operation.retryable ?? (operation.writes ? [] : RETRYABLE_BY_DEFAULT)).includes(code);
}

function messageFor(contract: OperationContract<string, z.ZodObject, z.ZodObject, string>, code: string) {
  return (contract.messages as Record<string, string> | undefined)?.[code] ?? (REFUSAL_MESSAGES as Record<string, string>)[code];
}

/** A refusal answer for one of the operation's own codes, with its message and retry hint.
 * Throws for a code the operation does not list: a door answers its own codes itself. */
export function refusal<Code extends string>(
  operation: OperationContract<string, z.ZodObject, z.ZodObject, Code>,
  code: NoInfer<Code>,
  options: { readonly message?: string; readonly details?: Readonly<Record<string, unknown>> } = {},
): RefusalAnswer<Code> {
  if (!operation.refusals.includes(code)) throw new Error(`${operation.id} does not list the refusal ${code}`);
  const { code: _code, message: _message, retryable: _retryable, ...given } = options.details ?? {};
  // A write that does not say what it saved may have saved: only a refusal that knows says less.
  const details = operation.writes ? { writeState: "unknown", ...given } : given;
  return {
    ok: false,
    operationId: operation.id,
    error: {
      code,
      message: options.message ?? messageFor(operation, code)!,
      retryable: retryableFor(operation, code),
      ...details,
    },
  };
}
