// Local and forwarded tools share registration, cancellation and one owner per page.

/** One tool as the build emits it. Extra members of a composed tool (`outputSchema`,
 * `maximumOutputBytes`, `implementationId`, `execute`) are accepted and never reach the page. */
export interface ForwardedToolV1 {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Kept whole, `privateInputHint` included. */
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly outputSchema?: unknown;
  readonly maximumOutputBytes?: number;
}

/** What the host is given: no `outputSchema`, no `maximumOutputBytes`. */
export interface RegisteredForwardedToolV1 {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: Readonly<Record<string, unknown>>;
  execute(input: unknown, context?: { readonly signal?: AbortSignal }): Promise<ForwardedAnswerV1>;
}

/** Structurally the `document.modelContext` draft's `registerTool`. */
export interface ForwardingHostV1 {
  registerTool(tool: RegisteredForwardedToolV1, options: { readonly signal: AbortSignal }): unknown;
}

/** The kernel's error vocabulary: lowercase codes, `retryable` always present. */
export interface ForwardedErrorV1 {
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly retryAfterSeconds?: number;
  };
}
/** The site's own answer (the kernel's `{ ok, ... }` envelope), or an error in the same envelope. */
export type ForwardedAnswerV1 = { readonly ok: boolean; readonly [key: string]: unknown } | ForwardedErrorV1;

export interface RegisterForwardedToolsOptionsV1 {
  /** `undefined` or `null`: no WebMCP in this browser, nothing is registered. */
  readonly host: ForwardingHostV1 | null | undefined;
  /** One owner per document; registering the same owner and list again returns the same handle. */
  readonly owner: string;
  readonly tools: readonly ForwardedToolV1[];
  /** A same-origin absolute path with no query or fragment, such as "/mcp" or "/fairport/mcp". */
  readonly endpoint: string;
  /** Test seam. Default: the global `fetch`, read at call time. */
  readonly fetch?: typeof fetch;
}

export interface ForwardedRegistrationV1 {
  readonly status: "registered" | "unsupported";
  readonly toolNames: readonly string[];
  /** Settles when the host has accepted every tool; rejects (`ForwardedRegistrationError`) when it refused one. */
  readonly settled: Promise<void>;
  /** Unregisters every tool (the host's signal) and cancels calls in flight. Safe to call twice, and
   * while `settled` is still pending. */
  dispose(): void;
}

interface Slot {
  readonly owner: string;
  readonly identity: string;
  handle: ForwardedRegistrationV1;
  readonly controller: AbortController;
  disposed: boolean;
  readonly executors?: readonly LocalToolV1["execute"][];
  readonly receivers?: readonly LocalToolV1[];
}
// The slot lives on the realm's global: one owner per document (per realm).
const SLOT = Symbol.for("@superbee/agent-operations/webmcp/v1");
type Holder = { [SLOT]?: Slot };

const ENDPOINT = /^\/(?!\/)[^?#\\\s]*$/;
const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/** Reject oversized calls before sending them to an MCP endpoint. */
const MAX_BODY_BYTES = 64 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const failure = (code: string, message: string, retryable = false, retryAfterSeconds?: number) =>
  ({
    ok: false,
    error: { code, message, retryable, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
  }) as ForwardedErrorV1;

const registrationError = (message: string) =>
  Object.assign(new Error(message), { name: "ForwardedRegistrationError" });

/** Translate endpoint refusal codes into operation errors. */
function kernelCode(code: string): string {
  if (code === "DATA_UNAVAILABLE") return "backend_unavailable";
  if (code === "INTERNAL") return "internal_error";
  return code.toLowerCase();
}

/** A signal that aborts when either does (`AbortSignal.any` where the browser has it), with a
 * `cleanup` that removes the fallback's listeners once the call is over. */
function either(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  if (typeof AbortSignal.any === "function") return { signal: AbortSignal.any([a, b]), cleanup() {} };
  const both = new AbortController();
  const onAbort = () => both.abort();
  for (const signal of [a, b]) {
    if (signal.aborted) both.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: both.signal,
    cleanup() {
      for (const signal of [a, b]) signal.removeEventListener("abort", onAbort);
    },
  };
}

function secondsOf(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 86400 ? seconds : undefined;
}

async function forward(
  endpoint: string,
  name: string,
  input: unknown,
  signal: AbortSignal,
  send: typeof fetch,
  id: number,
): Promise<ForwardedAnswerV1> {
  if (signal.aborted) return failure("cancelled", "The call was cancelled.");
  let body: string;
  try {
    // A round trip first, so what is checked is what is sent.
    const args: unknown = JSON.parse(JSON.stringify(input === undefined ? {} : input));
    if (!isObject(args)) throw new TypeError();
    body = JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  } catch {
    return failure("invalid_input", "The tool input must be a JSON object.");
  }
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) {
    return failure("invalid_input", "The tool input is too large.");
  }
  let response: Response;
  let text: string;
  try {
    response = await send(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body,
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal,
    });
    text = await response.text();
  } catch {
    return signal.aborted
      ? failure("cancelled", "The call was cancelled.")
      : failure("backend_unavailable", "The site could not be reached just now; try again shortly.", true);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const answer = isObject(parsed) ? parsed : {};
  const result = answer.result;
  // The tool ran: its envelope is the answer, whether it succeeded or refused.
  if (response.ok && isObject(result) && isObject(result.structuredContent)) {
    return result.structuredContent as ForwardedAnswerV1;
  }
  const error = answer.error;
  if (response.ok && isObject(error) && error.code === -32602) {
    // Our own arguments were checked above, so -32602 is the tool missing unless the server says otherwise.
    return typeof error.message === "string" && /^Unknown tool/.test(error.message)
      ? failure("unknown_tool", "The site does not offer this tool.")
      : failure("invalid_input", "The site refused the tool input.");
  }
  if (!response.ok) {
    const retryAfterSeconds = secondsOf(response);
    if (response.status === 413) return failure("invalid_input", "The tool input is too large.");
    // The endpoint refused before running a tool (rate limit, unavailable): its fixed envelope.
    if (answer.ok === false && isObject(error) && typeof error.code === "string" && CODE.test(error.code)) {
      const code = kernelCode(error.code);
      return failure(
        code,
        typeof error.message === "string" ? error.message.slice(0, 512) : "The site refused the call.",
        response.status === 429 || response.status === 503,
        response.status === 429 || response.status === 503 ? retryAfterSeconds : undefined,
      );
    }
    if (response.status === 429) {
      return failure("rate_limited", "Too many requests; try again shortly.", true, retryAfterSeconds);
    }
    if (response.status >= 500) {
      return failure("backend_unavailable", "The site could not answer just now; try again shortly.", true);
    }
  }
  return failure("internal_error", "The site returned an answer this page cannot read.");
}

/**
 * Registers the tools with the host, and nothing else: no request is made until a tool is called.
 * Each call forwards its input in the body of one POST to `endpoint` (never in a URL), with the
 * page's own cookies and no redirects, and answers the site's envelope. Every failure, a refused call
 * (429) included, is an error envelope in the kernel's vocabulary rather than a throw, and a call made
 * after `dispose()` is cancelled without a request.
 *
 * Returns at once; `settled` says whether the host took every tool, and `dispose()` works before it
 * settles, so a host that never answers cannot hold the document's slot. Throws `TypeError` for a list
 * or endpoint the build got wrong, and `ForwardedRegistrationError` when another owner or list is
 * registered. A host refusal rejects `settled` and releases whatever had registered.
 */
export function registerForwardedTools(options: RegisterForwardedToolsOptionsV1): ForwardedRegistrationV1 {
  const { host, owner, endpoint } = options;
  if (typeof owner !== "string" || owner === "" || owner.length > 256) throw new TypeError("owner");
  if (typeof endpoint !== "string" || !ENDPOINT.test(endpoint)) {
    throw new TypeError("endpoint must be a same-origin path with no query or fragment");
  }
  const plain = registrationDescriptors(options.tools);
  const identity = JSON.stringify([endpoint, plain]);
  let seq = 0;
  return registerTools(host, owner, identity, plain, (index, input, signal) =>
    forward(endpoint, plain[index]!.name, input, signal, options.fetch ?? fetch, ++seq),
  );
}

/** One registration lifetime for forwarded and locally executed capabilities. */
type RegisteredCapabilityV1<Answer> = Omit<RegisteredForwardedToolV1, "execute"> & {
  execute(input: unknown, context?: { readonly signal?: AbortSignal }): Promise<Answer>;
};

function registerTools<Answer>(
  host:
    | { registerTool(tool: RegisteredCapabilityV1<Answer>, options: { readonly signal: AbortSignal }): unknown }
    | null
    | undefined,
  owner: string,
  identity: string,
  plain: readonly Omit<RegisteredForwardedToolV1, "execute">[],
  execute: (index: number, input: unknown, signal: AbortSignal) => Promise<Answer>,
  executors?: readonly LocalToolV1["execute"][],
  receivers?: readonly LocalToolV1[],
): ForwardedRegistrationV1 {
  const held = (globalThis as Holder)[SLOT];
  if (held && !held.disposed) {
    const sameExecutors =
      executors === undefined
        ? held.executors === undefined
        : held.executors?.length === executors.length &&
          executors.every(
            (execute, index) => execute === held.executors![index] && receivers?.[index] === held.receivers?.[index],
          );
    if (held.owner === owner && held.identity === identity && sameExecutors) return held.handle;
    throw registrationError("Another owner or tool list is registered in this document.");
  }
  const toolNames = Object.freeze(plain.map((tool) => tool.name));
  if (!host || typeof host.registerTool !== "function") {
    return Object.freeze({ status: "unsupported" as const, toolNames, settled: Promise.resolve(), dispose() {} });
  }
  const controller = new AbortController();
  const slot = { owner, identity, controller, executors, receivers, disposed: false } as Slot;
  const release = () => {
    slot.disposed = true;
    controller.abort();
    if ((globalThis as Holder)[SLOT] === slot) delete (globalThis as Holder)[SLOT];
  };
  const bound = plain.map((tool, index) =>
    Object.freeze({
      ...tool,
      execute: async (input: unknown, context?: { readonly signal?: AbortSignal }) => {
        const joined = context?.signal ? either(controller.signal, context.signal) : undefined;
        try {
          return await execute(index, input, joined?.signal ?? controller.signal);
        } finally {
          joined?.cleanup();
        }
      },
    }),
  );
  let accept!: () => void;
  let refuse!: (error: Error) => void;
  const settled = new Promise<void>((resolve, reject) => {
    accept = resolve;
    refuse = reject;
  });
  settled.catch(() => {}); // a caller that never reads `settled` sees no unhandled rejection
  slot.handle = Object.freeze({
    status: "registered" as const,
    toolNames,
    settled,
    dispose() {
      if (!slot.disposed) release();
    },
  });
  // Claim before invoking the host: a synchronous host callback may register again or dispose.
  (globalThis as Holder)[SLOT] = slot;
  const refused = () => {
    const disposedFirst = slot.disposed;
    release();
    refuse(
      registrationError(
        disposedFirst
          ? "The registration was disposed before the host answered."
          : "The WebMCP host refused the tool registration.",
      ),
    );
  };
  // Every tool goes to the host synchronously before any answer is awaited. Capture each throw
  // as a rejection so a later synchronous refusal cannot orphan an earlier host promise.
  try {
    Promise.all(bound.map(async (tool) => host.registerTool(tool, { signal: controller.signal }))).then(() => {
      if (controller.signal.aborted) {
        refuse(registrationError("The registration was disposed before the host answered."));
      } else accept();
    }, refused);
  } catch {
    refused();
  }
  return slot.handle;
}

function registrationDescriptors(tools: readonly ForwardedToolV1[]): Omit<RegisteredForwardedToolV1, "execute">[] {
  const plain: Omit<RegisteredForwardedToolV1, "execute">[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    // A JSON round trip detaches the page's copy and refuses anything that is not plain data; the copy is
    // what is checked.
    const copy: unknown = JSON.parse(
      JSON.stringify({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }),
    );
    if (!isObject(copy)) throw new TypeError("tool");
    const { name, title, description, inputSchema, annotations } = copy;
    if (typeof name !== "string" || name === "" || name.length > 128 || names.has(name)) {
      throw new TypeError("tool names must be unique non-empty strings");
    }
    if (typeof description !== "string") throw new TypeError(`tool ${name}: description`);
    if (!isObject(inputSchema)) throw new TypeError(`tool ${name}: inputSchema`);
    if (title !== undefined && typeof title !== "string") throw new TypeError(`tool ${name}: title`);
    if (annotations !== undefined && !isObject(annotations)) throw new TypeError(`tool ${name}: annotations`);
    names.add(name);
    plain.push({
      name,
      description,
      inputSchema,
      ...(title === undefined ? {} : { title }),
      ...(annotations === undefined ? {} : { annotations }),
    });
  }
  return plain;
}

/** An executable capability. Schema validation, bounds and read authority belong to its owner. */
export interface LocalToolV1 extends ForwardedToolV1 {
  readonly implementationId: string;
  execute(input: unknown, invocation: { readonly signal: AbortSignal }): Promise<unknown>;
}

/** Local results retain the capability owner's contract; they need not be kernel envelopes. */
export interface RegisteredLocalToolV1 extends Omit<RegisteredForwardedToolV1, "execute"> {
  execute(input: unknown, context?: { readonly signal?: AbortSignal }): Promise<unknown>;
}

export interface LocalHostV1 {
  registerTool(tool: RegisteredLocalToolV1, options: { readonly signal: AbortSignal }): unknown;
}

export interface RegisterLocalToolsOptionsV1 {
  readonly host: LocalHostV1 | null | undefined;
  readonly owner: string;
  /** Immutable content/revision binding supplied by the composition; never an access grant.
   * Dispose this registration before replacing the binding, tools or executable implementations. */
  readonly identity: string;
  readonly tools: readonly LocalToolV1[];
}

/** Registers existing local capability executors without changing their schemas or results.
 * The host's invocation signal and disposal fence every result, even when an executor ignores abort.
 * Executable references and descriptors are captured before registration; repeat registration is
 * idempotent only for the same binding, descriptors, implementation IDs, executable references and receivers.
 * Another binding/profile/owner conflicts until disposal. No network or executor runs at registration.
 * The composition owns admission and disposal when its content binding is no longer current. */
export function registerLocalTools(options: RegisterLocalToolsOptionsV1): ForwardedRegistrationV1 {
  const { host, owner, identity } = options;
  if (typeof owner !== "string" || owner === "" || owner.length > 256) throw new TypeError("owner");
  if (typeof identity !== "string" || identity === "" || identity.length > 1024) throw new TypeError("identity");
  const plain = registrationDescriptors(options.tools).map(freezeDescriptor);
  const receivers = [...options.tools];
  const executors = receivers.map((tool) => {
    if (
      typeof tool.implementationId !== "string" ||
      tool.implementationId === "" ||
      tool.implementationId.length > 256
    ) {
      throw new TypeError(`tool ${tool.name}: implementationId`);
    }
    if (typeof tool.execute !== "function") throw new TypeError(`tool ${tool.name}: execute`);
    return tool.execute;
  });
  const binding = JSON.stringify(["local", identity, options.tools.map((tool) => tool.implementationId), plain]);
  return registerTools(
    host,
    owner,
    binding,
    plain,
    (index, input, signal) => executeLocal(executors[index]!, receivers[index]!, input, signal),
    executors,
    receivers,
  );
}

/** Local descriptors are immutable data after their JSON copy, like their source binding. */
function freezeDescriptor<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDescriptor(child);
    Object.freeze(value);
  }
  return value;
}

function executeLocal(
  execute: LocalToolV1["execute"],
  receiver: LocalToolV1,
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const cancelled = () => failure("cancelled", "The call was cancelled.");
  if (signal.aborted) return Promise.resolve(cancelled());
  return new Promise((resolve) => {
    let settled = false;
    const finish = (answer: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? cancelled() : answer);
    };
    const onAbort = () => finish(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => (signal.aborted ? cancelled() : execute.call(receiver, input, { signal })))
      .then(finish, () => finish(failure("internal_error", "The tool could not answer just now.")));
  });
}
