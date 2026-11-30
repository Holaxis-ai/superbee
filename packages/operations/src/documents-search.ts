/** `documents.search.v1`: Core's search engine over the door's search source. */
import type { z } from "zod";
import {
  SearchInputError,
  SearchLimitError,
  searchDocuments,
  type SearchSource,
  type SearchStopV1,
} from "@superbee/core/search";
import { SEARCH_MAX_OUTPUT_BYTES, SEARCH_TOO_LARGE, documentsSearchContract } from "./documents-search-contract.js";
import { OperationRefusal, defineOperation } from "./operation.js";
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

export const documentsSearch = defineOperation(
  documentsSearchContract,
  async ({ search, searchScope }: SearchPorts, input, context) => {
    const stop: SearchStopV1 = { signal: context.signal, check: () => checkActive(context) };
    try {
      const result = await searchDocuments(
        search,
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
        searchScope === undefined ? {} : { scope: searchScope },
        stop,
        { maxResultBytes: RESULT_BYTES },
      );
      // Unreadable documents are left out of search; query is what names them. Any other key the
      // contract does not name still fails the seal.
      const { skipped: _skipped, ...answer } = result;
      return answer as unknown as z.output<typeof documentsSearchContract.data>;
    } catch (error) {
      if (error instanceof SearchLimitError) throw new OperationRefusal("result_too_large", SEARCH_TOO_LARGE);
      if (error instanceof SearchInputError) throw new OperationRefusal("invalid_input");
      throw error;
    }
  },
);
