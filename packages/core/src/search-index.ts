/**
 * `@superbee/core/search-index`: a local search index kept on disk, Node only. `openLocalSearchIndex`
 * returns a `SearchSource` for `@superbee/core/search`'s engine, backed by `node:sqlite` with FTS5,
 * whose answers equal the in-memory source's on the same corpus without its corpus-size limits.
 */
export {
  LocalSearchIndexUnavailableError,
  localSearchIndexFileKey,
  openLocalSearchIndex,
  type LocalSearchIndexOptionsV1,
  type LocalSearchIndexUnavailableReason,
  type LocalSearchIndexV1,
} from "./local-search-index.js";
