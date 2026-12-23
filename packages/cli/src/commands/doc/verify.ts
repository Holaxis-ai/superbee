import { renderUsage } from "../../output.js";
// `doc verify <id>` — append one OKF verification event (`verified[]: { by, at }`) naming the
// resolved actor as the verifier, and report the derived trust tier (SPEC 5.2, 5.3).
//
// Verification is deliberately NOT a content change: the body and `generated` are preserved, so
// `generated.at` never advances and `generated.by` is never replaced by a verifier. Core's
// meaningful-change comparator already excludes `verified` from that judgment; this verb relies on
// it rather than re-deriving it. Storage attribution (`superbee_updated_by`) still records who
// wrote the revision, exactly as `doc update` does.
//
// The write runs `documents.verify.v1` (`runVerify`): the resolved actor is this door's identity
// and `--at` its clock, never operation input. Like every write, the result must satisfy
// its Kind, or nothing is written.
import { parseArgs } from "node:util";
import {
  isOkfActor,
  latestVerifiedAt,
  parseIsoInstant,
  readBundleEdition,
  loadKinds,
  supportedEditionsText,
  supportsEdition,
  verificationEvents,
  type Version,
} from "@superbee/core";
import {
  assertResolvedLocalRouteIdentity,
  boardAttributionForRoute,
  resolveLocalBundleRoute,
} from "../../bundle.js";
import { parseLeafOrUsage } from "../../args.js";
import { CLI_LEAVES } from "../../command-spec.js";
import { CliError } from "../../errors.js";
import { render, resolveMode } from "../../output.js";
import { cliInvocation } from "../../invocation.js";
import { firePostPersist, mutationCliError, runVerify } from "../../mutate.js";
import { boardPostPersistHook } from "../../board-attribution.js";
import { resolveActor } from "../../actor.js";
import { actorRefusal } from "../../actor-guidance.js";
import { conceptIdFromCliArgument, resolveConceptIdCliArgument } from "../../concept-id.js";
import { DOC_VERIFY_USAGE, type DocCliDeps } from "./common.js";
import { commandToken } from "../../command-text.js";

export async function docVerify(argv: string[], deps: Partial<DocCliDeps>): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));

  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          at: { type: "string" },
          dir: { type: "string" },
          "expected-version": { type: "string" },
          actor: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.docVerify,
  );
  if (values.help) {
    stdout(renderUsage(DOC_VERIFY_USAGE));
    return;
  }

  const rawId = positionals[0]?.trim();
  if (!rawId) {
    throw new CliError("USAGE", "doc verify requires a concept <id> positional", {
      help: `${cliInvocation()} doc verify <id> --actor human:<id>`,
    });
  }
  let id = conceptIdFromCliArgument(rawId);
  const actorHelp = `${cliInvocation()} doc verify ${commandToken(id)} --actor human:<id>`;

  // Same guard as `doc update`/`doc delete`: a PRESENT-but-blank token is a USAGE error, never a
  // silent downgrade from compare-and-swap to a retrying write.
  const expectedVersion = values["expected-version"];
  if (expectedVersion !== undefined && expectedVersion.trim() === "") {
    throw new CliError(
      "USAGE",
      "--expected-version was given an empty value — pass a real version token (from a prior read/write receipt) or omit the flag for a normal (retrying) verification.",
      { help: `${cliInvocation()} doc verify ${commandToken(id)} --expected-version <v>` },
    );
  }

  // The verifier IS the resolved actor. Unlike every other verb, an unattributed verification has
  // no meaning (there is nobody to record), so the absence is a refusal rather than a fallback.
  const actor = resolveActor(values.actor, { help: actorHelp });
  if (actor === undefined) {
    throw new CliError(
      "USAGE",
      "doc verify records the resolved actor as the verifier — pass --actor <actor> or set SUPERBEE_ACTOR.",
      { help: actorHelp },
    );
  }

  const route = await resolveLocalBundleRoute(values.dir);
  const bundle = route.bundle;
  await assertResolvedLocalRouteIdentity(route);
  id = await resolveConceptIdCliArgument(bundle, rawId);
  const mode = resolveMode(values);

  // `verified` is an OKF v0.2 trust family (SPEC 5.2). A v0.1 bundle records free-form actors
  // that no consumer can classify, so a verification there would be a signal nobody can read.
  const okfVersion = await readBundleEdition(bundle);
  if (!supportsEdition("verification", okfVersion)) {
    throw new CliError(
      "USAGE",
      `doc verify requires OKF ${supportedEditionsText("verification", "or", "v")}; this bundle declares OKF ${okfVersion}. Verification events and trust tiers are not defined for that edition.`,
      { help: `${cliInvocation()} status --dir <path>` },
    );
  }

  // After the edition check, so a v0.1 bundle is told about the edition rather than "this v0.2
  // bundle refuses". Human-first: for a verifier the human reading is the one that changes the tier.
  if (!isOkfActor(actor, okfVersion)) {
    const refusal = actorRefusal(actor, { preferHuman: true, edition: okfVersion });
    throw new CliError("USAGE", `verifier ${refusal.message.replace(/^actor /, "")} Trust tiers key off the human: prefix.`, {
      help: refusal.help,
      details: { actor },
    });
  }

  // `--at` is the instant this door's clock gives the operation, stored as an ISO UTC instant. OKF 0.3
  // also takes a calendar date, read as UTC midnight. Core's strict parser, not Date.parse: a value
  // without a zone, or an impossible calendar date (2026-02-30), is refused, never guessed.
  let clock: Date | undefined;
  if (values.at !== undefined) {
    const raw = values.at.trim();
    const instant = okfVersion === "0.3" && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw;
    const ms = parseIsoInstant(instant);
    if (ms === null) {
      throw new CliError(
        "USAGE",
        okfVersion === "0.3"
          ? "--at must be a real calendar date (2026-09-07) or ISO-8601 date-time WITH a timezone designator (e.g. 2026-09-07T12:00:00Z or 2026-09-07T14:00:00+02:00); a zone-less or impossible value is refused"
          : "--at must be a real ISO-8601 date-time WITH a timezone designator (e.g. 2026-09-07T12:00:00Z or 2026-09-07T14:00:00+02:00); a date-only, zone-less, or impossible calendar value is refused",
        { help: `${cliInvocation()} doc verify ${commandToken(id)} --actor ${commandToken(actor)} --at <iso-8601>` },
      );
    }
    // The operation clock is a Date. Rounding can put a review before the edit it verifies.
    if (okfVersion === "0.3" && parseIsoInstant(instant, "ceil") !== ms) {
      throw new CliError("USAGE", "Document unchanged. Supply --at with millisecond precision or omit it to use the current clock.");
    }
    clock = new Date(ms);
  }

  const registry = await loadKinds(bundle, { okfVersion });
  if (route) await assertResolvedLocalRouteIdentity(route);
  let saved: Awaited<ReturnType<typeof runVerify>>;
  try {
    saved = await runVerify({
      bundle,
      id,
      registry,
      edition: okfVersion,
      actor,
      ...(expectedVersion === undefined ? {} : { expectedVersion: expectedVersion.trim() as Version }),
      ...(clock === undefined ? {} : { clock }),
    });
  } catch (error) {
    throw await mutationCliError(error, {
      bundle,
      id,
      mode: "patch",
      registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      strictWrite: true,
      errors: {
        notFound: () =>
          new CliError("NOT_FOUND", `no concept document at id '${id}'`, { help: `${cliInvocation()} list` }),
        staleHead: (err) =>
          new CliError(
            "STALE_HEAD",
            `'${id}' has moved since --expected-version ${commandToken(String(err.expected))} was read (current: ` +
              `${err.actual ?? "absent"}) — re-read and retry with the current version.`,
            { help: `${cliInvocation()} doc read ${commandToken(id)}`, details: { expected: err.expected, actual: err.actual } },
          ),
      },
    });
  }
  const { result, trust, verified } = saved;
  if (result.changed) await firePostPersist(boardPostPersistHook(route ? boardAttributionForRoute(route) : { kind: "none" }, actor));

  // The operation omits oversized instants from the wire. CLI output preserves their original spelling.
  const latest = verified.latestAt ?? latestVerifiedAt(verificationEvents(result.doc.frontmatter), okfVersion);
  const receipt: Record<string, unknown> = {
    doc: "verified",
    id: result.doc.id,
    type: result.doc.frontmatter.type,
    trust,
    verified: { count: verified.count, ...(latest === undefined ? {} : { latest_at: latest }) },
    changed: result.changed,
    version: result.version,
  };
  if (result.warnings.length > 0) receipt.warnings = result.warnings;
  receipt.help = [`${cliInvocation()} doc read ${commandToken(result.doc.id)}`];
  stdout(render(receipt, mode));
}
