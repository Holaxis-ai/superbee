export function installSearch(form, site) {
  const input = form.querySelector("input");
  const status = form.querySelector('[role="status"]');
  const list = form.querySelector("ol");
  let pending;
  function clear() {
    pending?.abort();
    status.textContent = "";
    list.replaceChildren();
  }
  form.addEventListener("input", clear);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clear();
    const query = input.value.trim();
    if (!query) return;
    pending = new AbortController();
    const { signal } = pending;
    status.textContent = "Searching…";
    try {
      const { run, page } = await site();
      if (signal.aborted) return;
      const answer = await run("documents.search.v1", { query }, signal);
      if (signal.aborted) return;
      if (!answer.ok) {
        if (answer.error.code === "invalid_input" || answer.error.code === "result_too_large") {
          status.textContent = "Try a few specific words.";
          return;
        }
        throw Error("Search failed");
      }
      const { hits, total, query: match } = answer.data;
      const count = total > hits.length ? `Showing ${hits.length} of ${total} results. Add words to narrow your search.`
        : total === 1 ? "1 result." : `${total} results.`;
      status.textContent = total ? (match.fallbackUsed ? "Partial matches. " : "") + count : "No matching pages.";
      for (const hit of hits) {
        const { title, url } = page(hit.id);
        const link = form.ownerDocument.createElement("a");
        link.href = url;
        link.textContent = title;
        const row = form.ownerDocument.createElement("li");
        row.append(link);
        if (hit.excerpt) row.append(" — ", hit.excerpt);
        list.append(row);
      }
    } catch {
      if (!signal.aborted) status.textContent = "Search is unavailable. Reload the page and try again.";
    }
  });
  form.hidden = false;
}
