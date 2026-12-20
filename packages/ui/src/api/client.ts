import { MAX_TRUSTED_ACTION_BODY_BYTES, QUERY_PAGE, linkTitles, type ListingData, type ListingRequest } from "@superbee/ui-server/listing";
import { prepareHome, type HomeListing, type HomeRequest } from "@superbee/ui-server/home";
import { withReadDeadline } from "./read.js";
import type { DocHead, ReadDocResponse, SkippedDoc, WireErrorEnvelope } from "./types.js";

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

type ReadAnswer<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; retryable?: boolean; details?: Record<string, unknown> } };

/** The status a refusal reads as: a missing document is 404, a refusal worth retrying is 503. */
function refusalStatus(code: string, retryable: boolean | undefined): number {
  if (code === "document_not_found") return 404;
  if (retryable || code === "internal_error") return 503;
  return 422;
}

type ReadOptions = { timeoutMs?: number; signal?: AbortSignal };

export function runOperation<T>(operationId: string, input: Record<string, unknown>, options?: ReadOptions): Promise<T> {
  return postRead("/__ui/operations", JSON.stringify({ operationId, input }), options);
}

async function postRead<T>(url: string, body: string, options?: ReadOptions): Promise<T> {
  const answer = await withReadDeadline(async (signal) => {
    const res = await fetch(url, {
      method: "POST",
      signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
      headers: { "content-type": "application/json", "X-Requested-With": "superbee-ui" },
      credentials: "same-origin",
      body,
    });
    if (!res.ok) throw await parseErrorEnvelope(res);
    return (await res.json()) as ReadAnswer<T>;
  }, options?.timeoutMs);
  if (answer.ok) return answer.data;
  const { code, message, retryable, details } = answer.error;
  throw new ApiError(refusalStatus(code, retryable), code, message, details);
}

export class ListingChangedError extends Error {
  constructor() {
    super("Documents changed while loading. Waiting for a consistent listing.");
  }
}

/** Continue a page-only answer without restarting it. A change of revision (including
 * watcher loss or recovery) invalidates the walk. Retry once from the original request. */
async function listing(request: ListingRequest) {
  let body = JSON.stringify(request);
  // Relative links can expand into many long target ids. Resolve those from pages.
  if ("titles" in request && new TextEncoder().encode(body).length > MAX_TRUSTED_ACTION_BODY_BYTES) {
    body = JSON.stringify({ after: "" });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let page = await postRead<ListingData>("/__ui/listing", body);
    if (!("documents" in page)) return page;
    const { revision } = page;
    const heads: DocHead[] = [];
    const skipped = new Map<string, SkippedDoc>();
    let after = "";
    while ("documents" in page && page.revision === revision) {
      heads.push(...page.documents);
      for (const row of page.skipped ?? []) skipped.set(row.id, row);
      if (page.documents.length < QUERY_PAGE) {
        return { heads, skipped: [...skipped.values()].sort((a, b) => a.id.localeCompare(b.id)) };
      }
      const next = page.documents.at(-1)!.id;
      if (next <= after) throw new Error("Non-advancing document query");
      after = next;
      page = await postRead<ListingData>("/__ui/listing", JSON.stringify({ after }));
    }
  }
  throw new ListingChangedError();
}

/** A previous result belongs to the same request (the query key includes its filter and page). */
export async function listHome(
  request: HomeRequest, previous: HomeListing | undefined, pageEdition: () => Promise<string | undefined>,
): Promise<HomeListing> {
  const result = await listing({ home: { ...request, revision: previous?.revision } });
  if ("home" in result) return result.home;
  if ("unchanged" in result && previous?.revision === result.unchanged) return previous;
  if ("heads" in result) return prepareHome(result.heads, result.skipped, await pageEdition())(request);
  throw new ListingChangedError();
}

export async function getLinkTitles(ids: readonly string[]): Promise<[string, string][]> {
  const result = await listing({ titles: ids });
  if ("titles" in result) return result.titles;
  if ("heads" in result) return linkTitles(result.heads, ids);
  throw new ListingChangedError();
}

/** One whole document and its version, through `documents.read.v1`. */
export async function getDoc(id: string): Promise<{ doc: ReadDocResponse; version: string }> {
  const data = await runOperation<{ document: ReadDocResponse; version: string }>("documents.read.v1", { documentId: id });
  return { doc: data.document, version: data.version };
}
