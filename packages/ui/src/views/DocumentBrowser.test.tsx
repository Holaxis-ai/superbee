import { ReadTimeoutError } from "../api/read.js";
import { subscribeToChanges } from "../pages/pageEvents.js";
/** Browse ordering, paging, live query recovery and filtering. */
import { useListing } from "../query/useListing.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GROUP_CAP, GROUP_PAGE_SIZE, OWN_RECORDS_GROUP, prepareHome, type HomeListing } from "@superbee/ui-server/home";
import { DocumentBrowser } from "./DocumentBrowser.js";
import { queryClient as runtimeClient, POLL_INTERVAL_MS } from "../query/queryClient.js";
import { ListingChangedError, listHome } from "../api/client.js";
import { fetchKindContext } from "../api/pages.js";
import { navigate } from "../routing.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../api/client.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../api/client.js")>();
  return { ...original, listHome: vi.fn() };
});
vi.mock("../api/pages.js", () => ({ fetchKindContext: vi.fn(async () => ({ kinds: [] })) }));
vi.mock("../pages/pageEvents.js", () => ({
  subscribeToChanges: vi.fn(() => () => {}),
  subscribeToResync: vi.fn(() => () => {}),
}));
vi.mock("../routing.js", () => ({ navigate: vi.fn() }));

const head = (id: string, type: string, title: string, timestamp: string) => ({ id, version: "v1", frontmatter: { type, title, timestamp } });

// One Design, eight Tasks (to exercise the cap), two Context Notes (collapsed).
const HEADS = [
  head("designs/a", "Design", "The design", "2026-07-21T00:00:00Z"),
  ...Array.from({ length: 8 }, (_, i) => head(`tasks/t${i}`, "Task", `Task ${i}`, `2026-07-${10 + i}T00:00:00Z`)),
  head("notes/n1", "Context Note", "Note one", "2026-07-22T00:00:00Z"),
  head("notes/n2", "Context Note", "Note two", "2026-07-22T01:00:00Z"),
];
const home = prepareHome(HEADS);
const KINDS = [
  { id: "conventions/context-note", governs: "Context Note", title: "Context Note", fields: { required: [], optional: [], values: {} }, browseCollapsed: true },
];

describe("DocumentBrowser", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.mocked(listHome).mockReset();
    vi.mocked(listHome).mockImplementation(async (request) => home(request));
    vi.mocked(fetchKindContext).mockReset();
    vi.mocked(fetchKindContext).mockResolvedValue({ kinds: KINDS } as never);
    vi.mocked(navigate).mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function Browser() { return <DocumentBrowser {...useListing()} />; }

  async function render(): Promise<void> {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Browser />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 10; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
  }

  it.each(["before", "after"])("recovers a discovery timeout %s the live handoff without duplicating successful reads", async (when) => {
    let fail!: (error: Error) => void;
    vi.mocked(listHome).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await render();
    const notify = vi.mocked(subscribeToChanges).mock.calls.at(-1)![0];
    const ready = () => notify({ readerReset: true, docs: { changed: [], removed: [] }, blobs: { changed: [], removed: [] } });
    if (when === "after") await act(async () => ready());
    expect(listHome).toHaveBeenCalledOnce();
    await act(async () => { fail(new ReadTimeoutError()); });
    if (when === "before") await act(async () => ready());
    expect(listHome).toHaveBeenCalledTimes(2);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("The design");
    expect(fetchKindContext).toHaveBeenCalledOnce();
  });

  it("shows a failed refresh even with a prior empty listing and recovers on the next poll", async () => {
    vi.useFakeTimers();
    runtimeClient.clear();
    vi.mocked(listHome).mockResolvedValueOnce(prepareHome([])()).mockRejectedValueOnce(new ListingChangedError());
    try {
      await act(async () => root.render(<QueryClientProvider client={runtimeClient}><Browser /></QueryClientProvider>));
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1); });
      expect(listHome).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("No documents yet");
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
      expect(container.textContent).toContain("changed while loading");
      await act(async () => { await vi.advanceTimersByTimeAsync(2); });
      expect(listHome).toHaveBeenCalledTimes(3);
      expect(container.textContent).toContain("The design");
    } finally {
      runtimeClient.clear();
      vi.useRealTimers();
    }
  });

  it("recovers from a failed model and a temporary edition seen between identical scans", async () => {
    vi.useFakeTimers();
    runtimeClient.clear();
    vi.mocked(listHome).mockResolvedValue({ ...home({}), revision: "same" });
    vi.mocked(fetchKindContext).mockResolvedValueOnce({ kinds: [] })
      .mockResolvedValueOnce({ kinds: [], okfVersion: "0.3" })
      .mockResolvedValue({ kinds: [], okfVersion: "0.2" });
    try {
      await act(async () => root.render(<QueryClientProvider client={runtimeClient}><Browser /></QueryClientProvider>));
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3); });
      expect(fetchKindContext).toHaveBeenCalledTimes(2);
      expect(runtimeClient.getQueryData(["kinds"])).toMatchObject({ okfVersion: "0.3" });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(runtimeClient.getQueryData(["kinds"])).toMatchObject({ okfVersion: "0.2" });
    } finally {
      runtimeClient.clear();
      vi.useRealTimers();
    }
  });

  const groupByKind = (kind: string): HTMLElement =>
    [...container.querySelectorAll(".browse-group")].find((g) => g.querySelector(".browse-group-kind")?.textContent === kind) as HTMLElement;

  it("reports the full number of unreadable documents with a bounded sample", async () => {
    const skipped = Array.from({ length: 25 }, (_, i) => ({ id: "tasks/bad-" + i, reason: "bad indentation" }));
    vi.mocked(listHome).mockResolvedValue(prepareHome(HEADS, skipped)());
    await render();
    expect(container.textContent).toContain("25 documents could not be read");
    expect(container.textContent).toContain("Showing the first 20");
    expect(container.textContent).not.toContain("tasks/bad-24");
  });

  it("names a document the listing skipped for invalid frontmatter, above the rest of the bundle", async () => {
    vi.mocked(listHome).mockResolvedValue({
      ...home({}),
      skipped: [{ id: "tasks/broken", reason: "bad indentation of a mapping entry" }],
    });
    await render();
    const alert = container.querySelector(".browse-unreadable")!;
    expect(alert.textContent).toContain("1 document could not be read");
    expect(alert.textContent).toContain("tasks/broken: bad indentation of a mapping entry");
    expect(alert.textContent).toContain("fix the YAML");
    expect(groupByKind("Task").querySelector(".browse-count")!.textContent).toBe("8");
  });

  it("names a document the host denied reading without YAML advice that cannot fix it", async () => {
    vi.mocked(listHome).mockResolvedValue({
      ...home({}),
      skipped: [{ id: "tasks/locked", reason: "permission denied (EACCES)" }],
    });
    await render();
    const alert = container.querySelector(".browse-unreadable")!;
    expect(alert.textContent).toContain("1 document could not be read and is left out below.");
    expect(alert.textContent).toContain("tasks/locked: permission denied (EACCES)");
    expect(alert.textContent).not.toContain("YAML");
    expect(groupByKind("Task").querySelector(".browse-count")!.textContent).toBe("8");
  });

  it("orders by total size, then collapsed kinds, then own records, counting only user documents", async () => {
    const heads = [
      ...HEADS,
      ...Array.from({ length: 7 }, (_, i) => head(`articles/${i}`, "Article", "Article", "")),
      head("docs/bundle", "Bundle Name", "My bundle", ""),
    ];
    vi.mocked(listHome).mockResolvedValue(prepareHome(heads)({}));
    await render();
    expect([...container.querySelectorAll(".browse-group-kind")].map((node) => node.textContent))
      .toEqual(["Task", "Article", "Design", "Context Note", OWN_RECORDS_GROUP]);
    expect(container.querySelector(".browse-filter")?.getAttribute("placeholder")).toContain("18 documents");
    expect(groupByKind(OWN_RECORDS_GROUP).querySelector(".browse-row")).toBeNull();
    const task = groupByKind("Task");
    expect(task.querySelector(".browse-count")!.textContent).toBe("8");
    expect(task.querySelectorAll(".browse-row").length).toBeGreaterThan(0); // expanded → rows visible
    const notes = groupByKind("Context Note");
    expect(notes.querySelector(".browse-count")!.textContent).toBe("2");
    expect(notes.querySelectorAll(".browse-row")).toHaveLength(0); // collapsed → no rows until opened
    expect(notes.querySelector(".browse-group-head")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("clicking a collapsed group's header opens it", async () => {
    await render();
    const notes = groupByKind("Context Note");
    await act(async () => (notes.querySelector(".browse-group-head") as HTMLButtonElement).click());
    expect(notes.querySelectorAll(".browse-row")).toHaveLength(2);
  });

  it("an expanded group caps at GROUP_CAP with a 'show all N'; clicking shows all", async () => {
    await render();
    const task = groupByKind("Task");
    expect(task.querySelectorAll(".browse-row")).toHaveLength(GROUP_CAP); // 6 of 8
    const showAll = task.querySelector(".browse-show-all") as HTMLButtonElement;
    expect(showAll.textContent).toContain("show all 8");
    await click(showAll);
    expect(task.querySelectorAll(".browse-row")).toHaveLength(8);
  });

  async function click(button: HTMLButtonElement) {
    await act(async () => button.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  it("pages just the selected kind in both directions, reverting the previous group to its preview", async () => {
    const heads = [
      ...HEADS,
      ...Array.from({ length: GROUP_PAGE_SIZE + 1 }, (_, i) => head(`docs/${i}`, "Doc", `D${i}`, "")),
    ];
    vi.mocked(listHome).mockImplementation(async (request) => prepareHome(heads)(request));
    await render();
    const docs = groupByKind("Doc");
    const heading = docs.querySelector<HTMLButtonElement>(".browse-group-head")!;
    heading.scrollIntoView = vi.fn();
    const page = () => click(docs.querySelector<HTMLButtonElement>(".browse-show-all")!);
    await page();
    expect(docs.querySelectorAll(".browse-row")).toHaveLength(GROUP_PAGE_SIZE);
    const first = docs.querySelector(".browse-row")?.textContent;
    vi.mocked(heading.scrollIntoView).mockClear();
    await page();
    expect(document.activeElement).toBe(heading);
    expect(heading.scrollIntoView).toHaveBeenCalled();
    expect(docs.querySelectorAll(".browse-row")).toHaveLength(1);
    expect(docs.querySelector(".browse-row")?.textContent).not.toBe(first);
    await page();
    expect(docs.querySelector(".browse-row")?.textContent).toBe(first);
    await click(groupByKind("Task").querySelector<HTMLButtonElement>(".browse-show-all")!);
    expect(docs.querySelectorAll(".browse-row")).toHaveLength(GROUP_CAP);
    expect(groupByKind("Task").querySelectorAll(".browse-row")).toHaveLength(8);
  });

  it("debounces filters across all documents, keeps focus and rejects late results", async () => {
    await render();
    const filter = container.querySelector<HTMLInputElement>(".browse-filter")!;
    filter.focus();
    const type = async (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, text);
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    let finish!: (response: HomeListing) => void;
    vi.mocked(listHome).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    vi.useFakeTimers();
    const advance = async () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
    try {
      await type("n");
      await type("note");
      await advance();
      expect(listHome).toHaveBeenCalledTimes(2);
      expect(listHome).toHaveBeenLastCalledWith({ filter: "note" }, undefined, expect.any(Function));
      expect(document.activeElement).toBe(filter);
      await type("Task 0"); // outside the preview
      await advance();
      await advance();
      expect(container.querySelector(".browse-results .browse-title")?.textContent).toBe("Task 0");
      await act(async () => finish(home({ filter: "note" })));
      await advance();
      expect(container.querySelector(".browse-results-count")?.textContent).toBe("1 match");
      await type("note");
      expect(container.querySelector(".browse-results")).toBeNull();
      await advance();
      await advance();
      expect(container.querySelectorAll(".browse-results .browse-row")).toHaveLength(2);
      expect(container.querySelector(".browse-groups")).toBeNull();
      await type("");
      await advance();
      expect(groupByKind("Task").querySelectorAll(".browse-row")).toHaveLength(GROUP_CAP);
      expect(document.activeElement).toBe(filter);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the kinds registry before rendering groups — collapse state must be known first (F1)", async () => {
    // Heads resolve but kinds is still pending: rendering groups now would open a browse_collapsed
    // kind (empty collapsed set). The browser must show loading until kinds lands.
    vi.mocked(fetchKindContext).mockReturnValue(new Promise(() => {}) as never); // never resolves
    await render();
    expect(container.querySelector(".browse-groups")).toBeNull();
    expect(container.textContent).toContain("Loading documents");
  });

  it("clicking a row navigates to the doc reader", async () => {
    await render();
    const firstRow = groupByKind("Design").querySelector(".browse-row") as HTMLButtonElement;
    await act(async () => firstRow.click());
    expect(navigate).toHaveBeenCalledWith({ view: "doc", id: "designs/a" });
  });
});
