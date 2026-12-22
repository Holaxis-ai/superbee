function readerExcerpt({ excerpt, matchedTerms }, body, tokenize) {
  if (!excerpt.includes("# ") && !excerpt.includes("](")) return excerpt;

  // Core folds whitespace. Locate the excerpt on the published lines so
  // inline "#" characters survive and a window can start inside code.
  const lines = body.replace(/\s+/gu, (space) => /[\r\n]/.test(space) ? "\n" : " ");
  const start = lines.replaceAll("\n", " ").indexOf(excerpt);
  if (start < 0) return excerpt;

  // Once code might begin, leave the rest literal. The window need not
  // contain both delimiters, and only the publication renderer parses Markdown.
  const code = body.search(/`|~~~|^(?: {4}| {0,3}\t)/m);
  const end = code < 0 ? excerpt.length : Math.max(0, body.slice(0, code).replace(/\s+/gu, " ").length - start);
  const prose = excerpt.slice(0, end).replace(/#{1,6} /g, (marker, offset) => {
    const at = start + offset;
    return at === 0 || lines[at - 1] === "\n" ? "" : marker;
  });

  // Shorten only complete inline links. A destination or title can itself
  // contain a search term, in which case keep it visible.
  const link = /(?<!\\)\[([^\[\]]+)\]\(([^()\s]+(?:\([^()]*\)[^()\s]*)*(?: "[^"]*"| '[^']*')?)\)/gu;
  return prose.replace(link, (_, label, target) => {
    const terms = tokenize(target);
    const visible = tokenize(label);
    const keep = matchedTerms.some(({ term }) => terms.includes(term) && !visible.includes(term));
    return keep ? label + " (" + target + ")" : label;
  }) + excerpt.slice(end);
}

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
      const { run, tokenize } = await site();
      if (signal.aborted) return;
      const pages = new Map();
      const answer = await run("documents.search.v1", { query }, signal, pages);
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
        const { frontmatter: { title, url }, body } = pages.get(hit.id);
        const link = form.ownerDocument.createElement("a");
        link.href = url;
        link.textContent = title;
        const row = form.ownerDocument.createElement("li");
        row.append(link);
        if (hit.excerpt) row.append(" — ", readerExcerpt(hit, body, tokenize));
        list.append(row);
      }
    } catch {
      if (!signal.aborted) status.textContent = "Search is unavailable. Reload the page and try again.";
    }
  });
  form.hidden = false;
}
