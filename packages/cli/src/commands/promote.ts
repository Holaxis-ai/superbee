import { defaultHostedAuthDeps } from "../hosted-auth/session.js";
import type { HostedSyncDeps } from "../hosted/sync.js";
import { homedir } from "node:os";
import { admitOfflineBlob } from "../hosted/blob-sync.js";
import { renderUsage } from "../output.js";
// `superbee promote <file> --doc-key <key>` — the out-of-band byte-IN channel: move a local
// file's bytes into the store WITHOUT the content ever entering the model context window (the
// reverse of `doc read --out`; the write-side counterpart to `pull`).
//
// ROUTES BY TARGET (A6, confirmed sound in rev5): a `--doc-key` ending `.md` — checked
// CASE-INSENSITIVELY, B6 (`report.MD` must route the same as `report.md`, or it would collide with
// the blob-layer's own `.md` rejection and silently miss the concept-document namespace entirely)
// — is a DOC: the FILE is parsed with core's ONE frontmatter parser (`parseMarkdown`) and written
// with the shared write operations, `documents.create.v1` or `documents.replace.v1` (doc id = the
// key minus `.md`, via `conceptIdFromPath` — reserved-filename rejection and the OKF non-empty-`type`
// rule come from the operations, no reimplementation here). Like every write, it is validated
// strictly against its Kind. The file's managed frontmatter (clocks, attribution, verification) is
// left out: the operations set it. Every OTHER key routes through
// `writeBlob` (opaque bytes + a content-type, never parsed). `--content-type` with a `.md` key is a
// USAGE error (I9) — content-type is a blob-route-only concept; A11: the doc route passes through
// the FILE's OWN content fields; operational attribution uses the shared actor policy.
//
// CAS (I9): promote v1 supports token-CAS ONLY via `--expected-version <token>`. Omitting it does
// NOT mean "unconditional overwrite" — it means EXPECT-ABSENT CREATE (`expectedVersion: null`, the
// SAME create-only discipline `new` uses for kind instances): the write succeeds only if `--doc-key`
// does not yet exist. Updating an EXISTING target always requires the CAS token from a prior
// `pull`/`promote` receipt — never a silent last-writer-wins clobber. A8b/c: a stale/mismatched
// token is a CONFLICT (exit 5) whose envelope carries the CURRENT version, so the losing editor can
// re-`pull` -> re-apply -> re-`promote` without a second discovery round trip.
//
// The doc route is a WHOLE-BODY replace, so it carries the same two body-replace guards as `doc
// write`/`doc update` — the replace operation enforces them; this verb only declares its opt-outs. Promoting a file whose bytes are a `doc read` body preview over
// an EXISTING doc is refused unless `--accept-truncated-body` opts in, and a promote that would drop
// an outbound cross-link the stored body carried is refused unless `--replace-links` opts in. The
// pull -> edit -> promote loop therefore behaves exactly like read -> edit -> `doc update
// --body-file`: a deliberate link removal in the edited file is stated once, on the command.
//
// A6/A9 context: for a LOCAL `--dir` bundle this is a convenience only — the files ARE the store
// (local-first) — but routing a `.md` file through the engine still doubles as IMPORT+NORMALIZE
// (frontmatter key order, edition-aware metadata policy, kind validation),
// exactly as `doc write` would. Principle: commands are the control channel, files are the content
// channel.
import { parseArgs } from "node:util";
import {
  writeBlob,
  parseMarkdown,
  conceptIdFromPath,
  loadKinds,
  resolveContentType,
  BodyReplaceError,
  DocumentNotFoundError,
  KindConformanceError,
  VersionConflict,
  type Bundle,
  type ConceptId,
  type Frontmatter,
  type KindRegistry,
} from "@superbee/core";
import { MANAGED_FIELDS } from "@superbee/operations";
import { openBundle } from "../bundle.js";
import { CliError, classifyBundleError } from "../errors.js";
import { parseLeafOrUsage } from "../args.js";
import { CLI_LEAVES } from "../command-spec.js";
import { render, resolveMode, type OutputMode } from "../output.js";
import { cliInvocation } from "../invocation.js";
import { readExternalFileBytes, readExternalTextFile } from "../external-file.js";
import { assertActorAcceptedByBundle, resolveActor } from "../actor.js";
import { mutationCliError, runWholeWrite, type MutateResult } from "../mutate.js";
import { isLegacyPageDoc, LEGACY_PAGE_TYPE_HINT } from "../legacy-page.js";
import { commandFragment, commandToken } from "../command-text.js";

export const PROMOTE_USAGE = `superbee promote — move a local file's bytes into the store (the reverse of 'doc read --out')

Usage:
  superbee promote <file> --doc-key <key> [options]

Not 'superbee doc import', which copies many documents from another bundle with rewritten links.

Routes by the --doc-key's target (checked case-insensitively):
  A key ending '.md' is a DOC: the file is parsed as an OKF concept (YAML frontmatter + markdown
  body) and created or replaced whole — doc id = the key minus '.md'. The file's OWN frontmatter
  supplies the content fields; managed fields in it (timestamp, actor, generated,
  superbee_updated_by, verified, okf_version) are left out and listed in the receipt's
  managed_fields_ignored: the store sets them, with --actor attribution. Edit the file locally to
  change authored metadata. Like every write, the document must satisfy its Kind, or nothing is
  written (exit 2). --content-type is a USAGE error on this route.
  Any OTHER key is a BLOB: opaque bytes + a content-type, never parsed or normalized.

CAS: omitting --expected-version means EXPECT-ABSENT CREATE — the write succeeds only if <key> does
NOT already exist (the same create-only discipline 'new' uses). Updating an EXISTING target always
requires --expected-version <token> (from a prior 'pull'/'promote' receipt); a stale token is a
CONFLICT (exit 5) whose envelope carries the CURRENT version, so you can re-pull -> re-apply your
edit -> re-promote without a second discovery call.

Locally (--dir) this is a convenience — the files ARE the store — but a .md promote still doubles
as IMPORT+NORMALIZE (edition-aware frontmatter normalization and kind validation), same as 'doc
write'. Current v0.2 creates seed generated metadata when a usable clock is absent; meaningful
edits update content provenance, while no-ops preserve the stored version, clocks and attribution.
Unknown metadata and semantic title values survive normalization; source YAML quoting may change.
Explicit v0.1 bundles retain their historical defaulted timestamp.

In a hosted checkout, an ordinary-file source must already be the canonical target pathname
inside that checkout. Its frozen bytes and MIME are durable before authentication; an unchanged
retry resumes exactly that request. Changed bytes, MIME or CAS premises are held. The bound is
16 MiB or a smaller advertised host bound. A new explicit create keeps the extension default;
a replacement without --content-type preserves its observed hosted MIME. Historical hosted
MIME is never inferred from a filename or export. Protected namespaces remain refused. Artifact create acknowledges bytes before queuing its record; normal sync confirms that record. Blob conflicts/unknown outcomes do not use document --resolve/--restore-deletes.

For local/remote backends outside a hosted checkout, the receipt's content_type reports the WRITE-TIME resolution (override, else inferred from the
key's extension) — history-less backends (the local filesystem) do not persist an explicit
override and RE-INFER from the extension on every subsequent read, so a follow-up 'pull' may
report a different content_type than this receipt did; backends that keep state (a remote,
document-centric store) persist the override and pull reports it back unchanged.

Options:
  --doc-key <key>          Destination key (required) — ends '.md' -> doc route, else blob route
  --content-type <mime>    Blob route only (USAGE error with a .md key); default: inferred from the
                            key's extension, else application/octet-stream (hosted replacement preserves observed MIME)
  --expected-version <v>   Compare-and-swap token from a prior pull/promote receipt (omit = expect-
                            absent create; see CAS above)
  --actor <actor>          Revision attribution: --actor overrides SUPERBEE_ACTOR. Blank values
                            are refused. With neither set, attribution is absent. In v0.2, use
                            human:<id>, process:<id>, or <producer>/<version>. Local/wire blobs
                            forward attribution to storage; filesystem blobs have no actor history.
                            Hosted blobs use the signed-in writer: explicit --actor is unsupported,
                            and actor environment variables do not label their frozen requests.
  --strict                 Accepted for compatibility: every doc-route write is validated
                            strictly against its Kind. A new or changed key the kind does not
                            declare is only a warning unless the kind sets undeclared_fields: error
  --accept-truncated-body  Doc route only: required to replace an EXISTING doc's body with a
                            TRUNCATED 'doc read' body preview — one still carrying the generated
                            truncation notice, or one that is exactly the preview slice of that
                            doc's own longer stored body. Without it such a promote is refused
                            (exit 2) and nothing is written; 'pull --doc-key <key> --out <path>'
                            gets the complete document to edit. The expect-absent CREATE route has
                            no stored body to lose and is never guarded.
  --replace-links          Doc route only: required when the promoted body would DROP an outbound
                            cross-link the EXISTING doc's stored body carries (OKF links live in the
                            body, so a whole-body replace removes any link the new body does not
                            repeat). Without it such a promote is refused (exit 2) and nothing is
                            written; keep the link in the file, or pass this to drop it deliberately.
                            The expect-absent CREATE route is never guarded.
  --dir <path>              Bundle directory (default: discovered from the cwd)
  --json                    Emit compact JSON instead of TOON
  -h, --help                Show this help
`;

export interface PromoteCliDeps {
  hosted?: Partial<HostedSyncDeps>;
  home?: string;
  cwd?: string;
  stdout: (s: string) => void;
}

/** True when `key`'s final segment ends `.md`, checked CASE-INSENSITIVELY (B6). */
function isDocRouteKey(key: string): boolean {
  return key.toLowerCase().endsWith(".md");
}

export async function promote(argv: string[], deps: Partial<PromoteCliDeps> = {}): Promise<void> {
  const stdout = deps.stdout ?? ((s: string) => void process.stdout.write(s));

  const { values, positionals } = parseLeafOrUsage(
    () =>
      parseArgs({
        args: argv,
        options: {
          "doc-key": { type: "string" },
          "content-type": { type: "string" },
          "expected-version": { type: "string" },
          "accept-truncated-body": { type: "boolean" },
          "replace-links": { type: "boolean" },
          strict: { type: "boolean" },
          actor: { type: "string" },
          dir: { type: "string" },
          json: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
        allowPositionals: true,
      }),
    CLI_LEAVES.promote,
  );
  if (values.help) {
    stdout(renderUsage(PROMOTE_USAGE));
    return;
  }

  const file = positionals[0]?.trim();
  if (!file) {
    throw new CliError("USAGE", "promote requires a local <file> positional", {
      help: `${cliInvocation()} promote <file> --doc-key <key>`,
    });
  }
  const key = values["doc-key"]?.trim();
  if (!key) {
    throw new CliError("USAGE", "--doc-key <key> is required", {
      help: `${cliInvocation()} promote ${commandToken(file)} --doc-key <key>`,
    });
  }

  const docRoute = isDocRouteKey(key);
  if (docRoute && values["content-type"] !== undefined) {
    throw new CliError(
      "USAGE",
      `--content-type is a blob-route-only option; '${key}' ends in '.md' and routes through the ` +
        `doc engine, which passes through the file's OWN frontmatter instead (I9)`,
      { help: `${cliInvocation()} promote --help` },
    );
  }
  // The mirror of the guard above, same reason (I9): a route-inapplicable flag is a USAGE error, not
  // a silent no-op. Blobs are opaque bytes that are never parsed, so they have no body to truncate
  // and no links to drop — nothing for either override to authorize. Accepting one would let a
  // caller believe they had waived a guard that was never going to run.
  for (const docOnly of ["accept-truncated-body", "replace-links"] as const) {
    if (!docRoute && values[docOnly] !== undefined) {
      throw new CliError(
        "USAGE",
        `--${docOnly} is a doc-route-only option; '${key}' does not end in '.md' and routes ` +
          `through the blob layer, which stores opaque bytes without a document body to guard`,
        { help: `${cliInvocation()} promote --help` },
      );
    }
  }

  const home = deps.hosted?.auth?.home ?? deps.home ?? homedir(), cwd = deps.cwd ?? deps.hosted?.cwd ?? process.cwd();
  if (deps.home !== undefined && deps.hosted?.auth !== undefined && deps.home !== deps.hosted.auth.home) throw new CliError("USAGE", "offline admission and hosted delivery must use the same private-state home");
  if (!docRoute) {
    const pending = await admitOfflineBlob({ operation: "promote", key, ...(values.actor === undefined ? {} : { explicitActor: values.actor }), ...(values.dir === undefined ? {} : { dir: values.dir }), source: file, ...(values["expected-version"] === undefined ? {} : { expectedVersion: values["expected-version"] }), ...(values["content-type"] === undefined ? {} : { contentType: values["content-type"] }), home, cwd });
    if (pending) {
      const { finishAdmittedBlob } = await import("../hosted/sync.js");
      const resume = commandFragment`${cliInvocation()} promote ${commandToken(file)} --doc-key ${commandToken(key)} --dir ${commandToken(pending.binding.path)}${values["expected-version"] === undefined ? commandFragment`` : commandFragment` --expected-version ${commandToken(values["expected-version"])}`}${values["content-type"] === undefined ? commandFragment`` : commandFragment` --content-type ${commandToken(values["content-type"])}`}`;
      await finishAdmittedBlob(pending, "promote", { ...deps.hosted, auth: deps.hosted?.auth ?? defaultHostedAuthDeps(home), cwd, stdout }, resolveMode(values), resume);
      return;
    }
  }
  const actor = resolveActor(values.actor, { help: `${cliInvocation()} promote <file> --doc-key <key> --actor <actor>` });
  const bundle = await openBundle(values.dir);
  const mode = resolveMode(values);
  // I9: promote v1 supports token-CAS only via --expected-version; omitting it means EXPECT-ABSENT
  // create (null), never an unconditional last-writer-wins overwrite.
  const expectedVersion = values["expected-version"] ?? null;

  if (docRoute) {
    await promoteDoc(
      file,
      key,
      bundle,
      {
        expectedVersion,
        actor,
        acceptTruncatedBody: Boolean(values["accept-truncated-body"]),
        replaceLinks: Boolean(values["replace-links"]),
      },
      stdout,
      mode,
    );
    return;
  }
  await promoteBlob(file, key, bundle, { expectedVersion, contentType: values["content-type"], actor }, stdout, mode);
}

async function promoteDoc(
  file: string,
  key: string,
  bundle: Bundle,
  opts: { expectedVersion: string | null; actor?: string; acceptTruncatedBody: boolean; replaceLinks: boolean },
  stdout: (s: string) => void,
  mode: OutputMode,
): Promise<void> {
  let raw: string;
  try {
    raw = await readExternalTextFile(file);
  } catch (err) {
    throw promoteFileReadError(err, file);
  }
  const { frontmatter } = parseMarkdown(raw, file, { okfVersion: "0.2" });

  // I10: a designed UX, not a bare engine message about a "concept" the user never named — check
  // BEFORE ever calling the engine (rather than pattern-matching its thrown Error's message) and
  // name the FILE PATH with a pointer at the frontmatter shape / `new`.
  if (typeof frontmatter.type !== "string" || frontmatter.type.trim() === "") {
    throw new CliError(
      "USAGE",
      `'${file}' has no usable frontmatter (missing, or missing a non-empty 'type' field) — a ` +
        `promoted '.md' file must be a valid OKF concept document (YAML frontmatter starting with ` +
        `at least 'type: <Kind>'). See '${cliInvocation()} kinds' for declared kinds, or ` +
        `'${cliInvocation()} new "<Kind>" <id> ...' to scaffold one correctly.`,
      { help: `${cliInvocation()} new --help` },
    );
  }

  // Canonicalize a case-insensitively-'.md' key (e.g. 'Report.MD', B6) to the exact lowercase
  // suffix `conceptIdFromPath` expects before reusing THAT one function (A6 rev5: "doc id =
  // conceptIdFromPath") — conceptIdFromPath's own `.md` check is case-sensitive, so calling it on
  // the raw mixed-case key would silently fail to strip the extension.
  const canonicalPath = key.slice(0, -3) + ".md";
  const id = conceptIdFromPath(canonicalPath);
  const registry = await loadKinds(bundle);
  // Managed frontmatter (clocks, attribution, verification) is the store's: the write operations
  // set it, so the file's own copy, such as one a `pull` wrote, is left out and reported.
  let ignored: string[] = [];
  let result: MutateResult;
  try {
    ({ result } = await runWholeWrite({
      bundle,
      id,
      registry,
      ...(opts.actor === undefined ? {} : { actor: opts.actor }),
      mode: opts.expectedVersion === null ? "create-only" : "overwrite",
      ...(opts.expectedVersion === null ? {} : { expectedVersion: opts.expectedVersion }),
      settings: {
        allowTypeChange: true,
        links: opts.replaceLinks ? "replace" : "relabel",
        ...(opts.acceptTruncatedBody ? { allowTruncatedBody: true } : {}),
      },
      // Parsed on the edition each attempt reads, so source clock spellings follow it.
      document: (_existing, edition) => {
        const parsed = parseMarkdown(raw, file, { okfVersion: edition });
        ignored = Object.keys(parsed.frontmatter).filter((field) => MANAGED_FIELDS.has(field));
        const frontmatter = Object.fromEntries(Object.entries(parsed.frontmatter).filter(([field]) => !MANAGED_FIELDS.has(field)));
        return { frontmatter: frontmatter as Frontmatter, body: parsed.body };
      },
    }));
  } catch (err) {
    throw await promoteDocCliError(err, { bundle, id, key, file, registry, versioned: opts.expectedVersion !== null });
  }

  const receipt: Record<string, unknown> = {
    promote: "written",
    route: "doc",
    key,
    id,
    type: result.doc.frontmatter.type,
    version: result.version,
    size_bytes: Buffer.byteLength(raw, "utf8"),
  };
  if (result.warnings.length > 0) receipt.warnings = result.warnings;
  if (ignored.length > 0) receipt.managed_fields_ignored = ignored;
  // Legacy-naming nudge (legacy-page.ts): the doc route is an authoring moment too — receipt-only,
  // never an error. The blob route has no frontmatter to inspect and stays untouched.
  if (isLegacyPageDoc(result.doc.frontmatter)) receipt.hint = LEGACY_PAGE_TYPE_HINT;
  // A10: a ready-to-paste PULL hint closes the loop in the other direction.
  receipt.help = [`${cliInvocation()} pull --doc-key ${commandToken(key)} --out <path>`];
  stdout(render(receipt, mode));
}

async function promoteBlob(
  file: string,
  key: string,
  bundle: Bundle,
  opts: { expectedVersion: string | null; contentType: string | undefined; actor?: string },
  stdout: (s: string) => void,
  mode: OutputMode,
): Promise<void> {
  await assertActorAcceptedByBundle(bundle, opts.actor);
  let bytes: Buffer;
  try {
    bytes = await readExternalFileBytes(file);
  } catch (err) {
    throw promoteFileReadError(err, file);
  }

  let version: string;
  try {
    version = await writeBlob(bundle, key, bytes, opts.contentType, { expectedVersion: opts.expectedVersion, actor: opts.actor });
  } catch (err) {
    throw promoteWriteErrorToCliError(err, key, file);
  }

  const receipt: Record<string, unknown> = {
    promote: "written",
    route: "blob",
    key,
    // The SAME resolution `writeBlob` used internally (`resolveContentType`, the ONE MIME source,
    // core's content-type.ts) — no extra round trip to read the blob back just to report it.
    content_type: resolveContentType(key, opts.contentType),
    version,
    size_bytes: bytes.byteLength,
  };
  receipt.help = [`${cliInvocation()} pull --doc-key ${commandToken(key)} --out <path>`];
  stdout(render(receipt, mode));
}

/** Map a missing source file (ENOENT — the caller named it, so it's their input) to a USAGE
 * CliError naming the file; anything else (EACCES, EISDIR, …) is an I/O failure for the boundary. */
function promoteFileReadError(err: unknown, file: string): CliError {
  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
    return new CliError("USAGE", `no such file: '${file}'`, {
      help: `${cliInvocation()} promote <file> --doc-key <key>`,
    });
  }
  return classifyBundleError(err);
}

/**
 * The doc route's wording for a failed write: a Kind refusal says nothing was written and how to
 * fix it (for a replace, `doc update` on the stored document when a field can be set that way); a
 * body guard in the shared words; a target removed since `--expected-version` was read; and the
 * conflict shapes below.
 */
async function promoteDocCliError(
  err: unknown,
  at: { bundle: Bundle; id: ConceptId; key: string; file: string; registry: KindRegistry; versioned: boolean },
): Promise<CliError> {
  if (err instanceof KindConformanceError || err instanceof BodyReplaceError) {
    return mutationCliError(err, {
      bundle: at.bundle,
      id: at.id,
      // A replace names the stored document, so a field's fix can be `doc update` on it.
      mode: at.versioned ? "replace-document" : "create-only",
      registry: at.registry,
      helpOnKindReject: `${cliInvocation()} kinds`,
      strictWrite: true,
      errors: {},
    });
  }
  if (err instanceof DocumentNotFoundError && at.versioned) {
    return new CliError(
      "NOT_FOUND",
      `'${at.key}' does not exist (it was removed after --expected-version was read); nothing was written. ` +
        `Promote it without --expected-version to create it.`,
      { help: `${cliInvocation()} promote ${commandToken(at.file)} --doc-key ${commandToken(at.key)}` },
    );
  }
  return promoteWriteErrorToCliError(err, at.key, at.file);
}

/**
 * Map a promote write failure to a structured CliError. A8b/c: `VersionConflict`'s envelope always
 * carries the CURRENT version (`details.actual`) so the caller can re-pull -> re-apply -> re-promote
 * without a second discovery round trip. Distinguishes the two conflict shapes: an expect-absent
 * create (`expected === null`) finding something already there maps to the SAME `ALREADY_EXISTS`
 * `new` uses; a stale explicit token maps to `STALE_HEAD` — both are exit 5 (CONFLICT), but the
 * `code` and message differ so an agent (or a human) understands WHICH happened.
 */
function promoteWriteErrorToCliError(err: unknown, key: string, file: string): CliError {
  if (err instanceof CliError) return err;
  if (err instanceof VersionConflict) {
    const current = err.actual;
    if (err.expected === null) {
      return new CliError(
        "ALREADY_EXISTS",
        // No `--expected-version <current>` here: run as printed it would replace a version the
        // caller never read. Pulling first shows the stored bytes and gives the version to cite.
        `'${key}' already exists — promote with no --expected-version means expect-absent CREATE, ` +
          `not an overwrite. Pull it, apply your edit to what you pulled, and promote that file with ` +
          `the --expected-version the pull reports.`,
        {
          help: `${cliInvocation()} pull --doc-key ${commandToken(key)} --out <path>`,
          details: { expected: err.expected, actual: err.actual },
        },
      );
    }
    return new CliError(
      "STALE_HEAD",
      `'${key}' has moved since --expected-version ${commandToken(err.expected)} was read (current: ${current ?? "absent"}) ` +
        `— re-pull, re-apply your edit, and re-promote with the current version.`,
      {
        help: `${cliInvocation()} pull --doc-key ${commandToken(key)} --out <path>`,
        details: { expected: err.expected, actual: err.actual },
      },
    );
  }
  // Anything else lands on the one boundary: a typed InvalidInputError (reserved-id, unsafe-id,
  // empty type) → USAGE, a RemoteError by ITS code (AUTH_REQUIRED/FORBIDDEN/…), an unexpected
  // failure → RUNTIME.
  return classifyBundleError(err);
}
