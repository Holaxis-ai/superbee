import { READ_TIMEOUT_MS, ReadTimeoutError } from "./read.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDoc, getLinkTitles, listAllHeadsReport, listHome, ListingChangedError } from "./client.js";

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
  const sent = (call: number) => {
    const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
    return { url, init, body: JSON.parse(init.body as string) as { operationId: string; input: Record<string, unknown> } };
  };

  it("reuses only a confirmed Home result and surfaces a refused poll", async () => {
    const previous = { activity: [], groups: [], skipped: [], revision: "v1" };
    const unchanged = (revision: string) => jsonResponse(200, { ok: true, data: null }, { "X-Superbee-Inventory": revision });
    fetchMock.mockResolvedValueOnce(unchanged("v1")).mockResolvedValueOnce(unchanged("v2"))
      .mockResolvedValueOnce(jsonResponse(403, { error: { code: "FORBIDDEN" } }));
    expect(await listHome({ filter: "test" }, previous)).toBe(previous);
    expect(sent(0).body).toMatchObject({ home: { filter: "test", revision: "v1" } });
    await expect(listHome({}, previous)).rejects.toBeInstanceOf(ListingChangedError);
    await expect(listHome({}, previous)).rejects.toMatchObject({ status: 403 });
  });

  it("asks for link titles only and continues ordinary pages when the watcher is unavailable", async () => {
    const ids = ["tasks/a", "tasks/b"];
    const titles = [["tasks/b", "  Title  "]];
    fetchMock.mockResolvedValueOnce(ok("documents.query.v1", { titles }));
    expect(await getLinkTitles(ids)).toEqual(titles);
    expect(sent(0).body).toMatchObject({ titles: ids });
    expect(sent(0).init.headers).toMatchObject({ "X-Superbee-Inventory": "current" });
    const documents = Array.from({ length: 100 }, (_, i) => ({ id: "tasks/" + (100 + i), frontmatter: { title: "Other" } }));
    fetchMock.mockResolvedValueOnce(ok("documents.query.v1", { documents }))
      .mockResolvedValueOnce(ok("documents.query.v1", { documents: [
        { id: "tasks/a", frontmatter: { title: "  " } }, { id: "tasks/b", frontmatter: { title: "  Title  " } },
      ] }));
    expect(await getLinkTitles(ids)).toEqual(titles);
    expect(sent(2).body.input.after).toBe("tasks/199");
  });

  it("keeps long expanded target paths within the loopback body budget without dropping links", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => "界".repeat(180) + "/" + i);
    fetchMock.mockResolvedValueOnce(ok("documents.query.v1", { documents: [
      { id: ids.at(-1), frontmatter: { title: "Found" } },
    ] }));
    expect(await getLinkTitles(ids)).toEqual([[ids.at(-1), "Found"]]);
    expect(sent(0).body).toEqual({ operationId: "documents.query.v1", input: { limit: 100, after: "" } });
  });

  it("continues a watcherless Home walk with a fresh deadline per page and keeps late matches", async () => {
    vi.useFakeTimers();
    try {
      const documents = Array.from({ length: 101 }, (_, i) => ({
        id: "tasks/" + (100 + i), version: "v", frontmatter: { type: "Task" },
      }));
      for (const rows of [documents.slice(0, 100), documents.slice(100)]) {
        fetchMock.mockImplementationOnce(() => new Promise(resolve => {
          setTimeout(() => resolve(ok("documents.query.v1", { documents: rows })), READ_TIMEOUT_MS - 100);
        }));
      }
      const result = listHome({ filter: "tasks/200" });
      await vi.advanceTimersByTimeAsync(2 * READ_TIMEOUT_MS);
      expect(await result).toMatchObject({ groups: [{ total: 101 }], search: { total: 1, rows: [{ id: "tasks/200" }] } });
      expect(sent(1).body).toEqual({ operationId: "documents.query.v1", input: { after: "tasks/199", limit: 100 } });
    } finally { vi.useRealTimers(); }
  });

  it("rechecks only the edited page, falling back if it lost a row or the base is stale", async () => {
    const heads = Array.from({ length: 304 }, (_, i) => ({ id: "docs/" + (1000 + i), version: "v", frontmatter: { type: "Doc" } }));
    const previous = { heads, skipped: [{ id: "docs/bad", reason: "yaml" }], revision: "one" };
    const page = (rows: typeof heads, base = "one", rev = "two") =>
      jsonResponse(200, { ok: true, data: { documents: rows } }, {
        "X-Superbee-Inventory": rev, "X-Superbee-Edit": base + " docs%2F1201",
      });
    const changed = heads.map((h, i) => i === 201 ? { ...h, version: "edited" } : h);
    fetchMock.mockResolvedValueOnce(page(heads.slice(0, 100))).mockResolvedValueOnce(page(changed.slice(200, 300)));
    const answer = await listAllHeadsReport(previous);
    expect(answer.heads).toEqual(changed);
    expect(answer.skipped).toEqual(previous.skipped);
    expect(previous.heads[201]!.version).toBe("v");
    expect(sent(1).body.input.after).toBe("docs/1199");

    for (const base of ["one", "unrelated"]) {
      fetchMock.mockResolvedValueOnce(page(heads.slice(0, 100), base));
      if (base === "one") fetchMock.mockResolvedValueOnce(page(changed.slice(202, 302)));
      fetchMock.mockResolvedValueOnce(page([]));
      expect((await listAllHeadsReport(previous)).heads).toEqual(heads.slice(0, 100));
    }
    fetchMock.mockResolvedValueOnce(page(heads.slice(0, 100))).mockResolvedValueOnce(page(changed.slice(200, 300), "two", "three"))
      .mockResolvedValueOnce(page([], "two", "three"));
    expect((await listAllHeadsReport(previous)).heads).toEqual([]);
  });

  it("reuses a complete scan and restarts at page one on revision drift", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: String(i) }));
    const page = (revision: string, documents: unknown[]) =>
      jsonResponse(200, { ok: true, data: { documents } }, { "X-Superbee-Inventory": revision });
    fetchMock.mockResolvedValueOnce(page("one", full)).mockResolvedValueOnce(page("one", []));
    const first = await listAllHeadsReport();
    fetchMock.mockResolvedValueOnce(page("one", full));
    expect(await listAllHeadsReport(first)).toBe(first);
    fetchMock.mockResolvedValueOnce(page("two", full)).mockResolvedValueOnce(page("three", []))
      .mockResolvedValueOnce(page("three", [{ id: "new" }]));
    const current = await listAllHeadsReport(first);
    expect(sent(5).body.input).toEqual({ after: "", limit: 100 });
    expect(current.heads).toEqual([{ id: "new" }]);

    for (let i = 0; i < 2; i++) {
      fetchMock.mockResolvedValueOnce(page("four", full)).mockResolvedValueOnce(page("five", []));
    }
    await expect(listAllHeadsReport()).rejects.toThrow("changed while loading");
    expect(fetchMock).toHaveBeenCalledTimes(10);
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
    expect(listing.revision).toBeUndefined(); // No watcher. Never reuse this walk on a poll.
    expect(listing.skipped).toEqual([{ id: "tasks/bad", reason: "yaml" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    fetchMock.mockResolvedValueOnce(ok("documents.query.v1", { documents: [] }));
    expect((await listAllHeadsReport()).heads).toEqual([]);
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
    await expect(listAllHeadsReport()).rejects.toMatchObject({ status: 500, code: "RUNTIME" });
  });
});
