import { READ_TIMEOUT_MS, ReadTimeoutError } from "./read.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDoc, listAllHeads, listAllHeadsReport } from "./client.js";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("client", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    // A walk is shared only within one task: start each test in a fresh one.
    await new Promise((resolve) => setTimeout(resolve, 0));
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["headers", "body"])("bounds an unanswered document read through %s without retrying", async (phase) => {
    vi.useFakeTimers();
    try {
      const never = new Promise<never>(() => {});
      if (phase === "headers") fetchMock.mockReturnValue(never);
      else {
        const response = jsonResponse(200, {});
        vi.spyOn(response, "json").mockReturnValue(never);
        fetchMock.mockResolvedValue(response);
      }
      let outcome: unknown;
      void getDoc("tasks/a").catch((error) => { outcome = error; });
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      expect(outcome).toBeInstanceOf(ReadTimeoutError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  const ok = (operationId: string, data: unknown) => jsonResponse(200, { ok: true, operationId, data });
  const sent = (call: number) => {
    const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
    return { url, init, body: JSON.parse(init.body as string) as { operationId: string; input: Record<string, unknown> } };
  };

  it("reuses a complete scan on poll but never caches pages spanning two revisions", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: String(i) }));
    const page = (revision: string, documents: unknown[]) =>
      jsonResponse(200, { ok: true, data: { documents } }, { "X-Superbee-Inventory": revision });
    async function poll(...pages: Response[]) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const response of pages) fetchMock.mockResolvedValueOnce(response);
      return listAllHeadsReport();
    }
    const first = await poll(page("one", full), page("one", [{ id: "last" }]));
    expect(await poll(page("one", full))).toBe(first);
    await poll(page("two", full), page("three", []));
    const current = await poll(page("three", full), page("three", [{ id: "new" }]));
    expect(current.heads.at(-1)?.id).toBe("new");
  });

  it("listAllHeads pages documents.query.v1 in id order until a short page", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: `tasks/${String(i).padStart(3, "0")}`, version: "v", frontmatter: { type: "Task" } }));
    fetchMock
      .mockResolvedValueOnce(ok("documents.query.v1", { documents: page, skipped: [{ id: "tasks/bad", reason: "yaml" }] }))
      .mockResolvedValueOnce(ok("documents.query.v1", { documents: [{ id: "tasks/z", version: "v", frontmatter: {} }], skipped: [{ id: "tasks/bad", reason: "yaml" }] }));
    const listing = await listAllHeadsReport();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(0)).toMatchObject({ url: "/__ui/operations", body: { operationId: "documents.query.v1", input: { limit: 100, after: "" } } });
    expect(sent(0).init.credentials).toBe("same-origin");
    expect((sent(0).init.headers as Record<string, string>)["X-Requested-With"]).toBe("superbee-ui");
    expect(sent(1).body.input).toEqual({ limit: 100, after: "tasks/099" });
    expect(listing.heads).toHaveLength(101);
    expect(listing.skipped).toEqual([{ id: "tasks/bad", reason: "yaml" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    fetchMock.mockResolvedValueOnce(ok("documents.query.v1", { documents: [] }));
    expect(await listAllHeads()).toEqual([]);
  });

  it("callers in one task share a walk; a later caller starts its own", async () => {
    fetchMock.mockImplementation(async () => ok("documents.query.v1", { documents: [{ id: "tasks/a", version: "v", frontmatter: {} }] }));
    const [a, b] = await Promise.all([listAllHeadsReport(), listAllHeads()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.heads).toEqual(b);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await listAllHeads();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("getDoc reads one document and its version through documents.read.v1", async () => {
    fetchMock.mockResolvedValueOnce(ok("documents.read.v1", { document: { id: "tasks/a b", frontmatter: { type: "Task" }, body: "x" }, version: "sha256:abc" }));
    const { doc, version } = await getDoc("tasks/a b");
    expect(sent(0).body).toEqual({ operationId: "documents.read.v1", input: { documentId: "tasks/a b" } });
    expect(doc.id).toBe("tasks/a b");
    expect(version).toBe("sha256:abc");
  });

  it("a refusal throws an ApiError: a missing document reads as 404, a retryable one as 503", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: false, operationId: "documents.read.v1", error: { code: "document_not_found", message: "gone", retryable: false } }));
    await expect(getDoc("tasks/a")).rejects.toMatchObject({ status: 404, code: "document_not_found", message: "gone" });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: false, operationId: "documents.read.v1", error: { code: "backend_unavailable", message: "later", retryable: true } }));
    await expect(getDoc("tasks/a")).rejects.toMatchObject({ status: 503, code: "backend_unavailable" });
  });

  it("a non-2xx response throws an ApiError carrying the envelope's code/message/details", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { error: { code: "FORBIDDEN", message: "no session", details: { why: "cookie" } } }));
    await expect(getDoc("tasks/a")).rejects.toMatchObject({ status: 403, code: "FORBIDDEN", details: { why: "cookie" } });
  });

  it("a non-2xx response with an unparseable body still throws a usable ApiError", async () => {
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 500 }));
    await expect(listAllHeads()).rejects.toMatchObject({ status: 500, code: "RUNTIME" });
  });
});
