/**
 * Exact filesystem identity for the filesystem adapter.
 *
 * A bundle-relative path `rel` names ONE physical entry only when every segment's on-disk
 * spelling equals the requested spelling. On a case- or normalization-insensitive filesystem
 * (case-insensitive APFS, NTFS, ext4 casefold, normalization-insensitive APFS) two distinct
 * canonical ids would otherwise reach one file, so reads, compare-and-swap, and deletes would
 * alias. This module is the single owner of that decision:
 *
 * - Observations record every `rel` segment's inode, verify each segment's spelling by listing
 *   before and after use, confirm any would-be alias by probing the requested spelling against
 *   the recorded inode, and hold the read handle open through the post-walk so the bytes stay
 *   bound to a live inode. They hold no lock and write nothing, so an absent bundle root stays
 *   absent. A symbolic link observed by any probe is refused; a link swapped in and out
 *   entirely between two probes of one observation can be traversed by the operating system
 *   during a listing or open, but its bytes can never be returned as EXACT, because the leaf
 *   witness at the post-walk must match the entry the requested path reaches.
 * - A bulk read runs its observations inside one {@link ObservationPass}: the same protocol per
 *   path, but a directory's listing is taken once and reused while the directory's change
 *   witness proves its entry set unchanged, and every EXACT verdict that used a reused listing has
 *   its post-walk repeated at the end of the pass without trusting timestamps. Listing the parent
 *   per observation would make a pass over a directory of N documents read O(N²) directory
 *   entries. The speedup assumes local disks, whose directory times advance on every entry change;
 *   on Linux any other filesystem type lists per use, and elsewhere a mount whose times can lie
 *   (network or FUSE attribute caches, settable Windows directory times) is covered by the
 *   end-of-pass re-verification, short of an inode number reused within the pass.
 * - Mutations hold one cross-process lock keyed by a pure fold of the root and `rel`, decide
 *   inside it, create directories one segment at a time with a spelling check, and publish a
 *   first-created leaf with `link` so the host's own equivalence refuses a second spelling the
 *   fold did not equate; a first-creation race cannot succeed with the wrong spelling and cannot
 *   silently replace the winner.
 *
 * An observation's linearization point is the post-walk that validated the bytes: what it returns
 * is a state of THIS identity at that instant, never a foreign one and never bytes straddling two
 * states. A read concurrent with a legitimate same-spelling replacement may therefore return the
 * old value or the new one, both real; a caller that needs one state across several reads uses
 * versions and compare-and-swap, as mutations already do. Sustained interference is bounded
 * rather than resolved: after MAX_RESTARTS the observation refuses with
 * {@link ConcurrentReplacementError} instead of attributing bytes to a state it cannot name.
 * This rests on published bytes being immutable per inode — every write publishes a complete temp
 * file with `link` or `rename` and never edits a live one — since the bytes are read BEFORE the
 * post-walk. A non-core writer editing a published file in place is the case it excludes.
 *
 * Exactness applies to `rel` segments only. The bundle root is the declared storage context:
 * a root (tail) segment that already exists as a directory under any spelling is accepted,
 * and the root's spelling is folded into the lock key rather than verified.
 *
 * Every filesystem call goes through a {@link FilesystemIdentityPort} passed to the protocol
 * functions. Production constructs a Node binding with the backend's captured host policy;
 * the policy supplies classifications, never a replacement identity protocol. Normalizing stores that rewrite names on
 * write (legacy HFS+) are unsupported: an id whose NFD form differs from its own form is written
 * and then refused as an alias on every later observation, never silently aliased.
 */

import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { BigIntStats, Stats } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { ConcurrentReplacementError, FilesystemIdentityAliasError, InvalidInputError } from "./errors.js";
import { acquireFilesystemIdentityLock, filesystemMutationLockRoot, filesystemRelationshipCache } from "./filesystem-lock.js";
import { captureFilesystemHostPolicy, type FilesystemHostPolicy } from "./filesystem-host.js";
import { foldSegment } from "./identity-fold.js";
import { identityTempName } from "./filesystem-temp-name.js";

export { foldSegment };

export type EntryKind = "file" | "directory" | "symlink" | "other";

/** The `(dev, ino)` pair that binds a name to a physical entry for one observation. */
export interface EntryWitness {
  dev: number;
  ino: number;
}

export interface ProbeResult extends EntryWitness {
  kind: EntryKind;
}

/** A listing entry: spelling and kind only. Listings never carry inodes; witnesses come from `probe`. */
export interface ListedEntry {
  name: string;
  kind: EntryKind;
}

/** An opaque open-file token owned by the port; the protocol never inspects it. */
export type PortHandle = object;

export interface OpenedFile extends EntryWitness {
  handle: PortHandle;
}

export interface IdentityDescriptor {
  root: string;
  rel: string;
}

/**
 * A directory's change witness: its `(dev, ino)` plus nanosecond modification and status-change
 * times. Every entry created, removed, or renamed in a directory advances both times, so an
 * unchanged witness taken after the times have settled means the directory's entry set has not
 * changed since.
 */
export interface DirectoryWitness {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

/**
 * The complete filesystem surface the protocol needs. `probe` is `lstat` and never follows a
 * symlink; `mkdir` is deliberately NON-recursive: exact directory creation is decided one
 * segment at a time against the parent listing.
 */
export interface FilesystemIdentityPort {
  /** Host semantics used by the protocol for narrowly platform-specific filesystem recovery. */
  readonly isTransientOpenError?: (error: unknown) => boolean;
  readonly isReplacementConflict?: (error: unknown) => boolean;
  /** `lstat`; `null` when nothing is at the path (ENOENT or ENOTDIR). */
  probe(target: string): Promise<ProbeResult | null>;
  /** Directory listing, names and kinds only; `null` when the directory is absent. */
  entries(dir: string): Promise<ListedEntry[] | null>;
  /**
   * `stat` of `dir` as a {@link DirectoryWitness}; `null` when nothing is there. It follows a final
   * symbolic link, as `entries` does, so a bundle root reached through a link is witnessed by the
   * directory that is listed (a link at a `rel` segment is refused by the walk's probes). Optional:
   * an observation pass over a port without it reuses no listing and lists as single reads do.
   */
  directoryWitness?(dir: string): Promise<DirectoryWitness | null>;
  /** Open for reading and `fstat` the handle; throws the filesystem error otherwise. */
  open(target: string): Promise<OpenedFile>;
  readAll(handle: PortHandle): Promise<Buffer>;
  contentStamp?(handle: PortHandle): Promise<{ value: string; settled: boolean } | undefined>;
  /**
   * {@link contentStamp} for the file at `target`, by `lstat` instead of an open handle: the same
   * value, settling rule and volume trust. A link, a missing file or an untrusted volume gives
   * `undefined`. For derived state kept outside the bundle that must notice any change to a file's
   * bytes without reading them.
   */
  pathContentStamp?(target: string): Promise<{ value: string; settled: boolean } | undefined>;
  relationshipCache?(root: string, key: string): ReturnType<typeof filesystemRelationshipCache> | undefined;
  close(handle: PortHandle): Promise<void>;
  stat(target: string): Promise<{ mtime: Date }>;
  mkdir(dir: string): Promise<"created" | "exists">;
  writeTemp(dir: string, name: string, bytes: Uint8Array): Promise<void>;
  /**
   * Hard-link `from` to `to` without replacing anything: `exists` when ANY entry the host equates
   * with `to` is present; `unsupported` when the filesystem has no hard links (EPERM, ENOTSUP,
   * EOPNOTSUPP, EXDEV); other failures throw.
   */
  link(from: string, to: string): Promise<"linked" | "exists" | "unsupported">;
  rename(from: string, to: string): Promise<void>;
  /** Give `to` the read, write and execute bits of `from` (never setuid, setgid or sticky), so a replacement keeps them. */
  copyMode?(from: string, to: string): Promise<void>;
  unlink(target: string): Promise<void>;
  claim(key: string, identity: IdentityDescriptor): Promise<() => Promise<void>>;
}

/**
 * A host can transiently deny replacement while another process is closing a read handle or a
 * scanner holds the destination. An in-place rename retry cannot remain bound to the complete
 * parent-and-leaf observation: either can change after any final check. Abort this attempt instead,
 * mapping only a host-classified replacement conflict to the typed
 * contention signal owned by the higher-level fresh read/decide/CAS loop. Every other platform and
 * errno remains the original immediate failure.
 */
async function replaceExistingLeaf(
  port: FilesystemIdentityPort,
  tmp: string,
  target: string,
  rel: string,
): Promise<void> {
  try {
    await port.rename(tmp, target);
  } catch (err) {
    if (port.isReplacementConflict?.(err)) {
      throw new ConcurrentReplacementError(rel, 1, 10);
    }
    throw err;
  }
}

/**
 * A symbolic link at a `rel` segment. The walk never follows links: a link's own inode is not the
 * inode of what opening it would reach, so no exactness verdict is possible. Refused as caller
 * input (the layout is unsupported) rather than reported as a runtime failure.
 */
export class FilesystemSymlinkEntryError extends InvalidInputError {
  readonly rel: string;
  readonly segment: string;

  constructor(rel: string, segment: string) {
    super(`Path '${rel}' reaches a symbolic link at segment '${segment}'; symlinked entries inside a bundle are unsupported.`);
    this.name = "FilesystemSymlinkEntryError";
    this.rel = rel;
    this.segment = segment;
  }
}

/**
 * A regular file where a directory is needed (or the reverse) at an exactly spelled segment.
 * A runtime state of the bundle, not a caller-input error, so it is not an `InvalidInputError`.
 */
export class FilesystemShapeMismatchError extends Error {
  readonly rel: string;
  readonly segment: string;

  constructor(rel: string, segment: string) {
    super(`Path '${rel}' needs a directory at segment '${segment}' but a regular file exists there.`);
    this.name = "FilesystemShapeMismatchError";
    this.rel = rel;
    this.segment = segment;
  }
}

const ABSENT_PATH_CODES = new Set(["ENOENT", "ENOTDIR"]);

function isAbsentPathError(err: unknown): boolean {
  return ABSENT_PATH_CODES.has((err as NodeJS.ErrnoException)?.code ?? "");
}

/**
 * Split `rel` into its exact segments. Ids and keys are validated upstream by `paths.ts`; this
 * repeats the containment guard so no caller can escape the bundle root even if it skipped
 * that guard. Lone `.` segments are dropped, exactly as `path.resolve` used to collapse them.
 */
function relSegments(rel: string): string[] {
  if (typeof rel !== "string" || rel.startsWith("/")) {
    throw new InvalidInputError(`Path '${String(rel)}' resolves outside the bundle root.`);
  }
  const segments = rel.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    throw new InvalidInputError(`Path '${rel}' resolves outside the bundle root.`);
  }
  return segments;
}

// ── identity key ──────────────────────────────────────────────────────────────

/** The physical path of the longest existing ancestor of `resolved`, plus the absent remainder. */
async function existingAnchor(resolved: string): Promise<{ anchor: string; tail: string[] }> {
  const tail: string[] = [];
  let candidate = resolved;
  for (;;) {
    try {
      return { anchor: await fs.realpath(candidate), tail };
    } catch (err) {
      if (!isAbsentPathError(err)) throw err;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return { anchor: candidate, tail };
    tail.unshift(path.basename(candidate));
    candidate = parent;
  }
}

/**
 * The lock key for one logical identity `(root, rel)`: a digest of the fully folded physical
 * root path and the folded `rel`. The WHOLE existing ancestor chain is resolved and folded, so
 * the key is identical whether it is computed before or after any part of the root is created,
 * and identical for every case or normalization spelling of any segment. It depends on nothing
 * else: not the environment, the clock, the process, or the host name.
 */
async function foldedPhysicalRoot(root: string): Promise<string> {
  const { anchor, tail } = await existingAnchor(path.resolve(root));
  const anchorSegments = anchor.split(path.sep).filter((segment, index) => index === 0 || segment !== "");
  return [...anchorSegments, ...tail].map(foldRootSegment).join("/");
}

/**
 * The bundle root's own segments fold with compatibility decomposition, which is wider than
 * {@link foldSegment}. Every released build derives the root key this way, and processes on
 * different builds exclude each other only while they derive the same root key. A wider root
 * fold can only make two differently spelled roots share one lock.
 */
function foldRootSegment(segment: string): string {
  return segment.normalize("NFKD").toLowerCase().toUpperCase().toLowerCase();
}

export async function identityKey(root: string, rel: string): Promise<string> {
  const foldedRel = relSegments(rel).map(foldSegment).join("/");
  return createHash("sha256").update(`superbee-identity/v1\0${await foldedPhysicalRoot(root)}\0${foldedRel}`).digest("hex");
}

/** Same root key before/after directory creation; physical replacement is a separate witness. */
export async function filesystemRootMutationKey(root: string): Promise<string> {
  return createHash("sha256").update(`superbee-root-mutation/v1\0${await foldedPhysicalRoot(root)}`).digest("hex");
}

/** Existing physical-root/ancestor witnesses supplement the stable coordination pathname. */
export async function filesystemRootWitness(port: FilesystemIdentityPort, root: string): Promise<string> {
  const physical = await fs.realpath(root);
  const witnesses: Array<[string, number, number]> = [];
  let current = physical;
  for (;;) {
    const witness = await port.probe(current);
    if (!witness || witness.kind !== "directory") throw new InvalidInputError("Inventory guard root identity is unavailable.");
    witnesses.push([current, witness.dev, witness.ino]);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return createHash("sha256").update(JSON.stringify(witnesses)).digest("hex");
}

const rootMutationQueues = new Map<string, Promise<void>>();

/** Internal per-backend root coordinator; never re-exported by a public entrypoint. */
export function createFilesystemMutationCoordinator(
  _port: FilesystemIdentityPort,
  root: string,
  hostPolicy?: FilesystemHostPolicy,
): { run<T>(body: () => Promise<T>): Promise<T>; namespace(): string } {
  const policy = captureFilesystemHostPolicy(hostPolicy);
  let lockRoot: string | undefined;
  const namespace = () => lockRoot ??= filesystemMutationLockRoot(root, policy);
  return Object.freeze({
    namespace,
    async run<T>(body: () => Promise<T>): Promise<T> {
      const key = await filesystemRootMutationKey(root);
      const lockRoot = namespace();
      const queueKey = `${lockRoot}:${key}`;
      const previous = rootMutationQueues.get(queueKey) ?? Promise.resolve();
      const run = previous.then(async () => {
        const release = await acquireFilesystemIdentityLock(key, root, { portableRoot: root, lockRoot, hostPolicy: policy });
        try { return await body(); } finally { await release(); }
      });
      const settled = run.then(() => {}, () => {});
      rootMutationQueues.set(queueKey, settled);
      void settled.then(() => { if (rootMutationQueues.get(queueKey) === settled) rootMutationQueues.delete(queueKey); });
      return run;
    },
  });
}

// ── pure decisions ────────────────────────────────────────────────────────────

function sameWitness(a: EntryWitness, b: EntryWitness): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export type ConfirmVerdict = "continue" | "absent" | "aliased" | "restart";

/**
 * The confirmed-witness rule for one `rel` segment: a fresh probe of the requested spelling is
 * compared with the inode recorded for that segment earlier in the same observation, whether or
 * not the exact spelling is present in the parent listing. A listing on its own is never a
 * verdict: an entry can be REPLACED under its own spelling (a non-core actor swapping a whole
 * directory) without the listing changing at all, and that must restart the observation rather
 * than let records from two different states pass as one EXACT read (I6). ALIASED requires the
 * probe to reach the recorded inode while the exact spelling is absent; a different inode is
 * ambiguous (replaced under either spelling, or deleted and recreated) and restarts; a
 * same-spelling replacement is NOT an alias.
 */
export function confirmAlias(
  listingHasExact: boolean,
  probe: ProbeResult | null,
  recorded: EntryWitness,
): ConfirmVerdict {
  if (probe === null) return "absent";
  if (!sameWitness(probe, recorded)) return "restart";
  return listingHasExact ? "continue" : "aliased";
}

export type LeafVerdict = "exact" | "replaced" | "aliased" | "absent";

export interface LeafSnapshot {
  /** The exact spelling is present in the fresh listing of the parent. */
  listed: boolean;
  /** `probe(parent/leaf)` taken after that listing. */
  probe: ProbeResult | null;
  /** The inode the observation is bound to: the open handle's, or the recorded leaf for handle-less observations. */
  handle: EntryWitness;
}

/**
 * Post-use verdict for the leaf, over the six cells of (listed, probe): the bytes came from the
 * handle's inode, which must still be what the requested spelling reaches, under its own name.
 */
export function classifyLeaf(snapshot: LeafSnapshot): LeafVerdict {
  if (snapshot.probe === null) return "absent";
  if (!sameWitness(snapshot.probe, snapshot.handle)) return "replaced";
  return snapshot.listed ? "exact" : "aliased";
}

export type MkdirVerdict = "created" | "exact" | "aliased" | "shape-mismatch";

/**
 * Verdict for one non-recursive `mkdir` outcome against the parent listing. A `rel` segment
 * that already exists is exact only under the requested spelling and only as a directory; a
 * tail (root) segment that already exists as a directory is accepted under any spelling.
 */
export function classifyMkdir(
  outcome: "created" | "exists",
  listing: ListedEntry[],
  segment: string,
  isTail: boolean,
): MkdirVerdict {
  if (outcome === "created") return "created";
  const exact = listing.find((entry) => entry.name === segment);
  if (exact === undefined) return isTail ? "exact" : "aliased";
  return exact.kind === "directory" ? "exact" : "shape-mismatch";
}

// ── walks ─────────────────────────────────────────────────────────────────────

/** `probe` that refuses a symbolic link at any `rel` segment (the walk never follows links). */
async function probeSegment(
  port: FilesystemIdentityPort,
  candidate: string,
  rel: string,
  segment: string,
): Promise<ProbeResult | null> {
  const probed = await port.probe(candidate);
  if (probed !== null && probed.kind === "symlink") throw new FilesystemSymlinkEntryError(rel, segment);
  return probed;
}

function hasExact(listing: ListedEntry[], segment: string): boolean {
  return listing.some((entry) => entry.name === segment);
}

/** The one listed spelling other than `segment` that folds to it, for the refusal message only. */
function existingSpelling(names: Iterable<string>, segment: string): string | undefined {
  const folded = foldSegment(segment);
  const matches = [...names].filter((name) => name !== segment && foldSegment(name) === folded);
  return matches.length === 1 ? matches[0] : undefined;
}

/** "folder" or "file" for the entry an alias spelling reaches; position decides when its kind is unknown. */
function entryNoun(kind: EntryKind | undefined, leaf: boolean): "file" | "folder" {
  if (kind === undefined) return leaf ? "file" : "folder";
  return kind === "directory" ? "folder" : "file";
}

function aliasRefusal(
  rel: string,
  segments: string[],
  index: number,
  names: Iterable<string>,
  kind: EntryKind | undefined,
): FilesystemIdentityAliasError {
  const segment = segments[index]!;
  return new FilesystemIdentityAliasError(rel, segment, existingSpelling(names, segment), entryNoun(kind, index === segments.length - 1), index);
}

/** {@link aliasRefusal} from a listing with kinds: the folded match's own kind names it. */
function aliasRefusalFromListing(rel: string, index: number, listing: ListedEntry[], leaf: boolean): FilesystemIdentityAliasError {
  const segment = relSegments(rel)[index]!;
  const existing = existingSpelling(listing.map((entry) => entry.name), segment);
  const kind = existing === undefined ? undefined : listing.find((entry) => entry.name === existing)?.kind;
  return new FilesystemIdentityAliasError(rel, segment, existing, entryNoun(kind, leaf), index);
}

/** What a verifying walk needs from a parent listing: exact-spelling membership. */
interface ListingView {
  has(name: string): boolean;
  names(): Iterable<string>;
}

/** Where a verifying walk gets each parent listing; `null` when the directory is absent. */
type ListingSource = (dir: string) => Promise<ListingView | null>;

function listingView(names: Set<string>): ListingView {
  return { has: (name) => names.has(name), names: () => names };
}

/** One fresh `entries` call per use: the single-read protocol. */
function freshListings(port: FilesystemIdentityPort): ListingSource {
  return async (dir) => {
    const listing = await port.entries(dir);
    return listing === null ? null : { has: (name) => hasExact(listing, name), names: () => listing.map((entry) => entry.name) };
  };
}

type Realization =
  | { state: "exact"; leaf: ProbeResult }
  /** `rel` segments `[0, depth)` exist and are directories; segment `depth` is absent. */
  | { state: "absent"; depth: number }
  | { state: "shape-mismatch"; segment: string };

/**
 * M-REALIZE: per segment, root to leaf, it must exist and the parent listing must carry its exact
 * spelling. A listing-only alias decision is sound here because the identity lock is held: no
 * same-key operation can remove the leaf concurrently, and core never removes directories.
 */
async function walkExact(
  port: FilesystemIdentityPort,
  rootResolved: string,
  segments: string[],
  rel: string,
): Promise<Realization> {
  let parent = rootResolved;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const candidate = path.join(parent, segment);
    const probed = await probeSegment(port, candidate, rel, segment);
    if (probed === null) return { state: "absent", depth: index };
    const listing = await port.entries(parent);
    if (listing === null) return { state: "absent", depth: index };
    if (!hasExact(listing, segment)) throw aliasRefusal(rel, segments, index, listing.map((entry) => entry.name), probed.kind);
    if (index === segments.length - 1) return { state: "exact", leaf: probed };
    if (probed.kind !== "directory") return { state: "shape-mismatch", segment };
    parent = candidate;
  }
  throw new InvalidInputError(`Path '${rel}' resolves outside the bundle root.`);
}

// ── observation ───────────────────────────────────────────────────────────────

const MAX_RESTARTS = 3;

export type Observation<T> = { state: "exact"; value: T } | { state: "absent" };

type WalkVerdict = "continue" | "absent" | "restart";

/**
 * O-PROBE: walk `rel` root to leaf recording each segment's witness. `complete` is false when a
 * segment is absent or a non-leaf segment is not a directory; `recorded` then holds every segment
 * that exists (the non-directory included), which the caller still confirms so an alias spelling of an existing
 * directory prefix is refused rather than reported as absent.
 */
async function recordWalk(
  port: FilesystemIdentityPort,
  rootResolved: string,
  segments: string[],
  rel: string,
): Promise<{ recorded: ProbeResult[]; complete: boolean }> {
  const recorded: ProbeResult[] = [];
  let parent = rootResolved;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const candidate = path.join(parent, segment);
    const probed = await probeSegment(port, candidate, rel, segment);
    if (probed === null) return { recorded, complete: false };
    recorded.push(probed);
    if (index < segments.length - 1 && probed.kind !== "directory") return { recorded, complete: false };
    parent = candidate;
  }
  return { recorded, complete: true };
}

/**
 * One listing walk under the confirmed-witness rule. Every DIRECTORY segment is probed and
 * compared with its recorded inode even when its exact spelling is listed, so a directory
 * replaced under the same spelling between walks restarts the observation instead of letting the
 * replacement's contents pass as EXACT (I6: under non-core directory renames the protocol
 * restarts or refuses; A11 narrows only the case where a rename away and back restores the SAME
 * inode between two probes of one walk, which no witness can distinguish from no change). The
 * LEAF of a handle-bearing pre-walk is deliberately exempt when its spelling is listed: a
 * same-spelling document replacement is a legitimate concurrent update, and the open handle plus
 * the post-walk's six-cell leaf table bind the returned bytes to one entry. O-POSTVERIFY
 * (`handle` given) applies that leaf table against the handle's inode, probing the leaf
 * unconditionally.
 */
async function confirmedWalk(
  port: FilesystemIdentityPort,
  rootResolved: string,
  segments: string[],
  rel: string,
  recorded: ProbeResult[],
  handle: EntryWitness | null,
  listings: ListingSource = freshListings(port),
  stopAt: number = segments.length,
): Promise<WalkVerdict | "exact"> {
  let parent = rootResolved;
  for (let index = 0; index < stopAt; index++) {
    const segment = segments[index]!;
    const candidate = path.join(parent, segment);
    const listing = await listings(parent);
    if (listing === null) return "absent";
    const listed = listing.has(segment);
    if (handle !== null && index === segments.length - 1) {
      const probe = await probeSegment(port, candidate, rel, segment);
      const verdict = classifyLeaf({ listed, probe, handle });
      if (verdict === "aliased") throw aliasRefusal(rel, segments, index, listing.names(), probe?.kind);
      return verdict === "replaced" ? "restart" : verdict;
    }
    if (index < segments.length - 1 || !listed) {
      const probe = await probeSegment(port, candidate, rel, segment);
      const verdict = confirmAlias(listed, probe, recorded[index]!);
      if (verdict === "aliased") throw aliasRefusal(rel, segments, index, listing.names(), probe?.kind);
      if (verdict !== "continue") return verdict;
    }
    parent = candidate;
  }
  return "continue";
}

/**
 * An incomplete O-PROBE is ABSENT only once the segments that did exist are confirmed under their
 * exact spelling. Without this, `Concepts/new.md` beside an existing `concepts/` would read as
 * absent while every mutation of it refuses the alias, so a caller that treats absence as
 * "may be created later" would promise a write that can never succeed.
 *
 * Parent listings come from a per-port witnessed cache, so batches of absent probes do not list a
 * large directory once each. Only ABSENT may rest on a reused listing: a refusal or restart reached
 * through one is re-decided with fresh listings. Where a directory witness can lie (network
 * attribute caches, settable Windows directory times), an absent verdict can therefore miss a
 * directory renamed to another case within the cache's life; writes still refuse it.
 */
async function confirmPrefix(
  port: FilesystemIdentityPort,
  rootResolved: string,
  segments: string[],
  rel: string,
  recorded: ProbeResult[],
): Promise<"absent" | "restart"> {
  if (recorded.length === 0) return "absent";
  let kept = prefixListings.get(port);
  if (kept === undefined) prefixListings.set(port, (kept = new Map()));
  const cached = witnessedListings(port, kept, Date.now, PREFIX_LISTING_CAPACITY);
  let verdict: WalkVerdict | "exact";
  try {
    verdict = await confirmedWalk(port, rootResolved, segments, rel, recorded, null, cached.source, recorded.length);
  } catch (error) {
    if (!cached.reused()) throw error;
    kept.clear();
    verdict = await confirmedWalk(port, rootResolved, segments, rel, recorded, null, freshListings(port), recorded.length);
  }
  if (verdict === "restart" && cached.reused()) kept.clear();
  return verdict === "restart" ? "restart" : "absent";
}

function countRestart(restarts: number, rel: string): number {
  if (restarts >= MAX_RESTARTS) throw new ConcurrentReplacementError(rel, restarts + 1);
  return restarts + 1;
}

/**
 * Observe `(root, rel)` without a lock and without writing anything, reading through one open
 * handle. Every segment is probed and recorded (O-PROBE), verified by listing with inode
 * confirmation (O-VERIFY), opened and read, then re-verified with fresh listings while the handle
 * is still open so its inode cannot be recycled (O-POSTVERIFY). Every ambiguous outcome restarts
 * from O-PROBE, bounded; the handle is closed before any restart opens another.
 */
export async function observeExact<T>(
  port: FilesystemIdentityPort,
  root: string,
  rel: string,
  read: (handle: PortHandle, target: string) => Promise<T | null>,
): Promise<Observation<T>> {
  return observeWith(port, path.resolve(root), rel, read, freshListings(port));
}

/** The observation protocol of {@link observeExact}, with the parent listings drawn from `listings`. */
async function observeWith<T>(
  port: FilesystemIdentityPort,
  rootResolved: string,
  rel: string,
  read: (handle: PortHandle, target: string) => Promise<T | null>,
  listings: ListingSource,
  onExact?: (recorded: ProbeResult[], handle: EntryWitness) => void,
): Promise<Observation<T>> {
  const segments = relSegments(rel);
  const target = path.join(rootResolved, ...segments);

  for (let restarts = 0; ; ) {
    const walk = await recordWalk(port, rootResolved, segments, rel);
    if (!walk.complete) {
      const prefix = await confirmPrefix(port, rootResolved, segments, rel, walk.recorded);
      if (prefix === "absent") return { state: "absent" };
      restarts = countRestart(restarts, rel);
      continue;
    }
    const recorded = walk.recorded;
    const verified = await confirmedWalk(port, rootResolved, segments, rel, recorded, null, listings);
    if (verified === "absent") return { state: "absent" };
    if (verified === "restart") {
      restarts = countRestart(restarts, rel);
      continue;
    }

    let opened: OpenedFile;
    try {
      opened = await port.open(target);
    } catch (err) {
      if (isAbsentPathError(err)) return { state: "absent" };
      // A host-classified transient open failure reports an uncertain generation; re-run the witnessed walk and
      // let the existing bound turn persistent contention into ConcurrentReplacementError.
      if (port.isTransientOpenError?.(err)) {
        restarts = countRestart(restarts, rel);
        continue;
      }
      throw err;
    }
    let value: T | null;
    let verdict: WalkVerdict | "exact";
    try {
      value = await read(opened.handle, target);
      if (value === null) return { state: "absent" };
      verdict = await confirmedWalk(port, rootResolved, segments, rel, recorded, opened, listings);
    } finally {
      await port.close(opened.handle);
    }
    if (verdict === "exact") {
      onExact?.(recorded, { dev: opened.dev, ino: opened.ino });
      return { state: "exact", value };
    }
    if (verdict === "absent") return { state: "absent" };
    restarts = countRestart(restarts, rel);
  }
}

/**
 * Handle-less observation of presence: the same walks, with the recorded leaf inode standing in
 * for an open handle. Yields the leaf's kind and witness as verified by the post-walk.
 */
export async function probeExact(
  port: FilesystemIdentityPort,
  root: string,
  rel: string,
): Promise<Observation<ProbeResult>> {
  const segments = relSegments(rel);
  const rootResolved = path.resolve(root);

  for (let restarts = 0; ; ) {
    const walk = await recordWalk(port, rootResolved, segments, rel);
    if (!walk.complete) {
      const prefix = await confirmPrefix(port, rootResolved, segments, rel, walk.recorded);
      if (prefix === "absent") return { state: "absent" };
      restarts = countRestart(restarts, rel);
      continue;
    }
    const recorded = walk.recorded;
    const leaf = recorded[recorded.length - 1]!;
    const verified = await confirmedWalk(port, rootResolved, segments, rel, recorded, null);
    const verdict = verified === "continue" ? await confirmedWalk(port, rootResolved, segments, rel, recorded, leaf) : verified;
    if (verdict === "exact") return { state: "exact", value: leaf };
    if (verdict === "absent") return { state: "absent" };
    restarts = countRestart(restarts, rel);
  }
}

// ── observation pass ──────────────────────────────────────────────────────────

/**
 * How long a directory's modification and status-change times must have been still before a
 * listing of it may be reused. A change that lands in the same timestamp tick as the directory's
 * previous change leaves both times unchanged, so a witness is only a change detector once the
 * clock has moved past that tick. Three seconds covers the coarsest supported granularity (FAT's
 * two-second mtime) plus margin; finer clocks (APFS, ext4, NTFS) are covered with room to spare.
 * A time in the future (clock skew) is never settled.
 */
const SETTLED_AFTER_NS = 3_000_000_000n;

/**
 * Whether a directory witness can detect change at all. Some volumes report times that never
 * move: macOS gives an exFAT volume's root directory mtime and ctime 0 forever. A time at or
 * before the epoch is never a real modification of a bundle directory, so such a witness is
 * treated as absent and its listing is neither kept nor reused.
 */
export function witnessCanDetectChange(witness: DirectoryWitness): boolean {
  return witness.mtimeNs > 0n && witness.ctimeNs > 0n;
}

function witnessKey(witness: DirectoryWitness): string {
  return `${witness.dev}:${witness.ino}:${witness.mtimeNs}:${witness.ctimeNs}`;
}

interface KeptListing {
  readonly witness: string;
  readonly names: Set<string>;
}

/** An EXACT verdict reached through at least one reused listing, re-verified by `finish`. */
interface ReusedVerdict {
  readonly rel: string;
  readonly segments: string[];
  readonly recorded: ProbeResult[];
  readonly handle: EntryWitness;
}

/**
 * A listing source that keeps each directory's listing while its settled change witness is
 * unchanged (see {@link openObservationPass} for why a settled witness is a change detector on
 * local disks). `reused()` says whether any listing it returned came from `kept`. A port without
 * directory witnesses lists afresh on every use.
 */
function witnessedListings(
  port: FilesystemIdentityPort,
  kept: Map<string, KeptListing>,
  now: () => number,
  capacity = Infinity,
): { source: ListingSource; reused(): boolean } {
  let reused = false;
  const portWitness = port.directoryWitness?.bind(port);
  if (portWitness === undefined) return { source: freshListings(port), reused: () => false };
  const witnessOf = async (dir: string): Promise<DirectoryWitness | null> => {
    const witness = await portWitness(dir);
    return witness !== null && witnessCanDetectChange(witness) ? witness : null;
  };
  const settled = (witness: DirectoryWitness): boolean => {
    const nowNs = BigInt(Math.floor(now())) * 1_000_000n;
    const latest = witness.mtimeNs > witness.ctimeNs ? witness.mtimeNs : witness.ctimeNs;
    return nowNs - latest >= SETTLED_AFTER_NS;
  };
  const source: ListingSource = async (dir) => {
    const keep = kept.get(dir);
    if (keep !== undefined) {
      const current = await witnessOf(dir);
      if (current !== null && witnessKey(current) === keep.witness) {
        reused = true;
        return listingView(keep.names);
      }
      kept.delete(dir);
    }
    const before = await witnessOf(dir);
    const listing = await port.entries(dir);
    if (listing === null) return null;
    const names = new Set(listing.map((entry) => entry.name));
    const after = await witnessOf(dir);
    if (before !== null && after !== null && witnessKey(before) === witnessKey(after) && settled(after)) {
      kept.delete(dir);
      kept.set(dir, { witness: witnessKey(after), names });
      while (kept.size > capacity) kept.delete(kept.keys().next().value!);
    }
    return listingView(names);
  };
  return { source, reused: () => reused };
}

/**
 * Prefix-confirmation listings kept per port, so a run of absent probes under one directory (a
 * batch of `exists` calls) lists each parent once rather than once per probe. Bounded; entries
 * are only ever reused under an unchanged settled witness.
 */
const prefixListings = new WeakMap<FilesystemIdentityPort, Map<string, KeptListing>>();
const PREFIX_LISTING_CAPACITY = 64;

/** Overlap a bounded number of filesystem reads. Drain outstanding handles before a
 * failed batch can be retried, and surface failures in input order, not completion order. */
export async function mapFileReads<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const width = 8;
  for (let start = 0; start < items.length; start += width) {
    const window = items.slice(start, start + width);
    for (const result of await Promise.allSettled(window.map(item => read(item)))) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

/**
 * An observation pass: many observations over one bundle that share each directory's listing
 * instead of listing the parent twice per observation. One pass belongs to one bulk operation
 * (a `readMany`, a publication inventory). Observations may overlap: each tracks its own reuse
 * and exact verdict. Racing listings still check their own witnesses. The caller must wait
 * for every observation to settle before `finish` rechecks the verdicts and discards the pass.
 */
export interface ObservationPass {
  /** {@link observeExact} for one path, with this pass's listings. Refusals and absence are final. */
  observe<T>(rel: string, read: (handle: PortHandle, target: string) => Promise<T | null>): Promise<Observation<T>>;
  /**
   * End-of-pass re-verification, then discard. Returns, without duplicates, every path whose
   * EXACT verdict relied on a reused listing and whose post-walk does not hold against the state
   * at `finish`. The caller re-observes each returned path with {@link observeExact} and uses that
   * verdict instead.
   */
  finish(): Promise<string[]>;
}

/**
 * Open an {@link ObservationPass} over `(port, root)`.
 *
 * Every observation runs the exact single-read protocol of {@link observeExact} — recorded walk,
 * confirmed pre-walk, open, read, confirmed post-walk with the handle still open, bounded
 * restarts — and differs only in where a walk's parent listing comes from. The first time a
 * directory is needed the pass takes `witness, entries, witness`; when the two witnesses agree and
 * the directory's times have settled, that listing is kept. Each later use re-takes the witness
 * (one `stat`, constant cost) and reuses the kept listing only if the witness is unchanged;
 * otherwise it lists afresh exactly as a single read would.
 *
 * Two independent arguments make a reused listing safe:
 *
 * 1. Timestamps (the fast path is right in the moment). Where a directory's times advance on every
 *    entry change — local APFS, HFS+, ext4, XFS, btrfs, NTFS, FAT — an unchanged settled witness
 *    means the entry set is the kept listing at the moment of use, so every verdict is the one a
 *    single read reaches against the same state.
 * 2. Re-verification (no timestamps trusted). Where the witness can lie — attribute caches on
 *    network and FUSE mounts, settable directory times on Windows, a clock stepped backwards — an
 *    observation that used a reused listing may be wrong in the moment, so its verdict is not
 *    trusted: a refusal or absence reached through a reused listing is re-taken at once by
 *    {@link observeExact}, and `finish` repeats the post-walk of every EXACT verdict that used one
 *    against fresh listings (one per directory) and fresh probes. Each segment must still be
 *    listed under its exact spelling and reach the inode recorded for it, the leaf the inode the
 *    bytes were read from; anything else is returned for a fresh single read. Since published
 *    bytes are immutable per inode, a verdict that passes is a state of this identity at `finish`.
 *    What this cannot see is the read file being deleted and its inode NUMBER reused by a new file
 *    under the same spelling within the pass, because the handle is closed by then.
 *
 * On Linux, a mount whose filesystem type is not a known local one (NFS, SMB, FUSE, 9p, ...) gets
 * no directory witness at all, so it lists exactly as single reads do.
 */
export function openObservationPass(port: FilesystemIdentityPort, root: string, now: () => number = Date.now): ObservationPass {
  const rootResolved = path.resolve(root);
  const kept = new Map<string, KeptListing>();
  const reusedVerdicts: (ReusedVerdict | undefined)[] = [];

  /** Listings for one observation; `reused()` says whether any came from the kept set. */
  const listingsFor = () => witnessedListings(port, kept, now);

  return {
    async observe<T>(rel: string, read: (handle: PortHandle, target: string) => Promise<T | null>): Promise<Observation<T>> {
      // Reserve input order before any I/O. Completion order must not choose the first error.
      const index = reusedVerdicts.push(undefined) - 1;
      const listings = listingsFor();
      let exact: ReusedVerdict | undefined;
      let observed: Observation<T>;
      try {
        observed = await observeWith(port, rootResolved, rel, read, listings.source, (recorded, handle) => {
          exact = { rel, segments: relSegments(rel), recorded, handle };
        });
      } catch (error) {
        if (!listings.reused()) throw error;
        return observeExact(port, rootResolved, rel, read);
      }
      if (!listings.reused()) return observed;
      if (observed.state === "absent") return observeExact(port, rootResolved, rel, read);
      reusedVerdicts[index] = exact;
      return observed;
    },
    async finish() {
      const retry = new Set<string>();
      const endListings = new Map<string, Promise<Set<string> | null>>();
      const listedAtEnd = (dir: string) => {
        let listing = endListings.get(dir);
        if (!listing) {
          listing = port.entries(dir).then(entries => entries && new Set(entries.map(entry => entry.name)));
          endListings.set(dir, listing);
        }
        return listing;
      };
      try {
        const checks = await mapFileReads(reusedVerdicts, async verdict =>
          verdict === undefined || holdsAtEnd(port, rootResolved, verdict, listedAtEnd));
        checks.forEach((holds, i) => {
          if (!holds) retry.add(reusedVerdicts[i]!.rel);
        });
      } finally {
        kept.clear();
        reusedVerdicts.length = 0;
      }
      return [...retry];
    },
  };
}

/** The post-walk of one EXACT verdict, repeated against end-of-pass listings and fresh probes. */
async function holdsAtEnd(
  port: FilesystemIdentityPort,
  rootResolved: string,
  verdict: ReusedVerdict,
  listedAtEnd: (dir: string) => Promise<Set<string> | null>,
): Promise<boolean> {
  let parent = rootResolved;
  for (let index = 0; index < verdict.segments.length; index++) {
    const segment = verdict.segments[index]!;
    const listing = await listedAtEnd(parent);
    if (listing === null || !listing.has(segment)) return false;
    const candidate = path.join(parent, segment);
    const probed = await port.probe(candidate);
    const expected = index === verdict.segments.length - 1 ? verdict.handle : verdict.recorded[index]!;
    if (probed === null || probed.kind === "symlink" || !sameWitness(probed, expected)) return false;
    parent = candidate;
  }
  return true;
}

// ── mutation ──────────────────────────────────────────────────────────────────

/**
 * Roots (resolved) whose filesystem refused a hard link. Learned lazily on the first creation
 * that hit the unsupported error class, never by a probe write, and remembered per root so later
 * first creations there go straight to `rename`. On such filesystems (exFAT, FAT32, some FUSE
 * mounts) the host's own EEXIST cannot arbitrate a fold gap, so the residual "two concurrent
 * first-creation writers of a host-equated pair the fold misses are not excluded" applies there
 * and only there.
 */
const linkUnsupportedRoots = new WeakMap<FilesystemIdentityPort, Set<string>>();

function unsupportedLinkRoots(port: FilesystemIdentityPort): Set<string> {
  let roots = linkUnsupportedRoots.get(port);
  if (!roots) {
    roots = new Set();
    linkUnsupportedRoots.set(port, roots);
  }
  return roots;
}

/**
 * Process-local queue per identity key, shared by every `FilesystemBackend` instance: the
 * engine constructs a fresh adapter per bundle operation, so an instance-level map would
 * serialize nothing. The entry is dropped once it drains and no newer waiter replaced it.
 */
const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const tail = queues.get(key) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

export interface MutationContext {
  /** Realized state of the exact path while the identity lock is held. */
  readonly state: "exact" | "absent";
  /** Current bytes at the exact path, `null` when absent; the compare-and-swap basis. */
  current(): Promise<Buffer | null>;
  /** Create the missing directory segments exactly, then atomically replace the leaf. */
  replace(bytes: Uint8Array): Promise<void>;
  remove(): Promise<void>;
}

const ABSENT_FILE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

function absentDirectoryError(dir: string): NodeJS.ErrnoException {
  const err = new Error(`ENOENT: no such file or directory, scandir '${dir}'`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  err.syscall = "scandir";
  err.path = dir;
  return err;
}

/** Open, read every byte, close; `null` for the absent-file error class. */
async function readWhole(port: FilesystemIdentityPort, target: string): Promise<Buffer | null> {
  let opened: OpenedFile;
  try {
    opened = await port.open(target);
  } catch (err) {
    if (ABSENT_FILE_CODES.has((err as NodeJS.ErrnoException)?.code ?? "")) return null;
    throw err;
  }
  try {
    return await port.readAll(opened.handle);
  } catch (err) {
    if (ABSENT_FILE_CODES.has((err as NodeJS.ErrnoException)?.code ?? "")) return null;
    throw err;
  } finally {
    await port.close(opened.handle);
  }
}

async function mkdirExact(
  port: FilesystemIdentityPort,
  parent: string,
  segment: string,
  isTail: boolean,
  rel: string,
  index = -1,
): Promise<void> {
  const outcome = await port.mkdir(path.join(parent, segment));
  if (outcome === "created") return;
  const listing = await port.entries(parent);
  if (listing === null) throw absentDirectoryError(parent);
  if (listing.some((entry) => entry.name === segment && entry.kind === "symlink")) {
    throw new FilesystemSymlinkEntryError(rel, segment);
  }
  const verdict = classifyMkdir(outcome, listing, segment, isTail);
  if (verdict === "aliased") {
    throw aliasRefusalFromListing(rel, index, listing, false);
  }
  if (verdict === "shape-mismatch") throw new FilesystemShapeMismatchError(rel, segment);
}

/**
 * Create every missing directory from the deepest existing one down to the leaf's parent, one
 * non-recursive `mkdir` at a time. `mkdir` is atomic and core never renames directories, so a
 * segment this process created keeps its spelling; an EEXIST on a `rel` segment is accepted
 * only when the parent listing carries the exact spelling.
 */
async function ensureExactDirectories(
  port: FilesystemIdentityPort,
  rootResolved: string,
  segments: string[],
  existingDepth: number,
  rel: string,
): Promise<void> {
  if (existingDepth === 0 && (await port.probe(rootResolved)) === null) {
    const tail: string[] = [];
    let candidate = rootResolved;
    for (;;) {
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      tail.unshift(path.basename(candidate));
      candidate = parent;
      if ((await port.probe(candidate)) !== null) break;
    }
    for (const segment of tail) {
      await mkdirExact(port, candidate, segment, true, rel);
      candidate = path.join(candidate, segment);
    }
  }
  let parent = path.join(rootResolved, ...segments.slice(0, existingDepth));
  for (let index = existingDepth; index < segments.length - 1; index++) {
    const segment = segments[index]!;
    await mkdirExact(port, parent, segment, false, rel, index);
    parent = path.join(parent, segment);
  }
}

/**
 * First creation of a leaf that M-REALIZE found ABSENT: publish the complete temp file under the
 * exact name with `link`, which is atomic and fails EEXIST for ANY entry the host equates with
 * the name, whatever the identity fold thought. The identity lock prevents spurious refusals
 * between writers of one identity; the host's EEXIST is what prevents a silent overwrite when
 * two writers hold different keys for names the host equates. On EEXIST the parent listing
 * decides: our exact spelling absent means an equated entry won (refused as an alias); present
 * means a same-spelling entry appeared under our key, which core cannot do (fail closed).
 * A successful link leaves the temp name as a second hard link to the same inode; removing it can
 * fail without unmaking the write, so that failure is not reported (the leftover is the
 * dot-prefixed crash-residue class listings already skip).
 */
async function createExactLeaf(
  port: FilesystemIdentityPort,
  tmp: string,
  target: string,
  rel: string,
  leaf: string,
  rootResolved: string,
): Promise<void> {
  const outcome = await port.link(tmp, target);
  if (outcome === "linked") {
    await port.unlink(tmp).catch(() => {});
    return;
  }
  if (outcome === "unsupported") {
    unsupportedLinkRoots(port).add(rootResolved);
    await port.rename(tmp, target);
    return;
  }
  const listing = (await port.entries(path.dirname(target))) ?? [];
  if (hasExact(listing, leaf)) throw new ConcurrentReplacementError(rel, 1);
  throw aliasRefusalFromListing(rel, relSegments(rel).length - 1, listing, true);
}

/**
 * Mutate `(root, rel)` inside its identity lock: claim the key, realize the exact state, and let
 * `body` decide (compare-and-swap, delete-of-absent) before anything is written. An alias at
 * any segment, a conflict, or an early return leaves the bundle untouched; the bundle root and
 * missing directories are created only by `replace`. The lock is released on every path.
 */
export async function mutateExact<T>(
  port: FilesystemIdentityPort,
  root: string,
  rel: string,
  body: (context: MutationContext) => Promise<T>,
): Promise<T> {
  const segments = relSegments(rel);
  const rootResolved = path.resolve(root);
  const target = path.join(rootResolved, ...segments);
  const leaf = segments[segments.length - 1]!;
  const key = await identityKey(root, rel);
  return enqueue(key, async () => {
    const release = await port.claim(key, { root: rootResolved, rel });
    try {
      const realized = await walkExact(port, rootResolved, segments, rel);
      if (realized.state === "shape-mismatch") throw new FilesystemShapeMismatchError(rel, realized.segment);
      const existingDepth = realized.state === "absent" ? realized.depth : segments.length - 1;
      const context: MutationContext = {
        state: realized.state,
        async current() {
          return realized.state === "exact" ? readWhole(port, target) : null;
        },
        async replace(bytes) {
          await ensureExactDirectories(port, rootResolved, segments, existingDepth, rel);
          const dir = path.dirname(target);
          const tmpName = identityTempName(leaf);
          const tmp = path.join(dir, tmpName);
          await port.writeTemp(dir, tmpName, bytes);
          try {
            if (realized.state === "exact") {
              // Best effort: a replacement that cannot carry the old permission bits still lands.
              await port.copyMode?.(target, tmp).catch(() => {});
              // Replace: the target exists under our exact spelling, so any writer of an
              // equated spelling is refused at its own M-REALIZE; an atomic rename is safe.
              await replaceExistingLeaf(port, tmp, target, rel);
              return;
            }
            if (unsupportedLinkRoots(port).has(rootResolved)) {
              await port.rename(tmp, target);
              return;
            }
            await createExactLeaf(port, tmp, target, rel, leaf, rootResolved);
          } catch (err) {
            await port.unlink(tmp).catch(() => {});
            throw err;
          }
        },
        async remove() {
          await port.unlink(target);
        },
      };
      return await body(context);
    } finally {
      await release();
    }
  });
}

// ── production port ───────────────────────────────────────────────────────────

function kindOf(stats: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): EntryKind {
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isDirectory()) return "directory";
  if (stats.isFile()) return "file";
  return "other";
}

/**
 * Linux filesystem types (`statfs` magic numbers) whose directory times are kept by the local
 * kernel and advance on every entry change. Anything else on Linux — NFS, SMB/CIFS, FUSE, 9p,
 * Ceph, and every type not named here — gets no directory witness, so an observation pass lists it
 * exactly as single reads do. Other platforms expose no stable type through Node, so their
 * witnesses are offered and the pass's end-of-pass re-verification is what covers a remote mount.
 */
const LOCAL_LINUX_FILESYSTEMS = new Set<number>([
  0xef53, // ext2/3/4
  0x58465342, // xfs
  0x9123683e, // btrfs
  0x01021994, // tmpfs
  0x858458f6, // ramfs
  0x794c7630, // overlayfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
  0xca451a4e, // bcachefs
  0x4d44, // vfat
  0x2011bab0, // exfat
  0x7366746e, // ntfs3
  0x482b, // hfsplus
]);

/** Whether a directory witness may be offered on `platform` for a filesystem of `filesystemType`. */
export function directoryWitnessTrusted(platform: NodeJS.Platform, filesystemType: number | null): boolean {
  if (platform !== "linux") return true;
  return filesystemType !== null && LOCAL_LINUX_FILESYSTEMS.has(filesystemType);
}

/** Whether `dir`'s filesystem may offer directory witnesses, asked once per device per port. */
function witnessTrust(): (dev: bigint, dir: string) => Promise<boolean> {
  const devices = new Map<bigint, Promise<boolean>>();
  return (dev, dir) => {
    if (process.platform !== "linux") return Promise.resolve(true);
    let trusted = devices.get(dev);
    if (trusted === undefined) {
      trusted = fs.statfs(dir).then(
        (info) => directoryWitnessTrusted("linux", Number(info.type)),
        () => false,
      );
      devices.set(dev, trusted);
    }
    return trusted;
  };
}

// Persistent reuse needs a reliable independent ctime, beyond directory enumeration semantics.
const CONTENT_LINUX_FILESYSTEMS = new Set([
  0xef53, // ext2/3/4
  0x58465342, // xfs
  0x9123683e, // btrfs
  0x01021994, // tmpfs
  0x858458f6, // ramfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
  0xca451a4e, // bcachefs
]);
const DARWIN_DATA_VOLUME = "/System/Volumes/Data";
const runFile = promisify(execFile);

async function darwinDataVolumeDevice(): Promise<bigint | undefined> {
  try {
    const before = await fs.lstat(DARWIN_DATA_VOLUME, { bigint: true });
    if (!before.isDirectory()) return;
    const { stdout } = await runFile("/usr/sbin/diskutil", ["info", "-plist", DARWIN_DATA_VOLUME], {
      timeout: 2_000,
      maxBuffer: 64 * 1024,
    });
    // Darwin's numeric statfs type is not a stable filesystem name. Only this OS-managed
    // volume is qualified; a secondary or unreadable volume uses the body scan.
    if (!/<key>FilesystemType<\/key>\s*<string>apfs<\/string>/.test(stdout) ||
        !/<key>MountPoint<\/key>\s*<string>\/System\/Volumes\/Data<\/string>/.test(stdout)) return;
    const after = await fs.lstat(DARWIN_DATA_VOLUME, { bigint: true });
    if (after.isDirectory() && before.dev === after.dev && before.ino === after.ino) return after.dev;
  } catch {
    // A device whose filesystem cannot be identified is unsuitable for persistent reuse.
  }
}

/** `mount` names the file's mount for `statfs`: an open descriptor, or the file's own path. */
function contentWitnessTrust(): (dev: bigint, mount: string) => Promise<boolean> {
  let darwin: Promise<bigint | undefined> | undefined;
  const linux = new Map<bigint, Promise<boolean>>();
  return async (dev, mount) => {
    if (process.platform === "darwin") return (await (darwin ??= darwinDataVolumeDevice())) === dev;
    if (process.platform !== "linux") return false;
    let trusted = linux.get(dev);
    if (trusted === undefined) {
      trusted = fs.statfs(mount).then(
        info => CONTENT_LINUX_FILESYSTEMS.has(Number(info.type)),
        () => false,
      );
      linux.set(dev, trusted);
    }
    return trusted;
  };
}

/** A regular file's content stamp from its stats, or `undefined` when the stats cannot vouch for it. */
function contentStampOf(stat: BigIntStats): { value: string; settled: boolean } | undefined {
  if (!stat.isFile() || stat.ctimeNs <= 0n) return undefined;
  const latest = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
  return {
    value: [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(":"),
    settled: BigInt(Date.now()) * 1_000_000n - latest >= SETTLED_AFTER_NS,
  };
}

/** The one production binding: `node:fs`, the temp-file convention, and the identity lock. */
export function createNodeFilesystemIdentityPort(hostPolicy?: FilesystemHostPolicy): FilesystemIdentityPort {
  const policy = captureFilesystemHostPolicy(hostPolicy);
  const witnessTrustedOn = witnessTrust();
  const contentWitnessTrustedOn = contentWitnessTrust();
  return Object.freeze({
    isTransientOpenError: policy.isTransientOpenError,
    isReplacementConflict: policy.isReplacementConflict,
    async probe(target: string): Promise<ProbeResult | null> {
      let lstats: Stats;
      try {
        lstats = await fs.lstat(target);
      } catch (err) {
        if (isAbsentPathError(err)) return null;
        throw err;
      }
      return { kind: kindOf(lstats), dev: lstats.dev, ino: lstats.ino };
    },
    async entries(dir: string): Promise<ListedEntry[] | null> {
      try {
        const dirents = await fs.readdir(dir, { withFileTypes: true });
        return dirents.map((dirent) => ({ name: dirent.name, kind: kindOf(dirent) }));
      } catch (err) {
        if (isAbsentPathError(err)) return null;
        throw err;
      }
    },
    async directoryWitness(dir: string): Promise<DirectoryWitness | null> {
      let stats;
      try {
        stats = await fs.stat(dir, { bigint: true });
      } catch (err) {
        if (isAbsentPathError(err)) return null;
        throw err;
      }
      if (!(await witnessTrustedOn(stats.dev, dir))) return null;
      return { dev: stats.dev, ino: stats.ino, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs };
    },
    async open(target: string): Promise<OpenedFile> {
      const handle = await fs.open(target, "r");
      try {
        const stats = await handle.stat();
        return { handle, dev: stats.dev, ino: stats.ino };
      } catch (err) {
        await handle.close().catch(() => {});
        throw err;
      }
    },
    readAll(handle: PortHandle): Promise<Buffer> {
      return (handle as FileHandle).readFile();
    },
    async contentStamp(handle: PortHandle) {
      const file = handle as FileHandle;
      const stat = await file.stat({ bigint: true });
      const stamp = contentStampOf(stat);
      // The descriptor identifies the file's mount even for a separately mounted leaf.
      if (stamp === undefined || !(await contentWitnessTrustedOn(stat.dev, `/proc/self/fd/${file.fd}`))) return undefined;
      return stamp;
    },
    async pathContentStamp(target: string) {
      let stat: BigIntStats;
      try {
        stat = await fs.lstat(target, { bigint: true });
      } catch {
        return undefined;
      }
      const stamp = contentStampOf(stat);
      return stamp !== undefined && (await contentWitnessTrustedOn(stat.dev, target)) ? stamp : undefined;
    },
    relationshipCache(root: string, key: string) {
      if (!policy.enforcePrivateMode || process.getuid === undefined) return undefined;
      return filesystemRelationshipCache(root, policy, key);
    },
    close(handle: PortHandle): Promise<void> {
      return (handle as FileHandle).close();
    },
    async stat(target: string): Promise<{ mtime: Date }> {
      return { mtime: (await fs.stat(target)).mtime };
    },
    async mkdir(dir: string): Promise<"created" | "exists"> {
      try {
        await fs.mkdir(dir);
        return "created";
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return "exists";
        throw err;
      }
    },
    async writeTemp(dir: string, name: string, bytes: Uint8Array): Promise<void> {
      await fs.writeFile(path.join(dir, name), bytes);
    },
    async link(from: string, to: string): Promise<"linked" | "exists" | "unsupported"> {
      try {
        await fs.link(from, to);
        return "linked";
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return "exists";
        if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV") return "unsupported";
        throw err;
      }
    },
    async rename(from: string, to: string): Promise<void> {
      await fs.rename(from, to);
    },
    async copyMode(from: string, to: string): Promise<void> {
      await fs.chmod(to, (await fs.lstat(from)).mode & 0o777);
    },
    async unlink(target: string): Promise<void> {
      await fs.unlink(target);
    },
    claim(key: string, identity: IdentityDescriptor): Promise<() => Promise<void>> {
      return acquireFilesystemIdentityLock(key, `${identity.root}:${identity.rel}`, { portableRoot: identity.root, hostPolicy: policy });
    },
  });
}
