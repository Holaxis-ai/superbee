/**
 * The public error-classification contract, as ONE table.
 *
 * `classifyBundleError` is THE boundary from typed failures to public error codes + exit codes;
 * `toExit` (what the bin wrapper applies to anything uncaught) must agree with it row for row.
 * Every row here runs against the REAL boundary functions — no mocks of them — and the
 * command-level probes below run REAL commands over real/injected backends, so a regression in
 * either layer (boundary or a command catch-all reclassifying on its own) fails this suite.
 *
 * The invariant the table pins: USAGE (exit 2, "fix your input") is reachable ONLY from
 * provably-input-derived failures (an explicit `CliError("USAGE")`, core's typed
 * `InvalidInputError`, or a wire envelope's own client-error code) — an arbitrary plain `Error`,
 * an fs errno (ENOSPC/EACCES, or a raw untranslated ENOENT), or any other unexpected failure
 * lands RUNTIME (exit 1). A missing DOCUMENT lands NOT_FOUND (exit 6) via the call-site
 * translations that know the id (probed below through the real `doc read`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, chmod, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FilesystemMutationLockError,
  initBundle,
  writeDoc,
  InvalidInputError,
  FrontmatterLimitError,
  FrontmatterRefusedError,
  MalformedDocumentError,
  MemoryBackend,
  RemoteError,
  VersionConflict,
  type Bundle,
  type OkfDocument,
  type Version,
} from "@superbee/core";
import {
  ConnectorTargetUnsatisfied,
  RecipeAssetConflict,
  RecipeEditionChanged,
  RecipeEvolutionBlocked,
  RecipeEvolutionInterrupted,
  RecipeEvolutionPlanChanged,
  RecipeEvolutionPostcondition,
  RecipeInputError,
} from "@superbee/core/recipe-lifecycle";
import { CliError, classifyBundleError, toExit, asHandled, EXIT } from "../src/errors.js";
import { addLink } from "../src/commands/link.js";
import { doc } from "../src/commands/doc.js";
import { promote } from "../src/commands/promote.js";

const OLD_TS = "2020-01-01T00:00:00.000Z";

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function lockError(options: { timedOut: boolean; owner?: null; malformed?: boolean; stale?: boolean; hostname?: string }): FilesystemMutationLockError {
  const owner = options.owner === null
    ? null
    : { pid: 4242, hostname: options.hostname ?? hostname(), created_at_ms: 0, token: "t", target: "/target" };
  return new FilesystemMutationLockError("lock", {
    lockPath: "/locks/x.lock",
    owner,
    stale: options.stale ?? false,
    malformed: options.malformed ?? false,
    timedOut: options.timedOut,
  });
}

/** One row of the public matrix: a thrown value and the code/exit the boundary must produce. */
interface MatrixRow {
  name: string;
  make: () => unknown;
  code: string;
  exit: number;
}

const MATRIX: MatrixRow[] = [
  // Already-classified CliErrors pass through untouched (any code; two representatives).
  { name: "CliError USAGE passes through", make: () => new CliError("USAGE", "bad flag"), code: "USAGE", exit: 2 },
  { name: "CliError GIT_BUSY (classifyGitError output) passes through", make: () => new CliError("GIT_BUSY", "locked", { details: { retryable: true } }), code: "GIT_BUSY", exit: 1 },
  // Invalid input -> USAGE, exit 2 — via core's TYPED rejection, never a fallback bucket.
  { name: "InvalidInputError -> USAGE", make: () => new InvalidInputError("Concept id must not contain '..' segments: '../x'."), code: "USAGE", exit: 2 },
  // A raw, untranslated ENOENT is context-free (an output dir can be missing too): a failed
  // syscall, RUNTIME. Missing DOCUMENTS reach NOT_FOUND via the call-site translations that know
  // the id — pinned by the `doc read` probe below.
  { name: "raw untranslated ENOENT -> RUNTIME", make: () => errnoError("ENOENT", "ENOENT: no such file or directory"), code: "RUNTIME", exit: 1 },
  // CAS conflict -> STALE_HEAD, exit 5.
  { name: "VersionConflict -> STALE_HEAD", make: () => new VersionConflict("tasks/x", "sha256:aa", "sha256:bb"), code: "STALE_HEAD", exit: 5 },
  // Authentication failure -> AUTH_REQUIRED, exit 4.
  { name: "RemoteError AUTH_REQUIRED -> exit 4", make: () => new RemoteError("401", "AUTH_REQUIRED", 401), code: "AUTH_REQUIRED", exit: 4 },
  // Remote 5xx / stripped version header -> RUNTIME, exit 1.
  { name: "RemoteError RUNTIME (5xx) -> exit 1", make: () => new RemoteError("500", "RUNTIME", 500), code: "RUNTIME", exit: 1 },
  { name: "RemoteError VERSION_MISSING -> RUNTIME", make: () => new RemoteError("no version header", "VERSION_MISSING", 200), code: "RUNTIME", exit: 1 },
  // Remaining pinned wire codes.
  { name: "RemoteError FORBIDDEN -> FORBIDDEN (exit 2)", make: () => new RemoteError("403", "FORBIDDEN", 403), code: "FORBIDDEN", exit: 2 },
  { name: "RemoteError NOT_FOUND -> exit 6", make: () => new RemoteError("404", "NOT_FOUND", 404), code: "NOT_FOUND", exit: 6 },
  { name: "RemoteError LAST_ADMIN -> exit 5", make: () => new RemoteError("409", "LAST_ADMIN", 409), code: "LAST_ADMIN", exit: 5 },
  { name: "RemoteError with the wire's own USAGE (400) -> exit 2", make: () => new RemoteError("400", "USAGE", 400), code: "USAGE", exit: 2 },
  // An UNRECOGNIZED wire code falls back by HTTP status, never blindly to USAGE:
  // 429 rate limiting is attested client fault whose fix is BACKING OFF -> TRANSIENT, retryable.
  { name: "RemoteError RATE_LIMITED (429) -> TRANSIENT", make: () => new RemoteError("too many join attempts", "RATE_LIMITED", 429), code: "TRANSIENT", exit: 1 },
  { name: "RemoteError envelope-less 429 (status-derived code) -> TRANSIENT", make: () => new RemoteError("429", "USAGE", 429), code: "TRANSIENT", exit: 1 },
  { name: "RemoteError unknown code on a 5xx -> RUNTIME", make: () => new RemoteError("boom", "INTERNAL_ERROR", 500), code: "RUNTIME", exit: 1 },
  // Adjudicated: an unknown code on a 400-class status stays USAGE — the status IS the server
  // attesting client fault, the one sanctioned non-typed USAGE source.
  { name: "RemoteError unknown code on a 4xx -> USAGE", make: () => new RemoteError("nope", "TEAPOT", 418), code: "USAGE", exit: 2 },
  // Corrupt stored bytes: a valid invocation hitting bad data is RUNTIME, not USAGE.
  { name: "MalformedDocumentError -> RUNTIME", make: () => new MalformedDocumentError("a.md", "unparseable YAML"), code: "RUNTIME", exit: 1 },
  { name: "FrontmatterRefusedError -> USAGE", make: () => new FrontmatterRefusedError("FRONTMATTER_TOO_LARGE", "too large"), code: "USAGE", exit: 2 },
  { name: "MalformedDocumentError from a frontmatter limit -> RUNTIME", make: () => new MalformedDocumentError("a.md", new FrontmatterLimitError("FRONTMATTER_ALIAS_LIMIT", "limit")), code: "RUNTIME", exit: 1 },
  // A filesystem mutation lock wait that ran out on a live holder on this host changed nothing:
  // TRANSIENT, retryable. Malformed, stale, other-host and non-timeout lock failures stay RUNTIME.
  { name: "lock wait timed out on a live same-host holder -> TRANSIENT", make: () => lockError({ timedOut: true }), code: "TRANSIENT", exit: 1 },
  { name: "lock wait timed out on a malformed lock -> RUNTIME", make: () => lockError({ timedOut: true, owner: null, malformed: true }), code: "RUNTIME", exit: 1 },
  { name: "lock wait timed out on a stale lock -> RUNTIME", make: () => lockError({ timedOut: true, stale: true }), code: "RUNTIME", exit: 1 },
  { name: "lock wait timed out on another host's lock -> RUNTIME", make: () => lockError({ timedOut: true, hostname: "elsewhere.invalid" }), code: "RUNTIME", exit: 1 },
  { name: "lock release failure after the mutation -> RUNTIME", make: () => lockError({ timedOut: false }), code: "RUNTIME", exit: 1 },
  // Local I/O failures and anything unexpected -> RUNTIME, exit 1 — never USAGE.
  { name: "ENOSPC -> RUNTIME", make: () => errnoError("ENOSPC", "ENOSPC: no space left on device"), code: "RUNTIME", exit: 1 },
  { name: "EACCES -> RUNTIME", make: () => errnoError("EACCES", "EACCES: permission denied"), code: "RUNTIME", exit: 1 },
  { name: "arbitrary plain Error -> RUNTIME (the killed USAGE fallback)", make: () => new Error("something unexpected broke"), code: "RUNTIME", exit: 1 },
  { name: "non-Error throw -> RUNTIME", make: () => "string throw", code: "RUNTIME", exit: 1 },
  // Core's recipe lifecycle (`@superbee/core/recipe-lifecycle`): each typed failure maps to a
  // stable CLI code and exit status.
  { name: "RecipeInputError -> USAGE", make: () => new RecipeInputError("recipe 'r' cannot target unsupported OKF mutation version '9'"), code: "USAGE", exit: 2 },
  { name: "RecipeAssetConflict -> ALREADY_EXISTS", make: () => new RecipeAssetConflict("r", "views/r.html"), code: "ALREADY_EXISTS", exit: 5 },
  { name: "ConnectorTargetUnsatisfied -> USAGE", make: () => new ConnectorTargetUnsatisfied("r", "connectors/c", "events", "Event", "CONNECTOR_TARGET_KIND_INVALID", [], "Event is not declared in this bundle"), code: "USAGE", exit: 2 },
  { name: "RecipeEditionChanged -> CONFLICT", make: () => new RecipeEditionChanged("0.1", "0.2", "installation"), code: "CONFLICT", exit: 5 },
  { name: "RecipeEditionChanged evolution -> STALE_HEAD", make: () => new RecipeEditionChanged("0.2", "0.1", "evolution"), code: "STALE_HEAD", exit: 5 },
  { name: "RecipeEvolutionPlanChanged -> STALE_HEAD", make: () => new RecipeEvolutionPlanChanged("sha256:aa", "sha256:bb"), code: "STALE_HEAD", exit: 5 },
  { name: "RecipeEvolutionBlocked -> CONFLICT", make: () => new RecipeEvolutionBlocked("r", [{ code: "X", id: "conventions/r", message: "m" }]), code: "CONFLICT", exit: 5 },
  { name: "RecipeEvolutionInterrupted race -> STALE_HEAD", make: () => new RecipeEvolutionInterrupted("race", "lost", [], ["conventions/r"], new VersionConflict("conventions/r", "sha256:aa", "sha256:bb")), code: "STALE_HEAD", exit: 5 },
  { name: "RecipeEvolutionInterrupted write_policy -> CONFLICT", make: () => new RecipeEvolutionInterrupted("write_policy", "rejected", [], ["conventions/r"], new InvalidInputError("bad")), code: "CONFLICT", exit: 5 },
  { name: "RecipeEvolutionInterrupted edition_changed -> STALE_HEAD", make: () => new RecipeEvolutionInterrupted("edition_changed", "moved", [], ["conventions/r"], new RecipeEditionChanged("0.2", "0.1", "evolution")), code: "STALE_HEAD", exit: 5 },
  { name: "RecipeEvolutionInterrupted other -> its cause's classification (ENOSPC -> RUNTIME)", make: () => new RecipeEvolutionInterrupted("other", "ENOSPC", [], ["conventions/r"], errnoError("ENOSPC", "ENOSPC: no space left on device")), code: "RUNTIME", exit: 1 },
  { name: "RecipeEvolutionInterrupted other -> its cause's classification (RemoteError FORBIDDEN)", make: () => new RecipeEvolutionInterrupted("other", "403", [], ["conventions/r"], new RemoteError("403", "FORBIDDEN", 403)), code: "FORBIDDEN", exit: 2 },
  { name: "RecipeEvolutionPostcondition unverifiable -> RUNTIME", make: () => new RecipeEvolutionPostcondition("unverifiable", "unverified", []), code: "RUNTIME", exit: 1 },
  { name: "RecipeEvolutionPostcondition changed -> CONFLICT", make: () => new RecipeEvolutionPostcondition("changed", "changed", [], { blockers: [], postcondition_plan: "sha256:cc" }), code: "CONFLICT", exit: 5 },
];

for (const row of MATRIX) {
  test(`error matrix: ${row.name}`, () => {
    const classified = classifyBundleError(row.make());
    assert.equal(classified.code, row.code);
    assert.equal(classified.exitCode, row.exit);

    // toExit (the bin wrapper's mapping for anything uncaught) must agree row for row.
    const exit = toExit(row.make());
    assert.equal(exit.exitCode, row.exit);
    assert.equal(exit.envelope.error.code, row.code);
    assert.equal(exit.handled, false);
  });
}

test("a timed-out lock wait carries retryable: true and the lock path", () => {
  const classified = classifyBundleError(lockError({ timedOut: true }));
  assert.deepEqual(classified.details, { retryable: true, lock_path: "/locks/x.lock" });
});

test("error matrix: malformed frontmatter carries its stable code and document in details", () => {
  const limit = classifyBundleError(new MalformedDocumentError("notes/a", new FrontmatterLimitError("FRONTMATTER_ALIAS_LIMIT", "limit")));
  assert.deepEqual(limit.details, { frontmatter: { code: "FRONTMATTER_ALIAS_LIMIT", document: "notes/a" } });
  const syntax = classifyBundleError(new MalformedDocumentError(undefined, new Error("bad indentation")));
  assert.deepEqual(syntax.details, { frontmatter: { code: "FRONTMATTER_MALFORMED" } });
});

test("error matrix: recipe lifecycle errors keep their messages and details verbatim", () => {
  const conflict = classifyBundleError(new RecipeAssetConflict("review-workflow", "views/review-workflow/reviews.html"));
  assert.equal(
    conflict.message,
    "recipe 'review-workflow' cannot install 'views/review-workflow/reviews.html' because a different target already exists; " +
      "the existing bundle content was left untouched",
  );
  assert.deepEqual(conflict.details, { recipe: "review-workflow", key: "views/review-workflow/reviews.html" });

  const target = classifyBundleError(new ConnectorTargetUnsatisfied("feeds", "connectors/calendar", "events", "Event", "CONNECTOR_FIELD_UNDECLARED", ["event_url"], "Event does not declare 'event_url'"));
  assert.equal(
    target.message,
    "recipe 'feeds' cannot install Connector 'connectors/calendar': source 'events' maps onto Event, and Event does not declare 'event_url'; nothing was written",
  );
  assert.deepEqual(target.details, { recipe: "feeds", connector: "connectors/calendar", source: "events", kind: "Event", code: "CONNECTOR_FIELD_UNDECLARED", fields: ["event_url"] });
  assert.equal(target.help, "declare event_url on the Event Kind, then add this recipe again");
  const absentKind = classifyBundleError(new ConnectorTargetUnsatisfied("feeds", "connectors/calendar", "events", "Event", "CONNECTOR_TARGET_KIND_INVALID", [], "Event is not declared in this bundle"));
  assert.equal(absentKind.details?.fields, undefined);
  assert.equal(absentKind.help, "declare the Event Kind (install the recipe that declares it), then add this recipe again");
  const misfit = classifyBundleError(new ConnectorTargetUnsatisfied("feeds", "connectors/calendar", "events", "Event", "CONNECTOR_VALUES_INVALID", ["event_status"], "Event.event_status does not allow 'gone'"));
  assert.match(misfit.help ?? "", /does not fit the Event Kind \(CONNECTOR_VALUES_INVALID\)/);

  const edition = classifyBundleError(new RecipeEditionChanged("0.1", "0.2", "installation"));
  assert.equal(edition.message, "bundle OKF version changed from '0.1' to '0.2' during recipe installation; retry");
  assert.equal(edition.details, undefined);

  const stale = classifyBundleError(new RecipeEvolutionPlanChanged("sha256:aa", "sha256:bb"));
  assert.equal(stale.message, "recipe evolution plan changed (expected sha256:aa, current sha256:bb); inspect a fresh plan before applying");
  assert.deepEqual(stale.details, { expected_plan: "sha256:aa", current_plan: "sha256:bb" });

  const blockers = Array.from({ length: 25 }, (_, index) => ({ code: "X", id: `conventions/c${index}`, message: "m" }));
  const blocked = classifyBundleError(new RecipeEvolutionBlocked("r", blockers));
  assert.equal(blocked.message, "recipe 'r' cannot evolve automatically (25 blockers)");
  assert.deepEqual(blocked.details, { blocker_count: 25, blockers: blockers.slice(0, 20) });
  assert.equal(classifyBundleError(new RecipeEvolutionBlocked("r", blockers.slice(0, 1))).message, "recipe 'r' cannot evolve automatically (1 blocker)");

  const completed = [{ id: "conventions/a", changed: true, stamped: true, version: "sha256:01" }];
  const edited = classifyBundleError(new RecipeEvolutionInterrupted(
    "edition_changed",
    new RecipeEditionChanged("0.2", "0.1", "evolution").message,
    completed,
    ["conventions/b"],
    undefined,
  ));
  assert.equal(edited.message, "bundle OKF version changed from '0.2' to '0.1' during recipe evolution");
  assert.deepEqual(edited.details, { completed, pending: ["conventions/b"] });

  // `other` classifies its cause, merging the cause's details, help and handled flag with progress.
  const auth = classifyBundleError(new RecipeEvolutionInterrupted("other", "401", completed, ["conventions/b"], new RemoteError("401", "AUTH_REQUIRED", 401)));
  assert.equal(auth.code, "AUTH_REQUIRED");
  assert.deepEqual(auth.details, { completed, pending: ["conventions/b"] });
  const busy = classifyBundleError(new RecipeEvolutionInterrupted(
    "other",
    "locked",
    completed,
    ["conventions/b"],
    new CliError("GIT_BUSY", "locked", { details: { retryable: true }, help: "retry", handled: true }),
  ));
  assert.equal(busy.code, "GIT_BUSY");
  assert.equal(busy.message, "locked");
  assert.equal(busy.help, "retry");
  assert.equal(busy.handled, true);
  assert.deepEqual(busy.details, { retryable: true, completed, pending: ["conventions/b"] });

  const unverifiable = classifyBundleError(new RecipeEvolutionPostcondition("unverifiable", "wrote 1", completed));
  assert.deepEqual(unverifiable.details, { completed, pending: [] });
  const changed = classifyBundleError(new RecipeEvolutionPostcondition("changed", "wrote 1", completed, { blockers, postcondition_plan: "sha256:cc" }));
  assert.deepEqual(changed.details, { completed, pending: [], blockers: blockers.slice(0, 20), postcondition_plan: "sha256:cc" });
});

test("error matrix: a CliError instance passes through classifyBundleError IDENTICALLY (same object)", () => {
  const original = new CliError("NOT_FOUND", "no doc", { help: "list", details: { id: "x" } });
  assert.equal(classifyBundleError(original), original);
});

test("error matrix: an uncaught VersionConflict carries {expected, actual} details", () => {
  const exit = toExit(new VersionConflict("tasks/x", "sha256:aa", "sha256:bb"));
  assert.equal(exit.exitCode, EXIT.CONFLICT);
  assert.deepEqual(exit.envelope.error.details, { expected: "sha256:aa", actual: "sha256:bb" });
});

test("error matrix: the 429 TRANSIENT envelope is a structured retry signal (retryable + status)", () => {
  const classified = classifyBundleError(new RemoteError("too many join attempts", "RATE_LIMITED", 429));
  assert.deepEqual(classified.details, { retryable: true, status: 429 });
});

test("error matrix: asHandled applies the SAME classification, flagged handled", () => {
  const handledRuntime = asHandled(errnoError("ENOSPC", "ENOSPC: no space left on device"));
  assert.equal(handledRuntime.code, "RUNTIME");
  assert.equal(handledRuntime.handled, true);
  const handledUsage = asHandled(new InvalidInputError("bad id"));
  assert.equal(handledUsage.code, "USAGE");
  assert.equal(handledUsage.handled, true);
  assert.equal(toExit(handledUsage).handled, true);
});

// ── Command-level regression probes: sensitive paths through REAL commands ──────────────────────

test("probe: link add over a backend whose write fails ENOSPC is RUNTIME (exit 1), never USAGE", async () => {
  // Deterministic disk-full: a real MemoryBackend whose write for the source doc throws an
  // errno-shaped ENOSPC — exactly what a full filesystem hands FilesystemBackend.
  const backend = new MemoryBackend();
  const bundle: Bundle = { root: "mem://boundary-enospc", backend };
  await writeDoc(bundle, { id: "a", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "" });
  await writeDoc(bundle, { id: "b", frontmatter: { type: "Concept", timestamp: OLD_TS }, body: "" });
  const originalWrite = backend.write.bind(backend);
  backend.write = (async (id: string, d: OkfDocument, options?: { expectedVersion?: Version | null }) => {
    if (id === "a") throw errnoError("ENOSPC", "ENOSPC: no space left on device, write");
    return originalWrite(id, d, options);
  }) as typeof backend.write;

  let thrown: unknown;
  try {
    await addLink(bundle, "a", "b", { text: "b" });
    assert.fail("expected addLink to reject on the simulated ENOSPC write failure");
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof CliError, "the boundary classified it before it escaped the command");
  assert.equal(thrown.code, "RUNTIME");
  assert.equal(thrown.exitCode, 1);
  assert.match(thrown.message, /ENOSPC/);
});

test("probe: a missing document through the real `doc read` is NOT_FOUND (exit 6) naming the id", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-boundary-notfound-"));
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    await assert.rejects(
      () => doc(["read", "missing/doc", "--dir", dir, "--json"], {}),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === "NOT_FOUND" &&
        err.exitCode === 6 &&
        /missing\/doc/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("probe: core's typed input rejections stay USAGE (exit 2) through real commands", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-boundary-usage-"));
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    // Traversal id -> core InvalidInputError -> USAGE.
    await assert.rejects(
      () => doc(["write", "../evil", "--type", "Concept", "--body", "x", "--dir", dir, "--json"], {}),
      (err: unknown) => err instanceof CliError && err.code === "USAGE" && err.exitCode === 2,
    );
    // Reserved-file id on the engine path -> core InvalidInputError -> USAGE.
    await assert.rejects(
      () => doc(["write", "sub/index", "--type", "Concept", "--body", "x", "--dir", dir, "--json"], {}),
      (err: unknown) => err instanceof CliError && err.code === "USAGE" && err.exitCode === 2,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("probe: an unreadable promote SOURCE (EISDIR/EACCES) is RUNTIME (exit 1); only a MISSING one is USAGE", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-boundary-promote-"));
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    // EISDIR: the named source exists but is a directory — an I/O failure, not user input.
    const subdir = path.join(dir, "not-a-file");
    await mkdir(subdir);
    await assert.rejects(
      () => promote([subdir, "--doc-key", "artifacts/x.txt", "--dir", dir, "--json"], {}),
      (err: unknown) => err instanceof CliError && err.code === "RUNTIME" && err.exitCode === 1,
    );
    if (process.getuid?.() !== 0) {
      // EACCES: the source exists but is unreadable.
      const blocked = path.join(dir, "blocked.txt");
      await writeFile(blocked, "x");
      await chmod(blocked, 0o000);
      try {
        await assert.rejects(
          () => promote([blocked, "--doc-key", "artifacts/x.txt", "--dir", dir, "--json"], {}),
          (err: unknown) => err instanceof CliError && err.code === "RUNTIME" && err.exitCode === 1,
        );
      } finally {
        await chmod(blocked, 0o644);
      }
    }
    // The ratified call-site translation: a MISSING source names the file, USAGE.
    await assert.rejects(
      () => promote([path.join(dir, "absent.txt"), "--doc-key", "artifacts/x.txt", "--dir", dir, "--json"], {}),
      (err: unknown) =>
        err instanceof CliError && err.code === "USAGE" && err.exitCode === 2 && /no such file/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("probe: a local EACCES on the doc-write path is RUNTIME (exit 1), not USAGE", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("permission-bit probe needs a non-root POSIX environment");
    return;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "aslite-boundary-eacces-"));
  try {
    await initBundle(dir, { okfVersion: "0.2" });
    await chmod(dir, 0o555); // read-only bundle root: the temp-file write fails EACCES
    await assert.rejects(
      () => doc(["write", "blocked", "--type", "Concept", "--body", "x", "--dir", dir, "--json"], {}),
      (err: unknown) => err instanceof CliError && err.code === "RUNTIME" && err.exitCode === 1,
    );
  } finally {
    await chmod(dir, 0o755);
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Recipe lifecycle entry points through the BUILT CLI: exit codes unchanged by the core lift ────

const builtCliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../superbee");
const builtCli = path.join(builtCliRoot, "dist", "superbee.mjs");
const REVIEW_WORKFLOW_RECIPE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/review-workflow-v1");

/** Run the built CLI; error envelopes render as TOON on stdout (`code: X`, `message: ...`). */
function runBuiltCli(args: string[]): { status: number | null; stdout: string } {
  if (!existsSync(builtCli)) execFileSync("node", ["build.mjs", "local-dev"], { cwd: builtCliRoot, stdio: "inherit" });
  const result = spawnSync(process.execPath, [builtCli, ...args], {
    encoding: "utf8",
    env: { ...process.env, SUPERBEE_NO_UPDATE_CHECK: "1", SUPERBEE_NO_AUTOPULL: "1" },
  });
  return { status: result.status, stdout: result.stdout };
}

/** A recipe whose convention declares Superbee's logical workflow field and its v0.2 storage field. */
async function dualProgressRecipe(root: string): Promise<string> {
  const dir = path.join(root, "dual-progress");
  await mkdir(path.join(dir, "conventions"), { recursive: true });
  await writeFile(
    path.join(dir, "recipe.md"),
    "---\ntype: Recipe\nid: dual-progress\ntitle: Dual progress\nversion: \"1\"\nsummary: Declares both spellings.\n---\n",
  );
  await writeFile(
    path.join(dir, "conventions", "item.md"),
    "---\ntype: Convention\ntitle: Item\ngoverns: Item\nfields:\n  required: [title, progress_status, superbee_progress_status]\n---\n# Item\n",
  );
  return dir;
}

test("probe (built CLI): recipe add <path> over a different existing View blob exits 5 ALREADY_EXISTS", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aslite-boundary-recipe-blob-"));
  try {
    const bundle = path.join(root, "bundle");
    await initBundle(bundle, { okfVersion: "0.2" });
    await mkdir(path.join(bundle, "views", "review-workflow"), { recursive: true });
    await writeFile(path.join(bundle, "views", "review-workflow", "reviews.html"), "<p>bundle author's page</p>");
    const { status, stdout } = runBuiltCli(["recipe", "add", REVIEW_WORKFLOW_RECIPE, "--dir", bundle]);
    assert.equal(status, EXIT.CONFLICT, stdout);
    assert.match(stdout, /^  code: ALREADY_EXISTS$/m);
    assert.match(stdout, /nothing was written/);
    assert.match(stdout, /^    conflicts\[1\]: views-registry\/review-workflow-reviews$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("probe (built CLI): recipe add <path> and init --recipe <path> with a dual-declared workflow field exit 2 USAGE", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "aslite-boundary-recipe-dual-"));
  try {
    const recipePath = await dualProgressRecipe(root);
    const bundle = path.join(root, "bundle");
    await initBundle(bundle, { okfVersion: "0.2" });
    const added = runBuiltCli(["recipe", "add", recipePath, "--dir", bundle]);
    assert.equal(added.status, EXIT.USAGE, added.stdout);
    assert.match(added.stdout, /^  code: USAGE$/m);
    assert.match(added.stdout, /declares both logical 'progress_status' and storage field 'superbee_progress_status'/);

    const initialized = runBuiltCli(["init", "--dir", path.join(root, "fresh"), "--recipe", recipePath]);
    assert.equal(initialized.status, EXIT.USAGE, initialized.stdout);
    assert.match(initialized.stdout, /^  code: USAGE$/m);
    assert.match(initialized.stdout, /declares both logical 'progress_status' and storage field 'superbee_progress_status'/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
