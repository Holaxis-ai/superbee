import { SEARCH_LIMITS, searchRowText, textVersion } from "@superbee/core/search";

// A direct read needs one directory bucket, never the full search metadata.
export function searchIndex(rows, catalog, sha, put) {
  const buckets = () => Array.from({ length: 64 }, () => Object.create(null));
  const ids = buckets();
  const postings = Object.create(null);
  const select = (buckets, key) => buckets[parseInt(sha(key).slice(7, 9), 16) % buckets.length];
  const metadata = rows.map((doc, ordinal) => {
    if (!doc.body.isWellFormed()) throw Error("Cannot publish searchable Markdown for " + doc.id);
    const label = [doc.id, doc.version, doc.frontmatter, catalog[ordinal].md, Buffer.byteLength(doc.body)];
    select(ids, doc.id)[doc.id] = label;
    const row = searchRowText(doc);
    if (row.bodyTermCount > SEARCH_LIMITS.maxTermsPerDocument) throw Error("Search limit exceeded at " + doc.id);
    const title = new Set(row.titleTerms.split(" "));
    const id = new Set(row.idTerms.split(" "));
    const body = new Map();
    for (const term of row.bodyTerms.split(" ")) body.set(term, (body.get(term) ?? 0) + 1);
    // Core caps occurrences and counts repeated label terms in the volume.
    for (const [term, instances] of row.instances) {
      const list = (postings[term] ??= [0]);
      list[0] += instances;
      list.push(ordinal, (title.has(term) ? 1 : 0) | (id.has(term) ? 2 : 0), body.get(term) ?? 0);
    }
    return [...label, row.idPhrase, row.titlePhrase];
  });
  const terms = buckets();
  for (const term in postings) select(terms, term)[term] = postings[term];
  function write(value) {
    const json = JSON.stringify(value);
    return [put(json, ".json"), Buffer.byteLength(json)];
  }
  return { text: textVersion(), metadata: write(metadata), ids: ids.map(write), terms: terms.map(write) };
}
