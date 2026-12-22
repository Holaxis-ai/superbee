import { memorySearchSource, tokenize } from "@superbee/core/search";
import { documentsRead, documentsSearch, runOperation } from "@superbee/operations";

export function open(documents, key) {
  const rows = new Map(documents.map(({ version, ...doc }) => [doc.id, { doc, version }]));
  const store = {
    async read(id) {
      if (rows.has(id)) return rows.get(id);
      throw Object.assign(new Error("Unknown page"), { code: "ENOENT" });
    },
  };
  let search;
  const ports = {
    store,
    get search() {
      return (search ??= memorySearchSource(documents, { key }));
    },
  };
  const operations = new Map([documentsRead, documentsSearch].map((op) => [op.id, op]));
  const run = (id, input, signal) =>
    runOperation(operations.get(id), input, ports, {
      signal,
      deadline: new Date(Date.now() + 10_000),
    });
  return { run, tokenize, page: (id) => rows.get(id).doc };
}
