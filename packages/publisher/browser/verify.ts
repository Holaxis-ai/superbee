import { parallel } from "./parallel.js";

// Shared by static output verification and adapters with their own route and response policies.
type LimitEvidence = { kind: "advertised"; bytes: string } | { kind: "observed" };

function metadata(response: Response) {
  const headers: Record<string, string> = Object.create(null);
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    status: response.status,
    headers,
    contentType: response.headers.get("content-type"),
    vary: response.headers.get("vary"),
  };
}

export class ResponseLimitError extends Error {
  readonly response: ReturnType<typeof metadata>;

  constructor(
    response: Response,
    readonly maxBytes: number,
    readonly evidence: LimitEvidence,
    subject: string,
  ) {
    super(
      evidence.kind === "advertised"
        ? `${subject} advertised ${evidence.bytes} bytes, above its ${maxBytes}-byte response limit`
        : `${subject} streamed more than its ${maxBytes}-byte response limit`,
    );
    this.name = "ResponseLimitError";
    this.response = metadata(response);
  }
}

function checkLimit(maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError("Invalid response byte limit");
}

/** Enforce a decoded byte ceiling even when the advertised size is missing or wrong. */
export async function readBoundedResponseBytes(response: Response, maxBytes: number, subject = "Response") {
  checkLimit(maxBytes);
  const length = response.headers.get("content-length")?.trim();
  // The length of a compressed representation is not the length of the decoded fetch body.
  const encoding = response.headers.get("content-encoding");
  if ((!encoding || /^identity$/i.test(encoding)) && length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseLimitError(response, maxBytes, { kind: "advertised", bytes: length }, subject);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let bytes = new Uint8Array();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      const end = size + value.byteLength;
      if (end > maxBytes) throw new ResponseLimitError(response, maxBytes, { kind: "observed" }, subject);
      if (end > bytes.length) {
        const larger = new Uint8Array(Math.min(maxBytes, Math.max(end, bytes.length * 2)));
        larger.set(bytes);
        bytes = larger;
      }
      bytes.set(value, size);
      size = end;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<`sha256:${string}`> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Trusted adapters can supply a fetch implementation. It must honor manual redirects and aborts. */
export function createOriginProbe(
  origin: string,
  { timeoutMs = 15000, fetchImpl = fetch }: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
) {
  if (typeof origin !== "string" || !/^https?:\/\/[^\\/?#@\s]+\/?$/.test(origin)) {
    throw new TypeError("Expected an origin without credentials or a path");
  }
  const root = new URL(origin);
  if (root.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(root.hostname)) {
    throw new TypeError("Verification requires HTTPS except on loopback");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new TypeError("Invalid verification timeout");
  }
  function resolve(route: string) {
    if (typeof route !== "string" || !/^\/(?!\/)/.test(route) || /[\\?#]/.test(route)) {
      throw new TypeError("Invalid verification route");
    }
    const url = new URL(route, root);
    if (url.origin !== root.origin || url.pathname !== route || /%2f|%5c/i.test(route)) {
      throw new TypeError("Expected a canonical route on the verified origin");
    }
    return url;
  }
  async function request(route: string, method: "GET" | "HEAD", accept?: string) {
    const url = resolve(route);
    const response = await fetchImpl(url, {
      method,
      ...(accept === undefined ? {} : { headers: { Accept: accept } }),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel();
      throw new TypeError("Response was not from the requested route");
    }
    return response;
  }
  return {
    origin: root.origin,
    resolve,
    async get(route: string, maxBytes: number, accept?: string) {
      checkLimit(maxBytes);
      const response = await request(route, "GET", accept);
      const bytes = await readBoundedResponseBytes(response, maxBytes, `Response for ${route}`);
      return { route, ...metadata(response), bytes, digest: await digest(bytes) };
    },
    async head(route: string) {
      const response = await request(route, "HEAD");
      await response.body?.cancel();
      return metadata(response);
    },
  };
}

interface Identity {
  size: number;
  digest: `sha256:${string}`;
}

interface RouteCheck {
  route: string;
  expected: Identity;
  status: number | null;
  observed: Identity | null;
  outcome: "match" | "status" | "bytes" | "limit" | "unreachable";
  limit?: LimitEvidence;
}

/** Check every file in the approved build, without following redirects or retaining response bodies. */
export async function verifySite(
  origin: string,
  files: ReadonlyMap<string, string | Uint8Array>,
  { base = "/", timeoutMs, concurrency = 8 }: { base?: string; timeoutMs?: number; concurrency?: number } = {},
) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new TypeError("Verification concurrency must be an integer from 1 to 8");
  }
  const probe = createOriginProbe(origin, { timeoutMs });
  if (typeof base !== "string" || !/^\/(?:[a-z0-9][a-z0-9_-]*\/)*$/.test(base)) {
    throw new TypeError("Invalid site base");
  }
  // Snapshot and validate the entire plan before the first asynchronous operation.
  const plan = new Map<string, string | Uint8Array<ArrayBuffer>>();
  for (const [path, content] of files) {
    if (
      typeof path !== "string" ||
      (typeof content !== "string" && !(content instanceof Uint8Array)) ||
      !/^[a-zA-Z0-9_./-]+$/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new TypeError("Invalid output file");
    }
    const route = base + path.replace(/(^|\/)index\.html$/, "$1");
    probe.resolve(route);
    if (plan.has(route)) throw new TypeError("Duplicate output route");
    plan.set(route, typeof content === "string" ? content : new Uint8Array(content));
  }
  if (!plan.has(base)) throw new TypeError("Missing site index");
  const results = await parallel([...plan], concurrency, async ([route, text]): Promise<RouteCheck> => {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    const expected = { size: bytes.byteLength, digest: await digest(bytes) };
    try {
      const response = await probe.get(route, expected.size);
      const { status } = response;
      const observed = { size: response.bytes.byteLength, digest: response.digest };
      const match = observed.size === expected.size && observed.digest === expected.digest;
      const outcome = status !== 200 ? "status" : match ? "match" : "bytes";
      return { route, expected, status, observed, outcome };
    } catch (error) {
      if (error instanceof ResponseLimitError) {
        const { status } = error.response;
        const outcome = status === 200 ? "limit" : "status";
        return { route, expected, status, observed: null, outcome, limit: error.evidence };
      }
      return { route, expected, status: null, observed: null, outcome: "unreachable" };
    }
  });
  return { origin: probe.origin, base, ok: results.every((r) => r.outcome === "match"), results };
}
