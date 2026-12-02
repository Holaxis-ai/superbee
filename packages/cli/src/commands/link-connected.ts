// `superbee link connected`: search, then follow links a few hops from the matches, in one read.
// It runs `documents.connected.v1` over the local ports, the same operation the local MCP app and
// `op run` run, so the answer is the operation's own.
import { parseArgs } from "node:util";
import { SearchBroadQueryError, SearchInputError, SearchLimitError } from "@superbee/core/search";
import { documentsConnected, runParsed } from "@superbee/operations";
import { parseLeafOrUsage } from "../args.js";
import { openBundle } from "../bundle.js";
import { CLI_LEAVES } from "../command-spec.js";
import { resolveConceptIdCliArgument } from "../concept-id.js";
import { CliError } from "../errors.js";
import { cliInvocation } from "../invocation.js";
import { cliOperationContext, localBundlePorts, operationFailure } from "../local-operations.js";
import { SearchCorpusTooLargeError, type LocalSearchDeps } from "../local-search.js";
import { render, renderUsage, resolveMode } from "../output.js";

export const LINK_CONNECTED_USAGE = `superbee link connected — find documents and what links connect to them, in one read

Usage:
  superbee link connected <query> [--hops <1..3>] [options]
  superbee link connected --id <id> [--hops <1..3>] [options]

Searches as 'superbee search' does and takes its 10 best matches (or starts from the one document
--id names), then follows links both ways, outgoing links and backlinks, up to --hops links from
each match (default 1). Answers the matches and the connected documents, nearest first, each once
with its id, type, title and path: the shortest chain of links from a match, each link with its
from, to, text and direction. No bodies: read the ones you need with 'superbee doc read <id>'.

At most 100 documents in all. more: true means more are connected than listed; lower --hops or
search more narrowly. Links to documents that do not exist, and into other bundles, are not
followed. In an OKF 0.3 bundle only documents with a type are linked.

Options:
  --id <id>            Start from this document instead of a search
  --hops <n>           How many links out to follow, 1 to 3 (default 1)
  --dir <path>         Bundle directory (default: discovered from the cwd)
  --json               Emit compact JSON instead of TOON
  -h, --help           Show this help

Examples:
  superbee link connected "roof replacement" --hops 2
  superbee link connected --id decisions/roof-replacement --hops 3
`;

const OPTIONS = {
  id: { type: "string" },
  hops: { type: "string" },
  dir: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export async function linkConnected(argv: string[], stdout: (s: string) => void, local: LocalSearchDeps = {}): Promise<void> {
  const { values, positionals } = parseLeafOrUsage(
    () => parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }),
    CLI_LEAVES.linkConnected,
    { optionNames: Object.keys(OPTIONS) },
  );
  if (values.help) {
    stdout(renderUsage(LINK_CONNECTED_USAGE));
    return;
  }
  const query = positionals[0];
  if ((query === undefined) === (values.id === undefined))
    throw new CliError("USAGE", "Give a search query or --id <id>, not both.", { help: `${cliInvocation()} link connected --help` });
  const bundle = await openBundle(values.dir);
  const documentId = values.id === undefined ? undefined : await resolveConceptIdCliArgument(bundle, values.id);
  const input = documentsConnected.input.safeParse({
    ...(query === undefined ? {} : { query }),
    ...(documentId === undefined ? {} : { documentId }),
    ...(values.hops === undefined ? {} : { hops: /^\d+$/.test(values.hops) ? Number(values.hops) : Number.NaN }),
  });
  if (!input.success) {
    const field = input.error.issues[0]?.path.join(".") || "input";
    throw new CliError("USAGE", `${field === "hops" ? "--hops must be 1, 2 or 3" : `${field} is not valid`}.`, {
      help: `${cliInvocation()} link connected --help`,
    });
  }
  const ports = localBundlePorts(bundle, { search: local });
  let answer;
  try {
    answer = await runParsed(documentsConnected, ports, input.data, cliOperationContext());
  } catch (error) {
    const failure = operationFailure(error);
    // Search's own failures are worded as 'superbee search' words them.
    if (failure instanceof SearchBroadQueryError) throw new CliError("SEARCH_TOO_BROAD", failure.message);
    if (failure instanceof SearchCorpusTooLargeError)
      throw new CliError("SEARCH_TOO_LARGE", failure.message, {
        details: { limit: failure.limit, index: failure.indexReason },
        ...(failure.help === undefined ? {} : { help: failure.help }),
      });
    if (failure instanceof SearchInputError || failure instanceof SearchLimitError)
      throw new CliError("USAGE", failure.message, { help: `${cliInvocation()} link connected --help` });
    throw failure;
  } finally {
    ports.close();
  }
  stdout(render({ ...answer, help: `${cliInvocation()} doc read <id>` }, resolveMode(values)));
}
