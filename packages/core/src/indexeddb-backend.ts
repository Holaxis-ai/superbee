import { captureNewDocumentIntent } from "./journaled-backend.js";
/**
 * IndexedDB-backed {@link JournaledBackend}: the browser-local working copy's first persistent
 * store candidate, sitting behind the same core seam as {@link FilesystemBackend} and
 * {@link MemoryBackend} and proven by the same adapter contract kit, plus the journal seam the
 * sync runtime needs (`journaled-backend.ts`), proven by that kit's journal rows.
 *
 * Storage shape mirrors the filesystem adapter, not the memory adapter: a concept document is
 * stored as its exact OKF-serialized string and parsed on every read, so the read body carries
 * the serializer's normalization (the trailing newline) and the version token is
 * `versionOfBytes(raw)` over the same bytes the disk copy would hold. Reserved files are stored
 * as raw strings and blobs as raw bytes, both content-addressed with the shared primitives, so a
 * document, reserved file, or blob carries one token on disk, in memory, and in the browser.
 *
 * Compare-and-swap is one IndexedDB readwrite transaction per mutation: the current record is
 * read, compared, and replaced (or the transaction aborted with a {@link VersionConflict}) before
 * the transaction commits. IndexedDB serializes readwrite transactions that overlap on a store,
 * so two adapter instances (two tabs, two workers) over the same database cannot both win a
 * conditional write. A write resolves only after the transaction's `complete` event, which is
 * the point a local-save indicator may follow. That is a commit promise, not a power-loss
 * promise: the browser decides when committed pages reach stable storage.
 *
 * Two further stores serve the working copy's synchronization: `intents` journals every local
 * write as a pending-change intent committed in the same transaction as the document record
 * ({@link IndexedDbBackend.writeJournaled}), and `meta` holds opaque key-value rows such as the
 * bootstrap marker and per-document shared bases. The adapter owns the transaction mechanics;
 * what the rows mean belongs to the sync component that writes them, and what the verbs
 * promise is stated once on the seam.
 *
 * This module imports no Node builtin so it bundles for the browser; the IndexedDB factory is
 * injectable so a Node test can supply an in-memory implementation without touching globals.
 */

import { resolveContentType } from "./content-type.js";
import { MalformedDocumentError, parseMarkdown, stringifyDoc } from "./frontmatter.js";
import { mutationActorFromFrontmatter } from "./mutation-attribution.js";
import {
  assertDeletionIntent,
  deletionIntentRecord,
  JournalSnapshotConflict,
  assertJournalGuard,
  assertJournalIntentChanges,
  assertJournalMetaChanges,
  assertMetaWrite,
  captureJournalGuardOption,
  captureJournalDeleteOptions,
  captureJournalWriteOptions,
  captureIntentUpdate,
  captureMetaWrite,
  captureJournalValue,
  captureRetireAcknowledged,
  JournalGuardConflict,
  assertJournalResolutionOptions,
  assertJournalSnapshot,
  IntentHoldConflict,
  IntentStateConflict,
  type IntentPatch,
  type IntentRecord,
  type IntentUpdateOptions,
  type JournalGuard,
  type MetaWriteOptions,
  type JournaledBackend,
  type JournaledDeleteOptions,
  type JournaledDeleteResult,
  type JournaledHead,
  type JournaledHeadsOptions,
  type JournaledReadResult,
  type JournaledWriteOptions,
  type MetaRecord,
  type RetireAcknowledgedOptions,
} from "./journaled-backend.js";
import { assertSafeBlobKey, assertSafeConceptId, assertSafeReservedDir, assertSafeReservedFilename, compareStorageKeys, pathFromConceptId } from "./paths.js";
import { assertStorableReservedWrite } from "./reserved-write.js";
import { assertRootDeclaresEdition } from "./edition-boundary.js";
import { okfVersionOfStoredRoot } from "./portable-frontmatter.js";
import type { OperationState } from "./uncertain-write.js";
import { blobVersion, defaultActor, VersionConflict, versionOfBytes } from "./versioning.js";
import type {
  BlobKey,
  ConceptId,
  DeleteOptions,
  Frontmatter,
  OkfDocument,
  ReadBlobResult,
  ReadResult,
  ReservedFilename,
  ReservedReadResult,
  StorageCapabilities,
  Version,
  VersionInfo,
  WriteOptions,
} from "./types.js";

// Re-exports: the journal's record, option, and error names moved to the seam module
// (`journaled-backend.ts`); they stay reachable here so existing importers keep working.
export { IntentHoldConflict, IntentStateConflict } from "./journaled-backend.js";
export type { IntentPatch, IntentRecord, JournaledDeleteOptions, JournaledDeleteResult, JournaledHead, JournaledHeadsOptions, JournaledReadResult, JournaledWriteOptions, MetaRecord, NewIntentRecord } from "./journaled-backend.js";

// ── the slice of the IndexedDB API this adapter needs ──────────────────────────────────────
// Core compiles against the ES library only (no DOM lib), so the adapter names the structural
// surface it uses. A real `IDBFactory` and fake-indexeddb's factory both satisfy these shapes.

type Handler = ((this: any, event: any) => any) | null;

export interface IdbRequestLike<T = unknown> {
  readonly result: T;
  readonly error: unknown;
  onsuccess: Handler;
  onerror: Handler;
}

export interface IdbOpenRequestLike extends IdbRequestLike<IdbDatabaseLike> {
  onupgradeneeded: Handler;
  onblocked: Handler;
  readonly transaction: IdbTransactionLike | null;
}

/** A value cursor over a store, in key order; `continue` re-fires the opening request's `onsuccess`, with `null` once the store is walked. */
export interface IdbCursorLike {
  readonly value: unknown;
  continue(): void;
}

export interface IdbObjectStoreLike {
  get(key: string): IdbRequestLike;
  getAll(): IdbRequestLike<unknown[]>;
  getAllKeys(): IdbRequestLike<unknown[]>;
  count(key: string): IdbRequestLike<number>;
  put(value: unknown): IdbRequestLike;
  delete(key: string): IdbRequestLike;
  openCursor(): IdbRequestLike<IdbCursorLike | null>;
}

export interface IdbTransactionLike {
  objectStore(name: string): IdbObjectStoreLike;
  abort(): void;
  readonly error: unknown;
  oncomplete: Handler;
  onerror: Handler;
  onabort: Handler;
}

export interface IdbDatabaseLike {
  readonly version: number;
  readonly objectStoreNames: { contains(name: string): boolean; readonly length: number };
  createObjectStore(name: string, options?: { keyPath?: string }): unknown;
  transaction(storeNames: string | string[], mode?: "readonly" | "readwrite"): IdbTransactionLike;
  close(): void;
  onversionchange: Handler;
}

export interface IdbFactoryLike {
  open(name: string, version?: number): IdbOpenRequestLike;
}

export interface IndexedDbBackendOptions {
  /** The IndexedDB database holding this working copy; one bundle per database. */
  databaseName: string;
  /** The factory to open it with. Defaults to the host's global `indexedDB`. */
  indexedDB?: IdbFactoryLike;
}

/** The database does not carry this adapter's schema and the adapter refuses to touch it. */
export class IndexedDbSchemaError extends Error {
  override readonly name = "IndexedDbSchemaError";
}

// ── schema ─────────────────────────────────────────────────────────────────────────────────

/** Bumping this requires a migration in `upgrade`; the handler refuses any other older layout. */
export const INDEXEDDB_SCHEMA_VERSION = 1;

const DOCUMENTS = "documents";
const RESERVED = "reserved";
const BLOBS = "blobs";
const INTENTS = "intents";
const META = "meta";
const STORES = [DOCUMENTS, RESERVED, BLOBS, INTENTS, META] as const;
const KEY_PATHS: Record<(typeof STORES)[number], string> = {
  [DOCUMENTS]: "id",
  [RESERVED]: "path",
  [BLOBS]: "key",
  [INTENTS]: "requestId",
  [META]: "key",
};

/** The meta key holding the intent journal's monotonic sequence counter. */
const INTENT_SEQUENCE_KEY = "intents:sequence";

interface DocumentRecord {
  id: ConceptId;
  /** The exact OKF-serialized document; `version` is `versionOfBytes(raw)`. */
  raw: string;
  version: Version;
  updatedBy: string;
  updatedAt: string;
}

interface ReservedRecord {
  path: string;
  content: string;
  version: Version;
}

interface BlobRecord {
  key: BlobKey;
  bytes: Uint8Array;
  contentType: string;
  version: Version;
}

// ── helpers ────────────────────────────────────────────────────────────────────────────────

/** An ENOENT-shaped rejection so missing-document handling matches the other adapters. */
function notFound(id: ConceptId): Error & { code: string } {
  const err = new Error(`no concept document '${id}'`) as Error & { code: string };
  err.code = "ENOENT";
  return err;
}

/** Bundle-relative key for a reserved file (`""` = bundle root), the filesystem adapter's layout. */
function reservedKey(dir: string, name: ReservedFilename): string {
  return dir === "" ? name : `${dir}/${name}`;
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

function requestError(request: IdbRequestLike, fallback: string): Error {
  const error = request.error;
  return error instanceof Error ? error : new Error(`${fallback}: ${String(error)}`);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function sorted<T extends string>(keys: unknown[], prefix?: string): T[] {
  const out = keys.filter((key): key is T => typeof key === "string" && (!prefix || key.startsWith(prefix)));
  out.sort(compareStorageKeys);
  return out;
}

/**
 * One listing row from a stored record: the frontmatter is what `readWithJournal` parses for
 * the record under `edition` (the split takes the body as a substring it never parses), or
 * `null` with the parser's error when the leading block does not parse.
 */
function headOf(record: DocumentRecord, intents: IntentRecord[], meta: Map<string, unknown>, edition: string | undefined): JournaledHead {
  const head = { id: record.id, version: record.version, updatedBy: record.updatedBy, updatedAt: record.updatedAt, raw: record.raw, intents, meta };
  let frontmatter: Frontmatter;
  try {
    frontmatter = parseMarkdown(record.raw, pathFromConceptId(record.id), { okfVersion: edition }).frontmatter;
  } catch (error) {
    if (!(error instanceof MalformedDocumentError)) throw error;
    return { ...head, frontmatter: null, malformed: error };
  }
  return { ...head, frontmatter };
}

/**
 * A persistent browser-local OKF store implementing the {@link JournaledBackend} contract over
 * IndexedDB. One instance per bundle per JavaScript realm; several instances over the same
 * database name are peers whose conditional writes are serialized by the database.
 */
export class IndexedDbBackend implements JournaledBackend {
  readonly journalSnapshotCas = true as const;
  /**
   * What a resolved write promises: the IndexedDB transaction reported `complete`. Whether the
   * committed pages survive power loss is the browser's and the operating system's decision.
   */
  readonly durability = "transaction-committed" as const;

  readonly #name: string;
  readonly #factory: IdbFactoryLike | undefined;
  #db: IdbDatabaseLike | null = null;
  #opening: Promise<IdbDatabaseLike> | null = null;

  constructor(options: IndexedDbBackendOptions) {
    if (typeof options.databaseName !== "string" || options.databaseName.trim() === "") {
      throw new Error("IndexedDbBackend requires a non-empty databaseName.");
    }
    this.#name = options.databaseName;
    this.#factory = options.indexedDB;
  }

  /** Whether an IndexedDB factory is reachable, so a caller can fall back to another store. */
  static available(indexedDB?: IdbFactoryLike): boolean {
    const factory = indexedDB ?? (globalThis as { indexedDB?: unknown }).indexedDB;
    return typeof factory === "object" && factory !== null && typeof (factory as IdbFactoryLike).open === "function";
  }

  /** The database name this adapter opens. */
  get databaseName(): string {
    return this.#name;
  }

  capabilities(): StorageCapabilities {
    return { history: false, enforced_cas: true, blobs: true, projections: false, backlinks: false };
  }

  /** Release the database handle. The next operation reopens it lazily. */
  close(): void {
    const db = this.#db;
    this.#db = null;
    this.#opening = null;
    db?.close();
  }

  // ── open and transact ────────────────────────────────────────────────────────────────

  #open(): Promise<IdbDatabaseLike> {
    if (this.#db) return Promise.resolve(this.#db);
    if (this.#opening) return this.#opening;
    const factory = this.#factory ?? (globalThis as { indexedDB?: IdbFactoryLike }).indexedDB;
    if (!factory) {
      return Promise.reject(new Error("IndexedDB is not available in this host; pass a factory or use another backend."));
    }
    // `open()` can throw synchronously rather than failing through `onerror`: an opaque origin, or
    // storage denied or partitioned for this context. Calling it before the promise exists keeps
    // that failure out of `#opening`, so the next call starts a fresh attempt instead of replaying
    // a settled rejection forever. The `onerror` path below already recovers this way.
    let request: IdbOpenRequestLike;
    try {
      request = factory.open(this.#name, INDEXEDDB_SCHEMA_VERSION);
    } catch (error) {
      return Promise.reject(asError(error));
    }
    // The promise is this attempt's token: `close()` drops it, and a later call may start another
    // attempt, so each handler below adopts or clears instance state only while it is still the
    // instance's current attempt.
    const opening = new Promise<IdbDatabaseLike>((resolve, reject) => {
      let refused: Error | null = null;
      const isCurrent = () => this.#opening === opening;
      request.onupgradeneeded = (event: { oldVersion?: number }) => {
        const oldVersion = typeof event?.oldVersion === "number" ? event.oldVersion : 0;
        if (oldVersion !== 0) {
          // No migration exists for an older layout. Abort the upgrade so the existing data is
          // left exactly as it was rather than reshaped by a guess.
          refused = new IndexedDbSchemaError(
            `IndexedDB database '${this.#name}' is at schema version ${oldVersion}; this adapter migrates only from an empty database to version ${INDEXEDDB_SCHEMA_VERSION}.`,
          );
          request.transaction?.abort();
          return;
        }
        const db = request.result;
        for (const store of STORES) {
          db.createObjectStore(store, { keyPath: KEY_PATHS[store] });
        }
      };
      request.onblocked = () => {
        // Another connection holds an older version open; the request stays pending until it
        // closes. Nothing to do here but let the caller's await wait.
      };
      request.onerror = () => {
        if (isCurrent()) this.#opening = null;
        if (refused) {
          reject(refused);
          return;
        }
        const error = request.error;
        const name = error instanceof Error ? error.name : "";
        if (name === "VersionError") {
          reject(
            new IndexedDbSchemaError(
              `IndexedDB database '${this.#name}' is at a newer schema version than ${INDEXEDDB_SCHEMA_VERSION}; refusing to open it.`,
            ),
          );
          return;
        }
        reject(requestError(request, `IndexedDB open failed for '${this.#name}'`));
      };
      request.onsuccess = () => {
        const db = request.result;
        const missing = STORES.filter((store) => !db.objectStoreNames.contains(store));
        if (missing.length > 0 || db.objectStoreNames.length !== STORES.length) {
          db.close();
          if (isCurrent()) this.#opening = null;
          reject(
            new IndexedDbSchemaError(
              `IndexedDB database '${this.#name}' does not carry this adapter's object stores (missing: ${missing.join(", ") || "none"}; expected exactly ${STORES.join(", ")}).`,
            ),
          );
          return;
        }
        if (!isCurrent()) {
          // `close()` ran while this open was in flight. Adopting the handle now would leak it (a
          // later attempt overwrites it and nothing closes it, so upgrades and deletes block
          // forever). Close it and give the waiting caller whatever the instance opens next, the
          // same lazy reopen a call issued after `close()` gets.
          db.close();
          resolve(this.#open());
          return;
        }
        // Another realm is upgrading this database; drop the handle so it is not blocked. This
        // closes the handle the event fired on, whether or not it is still the instance's current.
        db.onversionchange = () => {
          if (this.#db === db) this.close();
          else db.close();
        };
        this.#db = db;
        this.#opening = null;
        resolve(db);
      };
    });
    this.#opening = opening;
    return opening;
  }

  /**
   * Run `body` inside one transaction and resolve with its recorded result only after the
   * transaction reports `complete`. `fail` records an error and aborts; the rejection carries that
   * error. An abort from anywhere else (the host, a failed request) rejects with the transaction's
   * own error. Nothing outside IndexedDB is awaited inside `body`, which is what keeps a
   * check-then-write section inside the transaction's lifetime. `guard` wraps a request handler
   * so an exception thrown inside it also routes through `fail`; unguarded, the host would only
   * report the transaction's AbortError and the cause would be lost.
   */
  async #transact<T>(
    stores: string | string[],
    mode: "readonly" | "readwrite",
    body: (
      tx: IdbTransactionLike,
      done: (value: T) => void,
      fail: (error: Error) => void,
      guard: (handler: () => void) => () => void,
    ) => void,
  ): Promise<T> {
    // Starting a transaction throws synchronously on a handle closed between the open resolving
    // and this line, which is what a `close()` issued in the same turn as an in-flight call
    // produces. `close()` promises that the next operation reopens lazily, and the cold path gets
    // that for free by joining the next open; this is the warm equivalent. Retrying is safe here
    // and only here: the throw means no transaction exists, so nothing was attempted and the
    // retry cannot repeat work. A second failure is the host's own answer and propagates, which
    // is also what a genuinely bad store name does after one wasted reopen.
    let db = await this.#open();
    let transaction: IdbTransactionLike;
    try {
      transaction = db.transaction(stores, mode);
    } catch (firstFailure) {
      if (this.#db === db) this.close();
      db = await this.#open();
      try {
        transaction = db.transaction(stores, mode);
      } catch (retryFailure) {
        // The retry's failure is what the caller acts on. When the two differ the first one was
        // never about a closed handle, so it is the more informative of the pair and is kept as
        // the cause rather than discarded.
        const failure = asError(retryFailure);
        if (failure !== firstFailure && failure.cause == null) {
          // Attaching a cause is a convenience and is never worth replacing the host's own error.
          // This error belongs to the host, which may hand back a frozen one or one whose `cause`
          // is a getter; assigning to either throws in strict mode, and that TypeError would reach
          // the caller in place of the real failure.
          try {
            failure.cause = firstFailure;
          } catch {
            // Surface the host's error exactly as it came.
          }
        }
        throw failure;
      }
    }
    return new Promise<T>((resolve, reject) => {
      const tx = transaction;
      let result: { value: T } | null = null;
      let failure: Error | null = null;
      tx.oncomplete = () => {
        if (result) resolve(result.value);
        else reject(new Error("IndexedDB transaction completed without a result."));
      };
      const rejectWith = () => {
        if (failure) reject(failure);
        else {
          // A host-initiated abort carries no error object; the transaction simply never committed.
          const error = tx.error;
          reject(error instanceof Error ? error : new Error("IndexedDB transaction aborted before commit."));
        }
      };
      tx.onabort = rejectWith;
      tx.onerror = () => {
        // An erroring request aborts the transaction; `onabort` reports it once.
      };
      const done = (value: T) => {
        result = { value };
      };
      const fail = (error: Error) => {
        failure = error;
        try {
          tx.abort();
        } catch {
          // Already aborting or finished; the recorded failure still wins in `onabort`.
        }
      };
      const guard = (handler: () => void) => () => {
        try {
          handler();
        } catch (error) {
          fail(asError(error));
        }
      };
      guard(() => body(tx, done, fail, guard))();
    });
  }

  /** `stores`, plus the reserved files when a write carries an edition premise to check. */
  #withRoot(store: string | string[], edition: string | undefined): string | string[] {
    if (edition === undefined) return store;
    const stores = typeof store === "string" ? [store] : store;
    return stores.includes(RESERVED) ? stores : [...stores, RESERVED];
  }

  /** The edition premise, checked against the root in its caller's transaction before `next`. */
  #checkEdition(tx: IdbTransactionLike, edition: string | undefined, next: () => void, fail: (error: Error) => void, guard: (fn: () => void) => () => void): void {
    if (edition === undefined) { next(); return; }
    const root = tx.objectStore(RESERVED).get(reservedKey("", "index.md"));
    root.onerror = () => fail(requestError(root, "IndexedDB root read failed"));
    root.onsuccess = guard(() => {
      assertRootDeclaresEdition((root.result as ReservedRecord | undefined)?.content, edition);
      next();
    });
  }

  /** One conditional read-compare-put over a keyed store, inside one readwrite transaction. */
  #compareAndSwap<R extends { version: Version }>(
    store: string,
    key: string,
    conflictId: string,
    expected: Version | null | undefined,
    decide: (current: R | undefined) => { record: R } | { version: Version },
    edition?: string,
  ): Promise<Version> {
    return this.#transact<Version>(this.#withRoot(store, edition), "readwrite", (tx, done, fail, guard) => {
      const objects = tx.objectStore(store);
      this.#checkEdition(tx, edition, () => {
        const read = objects.get(key);
        read.onerror = () => fail(requestError(read, `IndexedDB read failed for '${key}'`));
        read.onsuccess = guard(() => {
          const current = read.result as R | undefined;
          const currentVersion = current?.version ?? null;
          if (expected !== undefined && expected !== currentVersion) {
            fail(new VersionConflict(conflictId, expected, currentVersion));
            return;
          }
          const decision = decide(current);
          if ("record" in decision) {
            const put = objects.put(decision.record);
            put.onerror = () => fail(requestError(put, `IndexedDB write failed for '${key}'`));
            done(decision.record.version);
          } else {
            done(decision.version);
          }
        });
      }, fail, guard);
    });
  }

  /** One conditional read-compare-delete over a keyed store, inside one readwrite transaction. */
  #compareAndDelete(store: string, key: string, conflictId: string, expected: Version | null | undefined, edition?: string): Promise<boolean> {
    return this.#transact<boolean>(this.#withRoot(store, edition), "readwrite", (tx, done, fail, guard) => {
      const objects = tx.objectStore(store);
      this.#checkEdition(tx, edition, () => {
        const read = objects.get(key);
        read.onerror = () => fail(requestError(read, `IndexedDB read failed for '${key}'`));
        read.onsuccess = guard(() => {
          const current = read.result as { version: Version } | undefined;
          if (!current) {
            done(false); // absent: idempotent no-op, even under CAS
            return;
          }
          if (expected !== undefined && expected !== current.version) {
            fail(new VersionConflict(conflictId, expected, current.version));
            return;
          }
          const removal = objects.delete(key);
          removal.onerror = () => fail(requestError(removal, `IndexedDB delete failed for '${key}'`));
          done(true);
        });
      }, fail, guard);
    });
  }

  #getOne<R>(store: string, key: string): Promise<R | undefined> {
    return this.#transact<R | undefined>(store, "readonly", (tx, done) => {
      const request = tx.objectStore(store).get(key);
      request.onsuccess = () => done(request.result as R | undefined);
    });
  }

  #keys(store: string, prefix?: string): Promise<string[]> {
    return this.#transact<string[]>(store, "readonly", (tx, done) => {
      const request = tx.objectStore(store).getAllKeys();
      request.onsuccess = () => done(sorted<string>(request.result, prefix));
    });
  }

  #has(store: string, key: string): Promise<boolean> {
    return this.#transact<boolean>(store, "readonly", (tx, done) => {
      const request = tx.objectStore(store).count(key);
      request.onsuccess = () => done(request.result > 0);
    });
  }

  // ── documents ─────────────────────────────────────────────────────────────────────────

  async read(id: ConceptId): Promise<ReadResult> {
    const [result] = await this.readMany([id]);
    return result!;
  }

  async readMany(ids: ConceptId[]): Promise<ReadResult[]> {
    for (const id of ids) assertSafeConceptId(id);
    if (ids.length === 0) return [];
    // One readonly transaction fetches the documents and the root index.md together, so the
    // edition used to normalize frontmatter is the one that held when the documents were read.
    const { records, index } = await this.#transact<{ records: (DocumentRecord | undefined)[]; index: ReservedRecord | undefined }>(
      [DOCUMENTS, RESERVED],
      "readonly",
      (tx, done) => {
        const documents = tx.objectStore(DOCUMENTS);
        const records: (DocumentRecord | undefined)[] = new Array(ids.length);
        let index: ReservedRecord | undefined;
        let pending = ids.length + 1;
        const finish = () => {
          if (--pending === 0) done({ records, index });
        };
        ids.forEach((id, position) => {
          const request = documents.get(id);
          request.onsuccess = () => {
            records[position] = request.result as DocumentRecord | undefined;
            finish();
          };
        });
        const rootIndex = tx.objectStore(RESERVED).get(reservedKey("", "index.md"));
        rootIndex.onsuccess = () => {
          index = rootIndex.result as ReservedRecord | undefined;
          finish();
        };
      },
    );
    let edition: string | undefined;
    let editionResolved = false;
    const out: ReadResult[] = [];
    ids.forEach((id, position) => {
      const record = records[position];
      if (!record) throw notFound(id);
      if (!editionResolved) {
        edition = okfVersionOfStoredRoot(index);
        editionResolved = true;
      }
      // Parse the stored serialization exactly as the filesystem adapter parses on-disk bytes,
      // so the read body is the normalized form and carries the same token.
      const { frontmatter, body } = parseMarkdown(record.raw, pathFromConceptId(id), { okfVersion: edition });
      out.push({ doc: { id, frontmatter, body }, version: record.version });
    });
    return out;
  }

  async write(id: ConceptId, doc: OkfDocument, options: WriteOptions = {}): Promise<Version> {
    assertSafeConceptId(id);
    const raw = stringifyDoc(doc.frontmatter, doc.body ?? "");
    const version = versionOfBytes(raw);
    // `options.agent` is accepted for contract parity and not persisted; the adapter keeps no
    // revision chain to attach it to.
    const updatedBy = options.actor?.trim() || defaultActor();
    return this.#compareAndSwap<DocumentRecord>(DOCUMENTS, id, id, options.expectedVersion, () => ({
      record: { id, raw, version, updatedBy, updatedAt: new Date().toISOString() },
    }), options.expectedEdition);
  }

  async delete(id: ConceptId, options: DeleteOptions = {}): Promise<boolean> {
    assertSafeConceptId(id);
    return this.#compareAndDelete(DOCUMENTS, id, id, options.expectedVersion, options.expectedEdition);
  }

  async exists(id: ConceptId): Promise<boolean> {
    assertSafeConceptId(id);
    return this.#has(DOCUMENTS, id);
  }

  async list(prefix?: string): Promise<ConceptId[]> {
    return this.#keys(DOCUMENTS, prefix);
  }

  async versions(id: ConceptId): Promise<VersionInfo[]> {
    assertSafeConceptId(id);
    const record = await this.#getOne<DocumentRecord>(DOCUMENTS, id);
    if (!record) return [];
    let frontmatter: Record<string, unknown> = {};
    try {
      frontmatter = parseMarkdown(record.raw, pathFromConceptId(id)).frontmatter;
    } catch (error) {
      if (!(error instanceof MalformedDocumentError)) throw error;
    }
    // Portable attribution in the document wins, as on disk; the recorded writer is the fallback
    // the filesystem cannot offer, and it defaults to the same local identity.
    const actor = mutationActorFromFrontmatter(frontmatter) ?? record.updatedBy;
    const timestamp = firstString(frontmatter.timestamp) ?? record.updatedAt;
    // Single current revision: this store retains no prior versions.
    return [{ version: record.version, actor, timestamp }];
  }

  // ── reserved files ─────────────────────────────────────────────────────────────────────

  async readReserved(dir: string, name: ReservedFilename): Promise<ReservedReadResult | null> {
    assertSafeReservedDir(dir);
    assertSafeReservedFilename(name);
    const record = await this.#getOne<ReservedRecord>(RESERVED, reservedKey(dir, name));
    if (!record) return null;
    return { content: record.content, version: record.version };
  }

  async writeReserved(dir: string, name: ReservedFilename, content: string, options: WriteOptions = {}): Promise<Version> {
    assertStorableReservedWrite(dir, name, content);
    const path = reservedKey(dir, name);
    return this.#compareAndSwap<ReservedRecord>(RESERVED, path, path, options.expectedVersion, () => ({
      record: { path, content, version: versionOfBytes(content) },
    }));
  }

  // ── intent journal and meta ────────────────────────────────────────────────────────────
  //
  // The journal is what makes a local write durable as an intent: the document record and the
  // intent describing it commit in one transaction, so no committed edit exists without its
  // pending-change record and no record exists for an edit that never committed. Settling an
  // intent is a compare-and-swap on the intent's own `state`, so a stale realm cannot settle
  // an intent another realm already settled.

  /**
   * Remove acknowledged intents of one target and named meta rows in one transaction, after
   * comparing the target's full guard in that same transaction.
   */
  async retireAcknowledged(target: ConceptId, options: RetireAcknowledgedOptions): Promise<void> {
    assertSafeConceptId(target);
    const { guard: expected, requestIds, removeMeta } = captureRetireAcknowledged(target, options);
    await this.#transact<void>([DOCUMENTS, INTENTS, META], "readwrite", (tx, done, fail, guard) => {
      this.#checkJournalGuard(tx, expected, () => {
        for (const requestId of requestIds) {
          const removal = tx.objectStore(INTENTS).delete(requestId);
          removal.onerror = () => fail(requestError(removal, `IndexedDB intent retirement failed for '${requestId}'`));
        }
        for (const key of removeMeta ?? []) {
          const removal = tx.objectStore(META).delete(key);
          removal.onerror = () => fail(requestError(removal, `IndexedDB meta delete failed for '${key}'`));
        }
        done(undefined);
      }, fail, guard);
    });
  }

  /** Read and compare a complete guard inside its caller's still-active transaction. */
  #checkJournalGuard(tx: IdbTransactionLike, expected: JournalGuard | undefined, next: () => void, fail: (error: Error) => void, guard: (fn: () => void) => () => void): void {
    if (expected === undefined) { next(); return; }
    const current: JournalGuard = { target: expected.target, document: null, intents: [], meta: [] };
    let pending = 2 + expected.meta.length;
    const finish = () => { if (--pending === 0) { assertJournalGuard(expected, current); next(); } };
    const read = <T>(request: IdbRequestLike<T>, accept: (value: T) => void) => {
      request.onerror = () => fail(requestError(request, "IndexedDB journal guard read failed"));
      request.onsuccess = guard(() => { accept(request.result); finish(); });
    };
    read(tx.objectStore(DOCUMENTS).get(expected.target), value => {
      const row = value as DocumentRecord | undefined;
      current.document = row ? { version: row.version, raw: row.raw } : null;
    });
    read(tx.objectStore(INTENTS).getAll(), value => { current.intents = (value as IntentRecord[]).filter(row => row.target === expected.target); });
    for (const entry of expected.meta) read(tx.objectStore(META).get(entry.key), value => {
      const row = value as MetaRecord | undefined;
      current.meta.push({ key: entry.key, expected: row === undefined ? { present: false } : { present: true, value: row.value } });
    });
  }

  /**
   * One transaction over documents, intents, and meta: the document compare-and-swap of
   * {@link write}, plus (optionally) deleting a superseded intent, recording a new intent for
   * the written bytes, and putting meta rows. Every step is conditional on every other: a
   * failed document CAS records no intent, and a superseded intent whose state moved fails the
   * whole write with {@link IntentStateConflict} so the caller composes against fresh state.
   * With `requireSettled`, an unsettled intent on the target fails it with
   * {@link IntentHoldConflict} before the document is touched.
   */
  async writeJournaled(
    id: ConceptId,
    doc: OkfDocument,
    options: JournaledWriteOptions = {},
  ): Promise<{ version: Version; raw: string; intent: IntentRecord | null }> {
    const snapshotGuard = captureJournalGuardOption(options, id);
    if (snapshotGuard !== undefined) { options = captureJournalWriteOptions(options); doc = captureJournalValue(doc); }
    assertSafeConceptId(id);
    assertJournalResolutionOptions(id, options);
    if (options.intent) options = { ...options, intent: captureNewDocumentIntent(options.intent) };
    const raw = stringifyDoc(doc.frontmatter, doc.body ?? "");
    const version = versionOfBytes(raw);
    if (snapshotGuard && (doc.id !== id || (options.intent && options.intent.target !== id))) throw new JournalGuardConflict(id);
    const suppliedMeta = typeof options.meta === "function" ? options.meta({ version, raw }) : options.meta;
    assertJournalMetaChanges(snapshotGuard, suppliedMeta ?? [], options.removeMeta);
    options = structuredClone({ ...options, meta: suppliedMeta, ...(snapshotGuard ? { guard: snapshotGuard } : {}) });
    const updatedBy = options.actor?.trim() || defaultActor();
    const now = new Date().toISOString();
    const expected = options.expectedVersion;
    const edition = options.expectedEdition;
    const { intent, supersede, requireSettled } = options;
    const meta = options.meta as MetaRecord[] | undefined;
    return this.#transact<{ version: Version; raw: string; intent: IntentRecord | null }>(
      this.#withRoot([DOCUMENTS, INTENTS, META], edition),
      "readwrite",
      (tx, done, fail, guard) => {
        const documents = tx.objectStore(DOCUMENTS);
        const intents = tx.objectStore(INTENTS);
        const metaStore = tx.objectStore(META);
        const request = <T>(req: IdbRequestLike<T>, label: string, next: (value: T) => void) => {
          req.onerror = () => fail(requestError(req, `IndexedDB ${label} failed for '${id}'`));
          req.onsuccess = guard(() => next(req.result));
        };
        const putMeta = () => {
          for (const row of meta ?? []) {
            const put = metaStore.put(row);
            put.onerror = () => fail(requestError(put, `IndexedDB meta write failed for '${row.key}'`));
          }
          for (const key of options.removeMeta ?? []) {
            const remove = metaStore.delete(key);
            remove.onerror = () => fail(requestError(remove, `IndexedDB meta delete failed for '${key}'`));
          }
        };
        const recordIntent = () => {
          if (!intent) {
            putMeta();
            done({ version, raw, intent: null });
            return;
          }
          request(metaStore.get(INTENT_SEQUENCE_KEY), "sequence read", (current) => {
            const previous = (current as MetaRecord | undefined)?.value;
            const sequence = (typeof previous === "number" ? previous : 0) + 1;
            const counter = metaStore.put({ key: INTENT_SEQUENCE_KEY, value: sequence });
            counter.onerror = () => fail(requestError(counter, "IndexedDB sequence write failed"));
            const record: IntentRecord = {
              ...intent,
              local: version,
              content: raw,
              sequence,
              attempts: 0,
              state: "pending",
              updatedAt: now,
            };
            const put = intents.put(record);
            put.onerror = () => fail(requestError(put, `IndexedDB intent write failed for '${record.requestId}'`));
            putMeta();
            done({ version, raw, intent: record });
          });
        };
        const removeSuperseded = () => {
          if (!supersede) {
            recordIntent();
            return;
          }
          request(intents.get(supersede.requestId), "intent read", (current) => {
            const existing = current as IntentRecord | undefined;
            if (!existing || existing.state !== supersede.expectedState || existing.attempts !== supersede.expectedAttempts) {
              fail(new IntentStateConflict(supersede.requestId, supersede.expectedState, existing?.state ?? null));
              return;
            }
            const removal = intents.delete(supersede.requestId);
            removal.onerror = () => fail(requestError(removal, `IndexedDB intent delete failed for '${supersede.requestId}'`));
            recordIntent();
          });
        };
        const writeDocument = () => {
          request(documents.get(id), "read", (current) => {
            const currentVersion = (current as DocumentRecord | undefined)?.version ?? null;
            if (expected !== undefined && expected !== currentVersion) {
              fail(new VersionConflict(id, expected, currentVersion));
              return;
            }
            const record: DocumentRecord = { id, raw, version, updatedBy, updatedAt: now };
            const put = documents.put(record);
            put.onerror = () => fail(requestError(put, `IndexedDB write failed for '${id}'`));
            removeSuperseded();
          });
        };
        const apply = () => {
          if (options.resolveIntents) {
            request(intents.getAll(), "resolution snapshot", (rows) => {
              assertJournalSnapshot(id, options.resolveIntents!.expected, rows as IntentRecord[], intent?.requestId);
              for (const row of options.resolveIntents!.expected) {
                const removal = intents.delete(row.requestId);
                removal.onerror = () => fail(requestError(removal, "IndexedDB resolution delete failed"));
              }
              writeDocument();
            });
            return;
          }
          if (!requireSettled) {
            writeDocument();
            return;
          }
          // The journal has no target index; this scan shares the write's transaction.
          request(intents.getAll(), "intent scan", (rows) => {
            const holder = (rows as IntentRecord[]).find((row) => row.target === id && row.state !== "acknowledged");
            if (holder) {
              fail(new IntentHoldConflict(id, holder.requestId, holder.state));
              return;
            }
            writeDocument();
          });
        };
        const checkIdentities = () => {
          if (!snapshotGuard) { apply(); return; }
          const checkSuperseded = (existingIdentity: IntentRecord | undefined) => {
            if (!supersede) { assertJournalIntentChanges(snapshotGuard, existingIdentity, undefined); apply(); return; }
            request(intents.get(supersede.requestId), "superseded identity read", row => {
              assertJournalIntentChanges(snapshotGuard, existingIdentity, row as IntentRecord | undefined);
              apply();
            });
          };
          if (!intent) { checkSuperseded(undefined); return; }
          request(intents.get(intent.requestId), "new identity read", row => checkSuperseded(row as IntentRecord | undefined));
        };
        this.#checkEdition(tx, edition, () => this.#checkJournalGuard(tx, snapshotGuard, checkIdentities, fail, guard), fail, guard);
      },
    );
  }

  /**
   * One transaction over documents, intents, and meta: the document compare-and-swap of
   * {@link delete}, plus putting and removing meta rows. With `requireSettled`, an unsettled
   * intent on the target refuses it before anything is touched: a rejection with
   * {@link IntentHoldConflict}, or with `onHeld` the `held` outcome whose meta rows are put in
   * this same transaction, so the hold the caller acts on is the one that refused it. An absent
   * target resolves `absent` with the meta changes applied, as {@link delete} answers absence
   * with `false` even under a compare-and-swap.
   */
  async deleteJournaled(id: ConceptId, options: JournaledDeleteOptions = {}): Promise<JournaledDeleteResult> {
    options = captureJournalDeleteOptions(id, options);
    assertSafeConceptId(id);
    assertJournalResolutionOptions(id, options);
    assertDeletionIntent(id, options);
    const expected = options.expectedVersion;
    const { requireSettled, onHeld } = options;
    const puts = options.meta ?? [];
    const removals = options.removeMeta ?? [];
    const intent = options.intent ? structuredClone(options.intent) : undefined;
    const supersede = options.supersede ? { ...options.supersede } : undefined;
    const now = new Date().toISOString();
    const edition = options.expectedEdition;
    return this.#transact<JournaledDeleteResult>(this.#withRoot([DOCUMENTS, INTENTS, META], edition), "readwrite", (tx, done, fail, guard) => {
      this.#checkEdition(tx, edition, () => this.#checkJournalGuard(tx, options.guard, () => {
      const documents = tx.objectStore(DOCUMENTS);
      const intents = tx.objectStore(INTENTS);
      const metaStore = tx.objectStore(META);
      const request = <T>(req: IdbRequestLike<T>, label: string, next: (value: T) => void) => {
        req.onerror = () => fail(requestError(req, `IndexedDB ${label} failed for '${id}'`));
        req.onsuccess = guard(() => next(req.result));
      };
      const putMeta = (rows: readonly MetaRecord[]) => {
        for (const row of rows) {
          const put = metaStore.put(row);
          put.onerror = () => fail(requestError(put, `IndexedDB meta write failed for '${row.key}'`));
        }
      };
      const applyMeta = () => {
        putMeta(puts);
        for (const key of removals) {
          const removal = metaStore.delete(key);
          removal.onerror = () => fail(requestError(removal, `IndexedDB meta delete failed for '${key}'`));
        }
      };
      // The superseded intent and the recorded deletion intent, in the same transaction as the
      // deletion and its meta rows, as `writeJournaled` records a write's.
      const journal = (outcome: "deleted" | "absent") => {
        const record = (sequence: number) => {
          if (!intent) {
            applyMeta();
            done({ outcome });
            return;
          }
          const row = deletionIntentRecord(intent, sequence, now);
          const counter = metaStore.put({ key: INTENT_SEQUENCE_KEY, value: sequence });
          counter.onerror = () => fail(requestError(counter, "IndexedDB sequence write failed"));
          const put = intents.put(row);
          put.onerror = () => fail(requestError(put, `IndexedDB intent write failed for '${row.requestId}'`));
          applyMeta();
          done({ outcome, intent: row });
        };
        const next = () => {
          if (!intent) {
            record(0);
            return;
          }
          request(intents.get(intent.requestId), "intent read", (taken) => {
            if (taken !== undefined) {
              fail(new JournalSnapshotConflict(id));
              return;
            }
            request(metaStore.get(INTENT_SEQUENCE_KEY), "sequence read", (current) => {
              const previous = (current as MetaRecord | undefined)?.value;
              record((typeof previous === "number" ? previous : 0) + 1);
            });
          });
        };
        if (!supersede) {
          next();
          return;
        }
        request(intents.get(supersede.requestId), "intent read", (current) => {
          const existing = current as IntentRecord | undefined;
          if (!existing || existing.target !== id || existing.state !== supersede.expectedState || existing.attempts !== supersede.expectedAttempts) {
            fail(new IntentStateConflict(supersede.requestId, supersede.expectedState, existing?.state ?? null));
            return;
          }
          const removal = intents.delete(supersede.requestId);
          removal.onerror = () => fail(requestError(removal, `IndexedDB intent delete failed for '${supersede.requestId}'`));
          next();
        });
      };
      const deleteDocument = () => {
        request(documents.get(id), "read", (current) => {
          const record = current as DocumentRecord | undefined;
          if (options.resolveIntents && expected !== (record?.version ?? null)) {
            fail(new VersionConflict(id, expected!, record?.version ?? null));
            return;
          }
          if (!record) {
            journal("absent");
            return;
          }
          if (expected !== undefined && expected !== record.version) {
            fail(new VersionConflict(id, expected, record.version));
            return;
          }
          const removal = documents.delete(id);
          removal.onerror = () => fail(requestError(removal, `IndexedDB delete failed for '${id}'`));
          journal("deleted");
        });
      };
      if (options.resolveIntents) {
        request(intents.getAll(), "resolution snapshot", (rows) => {
          assertJournalSnapshot(id, options.resolveIntents!.expected, rows as IntentRecord[], intent?.requestId);
          for (const row of options.resolveIntents!.expected) {
            const removal = intents.delete(row.requestId);
            removal.onerror = () => fail(requestError(removal, "IndexedDB resolution delete failed"));
          }
          deleteDocument();
        });
        return;
      }
      if (!requireSettled) {
        deleteDocument();
        return;
      }
      // The same in-transaction hold scan as `writeJournaled`: the answer holds for the deletion
      // that follows, and for the `onHeld` rows put in its place.
      request(intents.getAll(), "intent scan", (rows) => {
        const holder = (rows as IntentRecord[]).find((row) => row.target === id && row.state !== "acknowledged");
        if (holder) {
          if (!onHeld) {
            fail(new IntentHoldConflict(id, holder.requestId, holder.state));
            return;
          }
          putMeta(onHeld.meta);
          done({ outcome: "held", requestId: holder.requestId, state: holder.state });
          return;
        }
        deleteDocument();
      });
      }, fail, guard), fail, guard);
    });
  }

  /**
   * The document, every intent targeting it, and the named meta rows, from ONE readonly
   * transaction over documents, reserved, intents, and meta. A caller deriving where a document
   * stands (its bytes against its shared base and its journal) reads them here so a write in
   * another realm between separate reads can never show it a document of one moment beside a
   * journal of another; with this snapshot a mismatch is a genuine working-copy defect.
   */
  async readWithJournal(id: ConceptId, options: { meta?: readonly string[] } = {}): Promise<JournaledReadResult> {
    assertSafeConceptId(id);
    const keys = options.meta ?? [];
    const { record, index, rows, meta } = await this.#transact<{ record: DocumentRecord | undefined; index: ReservedRecord | undefined; rows: IntentRecord[]; meta: Map<string, unknown> }>(
      [DOCUMENTS, RESERVED, INTENTS, META],
      "readonly",
      (tx, done) => {
        let record: DocumentRecord | undefined;
        let index: ReservedRecord | undefined;
        let rows: IntentRecord[] = [];
        const meta = new Map<string, unknown>();
        let pending = 3 + keys.length;
        const finish = () => {
          if (--pending === 0) done({ record, index, rows, meta });
        };
        const document = tx.objectStore(DOCUMENTS).get(id);
        document.onsuccess = () => {
          record = document.result as DocumentRecord | undefined;
          finish();
        };
        const rootIndex = tx.objectStore(RESERVED).get(reservedKey("", "index.md"));
        rootIndex.onsuccess = () => {
          index = rootIndex.result as ReservedRecord | undefined;
          finish();
        };
        // The journal has no index by target; the scan runs inside this transaction.
        const scan = tx.objectStore(INTENTS).getAll();
        scan.onsuccess = () => {
          rows = (scan.result as IntentRecord[]).filter((row) => row.target === id);
          finish();
        };
        const metaStore = tx.objectStore(META);
        for (const key of keys) {
          const request = metaStore.get(key);
          request.onsuccess = () => {
            const row = request.result as MetaRecord | undefined;
            if (row !== undefined) meta.set(key, row.value);
            finish();
          };
        }
      },
    );
    rows.sort((a, b) => a.sequence - b.sequence);
    if (!record) return { document: null, raw: null, intents: rows, meta };
    const { frontmatter, body } = parseMarkdown(record.raw, pathFromConceptId(id), { okfVersion: okfVersionOfStoredRoot(index) });
    return { document: { doc: { id, frontmatter, body }, version: record.version }, raw: record.raw, intents: rows, meta };
  }

  /**
   * Every document's head with its intents and the meta rows named for it, from ONE readonly
   * transaction over documents, reserved, intents, and meta: {@link readWithJournal} over the
   * whole store. The root index, the journal (grouped by target, since it has no index by
   * target) and the `shared` keys are read once, then the documents are walked by cursor, each
   * row's own keys read with it, so a caller's `project` sees one record at a time and the
   * listing holds only what it keeps plus the journal it read up front, intents' content
   * included. The frontmatter is the one `readWithJournal` would parse
   * for the record, under the edition the root index declared at this moment; the body is
   * never parsed. Rows come back in `list` order.
   */
  async readHeads<T = JournaledHead>(options: JournaledHeadsOptions<T> = {}): Promise<T[]> {
    const keysOf = options.meta ?? (() => []);
    const sharedKeys = [...new Set(options.shared ?? [])];
    const project = options.project ?? ((head: JournaledHead) => head as unknown as T);
    const rows = await this.#transact<Array<{ id: ConceptId; row: T }>>(
      [DOCUMENTS, RESERVED, INTENTS, META],
      "readonly",
      (tx, done, fail, guard) => {
        const out: Array<{ id: ConceptId; row: T }> = [];
        let edition: string | undefined;
        const byTarget = new Map<ConceptId, IntentRecord[]>();
        const shared = new Map<string, unknown>();
        // Rows still being assembled, plus one for the cursor walk itself; the listing is done
        // when the walk has ended and every row's meta reads have landed.
        let outstanding = 1;
        const finish = () => {
          if (--outstanding === 0) done(out);
        };
        // A parse or projection failure aborts the transaction through `fail`; after it no
        // request is placed and no request's own error is reported, so the caller's error is
        // the rejection, not the aborted transaction's refusal of the requests still in flight.
        let stopped = false;
        const stop = (error: Error) => {
          if (stopped) return;
          stopped = true;
          fail(error);
        };
        const metaStore = tx.objectStore(META);
        const readMeta = (key: string, into: Map<string, unknown>, then: () => void) => {
          const request = metaStore.get(key);
          request.onerror = () => stop(requestError(request, `IndexedDB meta read failed for '${key}'`));
          request.onsuccess = guard(() => {
            const row = request.result as MetaRecord | undefined;
            if (row !== undefined) into.set(key, row.value);
            then();
          });
        };
        const walk = () => {
          const cursor = tx.objectStore(DOCUMENTS).openCursor();
          cursor.onerror = () => stop(requestError(cursor, "IndexedDB document scan failed"));
          cursor.onsuccess = guard(() => {
            const current = cursor.result;
            if (!current) {
              finish();
              return;
            }
            const record = current.value as DocumentRecord;
            const intents = byTarget.get(record.id) ?? [];
            const keys = [...new Set(keysOf(record.id, intents))].filter((key) => !shared.has(key) && !sharedKeys.includes(key));
            const meta = new Map(shared);
            let pending = keys.length;
            outstanding += 1;
            const complete = () => {
              try {
                out.push({ id: record.id, row: project(headOf(record, intents, meta, edition)) });
              } catch (error) {
                stop(asError(error));
                return;
              }
              finish();
            };
            if (pending === 0) complete();
            else {
              for (const key of keys) {
                readMeta(key, meta, () => {
                  if (--pending === 0) complete();
                });
              }
            }
            if (!stopped) current.continue();
          });
        };
        const readShared = () => {
          let pending = sharedKeys.length;
          if (pending === 0) {
            walk();
            return;
          }
          for (const key of sharedKeys) {
            readMeta(key, shared, () => {
              if (--pending === 0) walk();
            });
          }
        };
        // The index, the journal and the shared rows land before the walk starts, so every row
        // is built under one edition and sees its whole journal, whatever order the host
        // answers requests in.
        const rootIndex = tx.objectStore(RESERVED).get(reservedKey("", "index.md"));
        rootIndex.onerror = () => stop(requestError(rootIndex, "IndexedDB root index read failed"));
        rootIndex.onsuccess = guard(() => {
          edition = okfVersionOfStoredRoot(rootIndex.result as ReservedRecord | undefined);
          const scan = tx.objectStore(INTENTS).getAll();
          scan.onerror = () => stop(requestError(scan, "IndexedDB journal scan failed"));
          scan.onsuccess = guard(() => {
            for (const row of scan.result as IntentRecord[]) {
              const list = byTarget.get(row.target);
              if (list) list.push(row);
              else byTarget.set(row.target, [row]);
            }
            for (const list of byTarget.values()) list.sort((a, b) => a.sequence - b.sequence);
            readShared();
          });
        });
      },
    );
    rows.sort((a, b) => compareStorageKeys(a.id, b.id));
    return rows.map((entry) => entry.row);
  }

  /** Intents in local commit order, optionally restricted to one or more states. */
  async listIntents(state?: OperationState | readonly OperationState[]): Promise<IntentRecord[]> {
    const wanted = state === undefined ? null : new Set(typeof state === "string" ? [state] : state);
    const rows = await this.#transact<IntentRecord[]>(INTENTS, "readonly", (tx, done) => {
      const request = tx.objectStore(INTENTS).getAll();
      request.onsuccess = () => done(request.result as IntentRecord[]);
    });
    const out = wanted ? rows.filter((row) => wanted.has(row.state)) : rows;
    out.sort((a, b) => a.sequence - b.sequence);
    return out;
  }

  async readIntent(requestId: string): Promise<IntentRecord | undefined> {
    return this.#getOne<IntentRecord>(INTENTS, requestId);
  }

  /**
   * Compare-and-swap on an intent's `state`: the patch applies only while the record is in
   * `expectedState`, together with any meta rows, in one transaction. A different state or a
   * missing record rejects with {@link IntentStateConflict} and writes nothing.
   */
  async updateIntent(
    requestId: string,
    expectedState: OperationState,
    patch: IntentPatch,
    options: IntentUpdateOptions = {},
  ): Promise<IntentRecord> {
    ({ patch, options } = captureIntentUpdate(patch, options));
    const now = new Date().toISOString();
    const raw = options.document ? stringifyDoc(options.document.frontmatter, options.document.body ?? "") : undefined;
    const replacement = raw === undefined ? undefined : { id: options.document!.id, raw, version: versionOfBytes(raw), updatedBy: defaultActor(), updatedAt: now };
    return this.#transact<IntentRecord>([DOCUMENTS, INTENTS, META], "readwrite", (tx, done, fail, guard) => {
      this.#checkJournalGuard(tx, options.guard, () => {
        const intents = tx.objectStore(INTENTS);
        const read = intents.get(requestId);
        read.onerror = () => fail(requestError(read, `IndexedDB intent read failed for '${requestId}'`));
        read.onsuccess = guard(() => {
          const current = read.result as IntentRecord | undefined;
          if (!current || current.state !== expectedState) {
            fail(new IntentStateConflict(requestId, expectedState, current?.state ?? null));
            return;
          }
          if (options.guard && current.target !== options.guard.target) throw new JournalGuardConflict(current.target);
          const next: IntentRecord = { ...current, ...patch, requestId, sequence: current.sequence, updatedAt: now };
          if (replacement) {
            const write = tx.objectStore(DOCUMENTS).put(replacement);
            write.onerror = () => fail(requestError(write, "IndexedDB replacement write failed"));
          }
          const put = intents.put(next);
          put.onerror = () => fail(requestError(put, `IndexedDB intent write failed for '${requestId}'`));
          const metaStore = tx.objectStore(META);
          for (const row of options.meta ?? []) {
            const metaPut = metaStore.put(row);
            metaPut.onerror = () => fail(requestError(metaPut, `IndexedDB meta write failed for '${row.key}'`));
          }
          done(next);
        });
      }, fail, guard);
    });
  }

  async readMeta<T = unknown>(key: string): Promise<T | undefined> {
    const row = await this.#getOne<MetaRecord>(META, key);
    return row === undefined ? undefined : (row.value as T);
  }

  async writeMeta(key: string, value: unknown, options: MetaWriteOptions = {}): Promise<void> {
    options = captureMetaWrite(options);
    value = options.expected !== undefined || options.requireEmptyJournal ? captureJournalValue(value) : structuredClone(value);
    await this.#transact<void>([INTENTS, META], "readwrite", (tx, done, fail, guard) => {
      const meta = tx.objectStore(META);
      const read = meta.get(key);
      read.onerror = () => fail(requestError(read, "IndexedDB admission read failed"));
      read.onsuccess = guard(() => {
        const row = read.result as MetaRecord | undefined;
        const finish = (intents: IntentRecord[]) => {
          assertMetaWrite(key, options, row === undefined ? { present: false } : { present: true, value: row.value }, intents);
          const put = meta.put({ key, value });
          put.onerror = () => fail(requestError(put, `IndexedDB meta write failed for '${key}'`));
          done(undefined);
        };
        if (!options.requireEmptyJournal) { finish([]); return; }
        const scan = tx.objectStore(INTENTS).getAll();
        scan.onerror = () => fail(requestError(scan, "IndexedDB admission journal scan failed"));
        scan.onsuccess = guard(() => finish(scan.result as IntentRecord[]));
      });
    });
  }

  // ── blobs ──────────────────────────────────────────────────────────────────────────────

  async readBlob(key: BlobKey): Promise<ReadBlobResult | null> {
    assertSafeBlobKey(key);
    const record = await this.#getOne<BlobRecord>(BLOBS, key);
    if (!record) return null;
    // A fresh copy: the caller must not alias the stored bytes.
    return { bytes: new Uint8Array(record.bytes), contentType: record.contentType, version: record.version };
  }

  async writeBlob(key: BlobKey, bytes: Uint8Array, contentType?: string, options: WriteOptions = {}): Promise<Version> {
    assertSafeBlobKey(key);
    const version = blobVersion(bytes);
    // This adapter keeps state, so an explicit content-type override persists, as in MemoryBackend.
    const resolvedType = resolveContentType(key, contentType);
    // `new Uint8Array(bytes)` copies element by element into a plain array, whatever TypedArray
    // subclass the caller handed over, so a later caller-side mutation cannot reach the store.
    const stored = new Uint8Array(bytes);
    return this.#compareAndSwap<BlobRecord>(BLOBS, key, key, options.expectedVersion, (current) => {
      if (current && current.version === version && current.contentType === resolvedType) return { version };
      return { record: { key, bytes: stored, contentType: resolvedType, version } };
    });
  }

  async deleteBlob(key: BlobKey, options: DeleteOptions = {}): Promise<boolean> {
    assertSafeBlobKey(key);
    return this.#compareAndDelete(BLOBS, key, key, options.expectedVersion);
  }

  async existsBlob(key: BlobKey): Promise<boolean> {
    assertSafeBlobKey(key);
    return this.#has(BLOBS, key);
  }

  async listBlobs(prefix?: string): Promise<BlobKey[]> {
    return this.#keys(BLOBS, prefix);
  }
}
