import type { Bundle } from "@superbee/core";
import { assertReadableConceptId } from "@superbee/core/engine";
import { MAX_RELATIONSHIP_PAGE_ROWS, relationshipPage } from "@superbee/core/relationships";
import type { ViewReaders } from "@superbee/view-runtime";
import { readLocalEdges } from "./local-operations.js";
import { localReader, type LocalSearchDeps } from "./local-search.js";

/** The metadata projection is read-only. Keep edge reads on the original store so they retain
 * its filesystem identity and guards. The host supplies its admitted edge operation. */
export function localViewReaders(
  bundle: Bundle,
  runEdges: ViewReaders["runEdges"],
  options: { search?: LocalSearchDeps; signal?: AbortSignal } = {},
): ViewReaders {
  return {
    bundle: localReader(bundle, options.search?.home),
    runEdges,
    // Views seek by full label key and report skipped documents, unlike the operation's wire reply.
    readRelationshipPage(documentId, after, skipped) {
      assertReadableConceptId(documentId);
      return readLocalEdges(bundle, skipped, edges => relationshipPage(edges, documentId, MAX_RELATIONSHIP_PAGE_ROWS, after), options);
    },
  };
}
