import { tokenize } from "@superbee/core/search";
import { documentsRead, documentsSearch, runOperation } from "@superbee/operations";

const operations = new Map([documentsRead, documentsSearch].map((op) => [op.id, op]));

export function runtime(source) {
  async function run(id, input, signal = new AbortController().signal, pages) {
    const deadline = new Date(Date.now() + 10_000);
    const stop = new AbortController();
    const abort = () => stop.abort();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 10_000);
    try {
      const ports = source(stop.signal);
      const answer = await runOperation(operations.get(id), input, ports, { signal, deadline });
      if (answer.ok && pages) {
        for (const hit of answer.data.hits) pages.set(hit.id, ports.page(hit.id));
      }
      if (answer.error?.code === "internal_error" && ports.unavailable?.()) throw Error("Unavailable publication");
      return answer;
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      stop.abort();
    }
  }
  return { run, tokenize };
}
