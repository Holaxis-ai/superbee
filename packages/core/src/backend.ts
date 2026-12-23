/**
 * Storage adapters for the OKF engine.
 *
 * The engine's disk-facing operations are expressed against {@link StorageBackend}
 * (declared in `types.ts`) so the store is PLUGGABLE. This module ships the DEFAULT
 * adapter — {@link FilesystemBackend} — which wraps the local filesystem: a bundle
 * is a directory tree of UTF-8 markdown files, written atomically (temp file +
 * rename). It is the DEGENERATE case of the seam's hard contract: `version` is the
 * SHA of the on-disk bytes, and `versions()` reports only the single current
 * revision because a plain filesystem keeps no history. Compare-and-swap is
 * serialized per exact-root domain, then per logical identity, across processes by private runtime locks;
 * a process-local promise queue avoids filesystem polling among callers in one process.
 * `MemoryBackend`
 * (`memory-backend.ts`) implements the SAME contract for the hard case; a remote
 * (HTTP/CF/D1) adapter is a FUTURE plug-in, never a rewrite of the engine.
 *
 * This adapter touches no filesystem API itself. Every read and write goes through the
 * exact-identity protocol in `filesystem-identity.ts` with its production port, which is what
 * keeps two differently spelled ids from ever reaching one physical file on a case- or
 * normalization-insensitive filesystem.
 *
 * There is exactly ONE frontmatter parser (`frontmatter.ts`); this adapter uses it.
 * A remote backend that stores already-structured documents need not parse markdown
 * at all — parsing is an implementation detail of THIS adapter, not of the seam.
 */

import { type DocumentNames, documentReaders, queryRoot, withReads } from "./head-query.js";
import { mapFileReads, stampBatches, type ContentStampV1 } from "./filesystem-read-window.js";
import path from "node:path";
import { assertInventoryGuardBound, bindInventoryGuard, captureInventoryGuardRequest, compareInventoryPremises, guardEdition, inventoryDigest, INVENTORY_GUARD_DOMAIN, InventoryGuardUnsupported, InventoryGuardConflict, type InventoryGuard, type InventoryGuardTarget } from "./inventory-guard.js";

import { parseMarkdown, preservesStoredTimestamp, stringifyDoc } from "./frontmatter.js";
import { isOkfRecord } from "./okf-authored-values.js";
import { deriveRelationshipSource, readBundleOkfVersion } from "./engine.js";
import { resolveContentType } from "./content-type.js";
import {
  assertSafeBlobKey,
  assertSafeConceptId,
  assertSafeFilePath,
  assertSafeReservedDir,
  assertSafeReservedFilename,
  classifyWalkPath,
  compareStorageKeys,
  conceptIdFromPath,
  hasMarkdownExtension,
  isHiddenWalkEntry,
  isReservedFile,
  pathFromConceptId,
  toPosix,
} from "./paths.js";
import type { WalkPathClass } from "./paths.js";
import { assertStorableReservedWrite } from "./reserved-write.js";
import { readManyExisting, type QueryOptions, type SkippedDoc } from "./document-scan.js";
import { relationshipProjectionForEdition, resolveRelationshipSources, type RelationshipProjection, type RelationshipSource } from "./relationships.js";
import { ConcurrentReplacementError, InvalidInputError } from "./errors.js";
import { assertRootDeclaresEdition } from "./edition-boundary.js";
import {
  mutateExact,
  createFilesystemMutationCoordinator,
  filesystemRootMutationKey,
  filesystemRootWitness,
  type MutationContext,
  createNodeFilesystemIdentityPort,
  type FilesystemIdentityPort,
  observeExact,
  openObservationPass,
  probeExact,
  type ObservationPass,
  type PortHandle,
} from "./filesystem-identity.js";
import { mutationActorFromFrontmatter } from "./mutation-attribution.js";
import { blobVersion, sha256Hex, VersionConflict, versionOfBytes } from "./versioning.js";
import type {
  BlobKey,
  ConceptId,
  DeleteOptions,
  HeadResult,
  Link,
  OkfDocument,
  ReadBlobResult,
  ReadResult,
  ReservedFilename,
  ReservedReadResult,
  StorageBackend,
  Version,
  VersionInfo,
  WriteOptions,
} from "./types.js";
import type { FilesystemBackendOptions, FilesystemHostPolicy } from "./filesystem-host.js";

type CachedRelationshipSource = RelationshipSource & { stamp: string | null };

function relationshipCacheFormat(projection: RelationshipProjection): number {
  // Old readers must rebuild instead of reusing facts derived under the 0.3 rules.
  return projection.conceptsOnly ? 3 : 1;
}

function cachedRelationshipSource(value: unknown, projection: RelationshipProjection): CachedRelationshipSource | undefined {
  if (!isOkfRecord(value)) return;
  const { id, title, type, stamp, links, concept } = value;
  // A record without `type` predates heads that carry it, and is derived again.
  if (typeof id !== "string" || (typeof title !== "string" && title !== null) ||
      (typeof type !== "string" && type !== null) || typeof stamp !== "string" || !Array.isArray(links)) return;
  const occurrences: Link[] = [];
  for (const occurrence of links) {
    if (!isOkfRecord(occurrence)) return;
    const { from, to, text, href } = occurrence;
    if (typeof from !== "string" || typeof to !== "string" ||
        typeof text !== "string" || typeof href !== "string") return;
    occurrences.push({ from, to, text, href });
  }
  if (projection.conceptsOnly && typeof concept !== "boolean") return;
  return { id, title, type, stamp, links: occurrences, ...(typeof concept === "boolean" ? { concept } : {}) };
}

function cachedRelationshipSources(
  raw: string | undefined,
  projection: RelationshipProjection,
  edition: string | undefined,
): Map<string, CachedRelationshipSource> | undefined {
  if (raw === undefined) return;
  let cache: unknown;
  try {
    cache = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isOkfRecord(cache) || cache.format !== relationshipCacheFormat(projection) || !Array.isArray(cache.sources)) return;
  // A cache hit must also reflect the reader's frontmatter decoding, which a hit skips.
  if ((cache.edition !== null && typeof cache.edition !== "string") ||
      preservesStoredTimestamp(cache.edition ?? undefined) !== preservesStoredTimestamp(edition)) return;
  // Older local caches qualified their parser with the root edition separately.
  const parser = cache.format === 3 && cache.parser === "links/v3" && cache.edition === "0.3"
    ? "links/v3/okf-0.3" : cache.parser;
  if (parser !== projection.parserVersion) return;
  const records = new Map<string, CachedRelationshipSource>();
  for (const value of cache.sources) {
    const record = cachedRelationshipSource(value, projection);
    if (record === undefined) return;
    records.set(record.id, record);
  }
  return records;
}

const publicationContexts = new WeakMap<FilesystemBackend, {
  root: string;
  port: FilesystemIdentityPort;
  readAt(edition: () => Promise<string | undefined>, beforeRead?: () => void): Pick<StorageBackend, "read" | "readMany">;
  readHeads(ids: ConceptId[], edition: () => Promise<string | undefined>, onSkip?: QueryOptions["onSkip"]): Promise<HeadResult[]>;
}>();
/** Each backend's own locked exact mutation, for {@link replaceFilesystemFile}; never handed out. */
const fileMutations = new WeakMap<FilesystemBackend, <T>(rel: string, body: (context: MutationContext) => Promise<T>) => Promise<T>>();

/** First trimmed non-empty string among `vals`, else `undefined`. */
function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

/**
 * True when a thrown fs error means "there is no FILE at this path" — absence (`ENOENT`,
 * `ENOTDIR`) or a directory sitting where a file was expected (`EISDIR`, the blob-key/directory
 * collision). Anything else (`EACCES`, `EPERM`, a disk error, …) is a REAL failure, not a "this
 * blob doesn't exist" signal, and must propagate — a blanket catch that mapped every error to
 * `null` would silently misreport a permissions problem as "absent."
 */
function isAbsentFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

/** The ENOENT-shaped rejection `read`/`readMany` promise for an absent document. */
function notFound(root: string, rel: string): NodeJS.ErrnoException {
  const target = path.join(root, rel);
  const err = new Error(`ENOENT: no such file or directory, open '${target}'`) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  err.syscall = "open";
  err.path = target;
  return err;
}

/** Observation read: every byte through the open handle; `null` when no file is there. */
async function readBytes(port: FilesystemIdentityPort, handle: PortHandle): Promise<Buffer | null> {
  try {
    return await port.readAll(handle);
  } catch (err) {
    if (isAbsentFileError(err)) return null;
    throw err;
  }
}

function overlaps(prefix: string, dir: string) {
  return prefix.startsWith(dir) || dir.startsWith(prefix);
}

/** Recursively collect bundle-relative posix paths of files `keep` accepts (skips dot-entries). */
async function walkFiles(port: FilesystemIdentityPort, root: string, keep: (name: string, rel: string) => boolean, descend?: (directory: string) => boolean, sub = ""): Promise<string[]> {
  const entries = (await port.entries(path.join(root, sub))) ?? [];
  const out: string[] = [];
  for (const entry of entries) {
    if (isHiddenWalkEntry(entry.name)) continue;
    const rel = sub === "" ? entry.name : `${sub}/${entry.name}`;
    if (entry.kind === "directory") {
      // Compare only names the walk discovered. A prefix can end mid-segment
      // and must never become a filesystem path. Leave odd spellings to the leaf checks.
      const dir = rel + "/";
      if (descend && !dir.includes("\\") && !descend(dir)) continue;
      out.push(...(await walkFiles(port, root, keep, descend, rel)));
    } else if (entry.kind === "file" && keep(entry.name, rel)) {
      // `rel` is already assembled with `/`. Preserve any literal backslash in an entry name so
      // `list()` can reject it as a noncanonical on-disk identity instead of silently converting
      // it into a different nested concept id.
      out.push(rel);
    }
  }
  return out;
}

/** A listed Markdown file must round-trip to the identical on-disk path. */
function listedDocumentId(rel: string): ConceptId | undefined {
  if (isReservedFile(rel)) return undefined;
  const id = conceptIdFromPath(rel);
  if (pathFromConceptId(id) !== rel) {
    throw new InvalidInputError(
      `Concept path '${rel}' does not round-trip through canonical id '${id}'. Rename the file to '${pathFromConceptId(id)}'.`,
    );
  }
  return id;
}

/** Bundle-relative reserved-file path for a directory (`""` = bundle root). */
function reservedPath(dir: string, name: ReservedFilename): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/**
 * The default {@link StorageBackend}: a filesystem-backed OKF bundle rooted at an
 * absolute directory. Concept documents are markdown files at `<id>.md`; reserved
 * files live at `<dir>/index.md` and `<dir>/log.md`.
 */
/**
 * Run `body` holding the root lock every backend write to the bundle at `root` holds, for an outside
 * step that moves files under the root (a Git rebase, say), so writes land before or after it,
 * never inside it. `body` receives no capability and must not write through a backend for the same
 * root: that write would wait on this lock.
 */
export function withFilesystemRootMutationLock<T>(root: string, body: () => Promise<T>, hostPolicy?: FilesystemHostPolicy, waitMs?: number): Promise<T> {
  return createFilesystemMutationCoordinator(createNodeFilesystemIdentityPort(hostPolicy), path.resolve(root), hostPolicy).run(body, waitMs);
}

export class FilesystemBackend implements StorageBackend {
  readonly #root: string;
  readonly #port: FilesystemIdentityPort;
  readonly #coordinator: ReturnType<typeof createFilesystemMutationCoordinator>;
  readonly #beforeMutation: FilesystemBackendOptions["beforeMutation"];

  /** The coordinator is private: no transaction callback or held-root capability escapes. */
  #withRootMutation<T>(body: () => Promise<T>): Promise<T> {
    return this.#coordinator.run(async () => {
      this.#beforeMutation?.(this.#root);
      return body();
    });
  }

  #mutateExact<T>(rel: string, body: (context: MutationContext) => Promise<T>): Promise<T> {
    return this.#withRootMutation(() => mutateExact(this.#port, this.#root, rel, body));
  }

  #assertInventoryGuard(): void {
    if (Object.getPrototypeOf(this) !== FilesystemBackend.prototype || ["read", "readMany", "list", "write", "delete", "writeReserved", "writeBlob", "deleteBlob", "readReserved"].some(name => this[name as keyof FilesystemBackend] !== FilesystemBackend.prototype[name as keyof FilesystemBackend])) {
      throw new InventoryGuardUnsupported("unqualified_filesystem_override");
    }
  }

  get inventoryGuard(): InventoryGuard {
    this.#assertInventoryGuard();
    return bindInventoryGuard(this, {
      observeTarget: () => this.#withRootMutation(() => { this.#assertInventoryGuard(); return this.#guardTarget(); }),
      compareInventoryAndWrite: async input => {
        const request = captureInventoryGuardRequest(input);
        const raw = stringifyDoc(request.doc.frontmatter, request.doc.body);
        return this.#withRootMutation(async () => {
          this.#assertInventoryGuard();
          const target = await this.#guardTarget();
          const inventory: import("./inventory-guard.js").InventoryEntry[] = [];
          const ids = await this.list();
          assertInventoryGuardBound(ids.length);
          const deadline = performance.now() + 5_000;
          for (const id of ids) {
            if (performance.now() > deadline) throw new InventoryGuardUnsupported("inventory_scan_time_bound");
            // Parse as well as retaining exact raw bytes: malformed/undecodable input is unknown.
            const raw = await readRawFilesystemDocument(this, id);
            parseMarkdown(new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes), pathFromConceptId(id), { okfVersion: target.edition });
            inventory.push({ id, version: raw.version });
          }
          if (performance.now() > deadline) throw new InventoryGuardUnsupported("inventory_scan_time_bound");
          compareInventoryPremises(request, target, inventory);
          // The private already-held path cannot reacquire root or invoke a public override.
          const version = await mutateExact(this.#port, this.#root, pathFromConceptId(request.id), async leaf => {
            compareInventoryPremises(request, await this.#guardTarget(), inventory);
            const bytes = await leaf.current();
            if (bytes === null || versionOfBytes(bytes.toString("utf8")) !== request.expectedVersion) throw new InventoryGuardConflict("target_version");
            await leaf.replace(Buffer.from(raw, "utf8"));
            return versionOfBytes(raw);
          });
          return { version, target, inventory_digest: inventoryDigest(inventory) };
        });
      },
    });
  }

  async #guardTarget(): Promise<InventoryGuardTarget> {
    const witness = await filesystemRootWitness(this.#port, this.#root);
    const metadata = await readRawFilesystemReserved(this, "", "index.md");
    // A lossy replacement character cannot stand in for an exact root-metadata premise.
    const content = metadata === null ? null : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(metadata.bytes);
    const edition = guardEdition(content);
    const after = await filesystemRootWitness(this.#port, this.#root);
    if (witness !== after) throw new InventoryGuardConflict("identity");
    const store = versionOfBytes(`${await filesystemRootMutationKey(this.#root)}:${this.#coordinator.namespace()}:${witness}`);
    return { contract: "inventory-guard/v1", domain: INVENTORY_GUARD_DOMAIN, adapter: "filesystem", store, edition, root_version: blobVersion(metadata!.bytes) };
  }

  /**
   * The root is resolved once here: a relative root would otherwise re-resolve against the
   * process's current directory on every operation, so a later `chdir` would silently move the
   * bundle and derive a different identity key.
   */
  constructor(root: string, options: FilesystemBackendOptions = {}) {
    this.#port = createNodeFilesystemIdentityPort(options.hostPolicy);
    this.#root = path.resolve(root);
    this.#coordinator = createFilesystemMutationCoordinator(this.#port, this.#root, options.hostPolicy);
    this.#beforeMutation = options.beforeMutation;
    publicationContexts.set(this, {
      root: this.#root, port: this.#port,
      // A catalog refresh must use the captured interpretation for every batch, even if
      // another process briefly replaces the root and then restores its original bytes.
      readAt: (edition, beforeRead) => {
        const read = async (id: ConceptId, pass?: ObservationPass) => {
          beforeRead?.();
          return this.#readWithEdition(id, edition, pass);
        };
        return { read, readMany: ids => this.#readManyWith(ids, read) };
      },
      readHeads: (ids, edition, onSkip) => {
        const read = async (id: ConceptId, pass?: ObservationPass) => {
          const { doc, version } = await this.#readWithEdition(id, edition, pass);
          return { id, frontmatter: doc.frontmatter, version };
        };
        return readManyExisting({ read, readMany: batch => this.#readBatch(batch, read) }, ids, onSkip, undefined, onSkip);
      },
    });
    documentReaders.set(this, {
      heads: () => filesystemHeadQuery(this),
      discover: names => catalogContext(this) ? this.#list(names) : undefined,
    });
    fileMutations.set(this, (rel, body) => this.#mutateExact(rel, body));
  }

  async read(id: ConceptId): Promise<ReadResult> {
    return this.#readWithEdition(id, () => this.#readEdition());
  }

  #readEdition(): Promise<string | undefined> {
    return readBundleOkfVersion(this, { allowMalformedRoot: true });
  }

  async #readWithEdition(
    id: ConceptId,
    edition: () => Promise<string | undefined>,
    pass?: ObservationPass,
  ): Promise<ReadResult> {
    assertSafeConceptId(id);
    const rel = pathFromConceptId(id);
    const read = (handle: PortHandle) => readBytes(this.#port, handle);
    const observed = pass ? await pass.observe(rel, read) : await observeExact(this.#port, this.#root, rel, read);
    if (observed.state === "absent") throw notFound(this.#root, rel);
    const raw = observed.value.toString("utf8");
    const { frontmatter, body } = parseMarkdown(raw, rel, { okfVersion: await edition() });
    return { doc: { id, frontmatter, body }, version: versionOfBytes(raw) };
  }

  readMany(ids: ConceptId[]): Promise<ReadResult[]> {
    // Share metadata only within this batch, including absent/malformed roots. Deferring the
    // lookup preserves document-before-root error ordering and avoids I/O for an empty batch.
    let editionPromise: Promise<string | undefined> | undefined;
    const edition = () => editionPromise ??= this.#readEdition();
    return this.#readManyWith(ids, (id, pass) => this.#readWithEdition(id, edition, pass));
  }

  async #readManyWith(ids: ConceptId[], read: (id: ConceptId, pass?: ObservationPass) => Promise<ReadResult>): Promise<ReadResult[]> {
    // Validate the entire batch before any document or metadata I/O.
    for (const id of ids) assertSafeConceptId(id);
    const out: ReadResult[] = [];
    // Preserve the existing extension point for subclasses that customize document reads.
    if (this.read !== FilesystemBackend.prototype.read) {
      for (const id of ids) out.push(await this.read(id));
      return out;
    }
    // One observation pass per batch, so each directory is listed once rather than twice per
    // document; a path the pass's end check reports is read again on its own.
    return this.#readBatch(ids, read);
  }

  async #readBatch<T>(
    ids: ConceptId[],
    read: (id: ConceptId, pass?: ObservationPass) => Promise<T>,
  ): Promise<T[]> {
    if (!ids.length) return [];
    const pass = openObservationPass(this.#port, this.#root);
    // Establish the edition and prime directory listings before overlapping reads.
    const first = await read(ids[0]!, pass);
    const out = [first, ...await mapFileReads(ids.slice(1), id => read(id, pass))];
    const retry = new Set(await pass.finish());
    for (let index = 0; index < ids.length; index++) {
      if (retry.has(pathFromConceptId(ids[index]!))) out[index] = await read(ids[index]!);
    }
    return out;
  }

  /** Cache contains parsed link facts only. Every reuse still opens the exact, readable file. */
  async relationshipSources(options: QueryOptions = {}): Promise<RelationshipSource[] | undefined> {
    if (Object.getPrototypeOf(this) !== FilesystemBackend.prototype ||
        this.read !== FilesystemBackend.prototype.read ||
        this.readMany !== FilesystemBackend.prototype.readMany ||
        this.list !== FilesystemBackend.prototype.list) return undefined;
    const ids = await this.list();
    if (ids.length === 0) return [];
    const edition = await this.#readEdition();
    const projection = relationshipProjectionForEdition(edition);
    if (!projection) return undefined;
    const key = await filesystemRootMutationKey(this.#root);
    const cache = this.#port.relationshipCache?.(this.#root, key);
    if (!cache) return undefined;
    const cached = cachedRelationshipSources(await cache.read(), projection, edition) ?? new Map();
    const read = (id: ConceptId, pass?: ObservationPass) =>
      this.#observeRelationshipSource(id, edition, projection, cached.get(id), pass);
    const backend = { read, readMany: (batch: ConceptId[]) => this.#readBatch(batch, read) };

    // Report skips only after the entire inventory succeeds.
    const skipped: SkippedDoc[] = [];
    const onSkip = options.onSkip ? (row: SkippedDoc) => skipped.push(row) : undefined;
    const records = await readManyExisting(backend, ids, onSkip, undefined, onSkip);
    for (const row of skipped) options.onSkip?.(row);
    if (records.length !== cached.size || records.some(record => cached.get(record.id) !== record)) {
      await cache.write(JSON.stringify({
        format: relationshipCacheFormat(projection),
        parser: projection.parserVersion,
        edition: edition ?? null,
        sources: records.filter(record => record.stamp !== null),
      }));
    }
    return resolveRelationshipSources(records, edition);
  }

  async #observeRelationshipSource(
    id: ConceptId,
    edition: string | undefined,
    projection: RelationshipProjection,
    cached: CachedRelationshipSource | undefined,
    pass?: ObservationPass,
  ): Promise<CachedRelationshipSource> {
    const rel = pathFromConceptId(id);
    const read = async (handle: PortHandle) => {
      const before = await this.#port.contentStamp?.(handle);
      if (before && cached?.stamp === before.value) return { cached };
      const bytes = await readBytes(this.#port, handle);
      if (bytes === null) return null;
      const after = await this.#port.contentStamp?.(handle);
      if (before?.value !== after?.value) throw new ConcurrentReplacementError(rel, 1);
      return { bytes, stamp: before?.settled ? before.value : null };
    };
    const observed = pass ? await pass.observe(rel, read) : await observeExact(this.#port, this.#root, rel, read);
    if (observed.state === "absent") throw notFound(this.#root, rel);
    if (observed.value.cached) return observed.value.cached;
    const { frontmatter, body } = parseMarkdown(observed.value.bytes.toString("utf8"), rel, { okfVersion: edition });
    return { ...deriveRelationshipSource({ id, frontmatter, body }, projection), stamp: observed.value.stamp };
  }

  async write(id: ConceptId, doc: OkfDocument, options: WriteOptions = {}): Promise<Version> {
    assertSafeConceptId(id);
    const raw = stringifyDoc(doc.frontmatter, doc.body ?? "");
    const rel = pathFromConceptId(id);
    // The whole check-then-write section runs inside one identity-keyed critical section, local
    // and same-user cross-process; an unconditional writer holds it too so it cannot move the
    // target between another process's version check and write.
    return this.#mutateExact(rel, async (target) => {
      // Inside the root lock every backend write, root write and sync's file moves hold.
      assertRootDeclaresEdition(await this.#rootIndexContent(), options.expectedEdition);
      if (options.expectedVersion !== undefined) {
        const bytes = await target.current();
        const current = bytes === null ? null : versionOfBytes(bytes.toString("utf8"));
        if (current !== options.expectedVersion) {
          throw new VersionConflict(id, options.expectedVersion, current);
        }
      }
      // `options.actor` is accepted for contract parity but NOT persisted here: the
      // filesystem keeps no history, and stamping it into frontmatter would both change
      // existing CLI output and diverge the document from other backends. `versions()`
      // reports actor from the portable mutation-attribution projection if present, else a
      // local default — an honest degenerate answer. `options.agent` is likewise
      // accepted-but-not-persisted (this degenerate adapter records no agent at all).
      await target.replace(Buffer.from(raw, "utf8"));
      return versionOfBytes(raw);
    });
  }

  async delete(id: ConceptId, options: DeleteOptions = {}): Promise<boolean> {
    assertSafeConceptId(id);
    return this.#mutateExact(pathFromConceptId(id), async (target) => {
      assertRootDeclaresEdition(await this.#rootIndexContent(), options.expectedEdition);
      const bytes = await target.current();
      if (bytes === null) return false; // absent ⇒ idempotent no-op, EVEN under CAS
      const current = versionOfBytes(bytes.toString("utf8"));
      if (options.expectedVersion !== undefined && current !== options.expectedVersion) {
        throw new VersionConflict(id, options.expectedVersion, current);
      }
      await target.remove();
      // Empty parent dirs are intentionally NOT pruned (a write never prunes either) — a later
      // write to a sibling id under the same now-empty directory must not have to worry about
      // a missing directory tree.
      return true;
    });
  }

  async versions(id: ConceptId): Promise<VersionInfo[]> {
    assertSafeConceptId(id);
    const rel = pathFromConceptId(id);
    const observed = await observeExact(this.#port, this.#root, rel, async (handle, target) => {
      try {
        const bytes = await this.#port.readAll(handle);
        // mtime is taken by path rather than through the open handle: the port has no
        // stat-by-handle call, and widening the protocol surface for a fallback timestamp used
        // only when the frontmatter carries none is not worth it. It cannot attribute another
        // entry's mtime to this identity: the post-walk that follows requires the leaf the
        // requested path reaches to still be this handle's inode and every directory segment to
        // still be its recorded one, so a swap between this call and that check restarts the
        // observation instead of returning EXACT — under the same A11 witness limit the walk
        // itself carries.
        const { mtime } = await this.#port.stat(target);
        return { raw: bytes.toString("utf8"), mtime };
      } catch {
        return null; // no readable document ⇒ no history
      }
    });
    if (observed.state === "absent") return [];
    const { raw, mtime } = observed.value;
    const { frontmatter } = parseMarkdown(raw, rel);
    const actor = mutationActorFromFrontmatter(frontmatter) ?? "unattributed";
    const timestamp = firstString(frontmatter.timestamp) ?? mtime.toISOString();
    // Single current revision: a plain filesystem retains no prior versions.
    return [{ version: versionOfBytes(raw), actor, timestamp }];
  }

  async exists(id: ConceptId): Promise<boolean> {
    assertSafeConceptId(id);
    return (await probeExact(this.#port, this.#root, pathFromConceptId(id))).state === "exact";
  }

  async list(prefix?: string): Promise<ConceptId[]> {
    return (await this.#list(prefix ? { ids: [], prefixes: [prefix] } : undefined)).ids;
  }

  async #list(names?: DocumentNames) {
    const exact = new Set(names?.ids);
    const parents = new Set<string>();
    for (const id of exact) {
      for (let i = id.indexOf("/"); i >= 0; i = id.indexOf("/", i + 1)) parents.add(id.slice(0, i + 1));
    }
    let complete = true;
    const descend = names && ((dir: string) => {
      if (parents.has(dir) || names.prefixes.some(p => overlaps(p, dir))) return true;
      complete = false;
      return false;
    });
    const files = await walkFiles(this.#port, this.#root, name => name.endsWith(".md"), descend);
    const ids: ConceptId[] = [];
    for (const rel of files) {
      const id = listedDocumentId(rel);
      if (id === undefined) continue;
      if (!names || exact.has(id) || names.prefixes.some(p => id.startsWith(p))) ids.push(id);
      else complete = false;
    }
    return { ids: ids.sort(compareStorageKeys), complete };
  }

  /** The root `index.md`, read without the root lock: for a check made while the write holds it. */
  async #rootIndexContent(): Promise<string | null> {
    return (await FilesystemBackend.prototype.readReserved.call(this, "", "index.md"))?.content ?? null;
  }

  async readReserved(dir: string, name: ReservedFilename): Promise<ReservedReadResult | null> {
    assertSafeReservedDir(dir);
    assertSafeReservedFilename(name);
    const observed = await observeExact(this.#port, this.#root, reservedPath(dir, name), (handle) => readBytes(this.#port, handle));
    if (observed.state === "absent") return null;
    const content = observed.value.toString("utf8");
    // Reserved files are unparsed markdown, so the version is the content-address of the
    // raw bytes — the same digest a concept document's on-disk bytes carry.
    return { content, version: versionOfBytes(content) };
  }

  async writeReserved(
    dir: string,
    name: ReservedFilename,
    content: string,
    options: WriteOptions = {},
  ): Promise<Version> {
    assertStorableReservedWrite(dir, name, content);
    const rel = reservedPath(dir, name);
    // Same identity-keyed critical section as `write()`. A reserved-file read-modify-write
    // depends on a genuine `VersionConflict` under contention.
    return this.#mutateExact(rel, async (target) => {
      if (options.expectedVersion !== undefined) {
        const bytes = await target.current();
        const current = bytes === null ? null : versionOfBytes(bytes.toString("utf8"));
        if (current !== options.expectedVersion) {
          throw new VersionConflict(rel, options.expectedVersion, current);
        }
      }
      await target.replace(Buffer.from(content, "utf8"));
      return versionOfBytes(content);
    });
  }

  // ── blobs: opaque bytes + a content-type ──────────────────────────────────

  async readBlob(key: BlobKey): Promise<ReadBlobResult | null> {
    assertSafeBlobKey(key);
    // Absence (ENOENT) or a directory sitting at this path (EISDIR) is a normal "no blob here"
    // result; `readBytes` propagates everything else (EACCES, EPERM, …) as the real failure it is.
    const observed = await observeExact(this.#port, this.#root, key, (handle) => readBytes(this.#port, handle));
    if (observed.state === "absent") return null;
    const bytes = observed.value; // raw bytes, NO encoding (B1)
    // Content-type is ALWAYS inferred-on-read here: the filesystem adapter accepts but
    // does not persist an explicit override at write time (see writeBlob's doc comment,
    // B5) — there is no sidecar to read it back from.
    return { bytes, contentType: resolveContentType(key), version: blobVersion(bytes) };
  }

  async writeBlob(
    key: BlobKey,
    bytes: Uint8Array,
    _contentType?: string,
    options: WriteOptions = {},
  ): Promise<Version> {
    assertSafeBlobKey(key);
    // The WHOLE check-then-write section runs inside the identity lock, exactly like write(),
    // so N concurrent CAS writers to the SAME blob key queue instead of racing the version
    // check (B3). Raw-bytes versioning: hashing through a UTF-8 decode would corrupt binary (B1).
    return this.#mutateExact(key, async (target) => {
      if (options.expectedVersion !== undefined) {
        const existing = await target.current();
        const current = existing === null ? null : blobVersion(existing);
        if (current !== options.expectedVersion) {
          throw new VersionConflict(key, options.expectedVersion, current);
        }
      }
      // `contentType` (like `options.actor`) is accepted for contract parity but NOT
      // persisted here: the filesystem keeps no sidecar metadata store, so an explicit
      // override is honored at write time and re-inferred from the key extension on
      // every read instead (see readBlob) — mirrors write()'s actor-parity posture
      // exactly (B5). `MemoryBackend` persists it because it keeps state.
      await target.replace(bytes);
      return blobVersion(bytes);
    });
  }

  async deleteBlob(key: BlobKey, options: DeleteOptions = {}): Promise<boolean> {
    assertSafeBlobKey(key);
    return this.#mutateExact(key, async (target) => {
      const existing = await target.current();
      if (existing === null) return false; // absent (or a directory-shaped path) ⇒ idempotent no-op
      const current = blobVersion(existing);
      if (options.expectedVersion !== undefined && current !== options.expectedVersion) {
        throw new VersionConflict(key, options.expectedVersion, current);
      }
      await target.remove();
      return true;
    });
  }

  async existsBlob(key: BlobKey): Promise<boolean> {
    assertSafeBlobKey(key);
    // A regular file only: a blob key that collides with an existing DIRECTORY (e.g. a sibling
    // key like `artifacts/x/y.bin` leaves `artifacts/x` a directory) must report `false` here,
    // matching MemoryBackend, where only an exact file key counts as present.
    const observed = await probeExact(this.#port, this.#root, key);
    return observed.state === "exact" && observed.value.kind === "file";
  }

  async listBlobs(prefix?: string): Promise<BlobKey[]> {
    // Skipping dot-entries is what excludes the adapter's own dot-prefixed temp files and `.git`
    // from a blob listing (I3), not just the write-time `assertSafeBlobKey` guard. The
    // `.md`-extension check is case-insensitive, mirroring `assertSafeBlobKey`.
    const files = await walkFiles(this.#port, this.#root, (name) => !hasMarkdownExtension(name), prefix ? dir => overlaps(prefix, dir) : undefined);
    return files.map(toPosix).filter(key => !prefix || key.startsWith(prefix)).sort(compareStorageKeys);
  }

  classifyChangedPath(relPath: string): WalkPathClass {
    return classifyWalkPath(relPath);
  }

  capabilities() {
    return {
      history: false,
      enforced_cas: true,
      blobs: true,
      projections: true,
      backlinks: false,
    } as const;
  }
}

/** Only ordinary local folders can reuse observations. Never unwrap a guarded checkout. */
export function catalogContext(store: StorageBackend) {
  if (Object.getPrototypeOf(store) !== FilesystemBackend.prototype || !(store instanceof FilesystemBackend)) return;
  const context = publicationContexts.get(store);
  if (!context || store.read !== FilesystemBackend.prototype.read || store.readMany !== FilesystemBackend.prototype.readMany ||
      store.list !== FilesystemBackend.prototype.list || store.readReserved !== FilesystemBackend.prototype.readReserved) return;
  return { root: context.root, readHeads: context.readHeads, readAt: context.readAt };
}

/** Bind scans, convention reads and an optional projection to the same lazy observation. */
export function filesystemHeadQuery(store: StorageBackend, project?: (root: ReturnType<typeof queryRoot>) => StorageBackend["queryHeads"]) {
  const context = catalogContext(store);
  if (!context) return store;
  const root = queryRoot(store);
  return withReads(store, {
    ...context.readAt(root.edition),
    readReserved: (dir, name) => dir === "" && name === "index.md" ? root.index() : store.readReserved(dir, name),
    ...(project && { queryHeads: project(root) }),
  });
}

function publicationContext(backend: FilesystemBackend): { root: string; port: FilesystemIdentityPort } {
  const context = publicationContexts.get(backend);
  if (!context) throw new InvalidInputError("Unknown filesystem backend publication source.");
  return context;
}

/**
 * Replace one bundle-relative file whole, under the same identity lock, exact spelling and
 * raw-bytes compare-and-swap as `writeBlob`, for a caller that owns which files it may write (a
 * board conflict keep of a file that is not a document). `expectedVersion` is the version of the
 * bytes the caller judged, or null when it judged the file absent.
 */
export async function replaceFilesystemFile(backend: FilesystemBackend, rel: string, bytes: Uint8Array, expectedVersion: Version | null): Promise<Version> {
  assertSafeFilePath(rel);
  const mutate = fileMutations.get(backend);
  if (!mutate) throw new InvalidInputError("Unknown filesystem backend.");
  return mutate(rel, async (target) => {
    const existing = await target.current();
    const current = existing === null ? null : blobVersion(existing);
    if (current !== expectedVersion) throw new VersionConflict(rel, expectedVersion, current);
    await target.replace(bytes);
    return blobVersion(bytes);
  });
}

/** Read-only exact-spelling metadata observation for a safe blob pathname. Reads no body and
 * creates no directories; alias/unsafe observations retain the identity owner's typed refusal. */
export async function probeFilesystemPath(backend: FilesystemBackend, key: string): Promise<"exact" | "absent"> {
  assertSafeBlobKey(key);
  const { root, port } = publicationContext(backend);
  return (await probeExact(port, root, key)).state;
}

/**
 * The content stamp of a document's file, by `lstat`, for derived state kept outside the bundle (the
 * local search index): equal settled stamps mean equal bytes. `undefined` when the stamp cannot
 * vouch for the file (absent, a link, an untrusted volume); the caller then reads the document.
 */
export function filesystemDocumentStamp(
  backend: FilesystemBackend,
  id: ConceptId,
): Promise<ContentStampV1 | undefined> {
  // A guarded checkout proxy passes instanceof but has no file identity of its own.
  // Leave the stamp unknown so the index reads through the guard on every refresh.
  const context = publicationContexts.get(backend);
  if (!context) return Promise.resolve(undefined);
  const { root, port } = context;
  return port.pathContentStamp?.(path.join(root, pathFromConceptId(id))) ?? Promise.resolve(undefined);
}

/**
 * A change hint for the document inventory, root edition and selected blob prefixes. A matching
 * digest cannot establish readability or replace periodic authoritative scans. Capture it before
 * a scan so a concurrent edit can still be noticed afterwards. Compare recent stamps too:
 * a stamp settling without a write should not trigger another scan. Unlike search, this never
 * uses a matching stamp as permission to reuse bytes.
 */
export async function localInventoryFingerprint(
  backend: StorageBackend,
  blobPrefixes: readonly string[],
): Promise<string | undefined> {
  if (!(backend instanceof FilesystemBackend) || Object.getPrototypeOf(backend) !== FilesystemBackend.prototype) return undefined;
  const context = publicationContexts.get(backend);
  if (!context) return undefined;
  const { root, port } = context;
  const stampPath = port.pathContentStamp;
  if (!stampPath) return undefined;
  try {
    const paths = await walkFiles(port, root, (name, rel) => {
      if (name.endsWith(".md")) return rel === "index.md" || listedDocumentId(rel) !== undefined;
      const key = toPosix(rel);
      if (hasMarkdownExtension(name) || !blobPrefixes.some(prefix => key.startsWith(prefix))) return false;
      assertSafeBlobKey(rel);
      return true;
    });
    paths.sort();
    const values: string[] = [];
    for await (const { stamps } of stampBatches(paths, rel => stampPath(path.join(root, rel)))) {
      for (const stamp of stamps) {
        if (!stamp) return undefined;
        values.push(stamp.value);
      }
    }
    return sha256Hex(JSON.stringify([paths, values]));
  } catch {
    return undefined;
  }
}

/** Internal exact-byte authority for the publication adapter; not part of StorageBackend. */
export async function readRawFilesystemDocument(
  backend: FilesystemBackend,
  id: ConceptId,
): Promise<{ bytes: Uint8Array; version: Version }> {
  return readRawDocumentIn(backend, id);
}

async function readRawDocumentIn(
  backend: FilesystemBackend,
  id: ConceptId,
  pass?: ObservationPass,
): Promise<{ bytes: Uint8Array; version: Version }> {
  assertSafeConceptId(id);
  const { root, port } = publicationContext(backend);
  const rel = pathFromConceptId(id);
  const read = (handle: PortHandle) => readBytes(port, handle);
  const observed = pass ? await pass.observe(rel, read) : await observeExact(port, root, rel, read);
  if (observed.state === "absent") throw notFound(root, rel);
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(observed.value);
  return { bytes: observed.value.slice(), version: versionOfBytes(raw) };
}

/**
 * {@link readRawFilesystemDocument} for many documents in one observation pass, so a capture
 * lists each directory once instead of twice per document. `read` answers exactly what
 * `readRawFilesystemDocument` would, in the caller's order; `finish` ends the pass and returns
 * the ids whose answers the end-of-pass check could not confirm, for the caller to read again
 * with `readRawFilesystemDocument`.
 */
export function openRawFilesystemDocumentPass(backend: FilesystemBackend): {
  read(id: ConceptId): Promise<{ bytes: Uint8Array; version: Version }>;
  finish(): Promise<ConceptId[]>;
} {
  const { root, port } = publicationContext(backend);
  const pass = openObservationPass(port, root);
  const ids = new Map<string, ConceptId>();
  return {
    read(id) {
      assertSafeConceptId(id);
      ids.set(pathFromConceptId(id), id);
      return readRawDocumentIn(backend, id, pass);
    },
    async finish() {
      return (await pass.finish()).flatMap((rel) => {
        const id = ids.get(rel);
        return id === undefined ? [] : [id];
      });
    },
  };
}

/** Internal exact-byte authority for reserved publication objects. */
export async function readRawFilesystemReserved(
  backend: FilesystemBackend,
  dir: string,
  name: ReservedFilename,
): Promise<{ bytes: Uint8Array; version: Version } | null> {
  assertSafeReservedDir(dir);
  assertSafeReservedFilename(name);
  const { root, port } = publicationContext(backend);
  const observed = await observeExact(port, root, reservedPath(dir, name), (handle) => readBytes(port, handle));
  if (observed.state === "absent") return null;
  return {
    bytes: observed.value.slice(),
    version: versionOfBytes(observed.value.toString("utf8")),
  };
}

/** Internal canonical inventory of reserved publication objects. */
export async function listFilesystemReservedObjects(
  backend: FilesystemBackend,
): Promise<Array<{ dir: string; name: ReservedFilename }>> {
  const { root, port } = publicationContext(backend);
  const files = await walkFiles(port, root, (name) => name === "index.md" || name === "log.md");
  return files
    .map((relative) => {
      const slash = relative.lastIndexOf("/");
      const dir = slash === -1 ? "" : relative.slice(0, slash);
      const name = relative.slice(slash + 1) as ReservedFilename;
      assertSafeReservedDir(dir);
      assertSafeReservedFilename(name);
      return { dir, name };
    })
    .sort((a, b) => compareStorageKeys(reservedPath(a.dir, a.name), reservedPath(b.dir, b.name)));
}
