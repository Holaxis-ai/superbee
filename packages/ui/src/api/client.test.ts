import { READ_TIMEOUT_MS, ReadTimeoutError } from "./read.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchEdges } from "./pages.js";
import { getDoc, getLinkTitles, listHome, ListingChangedError } from "./client.js";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("client", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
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
  it("waits for a first link index beyond the ordinary read deadline, but bounds a stalled lookup", async () => {
    vi.useFakeTimers();
    try {
      const edges = [{ from: "notes/a", to: "notes/b", text: "cites" }];
      fetchMock.mockImplementationOnce(() => new Promise(resolve => {
        setTimeout(() => resolve(ok("documents.edges.v1", { edges })), 30_000);
      })).mockReturnValueOnce(new Promise(() => {}));
      const ready = expect(fetchEdges({ to: ["notes/b"] })).resolves.toEqual(edges);
      await vi.advanceTimersByTimeAsync(30_000);
      await ready;
      const stalled = expect(fetchEdges({ to: ["notes/c"] })).rejects.toBeInstanceOf(ReadTimeoutError);
      await vi.runAllTimersAsync();
      await stalled;
      expect(fetchMock.mock.calls[1]![1].signal.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("aborts an outstanding citation page when the reader leaves", async () => {
    const reader = new AbortController();
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    fetchMock.mockResolvedValueOnce(ok("documents.edges.v1", { edges: [], next: "more" }))
      .mockImplementationOnce((_url, { signal }) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        start();
      }));
    const pending = fetchEdges({ to: "notes/b" }, reader.signal);
    await started;
    reader.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  const listing = (data: unknown) => jsonResponse(200, { ok: true, data });
  const sent = (call: number) => {
    const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
    return { url, init, body: JSON.parse(init.body as string) as unknown };
  };

  it("reuses only a confirmed Home result and surfaces a refused poll", async () => {
    const previous = { activity: [], groups: [], skipped: [], revision: "v1" };
    const unchanged = (revision: string) => listing({ unchanged: revision });
    fetchMock.mockResolvedValueOnce(unchanged("v1")).mockResolvedValueOnce(unchanged("v2"))
      .mockResolvedValueOnce(jsonResponse(403, { error: { code: "FORBIDDEN" } }));
    expect(await listHome({ filter: "test" }, previous, async () => undefined)).toBe(previous);
    expect(sent(0).body).toEqual({ home: { filter: "test", revision: "v1" } });
    await expect(listHome({}, previous, async () => undefined)).rejects.toBeInstanceOf(ListingChangedError);
    await expect(listHome({}, previous, async () => undefined)).rejects.toMatchObject({ status: 403 });
  });

  it("asks for link titles only and continues ordinary pages when the watcher is unavailable", async () => {
    const ids = ["tasks/a", "tasks/b"];
    const titles = [["tasks/b", "  Title  "]];
    fetchMock.mockResolvedValueOnce(listing({ titles }));
    expect(await getLinkTitles(ids)).toEqual(titles);
    expect(sent(0).url).toBe("/__ui/listing");
    expect(sent(0).body).toEqual({ titles: ids });
    const documents = Array.from({ length: 100 }, (_, i) => ({ id: "tasks/" + (100 + i), frontmatter: { title: "Other" } }));
    fetchMock.mockResolvedValueOnce(listing({ documents }))
      .mockResolvedValueOnce(listing({ documents: [
        { id: "tasks/a", frontmatter: { title: "  " } }, { id: "tasks/b", frontmatter: { title: "  Title  " } },
      ] }));
    expect(await getLinkTitles(ids)).toEqual(titles);
    expect(sent(2).body).toEqual({ after: "tasks/199" });
  });

  it("keeps long expanded target paths within the loopback body budget without dropping links", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => "界".repeat(180) + "/" + i);
    fetchMock.mockResolvedValueOnce(listing({ documents: [
      { id: ids.at(-1), frontmatter: { title: "Found" } },
    ] }));
    expect(await getLinkTitles(ids)).toEqual([[ids.at(-1), "Found"]]);
    expect(sent(0).body).toEqual({ after: "" });
  });

  it("uses the model edition for Activity and Browse on a page-only host", async () => {
    fetchMock.mockResolvedValueOnce(listing({ documents: [
      { id: "a", frontmatter: { type: "Task", title: "Garden", timestamp: "2026-12-20" } },
      { id: "b", frontmatter: { type: "Task", title: "Garden", timestamp: "2026-11-01T12:00:00Z" } },
    ] }));
    const home = await listHome({ filter: "garden task" }, undefined, async () => "0.2");
    expect(home.activity.map(row => row.id)).toEqual(["b", "a"]);
    expect(home.search?.rows.map(row => row.id)).toEqual(["b", "a"]);
  });

  it("continues a watcherless Home walk with a fresh deadline per page and keeps late matches", async () => {
    vi.useFakeTimers();
    try {
      const documents = Array.from({ length: 101 }, (_, i) => ({
        id: "tasks/" + (100 + i), version: "v", frontmatter: { type: "Task" },
      }));
      for (const rows of [documents.slice(0, 100), documents.slice(100)]) {
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {
          setTimeout(() => resolve(listing({ documents: rows })), READ_TIMEOUT_MS - 100);
        }));
      }
      const result = listHome({ filter: "tasks/200" }, undefined, async () => undefined);
      await vi.advanceTimersByTimeAsync(2 * READ_TIMEOUT_MS);
      expect(await result).toMatchObject({ groups: [{ total: 101 }], search: { total: 1, rows: [{ id: "tasks/200" }] } });
      expect(sent(1).body).toEqual({ after: "tasks/199" });
    } finally { vi.useRealTimers(); }
  });

  it("restarts the original request on revision drift and refuses a second moving walk", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: String(i) }));
    const current = { activity: [], skipped: [], groups: [], revision: "new" };
    fetchMock.mockResolvedValueOnce(listing({ documents: full }))
      .mockResolvedValueOnce(listing({ documents: [], revision: "new" }))
      .mockResolvedValueOnce(listing({ home: current }));
    expect(await listHome({ filter: "query" }, undefined, async () => undefined)).toEqual(current);
    expect(sent(2).body).toEqual({ home: { filter: "query" } });

    for (let i = 0; i < 2; i++) {
      fetchMock.mockResolvedValueOnce(listing({ documents: full, revision: "four" }))
        .mockResolvedValueOnce(listing({ documents: [], revision: "five" }));
    }
    await expect(getLinkTitles(["tasks/a"])).rejects.toThrow("changed while loading");
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it("walks admitted pages in id order and deduplicates omissions", async () => {
    const documents = Array.from({ length: 100 }, (_, i) => ({ id: `tasks/${String(i).padStart(3, "0")}`, version: "v", frontmatter: { type: "Task" } }));
    const skipped = [{ id: "tasks/bad", reason: "yaml" }];
    fetchMock.mockResolvedValueOnce(listing({ documents, skipped }))
      .mockResolvedValueOnce(listing({ documents: [{ id: "tasks/z", version: "v", frontmatter: { type: "Task" } }], skipped }));
    const home = await listHome({}, undefined, async () => undefined);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(0).init.credentials).toBe("same-origin");
    expect((sent(0).init.headers as Record<string, string>)["X-Requested-With"]).toBe("superbee-ui");
    expect(sent(1).body).toEqual({ after: "tasks/099" });
    expect(home.groups[0]?.total).toBe(101);
    expect(home.skipped).toEqual(skipped);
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
    await expect(getLinkTitles(["tasks/a"])).rejects.toMatchObject({ status: 500, code: "RUNTIME" });
  });
});
