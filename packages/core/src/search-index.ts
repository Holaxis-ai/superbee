/**
 * `@superbee/core/search-index`: a local search index kept on disk, Node only. `openLocalSearchIndex`
 * returns a `SearchSource` for `@superbee/core/search`'s engine, backed by `node:sqlite` with FTS5,
 * whose answers equal the in-memory source's on the same corpus without its corpus-size limits. The
 * same file keeps the bundle's links: its `edgeSource()` is a Core `EdgeSource` whose answers equal
 * the in-memory link read's on the same folder.
 */
export {
  LocalSearchIndexUnavailableError,
  localSearchIndexFileKey,
  openLocalSearchIndex,
  enableLocalCatalog,
  localCatalogReader,
  localCatalogProjection,
  type LocalSearchIndexOptionsV1,
  type LocalSearchIndexUnavailableReason,
  type LocalSearchIndexV1,
} from "./local-search-index.js";
