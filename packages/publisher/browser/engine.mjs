import { memorySearchSource } from "@superbee/core/search";
import { runtime } from "./runtime.mjs";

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
    page: (id) => rows.get(id).doc,
    get search() {
      return (search ??= memorySearchSource(documents, { key }));
    },
  };
  return runtime(() => ports);
}
