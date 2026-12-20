import { queryClient as runtimeQueryClient, POLL_INTERVAL_MS } from "../query/queryClient.js";
import { ReadTimeoutError } from "../api/read.js";
/**
 * DocPage pins: header card renders kind + KIND-DECLARED chips only
 * (mechanism in the shell, meaning from the bundle), body renders through the bounded pipeline,
 * outbound edges render INLINE in the body as "verb → target-title" rows (no separate section),
 * backlinks list + navigate under "Cited by", unknown id lands in the honest not-found state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DocPage } from "./DocPage.js";
import type { ChangeEvent } from "../pages/pageEvents.js";
import { ApiError, getDoc, getLinkTitles } from "../api/client.js";
import { fetchDocumentOpenCommand, fetchEdges, fetchKindContext } from "../api/pages.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../api/client.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../api/client.js")>();
  return { ...original, getDoc: vi.fn(), getLinkTitles: vi.fn(async () => []) };
});

vi.mock("../api/pages.js", () => ({
  fetchDocumentOpenCommand: vi.fn(async (id: string) => `superbee doc open ${id}`),
  fetchEdges: vi.fn(async () => []),
  fetchKindContext: vi.fn(async () => ({ okfVersion: "0.2", kinds: [] })),
}));

const changeHandlers = vi.hoisted(() => new Set<(event: ChangeEvent) => void>());
const resyncHandlers = vi.hoisted(() => new Set<() => void>());

vi.mock("../pages/pageEvents.js", () => ({
  subscribeToChanges: vi.fn((handler: (event: ChangeEvent) => void) => {
    changeHandlers.add(handler);
    return () => { changeHandlers.delete(handler); };
  }),
  subscribeToResync: vi.fn((handler: () => void) => {
    resyncHandlers.add(handler);
    return () => { resyncHandlers.delete(handler); };
  }),
}));

const TASK_KIND = {
  id: "conventions/task",
  title: "Task",
  governs: "Task",
  fields: {
    required: ["title", "status"],
    optional: ["priority", "assignee", "superbee_updated_by", "updated_by"],
    values: {},
    terminal: {},
    descriptions: {},
  },
  linkTypes: {},
};

describe("DocPage", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.mocked(getDoc).mockReset();
    vi.mocked(fetchEdges).mockReset();
    vi.mocked(fetchEdges).mockResolvedValue([]);
    vi.mocked(fetchKindContext).mockReset();
    vi.mocked(fetchKindContext).mockResolvedValue({ okfVersion: "0.2", kinds: [] });
    vi.mocked(fetchDocumentOpenCommand).mockReset();
    vi.mocked(fetchDocumentOpenCommand).mockImplementation(async (id) => `superbee doc open ${id}`);
    vi.mocked(getLinkTitles).mockReset();
    vi.mocked(getLinkTitles).mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function flush() {
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function render(docId: string): Promise<void> {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <DocPage docId={docId} />
        </QueryClientProvider>,
      );
    });
    await flush();
  }

  async function resync(): Promise<void> {
    await act(async () => {
      for (const handler of resyncHandlers) handler();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
  }

  it("keeps a timed-out initial read recoverable instead of polling back into loading", async () => {
    vi.useFakeTimers();
    runtimeQueryClient.clear();
    vi.mocked(getDoc).mockRejectedValue(new ReadTimeoutError());
    try {
      await act(async () => {
        root.render(<QueryClientProvider client={runtimeQueryClient}><DocPage docId="docs/timed" /></QueryClientProvider>);
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 4); });
      expect(container.textContent).toContain("did not respond in time");
      expect(container.textContent).not.toContain("Loading doc…");
      expect(getDoc).toHaveBeenCalledTimes(1);
      vi.mocked(getDoc).mockResolvedValue({ doc: { id: "docs/timed", frontmatter: { type: "Doc", title: "Recovered" }, body: "Recovered body" }, version: "sha256:recovered" });
      const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry")!;
      await act(async () => { retry.click(); await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(container.textContent).toContain("Recovered body");
    } finally { runtimeQueryClient.clear(); vi.useRealTimers(); }
  });

  it("releases a pending citation read when the reader leaves", async () => {
    vi.mocked(getDoc).mockResolvedValue({ doc: { id: "notes/a", frontmatter: { type: "Note" }, body: "" }, version: "v1" });
    vi.mocked(fetchEdges).mockReturnValueOnce(new Promise(() => {}));
    await render("notes/a");
    const signal = vi.mocked(fetchEdges).mock.calls[0]![1];
    expect(signal?.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(signal?.aborted).toBe(true);
  });

  it("refreshes an in-flight early read while titles load and lets citations retry separately", async () => {
    const id = "tasks/a";
    const read = (text: string) => ({
      doc: { id, frontmatter: { type: "Task" }, body: text + "\n\n[contains](b.md)" }, version: text,
    });
    let first!: (doc: ReturnType<typeof read>) => void;
    let fail!: (error: Error) => void;
    vi.mocked(getDoc).mockReturnValueOnce(new Promise(resolve => { first = resolve; })).mockResolvedValue(read("Edited"));
    vi.mocked(fetchEdges).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    vi.mocked(getLinkTitles).mockReturnValue(new Promise(() => {}));
    await render(id);
    await act(async () => {
      for (const handler of changeHandlers) {
        handler({ readerReset: true, docs: { changed: [], removed: [] }, blobs: { changed: [], removed: [] } });
      }
      first(read("Old"));
    });
    await flush();
    expect(container.querySelector(".doc-body")?.textContent).toContain("Edited");
    expect(container.querySelector(".doc-backlinks")?.textContent).toContain("Loading citations");
    expect(fetchEdges).toHaveBeenCalledOnce();
    expect(getLinkTitles).toHaveBeenCalledOnce();
    await act(async () => { fail(new Error("unavailable")); });
    await flush();
    expect(container.querySelector(".doc-backlinks")?.textContent).toContain("Could not load citations");
    expect(container.querySelector(".doc-backlinks-empty")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".doc-backlinks button")!.click());
    await flush();
    expect(container.querySelector(".doc-backlinks-empty")).not.toBeNull();
    expect(fetchEdges).toHaveBeenCalledTimes(2);
    expect(getLinkTitles).toHaveBeenCalledOnce();
  });

  it("renders header (kind pill + declared chips only), body, and backlinks", async () => {
    vi.mocked(getDoc).mockResolvedValue({
      doc: {
        id: "tasks/alpha",
        frontmatter: {
          type: "Task",
          title: "Ship the reader",
          status: "in_progress",
          priority: "1",
          secret_internal: "never-a-chip",
          superbee_updated_by: "  alice  ",
          updated_by: "compat",
          actor: "mike",
          timestamp: "2026-07-21T10:00:00.000Z",
        },
        body: "# Progress\n\nSee [the design](../designs/doc-reader.md).",
      },
      version: "v1",
    });
    vi.mocked(fetchKindContext).mockResolvedValue({ okfVersion: "0.2", kinds: [TASK_KIND] });
    vi.mocked(fetchEdges).mockResolvedValue([{ from: "plans/doc-reader-build", to: "tasks/alpha", text: "implements" }]);

    await render("tasks/alpha");

    expect(getLinkTitles).not.toHaveBeenCalled();
    expect(container.querySelector(".doc-head h1")!.textContent).toBe("Ship the reader");
    expect(container.querySelector(".pill")!.textContent).toBe("Task");
    const chips = [...container.querySelectorAll(".doc-chip")].map((c) => c.textContent);
    expect(chips).toContain("status: in_progress");
    expect(chips).toContain("priority: 1");
    // An undeclared field is NEVER a chip — chips are the kind's vocabulary, not the doc's.
    expect(chips.join("|")).not.toContain("secret_internal");
    expect(chips.join("|")).not.toContain("updated_by");
    expect(container.querySelector(".doc-head-meta")!.textContent).toContain("alice");
    expect(container.querySelector(".doc-head-meta")!.textContent).not.toContain("mike");
    expect(container.querySelector(".doc-body h1")!.textContent).toBe("Progress");
    expect(container.querySelector(".doc-body a")!.getAttribute("href")).toBe("?view=doc&id=designs%2Fdoc-reader");
    expect(container.querySelector(".doc-backlinks")!.textContent).toContain("plans/doc-reader-build");
    expect(container.querySelector(".doc-backlinks")!.textContent).toContain("implements");
  });


  it("header shows the OKF trust tier derived from verified events — a bare mapping reads as one event", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "trust: unverified"],
      [{ verified: { by: "process:nightly", at: "2026-06-26T02:00:00Z" } }, "trust: machine-confirmed"],
      [{ verified: [{ by: "process:nightly" }, { by: "human:ahormati", at: "2026-06-25T09:00:00Z" }] }, "trust: human-reviewed"],
    ];
    for (const [extra, expected] of cases) {
      vi.mocked(getDoc).mockResolvedValue({
        doc: { id: "notes/t", frontmatter: { type: "Note", title: "T", ...extra }, body: "Body." },
        version: "v1",
      });
      await render("notes/t");
      expect(container.querySelector(".doc-trust")!.textContent).toBe(expected);
      await act(async () => {
        root.unmount();
      });
      container.remove();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    }
  });
  it("uses the bundle edition when the latest meaningful change predates only the machine review", async () => {
    vi.mocked(fetchKindContext).mockResolvedValue({ okfVersion: "0.3", kinds: [] });
    vi.mocked(getDoc).mockResolvedValue({
      doc: {
        id: "notes/t",
        frontmatter: {
          type: "Note",
          generated: { at: "2026-07-01" },
          verified: [
            { by: "human:reviewer", at: "2026-06-30T23:59:59Z" },
            { by: "process:nightly", at: "2026-07-01" },
          ],
        },
        body: "Body.",
      },
      version: "v1",
    });
    await render("notes/t");
    expect(container.querySelector(".doc-trust")?.textContent).toBe("trust: machine-confirmed");
  });
  it("an unknown id renders the honest not-found state with a way home", async () => {
    vi.mocked(getDoc).mockRejectedValue(new ApiError(404, "NOT_FOUND", "no such doc"));
    await render("tasks/ghost");
    expect(container.textContent).toContain("No doc 'tasks/ghost' exists");
    expect(container.querySelector(".doc-terminal .page-back")).not.toBeNull();
    expect(container.querySelector(".doc-body")).toBeNull();
  });

  it("a non-404 failure reports the error without claiming absence", async () => {
    vi.mocked(getDoc).mockRejectedValue(new ApiError(502, "RUNTIME", "upstream broke"));
    await render("tasks/alpha");
    expect(container.textContent).toContain("Could not load 'tasks/alpha'");
    expect(container.textContent).not.toContain("No doc");
  });

  it.each([
    ["transport", new TypeError("Failed to fetch")],
    ["server", new ApiError(502, "RUNTIME", "upstream broke")],
  ])("retains the last loaded document after a %s refresh failure", async (_label, failure) => {
    vi.mocked(getDoc)
      .mockResolvedValueOnce({
        doc: { id: "docs/core", frontmatter: { type: "Doc", title: "Core" }, body: "# Durable content" },
        version: "v1",
      })
      .mockRejectedValueOnce(failure);

    await render("docs/core");
    await resync();

    expect(container.querySelector(".doc-body")!.textContent).toContain("Durable content");
    expect(container.querySelector(".doc-refresh-warning")!.textContent).toContain(
      "Could not refresh; displaying the last loaded version.",
    );
    expect(container.querySelector(".doc-refresh-warning button")!.textContent).toBe("Retry");
    expect(container.querySelector(".doc-refresh-command code")!.textContent).toBe("superbee doc open docs/core");
  });

  it("Retry replaces stale content and clears the warning after recovery", async () => {
    vi.mocked(getDoc)
      .mockResolvedValueOnce({
        doc: { id: "docs/core", frontmatter: { type: "Doc", title: "Core" }, body: "# Version one" },
        version: "v1",
      })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        doc: { id: "docs/core", frontmatter: { type: "Doc", title: "Core" }, body: "# Version two" },
        version: "v2",
      });

    await render("docs/core");
    await resync();
    const retry = container.querySelector(".doc-refresh-summary button") as HTMLButtonElement;
    await act(async () => {
      retry.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    expect(container.querySelector(".doc-body")!.textContent).toContain("Version two");
    expect(container.querySelector(".doc-refresh-warning")).toBeNull();
  });

  it("a confirmed 404 after a successful load removes stale content", async () => {
    vi.mocked(getDoc)
      .mockResolvedValueOnce({
        doc: { id: "docs/core", frontmatter: { type: "Doc", title: "Core" }, body: "# Was here" },
        version: "v1",
      })
      .mockRejectedValueOnce(new ApiError(404, "NOT_FOUND", "removed"));

    await render("docs/core");
    await resync();

    expect(container.textContent).toContain("No doc 'docs/core' exists in this bundle — it may have been removed.");
    expect(container.querySelector(".doc-body")).toBeNull();
    expect(container.querySelector(".doc-refresh-warning")).toBeNull();
  });

  it("renders a bare concept-link block as an INLINE 'verb → target-title' edge list in the body — no separate section", async () => {
    vi.mocked(getDoc).mockResolvedValue({
      doc: {
        id: "roadmap-items/x",
        frontmatter: { type: "Roadmap Item", title: "X" },
        body: "Ships the inventory.\n\n[contains](../tasks/a.md)\n\n[contains](../tasks/b.md)",
      },
      version: "v1",
    });
    vi.mocked(getLinkTitles).mockResolvedValue([
      ["tasks/a", "Inventory the resources"],
      ["tasks/b", "Verify the npm package"],
    ]);
    vi.mocked(fetchEdges).mockResolvedValue([]); // no backlinks

    await render("roadmap-items/x");

    expect(getLinkTitles).toHaveBeenCalledWith(["tasks/a", "tasks/b"]);
    // Prose stays; the edges render inline in the body as an aligned edge list (NOT a separate section).
    expect(container.querySelector(".doc-body")!.textContent).toContain("Ships the inventory.");
    expect(container.querySelector(".doc-links")).toBeNull();
    const rows = [...container.querySelectorAll(".doc-body .doc-edge-list .doc-edge-row")];
    expect(rows).toHaveLength(2);
    // Each row shows the authored verb → the TARGET's title, and routes to the target.
    expect(rows[0]!.querySelector(".doc-edge-verb")!.textContent).toBe("contains");
    expect(rows[0]!.querySelector(".doc-edge-target")!.textContent).toBe("Inventory the resources");
    expect(rows[0]!.getAttribute("href")).toBe("?view=doc&id=tasks%2Fa");
    expect(rows[1]!.querySelector(".doc-edge-target")!.textContent).toBe("Verify the npm package");
  });

  it("starts and stops listing as edits add and remove the last title lookup", async () => {
    const id = "tasks/src";
    const read = (body: string) => ({ doc: { id, frontmatter: { type: "Task" }, body }, version: body });
    const edge = "[contains](target.md)";
    vi.mocked(getDoc)
      .mockResolvedValueOnce(read("See " + edge + "."))
      .mockResolvedValueOnce(read(edge))
      .mockResolvedValueOnce(read(edge))
      .mockResolvedValue(read("No links."));
    vi.mocked(getLinkTitles)
      .mockResolvedValueOnce([["tasks/target", "Original"]])
      .mockResolvedValue([["tasks/target", "Renamed"]]);

    await render(id);
    expect(getLinkTitles).not.toHaveBeenCalled();
    await resync();
    expect(container.querySelector(".doc-edge-target")?.textContent).toBe("Original");
    await resync();
    expect(container.querySelector(".doc-edge-target")?.textContent).toBe("Renamed");
    await resync();
    expect(container.querySelector(".doc-body")?.textContent).toBe("No links.");

    vi.mocked(getLinkTitles).mockClear();
    await resync();
    expect(getLinkTitles).not.toHaveBeenCalled();
  });

  it("an inline edge row falls back to the target id when no title is known, and still routes there (dangling target)", async () => {
    vi.mocked(getDoc).mockImplementation(async (id: string) => {
      if (id === "tasks/src") {
        return { doc: { id, frontmatter: { type: "Task", title: "Src" }, body: "[contains](../tasks/ghost.md)" }, version: "v1" };
      }
      throw new ApiError(404, "NOT_FOUND", "no such doc");
    });
    vi.mocked(getLinkTitles).mockResolvedValue([]); // ghost has no head → no title

    await render("tasks/src");
    const row = container.querySelector(".doc-body .doc-edge-row") as HTMLAnchorElement;
    expect(row, "the dangling target still renders as an edge row").toBeTruthy();
    expect(row.querySelector(".doc-edge-target")!.textContent).toBe("tasks/ghost");
    expect(row.getAttribute("href")).toBe("?view=doc&id=tasks%2Fghost");
  });

  it("an inline concept link EMBEDDED in a sentence renders as prose, not an edge row", async () => {
    vi.mocked(getDoc).mockResolvedValue({
      doc: { id: "docs/x", frontmatter: { type: "Doc", title: "X" }, body: "The archive [contains](../refs/history.md) the history." },
      version: "v1",
    });
    await render("docs/x");
    expect(container.querySelector(".doc-edge-list")).toBeNull();
    expect(container.querySelector(".doc-body")!.textContent).toBe("The archive contains the history.");
    expect(container.querySelector(".doc-body a")!.getAttribute("href")).toBe("?view=doc&id=refs%2Fhistory");
  });

  it("opens https links in a new tab, keeps other targets as text, and routes concept links in-app", async () => {
    vi.mocked(getDoc).mockResolvedValue({
      doc: {
        id: "notes/links",
        frontmatter: { type: "Doc", title: "Links" },
        body: [
          "[web](https://example.com/spec#top) and https://example.com/bare.",
          "[plain](http://example.com/) [script](javascript:alert(1)) [cased](JaVaScRiPt:alert(1)) [data](data:text/html,x)",
          "[creds](https://user:pw@example.com/) [relative](//example.com/x) [mail](mailto:a@example.com)",
          "The archive [contains](../refs/history.md) the history.",
        ].join("\n\n"),
      },
      version: "v1",
    });
    await render("notes/links");
    const body = container.querySelector(".doc-body")!;

    const external = [...body.querySelectorAll("a.doc-link-external")];
    expect(external.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/spec#top",
      "https://example.com/bare",
    ]);
    for (const anchor of external) {
      expect(anchor.getAttribute("target")).toBe("_blank");
      expect(anchor.getAttribute("rel")).toBe("noopener noreferrer");
    }

    const inert = [...body.querySelectorAll(".doc-link-inert")].map((el) => el.textContent);
    expect(inert).toEqual(["plain", "script", "cased", "data", "creds", "relative", "mail"]);
    expect(body.querySelectorAll("a")).toHaveLength(3);

    const concept = body.querySelector<HTMLAnchorElement>('a[href="?view=doc&id=refs%2Fhistory"]')!;
    expect(concept.getAttribute("target")).toBeNull();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      concept.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(window.location.search).toContain("view=doc");
    expect(new URLSearchParams(window.location.search).get("id")).toBe("refs/history");
  });

  it("a doc with no body edges and no backlinks shows the quiet Cited-by empty state", async () => {
    vi.mocked(getDoc).mockResolvedValue({ doc: { id: "notes/lonely", frontmatter: { type: "Context Note", title: "Lonely" }, body: "" }, version: "v1" });
    vi.mocked(fetchEdges).mockResolvedValue([]);
    await render("notes/lonely");
    expect(getLinkTitles).not.toHaveBeenCalled();
    expect(container.querySelector(".doc-links")).toBeNull();
    expect(container.querySelector(".doc-edge-list")).toBeNull();
    expect(container.querySelector(".doc-backlinks-empty")!.textContent).toBe("Nothing cites this doc yet.");
  });
});
