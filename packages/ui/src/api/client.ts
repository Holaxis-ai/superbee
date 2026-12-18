import { MAX_TRUSTED_ACTION_BODY_BYTES, QUERY_PAGE, linkTitles, walkHeads, type HeadPage } from "@superbee/ui-server/listing";
import { prepareHome, type HomeListing, type HomeRequest } from "@superbee/ui-server/home";
import { withReadDeadline } from "./read.js";
/**
 * The shell's typed client for bundle content: every read is one `@superbee/operations` read, run
 * same-origin through the `ui` server's one data route, `POST /__ui/operations`, which answers the
 * operation's envelope. The request carries `X-Requested-With`: the server's session guard requires
 * it on top of the `SameSite=Strict` cookie, and a cross-origin page cannot send it without a
 * preflight the server never grants.
 */
import type { DocHead, HeadsListing, ReadDocResponse, SkippedDoc, WireErrorEnvelope } from "./types.js";

/** A typed API failure: an HTTP-like status + the code and details, so callers can branch (404 missing, 403 dead session, 429 rate-limited) without re-parsing. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Exported so `pages.ts`'s other shell fetches can throw the SAME typed {@link ApiError} on a non-2xx — a raw `fetch` there would otherwise lose the status code the interceptor needs to recognize a dead session (see `queryClient.ts`'s `onQueryError`). */
export async function parseErrorEnvelope(res: Response): Promise<ApiError> {
  let envelope: WireErrorEnvelope | null = null;
  try {
    envelope = (await res.json()) as WireErrorEnvelope;
  } catch {
    envelope = null;
  }
  const code = envelope?.error?.code ?? "RUNTIME";
  const message = envelope?.error?.message ?? `request failed with status ${res.status}`;
  return new ApiError(res.status, code, message, envelope?.error?.details);
}

type OperationAnswer<T> =
  | { ok: true; operationId: string; data: T }
  | { ok: false; operationId: string; error: { code: string; message: string; retryable?: boolean; details?: Record<string, unknown> } };

/** The status a refusal reads as: a missing document is 404, a refusal worth retrying is 503. */
function refusalStatus(code: string, retryable: boolean | undefined): number {
  if (code === "document_not_found") return 404;
  if (retryable || code === "internal_error") return 503;
  return 422;
}

/** Run one read operation and answer its data. Throws {@link ApiError} on a non-2xx or a refusal. */
export async function runOperation<T>(operationId: string, input: Record<string, unknown>,
  observe?: (headers: Headers) => void,
  presentation?: { home: HomeRequest & { revision?: string } } | { titles: readonly string[] },
): Promise<T> {
  let body = JSON.stringify({ operationId, input, ...presentation });
  // A long relative path can expand into many long target ids. Use ordinary pages in that case.
  if (presentation && "titles" in presentation && new TextEncoder().encode(body).length > MAX_TRUSTED_ACTION_BODY_BYTES) {
    body = JSON.stringify({ operationId, input });
  }
  const answer = await withReadDeadline(async (signal) => {
    const res = await fetch("/__ui/operations", {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", "X-Requested-With": "superbee-ui",
        ...(observe ? { "X-Superbee-Inventory": "current" } : {}),
      },
      credentials: "same-origin",
      body,
    });
    if (!res.ok) throw await parseErrorEnvelope(res);
    observe?.(res.headers);
    return (await res.json()) as OperationAnswer<T>;
  });
  if (answer.ok) return answer.data;
  const { code, message, retryable, details } = answer.error;
  throw new ApiError(refusalStatus(code, retryable), code, message, details);
}

/** A previous result belongs to the same request (the query key includes its filter and page). */
export async function listHome(request: HomeRequest, previous?: HomeListing): Promise<HomeListing> {
  let revision: string | undefined;
  const listing = await runOperation<HomeListing | Pick<HeadPage, "documents" | "skipped"> | null>(
    "documents.query.v1", { limit: QUERY_PAGE, after: "" },
    headers => { revision = headers.get("X-Superbee-Inventory") ?? undefined; },
    { home: { ...request, revision: previous?.revision } },
  );
  if (listing && "documents" in listing) {
    // A page-only host or an unavailable watcher. Continue without restarting the walk, and
    // let the usual revision check retry if a snapshot becomes available partway through.
    const all = await listAllHeadsReport(undefined, { ...listing, token: revision ?? null });
    return prepareHome(all.heads, all.skipped)(request);
  }
  if (listing) return { ...listing, revision };
  if (revision && previous?.revision === revision) return previous;
  throw new ListingChangedError();
}

export async function getLinkTitles(ids: readonly string[]): Promise<[string, string][]> {
  let token: string | null = null;
  const result = await runOperation<{ titles: [string, string][] } | Pick<HeadPage, "documents" | "skipped">>(
    "documents.query.v1", { limit: QUERY_PAGE, after: "" },
    headers => { token = headers.get("X-Superbee-Inventory"); },
    { titles: ids },
  );
  if ("titles" in result) return result.titles;
  const all = await listAllHeadsReport(undefined, { ...result, token });
  return linkTitles(all.heads, ids);
}

export class ListingChangedError extends Error {
  constructor() {
    super("Documents changed while loading. Waiting for a consistent listing.");
  }
}

export async function listAllHeadsReport(previous?: HeadsListing, first?: HeadPage): Promise<HeadsListing> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const listing = await walkHeads<never>(previous, async after =>
      attempt === 0 && !after && first ? first : readPage(after),
    );
    if (listing) return listing;
  }
  throw new ListingChangedError();
}

async function readPage(after: string): Promise<HeadPage> {
  let token: string | null = null;
  let edit = "";
  const page = await runOperation<{ documents: DocHead[]; skipped?: SkippedDoc[] }>(
    "documents.query.v1", { limit: QUERY_PAGE, after }, headers => {
      token = headers.get("X-Superbee-Inventory");
      edit = headers.get("X-Superbee-Edit") ?? "";
    },
  );
  const [from, id] = edit.split(" ");
  return { ...page, token, ...(from && id ? { edit: { from, id: decodeURIComponent(id) } } : {}) };
}

/** One whole document and its version, through `documents.read.v1`. */
export async function getDoc(id: string): Promise<{ doc: ReadDocResponse; version: string }> {
  const data = await runOperation<{ document: ReadDocResponse; version: string }>("documents.read.v1", { documentId: id });
  return { doc: data.document, version: data.version };
}
