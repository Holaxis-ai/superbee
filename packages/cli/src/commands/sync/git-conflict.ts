// `sync --inspect` and `sync --resolve take|revise` on a Git board. A plain `sync` keeps the teammate's
// version and saves yours to an export file; these verbs read that saved copy and settle it:
//
//   --inspect          your saved version and the teammate's kept one (origin/board, last fetch)
//   --resolve take     the teammate's version stays; your saved copy is discarded, and any unsent
//                      edit in the document is saved as a new copy before it is restored
//   --resolve revise   the document as it is now (edited to the result first) is the resolution;
//                      refused while it equals its upstream version and does not hold your copy
//
// A file that is not a document is named by its path. --resolve settles the one saved copy its --copy
// names, or nothing; --inspect shows the oldest, and take leaves the file alone while others wait.
//
// Nothing here fetches, commits or pushes: the next plain `sync` shares the result.
import { constants as fsConstants, existsSync, promises as fs, readFileSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { assertSafeConceptId, conceptIdFromPath, isReservedFile, parseMarkdown, pathFromConceptId, versionOfBytes } from "@superbee/core";
import { boardGitCommonDir, boardRefOf, bundleDirNameForProject, isConceptDocPath, readDocBytesAtRef, repoTopLevel, resolveBundleKey, retargetBoardInterior, runGit, saveCopyWithBody } from "@superbee/board-git";
import { resolveLocalBundleRoute } from "../../bundle.js";
import { commandToken } from "../../command-text.js";
import { defaultSyncStore, readBoardConflictCopies, saveBoardConflictCopy } from "../../cursor.js";
import { retiredInputRefusal } from "../../deprecation-notices.js";
import { CliError } from "../../errors.js";
import { cliInvocation } from "../../invocation.js";
import { render, resolveMode } from "../../output.js";
import { assertPathOutsidePrivateState } from "../../private-state-bundle-boundary.js";
import { copyIsCarried, copyName, decodesLosslessly, dirSuffix, firstStep, inspectCommand, resolveCommand } from "../../saved-conflicts.js";
import type { SyncCliDeps } from "../../sync-cli.js";
import { CLAIM_LOST_KEY, claimLostStatement, ENGINE_STAMPED_FIELDS, loadClaimPolicy, recordedOwner } from "./claim-conflict.js";
import { SYNC_FOLDER_LOCK_WAIT_MS, withSyncFolderLock, withSyncRootLock } from "./folder-lock.js";
import { parseSyncArgs } from "./orchestrate.js";
import { syncVerbNotApplicable } from "../../sync-outcomes.js";

/** The raw flags that ask for a conflict verb (as opposed to a hosted-only deletion verb). */
const CONFLICT_FLAGS = ["--inspect", "--resolve", "--doc", "--copy"] as const;
/** Hosted-only verbs: a Git board has no held or refused deletions, and no held link removals. */
const HOSTED_ONLY_FLAGS = ["--accept-deletes", "--restore-deletes", "--take-host-deletions", "--replace-links", "--max-documents"] as const;
/** Flags of the Git sync run that have no meaning for a conflict verb. */
const RUN_ONLY_FLAGS = ["establish", "pull-only", "yes", "migrate", "limit"] as const;
/** Content shown per side by --inspect; --out writes the teammate's version whole. */
const INSPECT_PREVIEW_CHARS = 4000;

function hasFlag(argv: readonly string[], flags: readonly string[]): boolean {
  for (const token of argv) {
    if (token === "--") return false;
    if (flags.some((flag) => token === flag || token.startsWith(`${flag}=`))) return true;
  }
  return false;
}

/** True when raw argv asks for `--inspect`, `--resolve`, `--doc` or `--copy`. */
export function requestsConflictVerb(argv: readonly string[]): boolean {
  return hasFlag(argv, CONFLICT_FLAGS);
}

/** True when raw argv asks for a verb only a hosted checkout has. */
export function requestsHostedOnlyVerb(argv: readonly string[]): boolean {
  return hasFlag(argv, HOSTED_ONLY_FLAGS);
}

/** The refusal for a hosted-only verb on any other target (a Git board, or a local bundle), naming the ones passed. */
export function hostedOnlyVerbError(home: "local" | "git" = "git", argv: readonly string[] = []): CliError {
  const passed = HOSTED_ONLY_FLAGS.filter((flag) => hasFlag(argv, [flag]));
  const flags = passed.length > 0 ? passed.map((flag) => flag.replace(/^--/, "")) : ["accept-deletes", "restore-deletes", "take-host-deletions", "replace-links"];
  return syncVerbNotApplicable(flags, home, "only a hosted checkout has them", `${cliInvocation()} sync --help`);
}

type Choice = "take" | "revise";

/** The sync CLI's deps plus the run directory a hosted checkout resolves from. */
export type GitConflictDeps = Partial<SyncCliDeps> & { cwd?: string };

interface ConflictArgs {
  id: string;
  inspect: boolean;
  /** As typed: {@link choiceOf} judges it once the board is known, since a hosted checkout takes more. */
  resolve?: string;
  /** The saved copy `--resolve` settles, by the name `--inspect` printed. */
  copy?: string;
  out?: string;
  dir?: string;
  json?: boolean;
}

function parseConflictArgs(argv: string[]): ConflictArgs {
  const { values } = parseSyncArgs(argv);
  const inv = cliInvocation();
  for (const flag of RUN_ONLY_FLAGS) {
    if ((values as Record<string, unknown>)[flag] !== undefined) {
      throw new CliError("USAGE", `--${flag} is not part of --inspect or --resolve; each is a step of its own`, { help: `${inv} sync --help` });
    }
  }
  if (values["accept-deletes"] !== undefined || values["restore-deletes"] !== undefined || values["take-host-deletions"] !== undefined || values["replace-links"] !== undefined) {
    throw hostedOnlyVerbError();
  }
  if (values.inspect !== undefined && values.resolve !== undefined) {
    throw new CliError("USAGE", "--inspect and --resolve are separate steps", { help: `${inv} sync --inspect --doc <id>` });
  }
  let target: string | undefined;
  if (values.inspect !== undefined) {
    // `--inspect --doc <id>` is the spelling; `--inspect <id>` is its alias, as in a hosted checkout.
    if (values.inspect === "" && values.doc === undefined) throw new CliError("USAGE", "--inspect needs --doc <id>; status lists the documents with a saved conflict", { help: `${inv} sync --inspect --doc <id>` });
    if (values.inspect !== "" && values.doc !== undefined && values.inspect !== values.doc) {
      throw new CliError("USAGE", `--inspect names '${values.inspect}' and --doc names '${values.doc}'; name one document`, { help: `${inv} sync --inspect --doc ${commandToken(values.doc)}` });
    }
    target = values.inspect === "" ? values.doc : values.inspect;
  } else if (values.resolve !== undefined) {
    if (values.doc === undefined) throw new CliError("USAGE", "--resolve needs --doc <id> and --copy <name>; --inspect prints the whole command", { help: `${inv} sync --inspect --doc <id>` });
    target = values.doc;
  } else {
    throw new CliError("USAGE", "--doc names the document for --inspect or --resolve", { help: `${inv} sync --inspect --doc ${commandToken(values.doc ?? "<id>")}` });
  }
  if (values.out !== undefined && values.inspect === undefined) {
    throw new CliError("USAGE", "--out writes the teammate's version for --inspect", { help: `${inv} sync --inspect --doc <id> --out <file>` });
  }
  if (values.copy !== undefined && values.resolve === undefined) {
    throw new CliError("USAGE", "--copy names the saved copy for --resolve; --inspect prints the whole command", { help: `${inv} sync --inspect --doc <id>` });
  }
  const raw = (target ?? "").trim();
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new CliError("USAGE", `'${raw}' is an absolute path; --doc takes a document id or a file's path inside the bundle, such as feeds/a.json`, { help: `${inv} sync --inspect --doc <id|path>` });
  }
  const id = conceptIdFromPath(raw);
  try {
    assertSafeConceptId(id);
  } catch (error) {
    throw new CliError("USAGE", `'${raw}' is not a document id or file path (${(error as Error).message})`, { help: `${inv} sync --inspect --doc <id>` });
  }
  return {
    id,
    inspect: values.inspect !== undefined,
    ...(values.resolve !== undefined ? { resolve: values.resolve } : {}),
    ...(values.copy !== undefined ? { copy: values.copy } : {}),
    ...(values.out !== undefined ? { out: values.out } : {}),
    ...(values.dir !== undefined ? { dir: values.dir } : {}),
    ...(values.json !== undefined ? { json: values.json } : {}),
  };
}

/** The choice, on what is now known to be a Git board. */
function choiceOf(resolve: string): Choice {
  if (resolve === "take" || resolve === "revise") return resolve;
  if (resolve === "keep") throw retiredInputRefusal("--resolve keep");
  throw new CliError("USAGE", `--resolve takes take or revise on a Git board, not '${resolve}'`, { help: `${cliInvocation()} sync --inspect --doc <id>` });
}

/** The board a conflict verb reads: its folder, the state key its exports live under, and the id's saved copy. */
interface Board {
  /** A Markdown document, or any other file, compared byte for byte. */
  kind: "document" | "file";
  root: string;
  relPath: string;
  file: string;
  /** The saved copy this run shows or settles, and its body companion. */
  exportPath: string;
  bodyExportPath: string | null;
  /** The document's other saved copies, each to be settled by a command of its own. */
  otherCopies: string[];
  exportDir: string;
  /** What `--resolve` was asked for; absent for `--inspect`. */
  choice: Choice | undefined;
}

/** The conflicted file's bytes, or null when no file is at its path. */
async function readBoardFile(board: Board): Promise<Buffer | null> {
  try {
    return await fs.readFile(board.file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Refuse to put a file where something is, or under anything but real folders: Git would remove what is
 * there. Each part is looked at by itself, since not every system says that a parent is a file.
 */
async function refuseIfTaken(args: ConflictArgs, board: Board): Promise<void> {
  const parts = board.relPath.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const place = path.join(board.root, ...parts.slice(0, depth));
    let found: Stats;
    try {
      found = await fs.lstat(place);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (depth < parts.length && found.isDirectory()) continue;
    throw new CliError("CONFLICT", `something else is at ${place}, so nothing changed; your saved copy stays at ${board.exportPath}`, {
      details: { id: args.id, saved_at: board.exportPath, reason: "not_a_regular_file" },
      help: "rename what is there, then run the command again",
    });
  }
}

/**
 * The bundle folder `--dir` names. `sync --dir` takes any folder of the project to run from, so a
 * folder inside a repository selects that project's board checkout, as a plain sync would, and a
 * board checkout or standalone board clone is its own repository's root. A folder outside any
 * repository is taken as the bundle itself (the resolver then reports that it is not a board).
 */
export function conflictBundleDir(dir: string | undefined, cwd: string): string | undefined {
  if (dir === undefined) return undefined;
  const requested = retargetBoardInterior(path.resolve(cwd, dir));
  const top = repoTopLevel(requested);
  if (top === null) return requested;
  const board = path.join(top, bundleDirNameForProject(top));
  return existsSync(board) ? board : top;
}

async function locateBoard(args: ConflictArgs, cwd: string): Promise<Board> {
  const inv = cliInvocation();
  const route = await resolveLocalBundleRoute(conflictBundleDir(args.dir, cwd), cwd);
  if (route.kind === "bound-board" && route.readiness !== "ready") {
    throw new CliError("CONFLICT", "the selected private board has a board-origin rebase pending; run sync first to recover it", { help: `${inv} sync${dirSuffix(args.dir)}` });
  }
  const root = route.kind === "bound-board" ? route.owner.bundleRoot : route.bundle.root;
  if (repoTopLevel(root) === null || runGit(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/${boardRefOf(root)}`]).status !== 0) {
    throw new CliError("USAGE", "--inspect and --resolve apply to a shared Git board or a hosted checkout; this bundle is neither, so sync has no conflicts to show", {
      details: { bundle: root },
      help: `${inv} sync --help`,
    });
  }
  const key = route.kind === "bound-board" ? route.owner.stateKey : resolveBundleKey(root);
  const relPath = pathFromConceptId(args.id);
  const exportDir = defaultSyncStore.exportsDir(key);
  const saved = readBoardConflictCopies(exportDir, root, true);
  const documentCopies = saved.filter((copy) => copy.relPath === relPath);
  if (isReservedFile(relPath)) {
    const oldest = documentCopies[0];
    throw new CliError("USAGE", `'${relPath}' is a reserved file, which --inspect and --resolve do not take${oldest === undefined ? "" : `; your version is saved at ${oldest.file}`}`, {
      help: oldest === undefined ? `${inv} sync${dirSuffix(args.dir)}` : firstStep(inv, { id: null, relPath }, args.dir),
    });
  }
  // A file that is not a document is saved under its own path, which a document id does not map to.
  const kind = documentCopies.length > 0 ? "document" : "file";
  const copies = kind === "document" ? documentCopies : saved.filter((copy) => copy.relPath === args.id);
  if (copies.length === 0) {
    throw new CliError("NOT_FOUND", `'${args.id}' has no saved conflict on this board: sync saves your version only when a teammate changed the same file; a file other than a document is named by its full path`, {
      details: { id: args.id, board: root },
      help: `${inv} sync${dirSuffix(args.dir)}`,
    });
  }
  const choice = args.resolve === undefined ? undefined : choiceOf(args.resolve);
  // --inspect shows the oldest; --resolve settles exactly the copy it names, or nothing.
  const copy = choice === undefined ? copies[0] : copies.find(({ file }) => copyName(readFileSync(file)) === args.copy);
  if (copy === undefined) {
    throw new CliError("CONFLICT", args.copy === undefined
      ? `--resolve needs --copy, the saved copy of '${args.id}' to settle; --inspect shows it and prints the whole command`
      : `the saved copy of '${args.id}' that command names is not there any more, and ${copies.length === 1 ? "another one waits" : `${copies.length} others wait`}; nothing changed`, {
      details: { id: args.id, saved_at: copies[0]!.file, reason: "copy_not_named" },
      help: inspectCommand(inv, args.id, args.dir),
    });
  }
  const file = kind === "document" ? relPath : args.id;
  return {
    kind,
    root,
    relPath: file,
    file: path.join(root, file),
    exportPath: copy.file,
    bodyExportPath: copy.bodyFile,
    otherCopies: copies.filter((other) => other !== copy).map((other) => other.file),
    exportDir,
    choice,
  };
}

function preview(content: string): { content: string; truncated: boolean; chars: number } {
  return { content: content.slice(0, INSPECT_PREVIEW_CHARS), truncated: content.length > INSPECT_PREVIEW_CHARS, chars: content.length };
}

function parsed(bytes: Buffer | null, relPath: string): { frontmatter: Record<string, unknown>; body: string } | null {
  if (bytes === null) return null;
  try {
    const doc = parseMarkdown(bytes.toString("utf8"), relPath);
    return { frontmatter: doc.frontmatter as Record<string, unknown>, body: doc.body };
  } catch {
    return null;
  }
}

/** Top-level frontmatter keys whose values differ between the two sides; the engine's own stamps excluded. */
function frontmatterDiffers(local: Record<string, unknown>, remote: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  keys.delete("timestamp");
  for (const stamped of ENGINE_STAMPED_FIELDS) keys.delete(stamped);
  return [...keys].filter((key) => JSON.stringify(local[key]) !== JSON.stringify(remote[key])).sort();
}

/**
 * How the two sides' frontmatter differs, with the converge's own claim rule: when a declared
 * owner field diverged, every claim coordinate leaves the list (re-applying it would take the
 * document back from the arbitrated owner) and the ownership statement is reported instead.
 */
interface Divergence {
  differs: string[];
  /** Present when a declared claim diverged; `statement` only when an owner can be named honestly. */
  claim?: { statement?: string; only: boolean };
}

async function divergenceOf(board: Board, local: Buffer, remote: Buffer | null): Promise<Divergence> {
  if (board.kind === "file") return { differs: [] };
  const localDoc = parsed(local, board.relPath);
  const remoteDoc = parsed(remote, board.relPath);
  if (localDoc === null || remoteDoc === null) return { differs: [] };
  const differs = frontmatterDiffers(localDoc.frontmatter, remoteDoc.frontmatter);
  const policy = await loadClaimPolicy(board.root);
  const coordinates = policy.forType(remoteDoc.frontmatter.type);
  const ownerField = coordinates?.ownerField;
  if (coordinates === undefined || ownerField === undefined || !differs.includes(ownerField)) return { differs };
  const rest = differs.filter((key) => !coordinates.fields.includes(key));
  const statement =
    recordedOwner(localDoc.frontmatter, ownerField) !== undefined && policy.provenance !== undefined
      ? claimLostStatement(recordedOwner(remoteDoc.frontmatter, ownerField), policy.provenance)
      : undefined;
  return { differs: rest, claim: { ...(statement !== undefined ? { statement } : {}), only: rest.length === 0 && localDoc.body === remoteDoc.body } };
}

/**
 * True when restoring the upstream version would erase something: the document differs from upstream
 * by more than engine stamps, and is not simply the copy this take was asked to discard.
 */
function takeWouldErase(board: Board, local: Buffer, remote: Buffer | null, present: Buffer | null): boolean {
  if (present === null || board.otherCopies.length > 0) return false;
  if (remote !== null && copyIsCarried(board.relPath, present, remote)) return false;
  return !copyIsCarried(board.relPath, present, local);
}

/** The upstream version, or a refusal that names the saved copy and never prints what Git returned. */
function readUpstream(board: Board, id: string): Buffer | null {
  try {
    return readDocBytesAtRef(board.root, `refs/remotes/${boardRefOf(board.root)}`, board.relPath);
  } catch {
    throw new CliError("RUNTIME", `the upstream version of '${id}' could not be read, so nothing changed and your saved copy stays at ${board.exportPath}; merge what you need by hand, then delete that file`, {
      details: { id, saved_at: board.exportPath },
    });
  }
}

function claimFields(divergence: Divergence): Record<string, unknown> {
  return divergence.claim?.statement !== undefined ? { [CLAIM_LOST_KEY]: divergence.claim.statement } : {};
}

function commandFor(args: ConflictArgs, choice: Choice, local: Buffer): string {
  return String(resolveCommand(cliInvocation(), choice, args.id, copyName(local), args.dir));
}

/** `--inspect --out`: the teammate's version written whole to a file outside the bundle. */
async function writeRemoteOut(args: ConflictArgs, board: Board, remote: Buffer | null, cwd: string): Promise<void> {
  if (args.out === undefined) return;
  if (remote === null) throw new CliError("NOT_FOUND", `the teammate's side has no version of '${args.id}' to write: it was deleted there`, { details: { id: args.id } });
  const outHelp = `${cliInvocation()} sync --inspect --doc ${commandToken(args.id)} --out <file outside the bundle>`;
  if (args.out.trim() === "" || args.out.trim() === "-") {
    throw new CliError("USAGE", "--out takes a file path; the teammate's version is not streamed to stdout here", { help: outHelp });
  }
  const out = path.resolve(cwd, args.out);
  let landing = out;
  try {
    landing = path.join(await fs.realpath(path.dirname(out)), path.basename(out));
  } catch {
    // The parent does not exist yet; the write below fails on its own.
  }
  assertPathOutsidePrivateState(out);
  assertPathOutsidePrivateState(landing);
  const root = await fs.realpath(board.root);
  if (landing === root || landing.startsWith(`${root}${path.sep}`)) {
    throw new CliError("USAGE", "--out must be outside the bundle, or the file would be synced as a document", { help: outHelp });
  }
  // A link at the target itself would carry the write wherever it points, so the open refuses one
  // (O_NOFOLLOW) in the same step that creates or truncates the file.
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(out, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0), 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new CliError("USAGE", "--out must not be a symbolic link", { help: outHelp });
    throw error;
  }
  try {
    await handle.writeFile(remote);
  } finally {
    await handle.close();
  }
}

/** One side as shown: a document's version, or a file's size and digest with its text only when it decodes losslessly. */
function side(board: Board, bytes: Buffer): Record<string, unknown> {
  const text = bytes.toString("utf8");
  if (board.kind === "document") return { version: versionOfBytes(text), ...preview(text) };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes: bytes.length, sha256, ...(decodesLosslessly(bytes) ? preview(text) : { content: null, binary: true }) };
}

async function runInspect(args: ConflictArgs, board: Board, cwd: string): Promise<Record<string, unknown>> {
  const local = await fs.readFile(board.exportPath);
  const remote = readUpstream(board, args.id);
  await writeRemoteOut(args, board, remote, cwd);
  const divergence = await divergenceOf(board, local, remote);
  const present = await readBoardFile(board);
  const deleted = remote === null;
  const others = board.otherCopies.length > 0;
  const take = others
    ? `this copy is discarded and the ${board.kind} left as it is, since another copy waits`
    : `${deleted ? "the shared board has no such file, and that" : "the teammate's version"} stands; your saved copy is discarded` +
      (takeWouldErase(board, local, remote, present) ? `; your unsent edit in the ${board.kind} is saved as a new copy first` : "");
  return {
    conflict: args.id,
    ...(board.kind === "file" ? { kind: "file" } : {}),
    file: board.file,
    reason: deleted ? "deleted_remotely" : "changed_remotely",
    local: { saved_at: board.exportPath, ...(board.bodyExportPath !== null ? { saved_body: board.bodyExportPath } : {}), ...side(board, local) },
    remote: { ref: `${boardRefOf(board.root)} (as of the last fetch)`, ...(deleted ? { deleted: true } : { ...(present?.equals(remote) ? { file: board.file } : {}), ...side(board, remote) }) },
    ...claimFields(divergence),
    ...(divergence.differs.length > 0 ? { frontmatter_differs: divergence.differs } : {}),
    ...(others ? { other_copies: board.otherCopies } : {}),
    ...(args.out !== undefined ? { remote_written_to: path.resolve(cwd, args.out) } : {}),
    choices: {
      take,
      revise: `edit the ${board.kind} to the result you want, or write it again if it was deleted, then run the revise command and sync`,
    },
    help: [commandFor(args, "take", local), commandFor(args, "revise", local), `${cliInvocation()} sync${dirSuffix(args.dir)}`],
  };
}

async function discardSavedCopy(board: Board): Promise<void> {
  await fs.rm(board.exportPath, { force: true });
  if (board.bodyExportPath !== null) await fs.rm(board.bodyExportPath, { force: true });
}

async function runResolve(args: ConflictArgs, board: Board): Promise<Record<string, unknown>> {
  const inv = cliInvocation();
  const { choice } = board;
  const local = await fs.readFile(board.exportPath);
  const remote = readUpstream(board, args.id);
  const divergence = await divergenceOf(board, local, remote);
  const present = await readBoardFile(board);
  let fileState: string;
  let unsentSavedAt: string | undefined;
  if (choice === "take") {
    // take means the teammate's version, so any edit made since the converge is put back to it,
    // unless another copy waits: this take then only sets this one aside.
    // Words that are not upstream are saved first, since Git history does not hold them.
    if (present !== null && takeWouldErase(board, local, remote, present)) {
      unsentSavedAt = saveBoardConflictCopy(board.exportDir, board.root, () =>
        saveCopyWithBody(board.exportDir, board.relPath, present, isConceptDocPath(board.relPath))).exportPath;
    }
    if (board.otherCopies.length > 0) {
      fileState = "unchanged";
    } else if (remote === null) {
      if (present !== null) await fs.rm(board.file, { force: true });
      fileState = present === null ? "absent" : "removed";
    } else if (present !== null && present.equals(remote)) {
      fileState = "unchanged";
    } else {
      if (present === null) await refuseIfTaken(args, board);
      const restored = runGit(board.root, ["restore", `--source=refs/remotes/${boardRefOf(board.root)}`, "--worktree", "--", board.relPath]);
      if (restored.status !== 0) {
        throw new CliError("RUNTIME", `could not restore the teammate's version of '${args.id}'; your saved copy was kept`, {
          details: { id: args.id, git: restored.stderr.trim() },
          help: commandFor(args, "take", local),
        });
      }
      fileState = "restored";
    }
  } else {
    if (present === null) {
      throw new CliError("CONFLICT", `'${args.id}' is not in the bundle: write it again as you want it first, or use take, which ${board.otherCopies.length > 0 ? "discards this copy and leaves the others" : "accepts the deletion"}`, {
        details: { id: args.id, saved_at: board.exportPath },
        help: inspectCommand(inv, args.id, args.dir),
      });
    }
    if (remote !== null && present.equals(remote) && !copyIsCarried(board.relPath, local, present)) {
      throw new CliError("CONFLICT", `'${args.id}' equals its upstream version and does not hold your saved copy, so revise would discard the copy with nothing carried; edit the ${board.kind} first, or use take, which discards the copy and leaves this ${board.kind} unchanged`, {
        details: { id: args.id, saved_at: board.exportPath },
        help: commandFor(args, "take", local),
      });
    }
    fileState = "unchanged";
  }
  // The resolution is recorded by removing the saved copy, after any write it needed.
  await discardSavedCopy(board);
  const now = await readBoardFile(board);
  const sends = now === null ? remote !== null : remote === null || !now.equals(remote);
  const sync = `${inv} sync${dirSuffix(args.dir)}`;
  return {
    resolved: args.id,
    choice,
    file: board.file,
    file_state: fileState,
    discarded: board.exportPath,
    sent: false,
    ...claimFields(divergence),
    ...(board.otherCopies.length > 0 ? { other_copies: board.otherCopies } : {}),
    ...(unsentSavedAt !== undefined ? { unsent_edit_saved_at: unsentSavedAt } : {}),
    next: unsentSavedAt !== undefined
      ? `your unsent edit is saved at ${unsentSavedAt} and stays listed until you settle it`
      : board.otherCopies.length > 0
      ? `this copy is settled; ${board.otherCopies.length} other saved cop${board.otherCopies.length === 1 ? "y" : "ies"} of this ${board.kind} to settle the same way`
      : sends
        ? `resolved, not pushed yet: run ${sync} to share the ${board.kind} as it is now`
        : `resolved: the ${board.kind} matches the teammate's version, so there is nothing to push for it`,
    help: board.otherCopies.length > 0 || unsentSavedAt !== undefined ? [inspectCommand(inv, args.id, args.dir)] : sends ? [sync] : [],
  };
}

/**
 * `sync --inspect` / `sync --resolve` on anything that is not a hosted checkout. A Git board with a
 * saved conflict answers; any other bundle is refused with the reason.
 */
export async function gitConflictVerb(argv: string[], deps: GitConflictDeps = {}): Promise<void> {
  const args = parseConflictArgs(argv);
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text));
  const cwd = deps.cwd ?? process.cwd();
  const mode = resolveMode({ json: args.json });
  const board = await locateBoard(args, cwd);
  if (args.inspect) return stdout(render(await runInspect(args, board, cwd), mode));
  // Under the locks a sync and a document write hold, in the order they take them, and looked up again there:
  // until then the copy could be settled, its path taken by a new one, or the document written.
  const locked = await withSyncFolderLock(boardGitCommonDir(board.root)!, SYNC_FOLDER_LOCK_WAIT_MS, () =>
    withSyncRootLock(board.root, async () => runResolve(args, await locateBoard(args, cwd))));
  if (locked.kind === "busy") {
    throw new CliError("GIT_BUSY", "a sync is running in this folder, so nothing changed; run the command again once it finishes", { details: { retryable: true, holder_pid: locked.holderPid } });
  }
  const record = locked.value;
  stdout(render(record, mode));
}
