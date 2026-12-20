// The CLI as a door to `@superbee/operations` over a local bundle: the ports built from Core over
// the bundle's store, and the request context a command runs an operation under. Nothing here
// decides who may read: a local bundle is the person's own folder, so the ports are the whole store.
//
// Unrelated to `local-plugin-run.ts`, which runs trusted plugin code bound by `op bind --local`.
import { versionOfBytes, type Bundle, type SkippedDoc } from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import type { EdgeSelectionV1, EdgeSource } from "@superbee/core/edges";
import { assertReadableConceptId } from "@superbee/core/engine";
import { MAX_RELATIONSHIP_PAGE_ROWS, relationshipPage, type RelationshipPosition } from "@superbee/core/relationships";
import type { StorageBackend } from "@superbee/core/storage";
import {
  OperationRefusal,
  answerSchema,
  documentsVerifyContract,
  jsonSchema,
  runOperation,
  runParsed,
  type Operation,
  type OperationAnswer,
  type OperationContext,
  type RefusalAnswer,
  type ViewRow,
} from "@superbee/operations";
import { localHistoryReader, localOperations, localPorts, readEdgeAnswer, selectViews, type LocalPorts } from "@superbee/operations/local";
import { operationTool, type OperationTool } from "@superbee/operations/tools";
import type { z } from "zod";
import { assertActorAcceptedByBundle } from "./actor.js";
import { CliError, type CliErrorCode } from "./errors.js";
import { LocalSearch, localReadStore, type LocalSearchDeps } from "./local-search.js";
import { operationsDoorRecipeSources } from "./recipe-resolver.js";

/** A context with no deadline: a command runs until it finishes or `signal` aborts. */
export function cliOperationContext(signal: AbortSignal = new AbortController().signal): OperationContext {
  return { requestId: crypto.randomUUID(), now: new Date(), deadline: new Date(8.64e15), signal };
}

/** Every port the local operations take, over `bundle`'s store. Search and link reads go through
 * the same local index as `superbee search` and `superbee link` (the disk index, in memory only when
 * it is unavailable), and a search cursor is bound to the bundle's root, as `superbee search` binds
 * it. A relationship page the whole graph refuses as too large is read through the edge source, its
 * cursor naming a scope derived from the root (`localRelationshipScope`). `close()` releases the
 * index, which otherwise stays open for the ports' lifetime, one command. Recipes resolve by name
 * only (`operationsDoorRecipeSources`: registered plugins and built-ins, never a folder path), and
 * writes are attributed to `actor`, with `producer` as their content producer when it is not the
 * actor. `operations` are the ids the door offers, which `bundles.inspect.v1` lists
 * as its tools (every local operation unless the door says otherwise). */
export function localBundlePorts(
  bundle: Bundle,
  options: {
    readonly actor?: string;
    readonly producer?: string;
    readonly search?: LocalSearchDeps;
    readonly signal?: AbortSignal;
    readonly onEdgeSkip?: (row: SkippedDoc) => void;
    readonly operations?: readonly string[];
  } = {},
): LocalPorts & { readonly close: () => void } {
  const local = new LocalSearch(bundle, options.search);
  const store = backendFor(bundle);
  const ports = localPorts(localReadStore(store, options.search?.home), {
    // Search, edges and raw history need the original filesystem identity.
    history: localHistoryReader(store),
    searchScope: versionOfBytes(bundle.root),
    searchSource: async () => local.source(store),
    // As Core's in-memory source for an operation: an unreadable document has no links.
    edgeSource: (_, selection) => local.edges(store, {
      onSkip: options.onEdgeSkip ?? (() => {}),
      ...(selection && { selection }),
      ...(options.signal && { stop: { signal: options.signal } }),
    }),
    linksOf: (documents, okfVersion) => local.linksOf(store, documents, okfVersion),
    relationshipScope: localRelationshipScope(bundle.root),
    recipeSources: operationsDoorRecipeSources(),
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    ...(options.producer === undefined ? {} : { producer: options.producer }),
    ...(options.operations === undefined ? {} : { operations: options.operations }),
  });
  // Defined, not spread: `search` is a getter that hands each run its own source.
  return Object.defineProperty(ports, "close", { value: () => local.close(), enumerable: false }) as LocalPorts & {
    readonly close: () => void;
  };
}

/** Buffer one answer on one source. An index move discards its skips along with its rows. */
export async function readLocalEdges<T>(
  bundle: Bundle,
  skipped: SkippedDoc[],
  read: (edges: EdgeSource, context: OperationContext) => Promise<T>,
  options: { search?: LocalSearchDeps; signal?: AbortSignal; selection?: EdgeSelectionV1 } = {},
): Promise<T> {
  const ports = localBundlePorts(bundle, { ...options, onEdgeSkip: row => skipped.push(row) });
  const context = cliOperationContext(options.signal);
  try {
    return await readEdgeAnswer(ports, context, edges => {
      skipped.length = 0;
      return read(edges, context);
    }, options.selection);
  } finally {
    ports.close();
  }
}

/** Views seek by full label key and report skipped documents, unlike the operation's wire reply. */
export function localRelationshipReader(bundle: Bundle, options: { search?: LocalSearchDeps; signal?: AbortSignal } = {}) {
  return (documentId: string, after: RelationshipPosition | undefined, skipped: SkippedDoc[]) => {
    assertReadableConceptId(documentId);
    return readLocalEdges(bundle, skipped, edges => relationshipPage(edges, documentId, MAX_RELATIONSHIP_PAGE_ROWS, after), options);
  };
}

/**
 * An operation's inner run step, with no input or answer check. Local reads and delete use it on
 * purpose: they must open or remove a document the contract would refuse (a `type` that is not
 * text, an id over the limit), so it can be repaired. Every other write runs the whole operation.
 */
export const runLenient = runParsed;

/** The CLI launcher needs every registration in id order. */
export async function localViews(bundle: Bundle, context: OperationContext = cliOperationContext()): Promise<ViewRow[]> {
  try {
    return await selectViews(localReadStore(backendFor(bundle)), context);
  } catch (error) {
    throw operationFailure(error);
  }
}

/** The bundle id a local relationship cursor names: this folder's root, hashed, so a cursor from
 * another folder is refused. */
export function localRelationshipScope(root: string): string {
  return `local-${versionOfBytes(root).replace(/^sha256:/, "").slice(0, 32)}`;
}

/** The CLI code, and so the exit, each refusal code takes, the same for every command and `op run`:
 * the caller's input, a missing document, a lost compare-and-swap or a taken id. Anything else is
 * RUNTIME. */
const REFUSAL_CLI_CODES: ReadonlyMap<string, CliErrorCode> = new Map<string, CliErrorCode>([
  ["invalid_input", "USAGE"],
  ["result_too_large", "USAGE"],
  ["validation_failed", "USAGE"],
  ["field_action_refused", "USAGE"],
  ["body_edit_mismatch", "USAGE"],
  ["document_id_not_canonical", "USAGE"],
  ["document_id_collision", "USAGE"],
  ["document_not_found", "NOT_FOUND"],
  ["version_conflict", "STALE_HEAD"],
  ["definition_incompatible", "STALE_HEAD"],
  ["document_exists", "ALREADY_EXISTS"],
]);

export const refusalCliCode = (code: string): CliErrorCode => REFUSAL_CLI_CODES.get(code) ?? "RUNTIME";

/** A local operation offered as a tool: its row in `@superbee/operations/tools` and the JSON
 * Schemas a door advertises (the bare contract's: a door adds its own keys, such as `bundleId`). */
export interface LocalOperationTool extends OperationTool {
  readonly writes: boolean;
  readonly maximumOutputBytes: number;
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
  /** The whole answer envelope, `{ok, operationId, data}` or the refusal. */
  readonly resultJsonSchema: Readonly<Record<string, unknown>>;
  /** `data` in an ok answer. */
  readonly dataJsonSchema: Readonly<Record<string, unknown>>;
}

let tools: readonly LocalOperationTool[] | undefined;

/** Operations a tool door never offers: a verification is a person's act, recorded by `doc verify`,
 * never by an agent through a tool. */
const PERSON_ONLY_OPERATIONS: ReadonlySet<string> = new Set([documentsVerifyContract.id]);

/** Every local operation that has a tool row, in operation id order, except the person-only ones
 * (`doc verify` runs verification itself). */
export function localOperationTools(): readonly LocalOperationTool[] {
  tools ??= Object.freeze(
    localOperations.flatMap(({ contract }) => {
      const tool = operationTool(contract.id);
      if (tool === undefined || PERSON_ONLY_OPERATIONS.has(contract.id)) return [];
      return [
        Object.freeze({
          ...tool,
          writes: contract.writes === true,
          maximumOutputBytes: contract.maximumOutputBytes,
          inputJsonSchema: jsonSchema(contract.input),
          resultJsonSchema: jsonSchema(answerSchema(contract)),
          dataJsonSchema: jsonSchema(contract.data),
        }),
      ];
    }),
  );
  return tools;
}

/** The ids of every local operation offered as a tool: what the typed-tools door runs. */
export function localToolOperationIds(): readonly string[] {
  return localOperationTools().map(({ operationId }) => operationId);
}

/** True when `operationId` names a local operation that writes. */
export function writesLocally(operationId: string): boolean {
  return localOperations.some(({ contract }) => contract.id === operationId && contract.writes === true);
}

/**
 * The store with the hosted checkout guard's refusals (`hosted/served-bundle.ts`) said as the
 * operation's own: the guard refuses a write sync could not send before the file is touched, so
 * that call wrote nothing. Any other store is unchanged by this.
 */
function heldWritesRefused(store: StorageBackend): StorageBackend {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (typeof property !== "string" || !(property.startsWith("write") || property.startsWith("delete")))
        return (value as (...args: unknown[]) => unknown).bind(target);
      return async (...args: unknown[]) => {
        try {
          return await (value as (...args: unknown[]) => unknown).apply(target, args);
        } catch (error) {
          if (!(error instanceof CliError && error.code === "FORBIDDEN")) throw error;
          throw new OperationRefusal("invalid_input", error.message, { writeState: "not_applied" }, { cause: error });
        }
      };
    },
  });
}

/** `bundle` as a write operation sees it: its store with the checkout guard's refusals said as the
 * operation's own (`heldWritesRefused`). */
export function guardedForWrites(bundle: Bundle): Bundle {
  return { ...bundle, backend: heldWritesRefused(backendFor(bundle)) };
}

/**
 * What an operation's refusal means to a CLI command that words Core's failures: the failure behind
 * it (Core's error, or the checkout guard's `CliError`), so the command words it as it did before
 * it ran the operation. A refusal with nothing behind it is the operation's own rule, said with the
 * operation's words and the CLI code its code takes. Anything else is returned as thrown.
 */
export function operationFailure(error: unknown): unknown {
  if (!(error instanceof OperationRefusal)) return error;
  if (error.cause !== undefined) return error.cause;
  const issues = error.details?.inputIssues as readonly { readonly message: string }[] | undefined;
  return new CliError(refusalCliCode(error.code), error.answerMessage ?? issues?.[0]?.message ?? error.code);
}

/** How a command says a refusal: `failure` is what `cliErrorFor` found behind it; `refusal` is the
 * answer's, whether the operation threw it, and what it threw (`error`). */
export type RefusalWords = (
  failure: unknown,
  refusal: RefusalAnswer["error"] & { readonly thrown: boolean; readonly error?: unknown },
) => unknown;

const utf8Bytes = (value: unknown) => (typeof value === "string" ? new TextEncoder().encode(value).byteLength : 0);
const longest = (values: unknown) => (Array.isArray(values) ? Math.max(0, ...values.map(utf8Bytes)) : 0);
const countOf = (value: unknown) => (value !== null && typeof value === "object" ? Object.keys(value).length : 0);

/** The contracts' size limits a local command can exceed, each said in plain words when `input` is
 * over it: the input, how big it is, and the limit. */
const INPUT_LIMITS: readonly ((input: Record<string, unknown>) => string | undefined)[] = [
  ({ documentId: id }) => (utf8Bytes(id) > 512 ? `the document id is ${utf8Bytes(id)} bytes long; the limit is 512 bytes` : undefined),
  ({ kind }) => (utf8Bytes(kind) > 256 ? `the Kind name is ${utf8Bytes(kind)} bytes long; the limit is 256 bytes` : undefined),
  ({ field }) => (utf8Bytes(field) > 256 ? `the field name is ${utf8Bytes(field)} bytes long; the limit is 256 bytes` : undefined),
  ({ values }) => (Array.isArray(values) && values.length > 64 ? `${values.length} values were given; the limit is 64` : undefined),
  ({ values }) => (longest(values) > 256 ? `a value is ${longest(values)} bytes long; the limit is 256 bytes` : undefined),
  ({ to }) => (utf8Bytes(to) > 1024 ? `the link target is ${utf8Bytes(to)} bytes long; the limit is 1,024 bytes` : undefined),
  ({ text, to }) => (text !== to && utf8Bytes(text) > 1024 ? `the link text is ${utf8Bytes(text)} bytes long; the limit is 1,024 bytes` : undefined),
  ({ recipe }) => (utf8Bytes(recipe) > 1024 ? `the recipe id is ${utf8Bytes(recipe)} bytes long; the limit is 1,024 bytes` : undefined),
  ({ frontmatter }) => (countOf(frontmatter) > 32 ? `the frontmatter has ${countOf(frontmatter)} fields; the limit is 32` : undefined),
  ({ setFields }) => (countOf(setFields) > 32 ? `${countOf(setFields)} fields were given; the limit is 32` : undefined),
];

/**
 * The CLI error a refused run means. What the operation threw goes to `words` as the failure behind
 * the refusal (`operationFailure`), so the command says it as it always has. A refused input or
 * answer has nothing behind it: an input over one of the contract's size limits is said in plain
 * words (USAGE); anything else with the operation's words, naming the inputs refused, and the CLI
 * code its code takes. `words` defaults to the failure as it is.
 */
export function cliErrorFor(
  answer: RefusalAnswer,
  thrown: { readonly error: unknown } | undefined,
  words: RefusalWords = (failure) => failure,
  input?: unknown,
): unknown {
  const { code, message, inputIssues } = answer.error;
  const paths = (inputIssues as readonly { readonly path: string }[] | undefined)?.map((issue) => issue.path) ?? [];
  const over = code === "invalid_input" && input !== null && typeof input === "object"
    ? INPUT_LIMITS.map((limit) => limit(input as Record<string, unknown>)).filter((said) => said !== undefined)
    : [];
  const failure = thrown
    ? operationFailure(thrown.error)
    : over.length > 0
      ? new CliError("USAGE", `Nothing was written: ${over.join("; ")}.`)
      : new CliError(refusalCliCode(code), `${message}${paths.length > 0 ? ` (${paths.join(", ")})` : ""}`);
  return words(failure, { ...answer.error, thrown: thrown !== undefined, ...(thrown ? { error: thrown.error } : {}) });
}

/**
 * Runs `operation` whole on `input`, as every door runs it (the input parsed against its contract,
 * the answer checked against its own), over `ports`, and answers its data. A command reads and
 * prints whatever size it is given, as it always has: no byte bound. A refusal is thrown as
 * `cliErrorFor` says it with `words`.
 */
export async function runWhole<I extends z.ZodObject, D extends z.ZodObject, P extends object>(
  operation: Operation<string, I, D, P, string>,
  ports: P,
  input: z.input<I>,
  words?: RefusalWords,
  context: OperationContext = cliOperationContext(),
): Promise<z.output<D>> {
  let thrown = undefined as { readonly error: unknown } | undefined;
  const answer = await runOperation(operation, input, ports, context, {
    maximumInputBytes: Infinity,
    maximumOutputBytes: Infinity,
    thrown: (error) => (thrown = { error }),
  });
  if (answer.ok) return answer.data;
  throw cliErrorFor(answer, thrown, words, input);
}

/**
 * Runs one local operation on `bundle` and answers its envelope, as `op run --dir` runs it: the
 * bundle's own files, the disk search index, writes attributed to `actor` (checked against the
 * bundle's edition first) and produced by `producer` (the actor when absent; one the write cannot
 * record is the operation's refusal). `bundle` may be a hosted
 * checkout served with its guard: a write sync could not send answers `invalid_input` with the
 * guard's reason. `operations` are the ids the
 * calling door offers (every local operation by default): `bundles.inspect.v1` lists exactly those,
 * and an id outside them, or with no local operation, answers `unknown_operation`.
 */
export async function runLocalOperation(
  bundle: Bundle,
  operationId: string,
  input: unknown,
  options: {
    readonly actor?: string;
    readonly producer?: string;
    readonly search?: LocalSearchDeps;
    readonly signal?: AbortSignal;
    readonly inventory?: import("@superbee/operations").QueryPorts["inventory"];
    readonly operations?: readonly string[];
  } = {},
): Promise<OperationAnswer> {
  const operation = localOperations.find((candidate) => candidate.contract.id === operationId);
  if (operation === undefined || (options.operations !== undefined && !options.operations.includes(operationId))) {
    return {
      ok: false,
      operationId,
      error: { code: "unknown_operation", message: `${operationId} is not an operation this bundle runs`, retryable: false },
    };
  }
  const actor = operation.contract.writes ? options.actor : undefined;
  const producer = operation.contract.writes ? options.producer : undefined;
  if (actor !== undefined) await assertActorAcceptedByBundle(bundle, actor);
  const ports = localBundlePorts(operation.contract.writes ? guardedForWrites(bundle) : bundle, {
    ...(actor === undefined ? {} : { actor }),
    ...(producer === undefined ? {} : { producer }),
    ...(options.search === undefined ? {} : { search: options.search }),
    ...(options.signal && { signal: options.signal }),
    ...(options.operations === undefined ? {} : { operations: options.operations }),
  });
  try {
    const context = cliOperationContext(options.signal);
    if (options.inventory) Object.assign(ports, { inventory: options.inventory });
    return await operation.answer(input, ports, context);
  } finally {
    ports.close();
  }
}
