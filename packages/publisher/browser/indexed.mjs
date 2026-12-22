import { textVersion } from "@superbee/core/search";
import { readBoundedResponseBytes } from "./verify.ts";
import { runtime } from "./runtime.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sha = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const hex = (hash) => Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join("");

async function parallel(items, read) {
  const entries = items.entries();
  const values = [];
  async function worker() {
    for (const [i, item] of entries) values[i] = await read(item);
  }
  await Promise.all(Array.from({ length: Math.min(items.length, 6) }, worker));
  return values;
}

export function open(index, key) {
  // Only retain completed, verified immutable buckets across requests. Hit
  // text, labels and cancellation belong to the individual operation.
  const cache = new Map();
  let retained = 0;
  return runtime((signal) => {
    const pages = new Map();
    let unavailable = false;
    const labels = new Map();
    const pending = new Map();
    async function verified(read) {
      try {
        return await read();
      } catch (error) {
        unavailable = true;
        throw error;
      }
    }
    async function bytes(url, size, cache) {
      if (signal.aborted) throw Error("Request stopped");
      const res = await fetch(url, { signal, cache, redirect: "error", credentials: "omit", mode: "same-origin" });
      if (!res.ok) throw Error("Missing publication asset");
      const result = await readBoundedResponseBytes(res, size);
      if (result.length !== size) throw Error("Incomplete publication asset");
      return result;
    }
    async function load([url, size]) {
      if (cache.has(url)) return cache.get(url).value;
      const data = await bytes(url, size, "default");
      if (!url.endsWith("/" + hex(await sha(data)) + ".json")) throw Error("Publication index changed");
      const value = JSON.parse(decoder.decode(data));
      if (!cache.has(url)) {
        cache.set(url, { size, value });
        retained += size;
        while (retained > 16 * 1024 * 1024) {
          const oldest = cache.keys().next().value;
          retained -= cache.get(oldest).size;
          cache.delete(oldest);
        }
      }
      return value;
    }
    async function lookup(buckets, name) {
      const hash = await sha(encoder.encode(name));
      const entry = buckets[hash[0] % buckets.length];
      if (!pending.has(entry)) pending.set(entry, load(entry));
      const bucket = await pending.get(entry);
      return Object.hasOwn(bucket, name) ? bucket[name] : undefined;
    }
    async function document([id, version, frontmatter, url, size]) {
      const body = decoder.decode(await bytes(url, size, "no-cache"));
      const doc = { id, frontmatter, body };
      if ("sha256:" + hex(await sha(encoder.encode(JSON.stringify(doc)))) !== version)
        throw Error("Publication page changed");
      return { doc, version };
    }
    const store = {
      async read(id) {
        const entry = await verified(() => lookup(index.ids, id));
        if (!entry) throw Object.assign(Error("Unknown page"), { code: "ENOENT" });
        return verified(() => document(entry));
      },
    };
    const search = {
      async evidence(terms, filters, bounds, stop) {
        const [rows, lists] = await verified(() => {
          if (index.text !== textVersion()) throw Error("Incompatible search text");
          return Promise.all([
            load(index.metadata),
            parallel(terms, (term) => lookup(index.terms, term)),
          ]);
        });
        stop?.check?.();
        const size = { documents: rows.length, indexed: rows.length, skipped: 0, reindexPending: 0 };
        const volume = lists.reduce((sum, list) => sum + (list?.[0] ?? 0), 0);
        const batch = { key, size, volume, documents: [] };
        if (volume > bounds.maxInstances || filters.type !== undefined || filters.tag !== undefined) return batch;
        const found = new Map();
        for (const [i, list] of lists.entries()) {
          if (!list) continue;
          for (let p = 1; p < list.length; p += 3) {
            if ((p & 511) === 1) stop?.check?.();
            const row = rows[list[p]];
            const [id, version, { title }, , , idPhrase, titlePhrase] = row;
            if (filters.prefix !== undefined && !id.startsWith(filters.prefix)) continue;
            let hit = found.get(id);
            if (!hit) {
              labels.set(id, row);
              hit = { id, version, title, idPhrase, titlePhrase, tags: [], terms: new Map() };
              found.set(id, hit);
              batch.documents.push(hit);
            }
            const fields = [];
            if (list[p + 1] & 1) fields.push("title");
            if (list[p + 1] & 2) fields.push("id");
            const bodyOccurrences = list[p + 2];
            if (bodyOccurrences) fields.push("body");
            hit.terms.set(terms[i], { fields, bodyOccurrences });
          }
        }
        return batch;
      },
      async text(hits) {
        const entries = await parallel(hits, async ({ id }) => {
          const { doc } = await verified(() => document(labels.get(id)));
          pages.set(id, doc);
          return [id, { body: doc.body, description: "" }];
        });
        return new Map(entries);
      },
    };
    return { store, search, page: (id) => pages.get(id), unavailable: () => unavailable };
  });
}
