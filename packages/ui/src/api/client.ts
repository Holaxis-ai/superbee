import { withReadDeadline } from "./read.js";
/**
 * The shell's typed client for bundle content: every read is one `@superbee/operations` read, run
 * same-origin through the `ui` server's one data route, `POST /__ui/operations`, which answers the
 * operation's envelope. The request carries `X-Requested-With`: the server's session guard requires
 * it on top of the `SameSite=Strict` cookie, and a cross-origin page cannot send it without a
 * preflight the server never grants.
 */
import type { DocHead, HeadsListing, ReadDocResponse, SkippedDoc, WireErrorEnvelope } from "./types.js";

/** The most heads one `documents.query.v1` page answers. */
const QUERY_PAGE = 100;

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
  observeInventory?: (revision: string | null) => void,
): Promise<T> {
  const answer = await withReadDeadline(async (signal) => {
    const res = await fetch("/__ui/operations", {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", "X-Requested-With": "superbee-ui",
        ...(observeInventory ? { "X-Superbee-Inventory": "current" } : {}),
      },
      credentials: "same-origin",
      body: JSON.stringify({ operationId, input }),
    });
    if (!res.ok) throw await parseErrorEnvelope(res);
    observeInventory?.(res.headers.get("X-Superbee-Inventory"));
    return (await res.json()) as OperationAnswer<T>;
  });
  if (answer.ok) return answer.data;
  const { code, message, retryable, details } = answer.error;
  throw new ApiError(refusalStatus(code, retryable), code, message, details);
}

/** Every head (frontmatter + version, never a body) in id order, through `documents.query.v1`. */
export async function listAllHeads(): Promise<DocHead[]> {
  return (await listAllHeadsReport()).heads;
}

/** The walk callers in the same task share, until that task ends. */
let joinableWalk: Promise<HeadsListing> | undefined;

/**
 * {@link listAllHeads} plus the documents the query left out (frontmatter that does not parse, or
 * that a head cannot carry), each named once. Callers in the same task (the home screen's browse
 * list and activity feed mounting together, or both refetching on one resync) share one walk; a
 * later caller starts its own, so it never gets a walk begun before a change it was told about.
 */
export function listAllHeadsReport(): Promise<HeadsListing> {
  if (joinableWalk) return joinableWalk;
  const walk = walkAllHeads();
  joinableWalk = walk;
  setTimeout(() => {
    if (joinableWalk === walk) joinableWalk = undefined;
  }, 0);
  return walk;
}

// A poll still passes through session admission and the operation. Only a complete
// walk from a single watcher scan can stand in for the remaining pages.
let completed: { revision: string; listing: HeadsListing } | undefined;

async function walkAllHeads(): Promise<HeadsListing> {
  let revision: string | null = null;
  const observe = (value: string | null) => {
    if (!after) revision = value;
    else if (revision !== value) revision = null;
  };
  const heads: DocHead[] = [];
  const skipped = new Map<string, SkippedDoc>();
  let after = "";
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await runOperation<{ documents: DocHead[]; skipped?: SkippedDoc[] }>("documents.query.v1", {
      limit: QUERY_PAGE,
      after,
    }, observe);
    if (!after && completed && completed.revision === revision) return completed.listing;
    heads.push(...page.documents);
    for (const row of page.skipped ?? []) skipped.set(row.id, { id: row.id, reason: row.reason });
    // Left-out documents never count toward the limit, so a short page is the last one.
    if (page.documents.length < QUERY_PAGE) break;
    after = page.documents[page.documents.length - 1]!.id;
  }
  const listing = { heads, skipped: [...skipped.values()].sort((a, b) => a.id.localeCompare(b.id)) };
  completed = revision ? { revision, listing } : undefined;
  return listing;
}

/** One whole document and its version, through `documents.read.v1`. */
export async function getDoc(id: string): Promise<{ doc: ReadDocResponse; version: string }> {
  const data = await runOperation<{ document: ReadDocResponse; version: string }>("documents.read.v1", { documentId: id });
  return { doc: data.document, version: data.version };
}
