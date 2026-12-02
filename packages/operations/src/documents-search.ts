/** `documents.search.v1`: Core's search engine over the door's search source. */
import type { z } from "zod";
import { compareCodeUnits } from "@superbee/core/code-unit-order";
import {
  SearchInputError,
  SearchLimitError,
  searchDocuments,
  type SearchRequestV1,
  type SearchResultV1,
  type SearchSource,
  type SearchStopV1,
} from "@superbee/core/search";
import {
  SEARCH_MAX_OUTPUT_BYTES,
  SEARCH_MAX_SKIPPED,
  SEARCH_SKIPPED_REASON_CHARS,
  SEARCH_TOO_LARGE,
  documentsSearchContract,
} from "./documents-search-contract.js";
import { OperationRefusal, defineOperation, type OperationContext } from "./operation.js";
import { checkActive } from "./run.js";

export interface SearchPorts {
  /** Core's `SearchSource` over the corpus the caller may search. The source owns its index and
   * any bound on the corpus; one over its bound throws Core's `SearchLimitError`. */
  readonly search: SearchSource;
  /** What Core binds a cursor to besides the corpus, such as the bundle id, so a cursor never
   * crosses scopes. A door that narrows the source names the narrowing here too. */
  readonly searchScope?: string;
}

// The answer's envelope ({ok, operationId, data}) takes the rest of the bound.
const RESULT_BYTES = SEARCH_MAX_OUTPUT_BYTES - 256;

/** The source with its unreadable documents bounded before Core pages: the first
 * `SEARCH_MAX_SKIPPED` in code-unit id order, each reason cut to `SEARCH_SKIPPED_REASON_CHARS`.
 * Core then fits the page to the answer's budget with the bounded list in it, and the corpus
 * count still names them all. */
function boundedSkips(source: SearchSource): SearchSource {
  return {
    evidence: async (...args) => {
      const batch = await source.evidence(...args);
      if (!Array.isArray(batch?.skipped) || batch.skipped.length === 0) return batch;
      const skipped = [...batch.skipped]
        .sort((a, b) => compareCodeUnits(a.id, b.id))
        .slice(0, SEARCH_MAX_SKIPPED)
        .map(({ id, reason }) => ({ id, reason: reason.slice(0, SEARCH_SKIPPED_REASON_CHARS) }));
      return { ...batch, skipped };
    },
    text: (hits) => source.text(hits),
  };
}

/** Core's search over the door's source, its unreadable documents bounded, with Core's refusals
 * said as an operation's. `cause` keeps Core's error for a door in the same process; it never
 * reaches the answer. */
export async function runSearch(
  { search, searchScope }: SearchPorts,
  request: SearchRequestV1,
  context: OperationContext,
  maxResultBytes: number,
): Promise<SearchResultV1> {
  const stop: SearchStopV1 = { signal: context.signal, check: () => checkActive(context) };
  try {
    return await searchDocuments(boundedSkips(search), request, searchScope === undefined ? {} : { scope: searchScope }, stop, {
      maxResultBytes,
    });
  } catch (error) {
    if (error instanceof SearchLimitError)
      throw new OperationRefusal("result_too_large", SEARCH_TOO_LARGE, undefined, { cause: error });
    if (error instanceof SearchInputError) throw new OperationRefusal("invalid_input", undefined, undefined, { cause: error });
    throw error;
  }
}

export const documentsSearch = defineOperation(documentsSearchContract, async (ports: SearchPorts, input, context) => {
  const result = await runSearch(
    ports,
    {
      query: input.query,
      match: input.match,
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.tag === undefined ? {} : { tag: input.tag }),
      ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
      limit: input.limit,
      ...(input.excludeConventions === true ? { excludeConventions: true } : {}),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(input.facets === undefined ? {} : { facets: [...input.facets] }),
    },
    context,
    RESULT_BYTES,
  );
  // Core's result is the answer as it is, `skipped` included when the source left any out.
  return result as unknown as z.output<typeof documentsSearchContract.data>;
});
