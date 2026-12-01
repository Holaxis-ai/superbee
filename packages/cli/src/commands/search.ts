import { parseArgs } from "node:util";
import { SEARCH_LIMITS, validateSearchRequest, SearchBroadQueryError, SearchInputError, SearchLimitError } from "@superbee/core/search";
import { OperationRefusal, documentsSearch, runParsed } from "@superbee/operations";
import { openBundle } from "../bundle.js";
import { SearchCorpusTooLargeError, type LocalSearchDeps } from "../local-search.js";
import { cliOperationContext, localBundlePorts } from "../local-operations.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { CliError } from "../errors.js";
import { render, renderUsage, resolveMode } from "../output.js";
import { cliInvocation } from "../invocation.js";

export const SEARCH_USAGE = `superbee search — search the selected local bundle

Usage:
  superbee search <query> [--type <t>] [--tag <t>] [--prefix <p>] [--match auto|all|any]
    [--limit <1..50>] [--cursor <token>] [--facets type,tags] [--json] [--dir <path>]

Searches current local bytes, including unsent checkout edits. Default limit: 10.
Keeps a search index for each bundle in private Superbee state, never in the bundle; the first
search of a large bundle builds it and says so on stderr. The search-index folder there is derived,
grows with the number of bundles searched, and is safe to delete.
Unreadable documents are omitted; the first 20 are named under skipped and corpus.skipped counts
them all. Storage failures still stop the search.
Prefixes are literal canonical bundle-relative ID prefixes; a trailing / is allowed.
Use --cursor with the same query, filters and unchanged bundle to continue.
Read a full match with superbee doc read <id>.
`;
const OPTIONS = {
  type: { type: "string" }, tag: { type: "string" }, prefix: { type: "string" },
  match: { type: "string" }, limit: { type: "string" }, cursor: { type: "string" },
  facets: { type: "string" }, dir: { type: "string" },
  json: { type: "boolean" }, help: { type: "boolean", short: "h" },
} as const;

export async function search(argv: string[], deps: { stdout?: (s: string) => void; local?: LocalSearchDeps } = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));
  const { values, positionals } = parseLeafOrUsage(
    () => parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }),
    CLI_LEAVES.search, { optionNames: Object.keys(OPTIONS) },
  );
  if (values.help) { stdout(renderUsage(SEARCH_USAGE)); return; }
  try {
    const request = validateSearchRequest({
      query: positionals[0],
      ...(values.type === undefined ? {} : { type: values.type }),
      ...(values.tag === undefined ? {} : { tag: values.tag }),
      ...(values.prefix === undefined ? {} : { prefix: values.prefix }),
      ...(values.match === undefined ? {} : { match: values.match }),
      ...(values.limit === undefined ? {} : { limit: /^\d+$/.test(values.limit) ? Number(values.limit) : NaN }),
      ...(values.cursor === undefined ? {} : { cursor: values.cursor }),
      ...(values.facets === undefined ? {} : { facets: values.facets.split(",") }),
    });
    const { facets, ...requestFields } = request;
    const bundle = await openBundle(values.dir);
    // documents.search.v1 over the local ports: the same search `op run` and a local MCP server run.
    const ports = localBundlePorts(bundle, deps.local === undefined ? {} : { search: deps.local });
    let result;
    try {
      result = await runParsed(
        documentsSearch,
        ports,
        {
          ...requestFields,
          match: request.match ?? "auto",
          limit: request.limit ?? SEARCH_LIMITS.defaultRows,
          ...(facets === undefined ? {} : { facets: [...facets] }),
        },
        cliOperationContext(),
      );
    } catch (error) {
      // The operation refuses with Core's error as the cause; this command words Core's errors itself.
      throw error instanceof OperationRefusal && error.cause !== undefined ? error.cause : error;
    } finally {
      ports.close();
    }
    const cell = (s: string | undefined) => s && s.length > 80 ? `${s.slice(0, 80)}…` : s ?? "";
    stdout(render({
      count: result.total,
      docs: result.hits.map((hit) => ({ id: hit.id, type: cell(hit.type), title: cell(hit.title),
        score: hit.score, matched: hit.matchedTerms, excerpt: cell(hit.excerpt) })),
      ...(result.total > result.hits.length ? { shown: result.hits.length } : {}),
      ...(result.nextCursor ? { next_cursor: result.nextCursor } : {}),
      query: { match: result.query.effectiveMatch, fallback: result.query.fallbackUsed,
        ignored: result.query.ignoredTerms ?? [] },
      corpus: result.corpus,
      ...(result.skipped?.length ? { skipped: result.skipped } : {}),
      ...(result.facets ? { facets: result.facets } : {}),
      ...(result.guidance ? { guidance: result.guidance } : {}),
      help: `${cliInvocation()} doc read <id>`,
    }, resolveMode(values)));
  } catch (error) {
    // Only a refusal a different request can fix is USAGE. A too-broad query has its own code; a
    // corpus over the in-memory bounds (reached only when the disk index is unavailable) is no
    // usage error at all.
    if (error instanceof SearchBroadQueryError)
      throw new CliError("SEARCH_TOO_BROAD", error.message);
    if (error instanceof SearchCorpusTooLargeError)
      throw new CliError("SEARCH_TOO_LARGE", error.message, {
        details: { limit: error.limit, index: error.indexReason },
        ...(error.help === undefined ? {} : { help: error.help }),
      });
    if (error instanceof SearchInputError || error instanceof SearchLimitError)
      throw new CliError("USAGE", error.message, { help: `${cliInvocation()} search --help` });
    throw error;
  }
}
