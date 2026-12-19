/**
 * The local search index: a `SearchSource` whose index lives in one SQLite file outside the bundle,
 * through Node's built-in `node:sqlite`. It stores what `searchRowText` derives from each document
 * (per-field token texts in a contentless FTS5 table, plus the fields ranking and facets read) and
 * never the bodies. Core's engine still ranks, pages and facets; this source answers `evidence()`
 * and `text()`, so on the same corpus it answers what `searchSourceFromBackend` answers.
 *
 * Every `evidence()` call first brings the index up to date: the bundle is listed, each file's
 * content stamp is compared with the one recorded, and only files whose stamp moved, was never
 * trusted, or was recorded before it settled are read again. A read whose version is unchanged
 * only records the new stamp. The index holds no corpus-size limit; `maxTermsPerDocument` still
 * skips and counts an over-long document.
 *
 * The same file keeps the bundle's link facts, refreshed by the same pass: a document read again
 * has its links derived again, in the same write transaction as its search row, and `edgeSource()`
 * answers Core's `EdgeSource` with indexed queries over them, as `edgeSourceFromBackend` answers on
 * the same folder.
 *
 * The file is derived state: a missing, corrupt, foreign, older-schema or other-text-version file is
 * rebuilt. Several processes may share it: SQLite's WAL journal and a busy timeout serialize the
 * short write transactions, and each search reads one consistent snapshot.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open as openFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";

import { isDeepStrictEqual } from "node:util";
import { catalogContext, FilesystemBackend, filesystemDocumentStamp, filesystemHeadQuery } from "./backend.js";
import { isConventionRecord } from "./convention-record.js";
import { readManyExisting, scanHeads, type SkippedDoc } from "./document-scan.js";
import { assertEdgeReadBounds } from "./edges/read-bounds.js";
import type { EdgeFacetV1, EdgeHeadV1, EdgePositionV1, EdgeSelectionV1, EdgeSource, EdgeStepV1 } from "./edges/source.js";
import { assertWalkBounds } from "./edges/walk.js";
import { queryReaders, queryRoot, withReads } from "./head-query.js";
import { deriveRelationshipSource, readBundleOkfVersion } from "./engine.js";
import { InvalidInputError } from "./errors.js";
import { stampBatches } from "./filesystem-read-window.js";
import { headsDigest } from "./heads-digest.js";
import { sha256HexOfUtf8 } from "./sha256.js";
import {
  SEARCH_LIMITS,
  SEARCH_MATCH_FIELDS,
  SIGNAL_INTERVAL,
  documentDescription,
  documentTags,
  documentTitle,
  documentType,
  type SearchFiltersV1,
  type SearchMatchFieldV1,
  type SearchStopV1,
} from "./search/contract.js";
import { stopIfAsked } from "./search/errors.js";
import { canonicalJson, codeUnitCompare } from "./search/identity.js";
import { searchRowText, textVersion } from "./search/row-text.js";
import type {
  SearchEvidenceBatchV1,
  SearchEvidenceBoundsV1,
  SearchEvidenceV1,
  SearchSource,
  SearchTextV1,
} from "./search/source.js";
import { RELATIONSHIP_PROJECTION_VERSIONS, relationshipProjectionForEdition } from "./relationships.js";
import type { HeadQueryOptions, HeadResult, Link, QueryFilter, StorageBackend } from "./types.js";

type Sqlite = typeof import("node:sqlite");
type Database = InstanceType<Sqlite["DatabaseSync"]>;

/** Bumped whenever the tables below change shape; an index of another schema is rebuilt. 3 uses
 * non-repeating generation tokens, including across rebuilds. */
const SCHEMA_VERSION = "3";
/** The link projections the `edges` rows were derived under; another set rebuilds the file. */
const LINKS_VERSION = RELATIONSHIP_PROJECTION_VERSIONS.join(" ");

/**
 * Names what an index file was built by: this file's schema and `textVersion()` (the ranking
 * algorithm, the text revision and the runtime's normalizer fingerprint). Two builds with different
 * keys cannot share a file; put the key in the index file name so two tool versions or two Node
 * versions sharing a state folder each keep their own index instead of rebuilding each other's.
 * Sixteen lowercase hex characters. The file still records and checks these inputs itself.
 */
export function localSearchIndexFileKey(): string {
  return sha256HexOfUtf8(`local-search-index\u0000${SCHEMA_VERSION}\u0000${textVersion()}\u0000${LINKS_VERSION}`).slice(0, 16);
}
/** Documents read and derived between cancellation checks and memory bounds. */
const BATCH = 128;
/** The catalog drops each body before collecting the batch. Share directory listings
 * across more heads while limiting the work retried after an unreadable document. */
const CATALOG_BATCH = 1_024;
/** A write transaction's most changes and most token text: each commit flushes and merges FTS5
 * segments, so fewer, larger commits build faster, while a bound keeps the lock and memory short. */
const WRITE_CHANGES = 2_048;
const WRITE_TEXT_UNITS = 16 * 1024 * 1024;
/** How long a search waits for another process's write transaction. */
const BUSY_TIMEOUT_MS = 10_000;

const INDEXED = 0;
/** Over SEARCH_LIMITS.maxTermsPerDocument body terms: counted, not searched. */
const OVER_TERM_CAP = 1;
/** Unreadable: reported in `skipped` with its reason, as the in-memory path reports it. */
const MALFORMED = 2;
/** The host refused to read it (EACCES, EPERM). Kept only by a link refresh, which skips such a
 * file as Core's link reads do; never trusted, so a search reads it again and fails as before. */
const DENIED = 3;

export type LocalSearchIndexUnavailableReason =
  /** This Node has no `node:sqlite` (older than 22.13, or built without it). */
  | "sqlite-unavailable"
  /** The SQLite this Node links has no FTS5, or an FTS5 older than contentless delete (3.43). */
  | "fts5-unavailable"
  /** The index path is inside the bundle folder, where an index must never be written. */
  | "index-inside-bundle"
  /** The index file cannot be created, opened or replaced (permissions, a read-only disk, a
   * corrupt file another process holds open). */
  | "index-unusable";

/** The local index cannot be used here. A caller can fall back to the in-memory source. */
export class LocalSearchIndexUnavailableError extends Error {
  readonly reason: LocalSearchIndexUnavailableReason;

  constructor(reason: LocalSearchIndexUnavailableReason, options?: { cause?: unknown }) {
    super(MESSAGES[reason], options);
    this.name = "LocalSearchIndexUnavailableError";
    this.reason = reason;
  }
}

const MESSAGES: Record<LocalSearchIndexUnavailableReason, string> = {
  "sqlite-unavailable": "The local search index needs node:sqlite, which this Node.js does not provide.",
  "fts5-unavailable": "The local search index needs SQLite FTS5 with contentless delete, which this Node.js's SQLite does not provide.",
  "index-inside-bundle": "The local search index must be kept outside the bundle folder.",
  "index-unusable": "The local search index file cannot be created or opened.",
};

export interface LocalSearchIndexOptionsV1 {
  /** Reads the bundle's documents; the index derives every row from these reads. */
  readonly backend: Pick<StorageBackend, "list" | "read" | "readMany" | "readReserved">;
  /** The bundle folder the backend reads; the index must lie outside it. With a
   * `FilesystemBackend`, files whose content stamp still stands are not read again. */
  readonly root: string;
  /** The index file, outside `root`. Its folder is created (private) when missing. */
  readonly indexPath: string;
  /** The first text/edge build begins after the folder listing, independently of metadata. */
  readonly onBuild?: (documents: number) => void;
}

export interface LocalSearchIndexV1 extends SearchSource {
  /**
   * The bundle's links as Core's `EdgeSource`, over this file. Its first read brings the file up to
   * the folder (the same pass a search runs) and reports each unreadable document to `onSkip`, in
   * listing order, as Core's in-memory link read does; every read after that answers from the same
   * state, or `pending` when another refresh changed the file in between (read again with a new
   * source). A document whose links cannot be derived fails the read with Core's error, as there.
   */
  edgeSource(options?: { readonly onSkip?: (skip: SkippedDoc) => void }): EdgeSource;
  /**
   * Every link of exactly `documents` (ids at these versions, and no other document) under
   * `okfVersion`'s link rule, in the edge source's order (by source in code points, as written
   * within one), once the file is up to the folder. Undefined when the file holds any other
   * document or version, was derived under another rule, or holds a document whose links cannot be
   * derived. A caller that has read the documents itself gets their links without deriving them
   * again, or derives them when this is undefined.
   */
  linksOf(documents: readonly { readonly id: string; readonly version: string }[], okfVersion: string | undefined): Promise<readonly Link[] | undefined>;
  /** Releases the database handle; the source cannot be used afterwards. */
  close(): void;
}

/** A file's content stamp: equal stamps mean equal bytes once the stamp has settled. */
export interface ContentStampV1 {
  readonly value: string;
  readonly settled: boolean;
}

/** Replaceable host edges, for tests. */
export interface LocalSearchIndexSeams {
  /** Resolves to the `node:sqlite` module. Typed loosely so the published declarations need no
   * `node:sqlite` types. */
  readonly loadSqlite?: () => Promise<unknown>;
  /** How long a write waits for another process's write transaction. */
  readonly busyTimeoutMs?: number;
  /** A document's stamp by id; `undefined` when none is trustworthy: it is then read on every search. */
  readonly contentStamp?: (id: string) => Promise<ContentStampV1 | undefined>;
}

async function openIndex(root: string, indexPath: string, seams: LocalSearchIndexSeams, busyTimeoutMs: number) {
  await refuseInsideBundle(root, indexPath);
  let sqlite: Sqlite;
  try {
    sqlite = (await (seams.loadSqlite ?? loadSqlite)()) as Sqlite;
  } catch (error) {
    throw new LocalSearchIndexUnavailableError("sqlite-unavailable", { cause: error });
  }
  await prepareIndexFile(indexPath);
  return { sqlite, db: await openDatabase(sqlite, indexPath, busyTimeoutMs) };
}

/**
 * Opens (creating or rebuilding as needed) the index for one bundle. Throws
 * `LocalSearchIndexUnavailableError` when this host cannot keep one.
 */
export function openLocalSearchIndex(options: LocalSearchIndexOptionsV1): Promise<LocalSearchIndexV1> {
  return openLocalSearchIndexWith(options, {});
}

export async function openLocalSearchIndexWith(
  options: LocalSearchIndexOptionsV1,
  seams: LocalSearchIndexSeams,
): Promise<LocalSearchIndexV1> {
  const { backend, onBuild } = options;
  if (typeof options.root !== "string" || options.root === "") throw new TypeError("openLocalSearchIndex needs the bundle root");
  if (typeof options.indexPath !== "string" || options.indexPath === "") throw new TypeError("openLocalSearchIndex needs an index path");
  const root = path.resolve(options.root);
  const indexPath = path.resolve(options.indexPath);
  const busyTimeoutMs = seams.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  const opened = await openIndex(root, indexPath, seams, busyTimeoutMs);
  const sqlite = opened.sqlite;
  let db = opened.db;
  // Only a filesystem backend's files can vouch for themselves; any other backend is read each search.
  const contentStamp =
    seams.contentStamp ??
    (backend instanceof FilesystemBackend ? (id: string) => filesystemDocumentStamp(backend, id) : async () => undefined);

  let closed = false;

  // Competing builders may each publish several batches. Re-list against the winner's
  // manifest, sharing the existing busy budget. Contention never discards the file.
  const recovering = async <T>(body: () => Promise<T>): Promise<T> => {
    let rebuilt = false;
    let retryUntil: number | undefined;
    for (;;) {
      try {
        return await body();
      } catch (error) {
        if (error instanceof IndexMoved) {
          retryUntil ??= performance.now() + busyTimeoutMs;
          if (performance.now() >= retryUntil) throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
        } else {
          if (rebuilt || !isCorruption(error)) throw error;
          rebuilt = true;
          db = await discardAndReopen(sqlite, db, indexPath, busyTimeoutMs);
        }
      }
    }
  };

  /** A busy, full, read-only or failing index is one typed condition a caller can fall back on. */
  const typed = async <T>(body: () => Promise<T> | T): Promise<T> => {
    if (closed) throw new TypeError("the local search index is closed");
    try {
      return await body();
    } catch (error) {
      if (isSqliteError(error)) throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
      throw error;
    }
  };

  const source: LocalSearchIndexV1 = {
    async evidence(terms, filters, bounds, stop) {
      if (closed) throw new TypeError("the local search index is closed");
      stopIfAsked(stop);
      return typed(() =>
        recovering(async () => {
          const listed = await refresh(db, backend, contentStamp, stop, false, onBuild);
          stopIfAsked(stop);
          return readEvidence(db, listed.generation, terms, filters, bounds, stop);
        }),
      );
    },
    edgeSource(options = {}) {
      let opened: Promise<EdgeSnapshot> | undefined;
      const snapshot = () =>
        (opened ??= typed(() =>
          recovering(async () => {
            const listed = await refresh(db, backend, contentStamp, undefined, true, onBuild);
            return openEdgeSnapshot(db, backend, listed, options.onSkip);
          }),
        ));
      return Object.freeze({
        async edges(selection: EdgeSelectionV1, limit?: number, after?: EdgePositionV1) {
          assertEdgeReadBounds(limit, after);
          const state = await snapshot();
          return typed(() => readEdges(db, state, selection, limit, after));
        },
        async heads(ids: readonly string[]) {
          const state = await snapshot();
          return typed(() => readHeads(db, state, ids));
        },
        async walk(start: readonly string[], hops: number, limit: number) {
          assertWalkBounds(start, hops, limit);
          const state = await snapshot();
          return typed(() => readWalk(db, state, start, hops, limit));
        },
      });
    },
    async linksOf(documents, okfVersion) {
      const projection = relationshipProjectionForEdition(okfVersion);
      // Rows of exactly these versions were derived from exactly these bytes, so a file that already
      // holds them answers without a refresh; one that does not is brought up to the folder first.
      const read = () => readLinksOf(db, documents, projection);
      return typed(() =>
        recovering(async () => {
          if (ownSchema(readMeta(db))) {
            const held = read();
            if (held !== undefined) return held;
          }
          await refresh(db, backend, contentStamp, undefined, true, onBuild);
          return read();
        }),
      );
    },
    async text(hits) {
      if (closed) throw new TypeError("the local search index is closed");
      return readTexts(backend, hits);
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return Object.freeze(source);
}

// ── host edges ───────────────────────────────────────────────────────────────

/**
 * `node:sqlite` with its one-time ExperimentalWarning (Node 22 and 24) left unprinted. Only a
 * warning of that type naming SQLite is dropped, and only while the module loads; every other
 * warning still reaches `process.emitWarning`.
 */
async function loadSqlite(): Promise<Sqlite> {
  const emitWarning = process.emitWarning;
  const quiet = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: unknown } | undefined)?.type;
    const name = typeof warning === "string" ? type : warning.name;
    const message = typeof warning === "string" ? warning : warning.message;
    if (name === "ExperimentalWarning" && /\bSQLite\b/.test(message)) return;
    return (emitWarning as (...args: unknown[]) => void).call(this, warning, ...rest);
  };
  process.emitWarning = quiet as typeof process.emitWarning;
  try {
    return await import("node:sqlite");
  } finally {
    if (process.emitWarning === quiet) process.emitWarning = emitWarning;
  }
}

/** The real path of `target`, resolving its longest existing ancestor (the rest may not exist yet). */
async function realPathOf(target: string): Promise<string> {
  const pending: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...pending.reverse());
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current) throw error;
      pending.push(path.basename(current));
      current = parent;
    }
  }
}

async function refuseInsideBundle(root: string, indexPath: string): Promise<void> {
  const fold = (value: string) => (process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value);
  const bundle = fold(await realPathOf(root));
  const index = fold(await realPathOf(indexPath));
  const relative = path.relative(bundle, index);
  if (relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)))
    throw new LocalSearchIndexUnavailableError("index-inside-bundle");
}

/** Creates the folder (owner only) and an empty owner-only file, so SQLite's journals inherit its mode. */
async function prepareIndexFile(indexPath: string): Promise<void> {
  try {
    await mkdir(path.dirname(indexPath), { recursive: true, mode: 0o700 });
    const handle = await openFile(indexPath, "a", 0o600);
    await handle.close();
  } catch (error) {
    throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
  }
}

async function openDatabase(sqlite: Sqlite, indexPath: string, busyTimeoutMs: number): Promise<Database> {
  let db: Database;
  try {
    db = new sqlite.DatabaseSync(indexPath);
  } catch (error) {
    throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
  }
  try {
    probeFts5(sqlite);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    await useWal(db, busyTimeoutMs);
    db.exec("PRAGMA synchronous = NORMAL");
    return db;
  } catch (error) {
    if (isCorruption(error)) return db; // The first search discards and rebuilds it.
    db.close();
    if (error instanceof LocalSearchIndexUnavailableError) throw error;
    throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
  }
}

/**
 * WAL mode, once per file. The switch needs the file to itself, and SQLite answers it busy without
 * waiting while another connection opens the same new file, so the switch is retried here.
 */
async function useWal(db: Database, busyTimeoutMs: number): Promise<void> {
  const deadline = Date.now() + busyTimeoutMs;
  for (;;) {
    try {
      const { journal_mode: mode } = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      if (mode === "wal") return;
      db.exec("PRAGMA journal_mode = WAL");
    } catch (error) {
      if (!isBusy(error) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40));
    }
  }
}

/** In a private in-memory database, so another process's lock on the index cannot fail it. */
function probeFts5(sqlite: Sqlite): void {
  const probe = new sqlite.DatabaseSync(":memory:");
  try {
    probe.exec("CREATE VIRTUAL TABLE probe USING fts5(a, content='', contentless_delete=1); CREATE VIRTUAL TABLE vocab USING fts5vocab(probe, instance);");
  } catch (error) {
    throw new LocalSearchIndexUnavailableError("fts5-unavailable", { cause: error });
  } finally {
    probe.close();
  }
}

// SQLite's own result codes when the error carries them, else its fixed result-code text, so a
// Node whose `node:sqlite` errors have no `errcode` still classifies them.
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function sqliteCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" ? code & 0xff : undefined;
}

function sqliteMessage(error: unknown): string {
  const record = error as { errstr?: unknown; message?: unknown } | null;
  return `${typeof record?.errstr === "string" ? record.errstr : ""} ${typeof record?.message === "string" ? record.message : ""}`;
}

/** An error raised by `node:sqlite` (by its code, or SQLite's result code). */
function isSqliteError(error: unknown): boolean {
  return sqliteCode(error) !== undefined || (error as { code?: unknown } | null)?.code === "ERR_SQLITE_ERROR";
}

/** SQLITE_CORRUPT or SQLITE_NOTADB: the file is not an index this source can read. */
function isCorruption(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code !== undefined) return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
  return isSqliteError(error) && /database disk image is malformed|file is not a database/.test(sqliteMessage(error));
}

function isBusy(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code !== undefined) return code === SQLITE_BUSY;
  return isSqliteError(error) && /database is locked/.test(sqliteMessage(error));
}

async function discardAndReopen(sqlite: Sqlite, db: Database, indexPath: string, busyTimeoutMs: number): Promise<Database> {
  try {
    db.close();
  } catch {
    // Already unusable.
  }
  try {
    for (const file of [indexPath, `${indexPath}-wal`, `${indexPath}-shm`])
      await unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
  } catch (error) {
    // Windows refuses to delete a file another process holds open.
    throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
  }
  await prepareIndexFile(indexPath);
  return openDatabase(sqlite, indexPath, busyTimeoutMs);
}

// ── schema ───────────────────────────────────────────────────────────────────

/** FTS5 columns, in the contract's field order; the vocabulary tables report these names. */
const FTS_COLUMNS: readonly SearchMatchFieldV1[] = SEARCH_MATCH_FIELDS;

/** Drops whatever holds this schema's names in a foreign or older file: tables, views, triggers,
 * indexes, and FTS5 shadow tables (dropped with their table, or alone when orphaned). */
function dropOwnNames(db: Database): void {
  db.exec("DROP TABLE IF EXISTS temp.vocab_instance; DROP TABLE IF EXISTS temp.vocab_row;");
  const objects = db
    .prepare("SELECT type, name FROM main.sqlite_master WHERE name IN ('meta', 'docs', 'fts', 'edges', 'edges_by_target') OR name LIKE 'fts\\_%' ESCAPE '\\'")
    .all() as { type: string; name: string }[];
  const order = ["trigger", "view", "index", "table"];
  objects.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || (a.name === "fts" ? -1 : b.name === "fts" ? 1 : 0));
  for (const { type, name } of objects) {
    const kind = type === "view" ? "VIEW" : type === "trigger" ? "TRIGGER" : type === "index" ? "INDEX" : "TABLE";
    db.exec(`DROP ${kind} IF EXISTS main."${name.replaceAll('"', '""')}"`);
  }
}

function createSchema(db: Database, edition: string): void {
  dropOwnNames(db);
  db.exec(`
    CREATE TABLE main.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE main.docs (
      rowid INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      version TEXT,
      stamp TEXT,
      settled INTEGER NOT NULL,
      state INTEGER NOT NULL,
      reason TEXT,
      title TEXT,
      type TEXT,
      tags TEXT NOT NULL,
      title_phrase TEXT NOT NULL,
      id_phrase TEXT NOT NULL,
      node INTEGER NOT NULL,
      head_title TEXT,
      head_type TEXT,
      link_error TEXT
    );
    CREATE VIRTUAL TABLE main.fts USING fts5(${FTS_COLUMNS.join(", ")}, tokenize = 'ascii', content = '', contentless_delete = 1, detail = full);
    CREATE TABLE main.edges (
      source TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      target TEXT NOT NULL,
      text TEXT NOT NULL,
      href TEXT NOT NULL,
      PRIMARY KEY (source, ordinal)
    ) WITHOUT ROWID;
    CREATE INDEX main.edges_by_target ON edges (target, source, ordinal);
  `);
  const put = db.prepare("INSERT INTO main.meta (key, value) VALUES (?, ?)");
  put.run("schema", SCHEMA_VERSION);
  put.run("textVersion", textVersion());
  put.run("links", LINKS_VERSION);
  put.run("edition", edition);
  put.run("generation", randomUUID());
}

function readMeta(db: Database): Map<string, string> | undefined {
  try {
    const rows = db.prepare("SELECT key, value FROM main.meta").all() as { key: string; value: string }[];
    return new Map(rows.map((row) => [row.key, row.value]));
  } catch (error) {
    // A busy or corrupt file is not an answer; any other failure to read meta rows (no table, other
    // columns, a view over something else) means the file is not this schema's index: rebuild it.
    if (!isSqliteError(error) || isCorruption(error) || isBusy(error)) throw error;
    return undefined;
  }
}

/** The file holds this schema's tables, derived by this build. */
function ownSchema(meta: Map<string, string> | undefined): meta is Map<string, string> {
  return (
    meta !== undefined &&
    meta.get("schema") === SCHEMA_VERSION &&
    meta.has("generation") &&
    meta.get("textVersion") === textVersion() &&
    meta.get("links") === LINKS_VERSION
  );
}

function current(meta: Map<string, string> | undefined, edition: string): boolean {
  return ownSchema(meta) && meta.get("edition") === edition;
}

class IndexMoved extends Error {}

/** Rebuilds the tables when the file holds another schema, text version or bundle edition. */
function ensureSchema(db: Database, edition: string, observed: Map<string, string> | undefined): void {
  if (current(observed, edition)) return ensureVocabulary(db);
  transaction(db, () => {
    // Another process may have rebuilt it while this one waited for the lock.
    const held = readMeta(db);
    if (current(held, edition)) return;
    // Do not rebuild over a writer that committed while we were reading the root.
    if (held?.get("generation") !== observed?.get("generation")) throw new IndexMoved();
    createSchema(db, edition);
  });
  ensureVocabulary(db);
}

/** Per-connection vocabulary views over the FTS index: per-instance rows and per-term totals.
 * Made again on every refresh, so a table another process rebuilt is never read through a stale view. */
function ensureVocabulary(db: Database): void {
  db.exec(`
    DROP TABLE IF EXISTS temp.vocab_instance;
    DROP TABLE IF EXISTS temp.vocab_row;
    CREATE VIRTUAL TABLE temp.vocab_instance USING fts5vocab(main, fts, instance);
    CREATE VIRTUAL TABLE temp.vocab_row USING fts5vocab(main, fts, row);
  `);
}

function transaction(db: Database, body: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    body();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The failed statement may already have ended the transaction.
    }
    throw error;
  }
}

// ── refresh ──────────────────────────────────────────────────────────────────

interface ManifestRow {
  readonly version: string | null;
  readonly stamp: string | null;
  readonly settled: number;
  readonly state: number;
  readonly reason: string | null;
}

type Change =
  | { readonly kind: "stamp"; readonly id: string; readonly version: string; readonly stamp: ContentStampV1 | undefined }
  | {
      readonly kind: "row";
      readonly id: string;
      readonly version: string | null;
      readonly stamp: ContentStampV1 | undefined;
      readonly state: number;
      readonly reason: string | null;
      readonly title: string | null;
      readonly type: string | null;
      readonly tags: string;
      readonly titlePhrase: string;
      readonly idPhrase: string;
      /** The six FTS column texts, in FTS_COLUMNS order; absent unless the row is searched. */
      readonly columns?: readonly string[];
      /** 1 when the document is a graph node (its edition's rule), with its head's title and type. */
      readonly node: number;
      readonly headTitle: string | null;
      readonly headType: string | null;
      /** Why its links cannot be derived (Core's message); a link read then fails with it. */
      readonly linkError: string | null;
      /** Its link occurrences in written order, when it is a node. */
      readonly links: readonly Link[];
    }
  | { readonly kind: "delete"; readonly id: string };

/** What one refresh listed: the ids in listing order, and the edition every row was derived under. */
interface Listed {
  readonly generation: string;
  readonly ids: readonly string[];
  readonly edition: string | undefined;
}

/** Coverage belongs to each projection. Evidence that a file can be reused is shared. */
async function staleDocuments(
  ids: string[],
  manifest: ReadonlyMap<string, { stamp: string | null; settled: number }>,
  contentStamp: (id: string) => Promise<ContentStampV1 | undefined>,
  beforeBatch?: () => void,
) {
  const stale: { id: string; stamp: ContentStampV1 | undefined }[] = [];
  // Take every stamp before reading its file, so a later write moves the stamp again.
  for await (const { batch, stamps } of stampBatches(ids, contentStamp, beforeBatch)) {
    for (const [index, id] of batch.entries()) {
      const stamp = stamps[index];
      const row = manifest.get(id);
      if (row !== undefined && stamp?.settled && row.settled === 1 && row.stamp === stamp.value) continue;
      stale.push({ id, stamp });
    }
  }
  return stale;
}

/** Opt a command-owned filesystem store into metadata reuse. Each call opens the private
 * database only for this read. The file is shared with search, but no FTS build is needed. */
export function enableLocalCatalog(store: StorageBackend, indexPath: (root: string) => Promise<string>): void {
  bindCatalog(store, indexPath, true);
}

/** Share a store without attaching a particular reader's private catalog to it. */
export function localCatalogReader(store: StorageBackend, indexPath: (root: string) => Promise<string>): StorageBackend {
  return bindCatalog(store, indexPath, false);
}

function bindCatalog(store: StorageBackend, indexPath: (root: string) => Promise<string>, attach: boolean) {
  const queryHeads = localCatalogProjection(store, indexPath);
  if (!queryHeads) return store;
  const reader = attach ? Object.assign(store, { queryHeads }) : withReads(store, { queryHeads });
  queryReaders.set(reader, () => reader.queryHeads === queryHeads
    ? filesystemHeadQuery(store, root => catalogProjection(store, indexPath, root))
    : reader);
  return reader;
}

/** A read-only projection for callers sharing a store with other readers or writers. */
export function localCatalogProjection(store: StorageBackend, indexPath: (root: string) => Promise<string>): StorageBackend["queryHeads"] {
  if (!catalogContext(store) || store.queryHeads || !Object.isExtensible(store)) return;
  return catalogProjection(store, indexPath);
}

function catalogProjection(store: StorageBackend, indexPath: (root: string) => Promise<string>, captured?: ReturnType<typeof queryRoot>) {
  return async (filter: QueryFilter = {}, options: HeadQueryOptions = {}) => {
    const batch = await options.candidates?.();
    if (batch?.length === 0) return [];
    const context = catalogContext(store);
    if (!context || !(store instanceof FilesystemBackend)) return scanHeads(store, filter.prefix, options, batch);
    const root = captured ?? queryRoot(store);
    const readHeads = (ids: string[]) => context.readHeads(ids, root.edition, options.onSkip);
    let db: Database;
    let index;
    try {
      // A failed root read is replayed only for documents the scan actually observes.
      index = await root.index();
      // UI refreshes can read directly instead of waiting behind an indexing writer.
      const file = await indexPath(context.root);
      ({ db } = await openIndex(context.root, path.resolve(file), {}, 50));
    } catch {
      return readHeads(batch ?? await store.list(filter.prefix));
    }
    try {
      return await catalogHeads(db, store, readHeads, index?.version ?? "", filter.prefix, batch);
    } finally {
      db.close();
    }
  };
}

interface StoredHead {
  id: string;
  version: string;
  stamp: string;
  metadata: string;
  settled: number;
}

/** Never coerce YAML values that JSON cannot round-trip. Those documents stay on the
 * authoritative path, as do unreadable, malformed and not-yet-settled files. */
function encodeMetadata(head: HeadResult): string | undefined {
  try {
    const json = JSON.stringify(head.frontmatter);
    if (isDeepStrictEqual(JSON.parse(json), head.frontmatter)) return json;
  } catch { /* Unrepresentable metadata. */ }
  return undefined;
}

async function catalogHeads(
  db: Database, store: FilesystemBackend, readHeads: (ids: string[]) => Promise<HeadResult[]>,
  root: string, prefix: string | undefined, batch?: string[],
) {
  const manifest = new Map<string, StoredHead>();
  // A single SELECT reads one SQLite snapshot. Never join it to a later writer's rows.
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS main.catalog_v1 (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, stamp TEXT NOT NULL, version TEXT NOT NULL, metadata TEXT NOT NULL
    ) WITHOUT ROWID`);
    const select = "SELECT id, version, stamp, metadata, 1 AS settled FROM main.catalog_v1 WHERE root = ?";
    const rows = batch
      ? db.prepare(select + " AND id IN (SELECT value FROM json_each(?))").all(root, JSON.stringify(batch))
      : db.prepare(select).all(root);
    for (const row of rows as unknown as StoredHead[]) {
      manifest.set(row.id, row);
    }
  } catch {
    return readHeads(batch ?? await store.list(prefix));
  }
  const ids = batch ?? await store.list(prefix);
  const stale = await staleDocuments(ids, manifest, id => filesystemDocumentStamp(store, id));
  const changes = new Map(stale.map(({ id, stamp }) => [id, stamp]));
  const heads: HeadResult[] = [];
  for (const id of ids) {
    const row = manifest.get(id);
    if (!row || changes.has(id)) continue;
    try {
      heads.push({ id, frontmatter: JSON.parse(row.metadata), version: row.version });
    } catch {
      changes.set(id, undefined);
    }
  }
  const updates: Omit<StoredHead, "settled">[] = [];
  const pending = [...changes.keys()];
  for (let i = 0; i < pending.length; i += CATALOG_BATCH) {
    for (const head of await readHeads(pending.slice(i, i + CATALOG_BATCH))) {
      heads.push(head);
      const stamp = changes.get(head.id);
      if (!stamp?.settled) continue;
      const metadata = encodeMetadata(head);
      if (metadata !== undefined) updates.push({ id: head.id, stamp: stamp.value, version: head.version, metadata });
    }
  }

  const listed = new Set(ids);
  for (const { id } of updates) changes.delete(id);
  const removed = [...manifest.keys()].filter(id => (!prefix || id.startsWith(prefix)) && (!listed.has(id) || changes.has(id)));
  if (updates.length || removed.length) {
    try {
      transaction(db, () => {
        const discard = db.prepare("DELETE FROM main.catalog_v1 WHERE id = ?");
        for (const id of removed) discard.run(id);
        const put = db.prepare("INSERT OR REPLACE INTO main.catalog_v1 VALUES (?, ?, ?, ?, ?)");
        for (const row of updates) put.run(row.id, root, row.stamp, row.version, row.metadata);
      });
    } catch (error) {
      if (!isSqliteError(error)) throw error;
      // Contention or a full disk cannot invalidate the rows we just read.
    }
  }
  return heads;
}

/**
 * Brings the index up to the bundle: re-reads every file whose stamp cannot vouch for its row, and
 * derives its search row and its links together. `links`: a file the host refuses to read is kept
 * as skipped, as Core's link reads skip it, rather than failing the refresh as a search does.
 */
async function refresh(
  db: Database,
  backend: LocalSearchIndexOptionsV1["backend"],
  contentStamp: (id: string) => Promise<ContentStampV1 | undefined>,
  stop: SearchStopV1 | undefined,
  links: boolean,
  onBuild?: (documents: number) => void,
): Promise<Listed> {
  const observed = readMeta(db);
  // The edition decides how every document parses, so a change re-derives every row.
  const okfVersion = await readBundleOkfVersion(backend, { allowMalformedRoot: true });
  const edition = JSON.stringify(okfVersion ?? null);
  const projection = relationshipProjectionForEdition(okfVersion);
  ensureSchema(db, edition, observed);
  const context = backend instanceof FilesystemBackend ? catalogContext(backend) : undefined;
  const reader = context?.readAt(async () => okfVersion) ?? backend;
  const manifest = new Map<string, ManifestRow>();
  let generation: string;
  db.exec("BEGIN");
  try {
    const meta = readMeta(db);
    if (!current(meta, edition)) throw new IndexMoved();
    generation = meta!.get("generation")!;
    const rows = db.prepare("SELECT id, version, stamp, settled, state, reason FROM main.docs").all();
    for (const row of rows as unknown as (ManifestRow & { id: string })[]) manifest.set(row.id, row);
  } finally {
    db.exec("COMMIT");
  }

  const ids = await backend.list();
  if (!manifest.size) onBuild?.(ids.length);
  const stale = await staleDocuments(ids, manifest, contentStamp, () => stopIfAsked(stop));

  let pending: Change[] = [];
  let pendingText = 0;
  const flush = (): void => {
    generation = apply(db, pending, generation, manifest);
    pending = [];
    pendingText = 0;
  };
  const queue = (change: Change): void => {
    pending.push(change);
    if (change.kind === "row") for (const column of change.columns ?? []) pendingText += column.length;
    if (pending.length >= WRITE_CHANGES || pendingText >= WRITE_TEXT_UNITS) flush();
  };
  for (let start = 0; start < stale.length; start += BATCH) {
    stopIfAsked(stop);
    const batch = stale.slice(start, start + BATCH);
    const malformed = new Map<string, SkippedDoc>();
    const denied = new Map<string, SkippedDoc>();
    const results = await readManyExisting(
      reader,
      batch.map((entry) => entry.id),
      (skip) => void malformed.set(skip.id, skip),
      undefined,
      links ? (skip) => void denied.set(skip.id, skip) : undefined,
    );
    let next = 0;
    for (const [position, { id, stamp }] of batch.entries()) {
      if (position % SIGNAL_INTERVAL === 0) stopIfAsked(stop);
      const unread = malformed.has(id)
        ? ([MALFORMED, malformed.get(id)!.reason, stamp] as const)
        : denied.has(id)
          ? ([DENIED, denied.get(id)!.reason, undefined] as const)
          : undefined;
      if (unread !== undefined) {
        const [state, reason, kept] = unread;
        // Unreadable as recorded: nothing to write.
        const row = manifest.get(id);
        const same =
          row !== undefined && row.state === state && row.reason === reason && row.stamp === (kept?.value ?? null) && row.settled === (kept?.settled ? 1 : 0);
        if (!same) queue(unreadRow(id, kept, state, reason));
        continue;
      }
      const result = results[next];
      if (result === undefined || result.doc.id !== id) {
        queue({ kind: "delete", id }); // Gone between the listing and the read.
        continue;
      }
      next += 1;
      const row = manifest.get(id);
      if (row !== undefined && row.state !== MALFORMED && row.version === result.version) {
        // An unchanged stamp (an untrusted one is always null) needs no write, so a search that
        // finds nothing changed takes no write lock.
        if (row.stamp !== (stamp?.value ?? null) || row.settled !== (stamp?.settled ? 1 : 0))
          queue({ kind: "stamp", id, version: result.version, stamp });
        continue;
      }
      queue(derivedRow({ ...result.doc, version: result.version }, stamp, projection));
    }
    if (next !== results.length) throw new TypeError("Search backend returned a different document identity.");
  }
  const listed = new Set(ids);
  for (const id of manifest.keys()) if (!listed.has(id)) queue({ kind: "delete", id });
  flush();
  return { ids, edition: okfVersion, generation };
}

function unreadRow(id: string, stamp: ContentStampV1 | undefined, state: typeof MALFORMED | typeof DENIED, reason: string): Change {
  return {
    kind: "row",
    id,
    version: null,
    stamp,
    state,
    reason,
    title: null,
    type: null,
    tags: "[]",
    titlePhrase: "",
    idPhrase: "",
    node: 0,
    headTitle: null,
    headType: null,
    linkError: null,
    links: [],
  };
}

/** A document's links as Core's link reads derive them (`deriveRelationshipSource`): its node
 * status, head and occurrences, or the error that fails a link read. */
function derivedLinks(
  document: { readonly id: string; readonly frontmatter: Readonly<Record<string, unknown>>; readonly body: string },
  projection: ReturnType<typeof relationshipProjectionForEdition>,
): Pick<Extract<Change, { kind: "row" }>, "node" | "headTitle" | "headType" | "linkError" | "links"> {
  try {
    const source = deriveRelationshipSource(document as Parameters<typeof deriveRelationshipSource>[0], projection);
    const node = projection?.conceptsOnly ? source.concept === true : true;
    return {
      node: node ? 1 : 0,
      headTitle: source.title,
      headType: source.type ?? null,
      linkError: null,
      links: node ? source.links : [],
    };
  } catch (error) {
    // A search still indexes the document; only a link read fails, with Core's own error.
    return { node: 0, headTitle: null, headType: null, linkError: error instanceof Error ? error.message : String(error), links: [] };
  }
}

function derivedRow(
  document: { readonly id: string; readonly version: string; readonly frontmatter: Readonly<Record<string, unknown>>; readonly body: string },
  stamp: ContentStampV1 | undefined,
  projection: ReturnType<typeof relationshipProjectionForEdition>,
): Change {
  const text = searchRowText(document);
  const searched = text.bodyTermCount <= SEARCH_LIMITS.maxTermsPerDocument;
  const byField: Record<SearchMatchFieldV1, string> = {
    title: text.titleTerms,
    type: text.typeTerms,
    tag: text.tagTerms,
    description: text.descriptionTerms,
    id: text.idTerms,
    body: text.bodyTerms,
  };
  return {
    kind: "row",
    id: document.id,
    version: document.version,
    stamp,
    state: searched ? INDEXED : OVER_TERM_CAP,
    reason: null,
    title: documentTitle(document) ?? null,
    type: documentType(document) ?? null,
    tags: JSON.stringify(documentTags(document)),
    titlePhrase: text.titlePhrase,
    idPhrase: text.idPhrase,
    ...(searched ? { columns: FTS_COLUMNS.map((field) => byField[field]) } : {}),
    ...derivedLinks(document, projection),
  };
}

/** Publish only against the manifest we read, including rows absent at the time.
 * Each batch carries forward its own commit. A stamp alone changes no answer. */
function apply(db: Database, changes: readonly Change[], generation: string, manifest: ReadonlyMap<string, ManifestRow>): string {
  if (changes.length === 0) return generation;
  const find = db.prepare("SELECT rowid, state, stamp, settled FROM main.docs WHERE id = ?");
  const stampOnly = db.prepare("UPDATE main.docs SET stamp = ?, settled = ? WHERE id = ? AND version = ? AND state != ?");
  const update = db.prepare(
    "UPDATE main.docs SET version = ?, stamp = ?, settled = ?, state = ?, reason = ?, title = ?, type = ?, tags = ?, title_phrase = ?, id_phrase = ?, node = ?, head_title = ?, head_type = ?, link_error = ? WHERE rowid = ?",
  );
  const insert = db.prepare(
    "INSERT INTO main.docs (id, version, stamp, settled, state, reason, title, type, tags, title_phrase, id_phrase, node, head_title, head_type, link_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid",
  );
  const remove = db.prepare("DELETE FROM main.docs WHERE rowid = ?");
  const unindex = db.prepare("DELETE FROM main.fts WHERE rowid = ?");
  const index = db.prepare(`INSERT INTO main.fts (rowid, ${FTS_COLUMNS.join(", ")}) VALUES (?, ${FTS_COLUMNS.map(() => "?").join(", ")})`);
  const dropLinks = db.prepare("DELETE FROM main.edges WHERE source = ?");
  const addLink = db.prepare("INSERT INTO main.edges (source, ordinal, target, text, href) VALUES (?, ?, ?, ?, ?)");
  const advance = db.prepare("UPDATE main.meta SET value = ? WHERE key = 'generation'");
  // A write through FTS5 can report a shadow-table rowid past 2^53 as its last insert rowid, which
  // Node 26 refuses to convert to a number; nothing here reads it.
  for (const statement of [stampOnly, update, insert, remove, unindex, index, dropLinks, addLink, advance]) statement.setReadBigInts(true);
  transaction(db, () => {
    if (generationOf(db) !== generation) throw new IndexMoved();
    let changed = false;
    for (const change of changes) {
      // Restoring the same bytes can commit a new stamp without invalidating readers.
      // A writer that observed different bytes in between must still start over.
      const existing = find.get(change.id) as { rowid: number; state: number; stamp: string | null; settled: number } | undefined;
      const seen = manifest.get(change.id);
      if (existing?.stamp !== seen?.stamp || existing?.settled !== seen?.settled) throw new IndexMoved();
      if (change.kind === "stamp") {
        stampOnly.run(change.stamp?.value ?? null, change.stamp?.settled ? 1 : 0, change.id, change.version, MALFORMED);
        continue;
      }
      if (change.kind === "delete" && !existing) continue;
      changed = true;
      if (existing !== undefined && existing.state === INDEXED) unindex.run(existing.rowid);
      // A document's links change with its row, in this transaction.
      dropLinks.run(change.id);
      if (change.kind === "delete") {
        if (existing !== undefined) remove.run(existing.rowid);
        continue;
      }
      const values = [
        change.version,
        change.stamp?.value ?? null,
        change.stamp?.settled ? 1 : 0,
        change.state,
        change.reason,
        change.title,
        change.type,
        change.tags,
        change.titlePhrase,
        change.idPhrase,
        change.node,
        change.headTitle,
        change.headType,
        change.linkError,
      ] as const;
      let rowid: number;
      if (existing !== undefined) {
        update.run(...values, existing.rowid);
        rowid = existing.rowid;
      } else {
        rowid = Number((insert.get(change.id, ...values) as { rowid: number | bigint }).rowid);
      }
      if (change.columns !== undefined) index.run(rowid, ...change.columns);
      for (const [ordinal, occurrence] of change.links.entries())
        addLink.run(change.id, ordinal, occurrence.to, occurrence.text, occurrence.href);
    }
    if (changed) {
      generation = randomUUID();
      advance.run(generation);
    }
  });
  return generation;
}

// ── reads ────────────────────────────────────────────────────────────────────

interface DocRow {
  readonly rowid: number;
  readonly id: string;
  readonly version: string;
  readonly title: string | null;
  readonly type: string | null;
  readonly tags: string;
  readonly title_phrase: string;
  readonly id_phrase: string;
}

/** One read transaction: the corpus identity and sizes, the volume and the evidence agree. */
function readEvidence(
  db: Database,
  generation: string,
  terms: readonly string[],
  filters: SearchFiltersV1,
  bounds: SearchEvidenceBoundsV1,
  stop: SearchStopV1 | undefined,
): SearchEvidenceBatchV1 {
  db.exec("BEGIN");
  try {
    if (generationOf(db) !== generation) throw new IndexMoved();
    const corpus = db.prepare("SELECT id, version, state, reason FROM main.docs").all() as unknown as {
      id: string;
      version: string | null;
      state: number;
      reason: string | null;
    }[];
    const heads: { id: string; version: string }[] = [];
    const skipped: SkippedDoc[] = [];
    let indexed = 0;
    for (const row of corpus) {
      if (row.state === MALFORMED) skipped.push(Object.freeze({ id: row.id, reason: row.reason ?? "" }));
      else heads.push({ id: row.id, version: row.version! });
      if (row.state === INDEXED) indexed += 1;
    }
    skipped.sort((a, b) => codeUnitCompare(a.id, b.id));
    const digest = headsDigest(heads);
    const key = skipped.length === 0 ? digest : sha256HexOfUtf8(canonicalJson({ heads: digest, skipped }));
    const size = Object.freeze({
      documents: corpus.length,
      indexed,
      skipped: corpus.length - indexed,
      reindexPending: 0,
    });
    const answer = (volume: number, documents: SearchEvidenceV1[]): SearchEvidenceBatchV1 => ({
      key,
      size,
      ...(skipped.length === 0 ? {} : { skipped: Object.freeze(skipped) }),
      volume,
      documents,
    });
    if (terms.length === 0) return answer(0, []);
    const json = JSON.stringify(terms);
    const volume = Number(
      (db.prepare("SELECT coalesce(sum(cnt), 0) AS volume FROM temp.vocab_row WHERE term IN (SELECT value FROM json_each(?))").get(json) as {
        volume: number;
      }).volume,
    );
    // Over the bound nothing is walked, as the engine refuses the request.
    if (volume > bounds.maxInstances) return answer(volume, []);
    const instances = db
      .prepare(
        "SELECT term, doc, col, count(*) AS n FROM temp.vocab_instance WHERE term IN (SELECT value FROM json_each(?)) GROUP BY term, doc, col",
      )
      .all(json) as unknown as { term: string; doc: number; col: SearchMatchFieldV1; n: number }[];
    const held = new Map<number, Map<string, { fields: Set<SearchMatchFieldV1>; body: number }>>();
    for (const { term, doc, col, n } of instances) {
      let perDoc = held.get(doc);
      if (perDoc === undefined) held.set(doc, (perDoc = new Map()));
      let perTerm = perDoc.get(term);
      if (perTerm === undefined) perDoc.set(term, (perTerm = { fields: new Set(), body: 0 }));
      perTerm.fields.add(col);
      if (col === "body") perTerm.body = n;
    }
    const rows = db
      .prepare(
        "SELECT rowid, id, version, title, type, tags, title_phrase, id_phrase FROM main.docs WHERE rowid IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify([...held.keys()])) as unknown as DocRow[];
    const documents: SearchEvidenceV1[] = [];
    for (const [position, row] of rows.entries()) {
      if (position % SIGNAL_INTERVAL === 0) stopIfAsked(stop);
      const type = row.type ?? undefined;
      const tags = Object.freeze(JSON.parse(row.tags) as string[]);
      if (filters.type !== undefined && type !== filters.type) continue;
      if (filters.tag !== undefined && !tags.includes(filters.tag)) continue;
      if (filters.prefix !== undefined && !row.id.startsWith(filters.prefix)) continue;
      if (filters.excludeConventions && isConventionRecord(row.id, type)) continue;
      const perDoc = held.get(row.rowid)!;
      const termEvidence = new Map<string, { fields: readonly SearchMatchFieldV1[]; bodyOccurrences: number }>();
      for (const term of terms) {
        const entry = perDoc.get(term);
        if (entry === undefined) continue;
        termEvidence.set(term, {
          fields: Object.freeze(SEARCH_MATCH_FIELDS.filter((field) => entry.fields.has(field))),
          bodyOccurrences: entry.body,
        });
      }
      documents.push({
        id: row.id,
        version: row.version,
        ...(row.title === null ? {} : { title: row.title }),
        ...(type === undefined ? {} : { type }),
        tags,
        titlePhrase: row.title_phrase,
        idPhrase: row.id_phrase,
        terms: termEvidence,
      });
    }
    return answer(volume, documents);
  } finally {
    db.exec("COMMIT");
  }
}

// ── link reads ───────────────────────────────────────────────────────────────

/** What an edge source answers from: the file's generation when it first read, and the edition's
 * node rule. */
interface EdgeSnapshot {
  readonly generation: string;
  readonly conceptsOnly: boolean;
}

/** Inside one read transaction; `pending` once another refresh has changed the file since `state`. */
function readSnapshot<T>(db: Database, state: EdgeSnapshot, body: () => T): T | { readonly status: "pending" } {
  db.exec("BEGIN");
  try {
    if (generationOf(db) !== state.generation) return { status: "pending" };
    return body();
  } finally {
    db.exec("COMMIT");
  }
}

function generationOf(db: Database): string {
  return (db.prepare("SELECT value FROM main.meta WHERE key = 'generation'").get() as { value: string }).value;
}

/**
 * Pins an edge source to the file as its own refresh left it, and reports the unreadable documents
 * in listing order. As Core's in-memory link read, it fails on the first document (in listing
 * order) whose links cannot be derived, or that cannot be read when nobody takes `onSkip`: that
 * document is read again here, so the failure is Core's own error.
 */
async function openEdgeSnapshot(
  db: Database,
  backend: LocalSearchIndexOptionsV1["backend"],
  listed: Listed,
  onSkip: ((skip: SkippedDoc) => void) | undefined,
): Promise<EdgeSnapshot> {
  db.exec("BEGIN");
  const { generation } = listed;
  let unread: Map<string, string>;
  let failed: Map<string, string>;
  try {
    if (generationOf(db) !== generation) throw new IndexMoved();
    const rows = db
      .prepare("SELECT id, state, reason, link_error FROM main.docs WHERE state IN (?, ?) OR link_error IS NOT NULL")
      .all(MALFORMED, DENIED) as unknown as { id: string; state: number; reason: string | null; link_error: string | null }[];
    unread = new Map(rows.filter((row) => row.link_error === null).map((row) => [row.id, row.reason ?? ""]));
    failed = new Map(rows.filter((row) => row.link_error !== null).map((row) => [row.id, row.link_error!]));
  } finally {
    db.exec("COMMIT");
  }
  const projection = relationshipProjectionForEdition(listed.edition);
  for (const id of listed.ids) {
    const message = failed.get(id);
    if (message === undefined && (onSkip !== undefined || !unread.has(id))) continue;
    const { doc } = await backend.read(id);
    if (message !== undefined) deriveRelationshipSource(doc, projection);
    // Readable and derivable now: it changed after the refresh, which a later read picks up.
    throw new InvalidInputError(message ?? `'${id}' changed while its links were read. Read again.`);
  }
  if (onSkip !== undefined) for (const id of listed.ids) if (unread.has(id)) onSkip({ id, reason: unread.get(id)! });
  return { generation, conceptsOnly: projection?.conceptsOnly === true };
}

/** The least string above every string that starts with `prefix`, in code point (UTF-8 byte) order;
 * undefined when there is none. */
function prefixEnd(prefix: string): string | undefined {
  const points = [...prefix];
  while (points.length > 0) {
    const last = points.pop()!.codePointAt(0)!;
    if (last === 0x10ffff) continue;
    return points.join("") + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
  }
  return undefined;
}

/** A facet as SQL over `column`: exact ids, and each prefix as a range seek under BINARY collation
 * (exact bytes: no case folding, no wildcards). An empty facet matches nothing. */
function facetSql(column: "source" | "target", facet: EdgeFacetV1, params: (string | number)[]): string {
  const terms: string[] = [];
  if (facet.ids.length > 0) {
    terms.push(`e.${column} IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(facet.ids));
  }
  for (const prefix of facet.prefixes) {
    const end = prefixEnd(prefix);
    terms.push(end === undefined ? `e.${column} >= ?` : `(e.${column} >= ? AND e.${column} < ?)`);
    params.push(prefix, ...(end === undefined ? [] : [end]));
  }
  return terms.length === 0 ? "0" : `(${terms.join(" OR ")})`;
}

function readEdges(
  db: Database,
  state: EdgeSnapshot,
  selection: EdgeSelectionV1,
  limit: number | undefined,
  after: EdgePositionV1 | undefined,
) {
  const params: (string | number)[] = [];
  const where: string[] = [];
  // Ids compare as BINARY, UTF-8 bytes: code point order, the interface's.
  if (after !== undefined) {
    where.push("(e.source, e.ordinal) > (?, ?)");
    params.push(after.from, after.ordinal);
  }
  if (selection.from !== undefined) where.push(facetSql("source", selection.from, params));
  if (selection.to !== undefined) where.push(facetSql("target", selection.to, params));
  if (selection.text !== undefined) {
    where.push("e.text = ?");
    params.push(selection.text);
  }
  // In OKF 0.3 a link counts only between nodes; only a node's links are stored.
  if (state.conceptsOnly) where.push("EXISTS (SELECT 1 FROM main.docs n WHERE n.id = e.target AND n.node = 1)");
  const bounded = limit !== undefined && limit !== Infinity;
  const sql =
    `SELECT e.source AS "from", e.target AS "to", e.text AS text, e.href AS href, e.ordinal AS ordinal FROM main.edges e` +
    (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
    ` ORDER BY e.source, e.ordinal${bounded ? ` LIMIT ${limit + 1}` : ""}`;
  return readSnapshot(db, state, () => {
    const rows = db.prepare(sql).all(...params) as unknown as (Link & { ordinal: number })[];
    const more = bounded && rows.length > limit;
    const kept = more ? rows.slice(0, limit) : rows;
    const edges = kept.map(({ from, to, text, href }): Link => ({ from, to, text, href }));
    const last = kept.at(-1);
    return more && last !== undefined
      ? { status: "ready" as const, edges, more, next: { from: last.from, ordinal: Number(last.ordinal) } }
      : { status: "ready" as const, edges, more };
  });
}

/** In one read transaction: every link, when the file holds exactly `documents`, all derived under
 * `projection`'s link rule. */
function readLinksOf(
  db: Database,
  documents: readonly { readonly id: string; readonly version: string }[],
  projection: ReturnType<typeof relationshipProjectionForEdition>,
): readonly Link[] | undefined {
  db.exec("BEGIN");
  try {
    // Derived under another edition's link rule: not these documents' links.
    const edition = readMeta(db)?.get("edition");
    if (edition === undefined || relationshipProjectionForEdition((JSON.parse(edition) as string | null) ?? undefined) !== projection) return undefined;
    const conceptsOnly = projection?.conceptsOnly === true;
    const rows = db.prepare("SELECT id, version, link_error FROM main.docs").all() as unknown as {
      id: string;
      version: string | null;
      link_error: string | null;
    }[];
    if (rows.length !== documents.length) return undefined;
    const held = new Map(rows.map((row) => [row.id, row]));
    for (const { id, version } of documents) {
      const row = held.get(id);
      if (row === undefined || row.version !== version || row.link_error !== null) return undefined;
    }
    const node = conceptsOnly ? " WHERE EXISTS (SELECT 1 FROM main.docs n WHERE n.id = e.target AND n.node = 1)" : "";
    const links = db
      .prepare(`SELECT e.source AS "from", e.target AS "to", e.text AS text, e.href AS href FROM main.edges e${node} ORDER BY e.source, e.ordinal`)
      .all() as unknown as Link[];
    return links.map(({ from, to, text, href }): Link => ({ from, to, text, href }));
  } finally {
    db.exec("COMMIT");
  }
}

function readHeads(db: Database, state: EdgeSnapshot, ids: readonly string[]) {
  return readSnapshot(db, state, () => {
    const rows = db
      .prepare("SELECT id, head_title, head_type FROM main.docs WHERE node = 1 AND id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids)) as unknown as { id: string; head_title: string | null; head_type: string | null }[];
    const found = new Map(rows.map((row) => [row.id, row]));
    const heads = new Map<string, EdgeHeadV1>();
    for (const id of ids) {
      const row = found.get(id);
      if (row !== undefined) heads.set(id, Object.freeze({ id, title: row.head_title, type: row.head_type }));
    }
    return { status: "ready" as const, heads };
  });
}

/**
 * One hop of a walk: every node not in `reached` that one link joins to a node of `frontier` (ranked
 * by its position there), each with its least candidate link (rank, outgoing first, written
 * position), ordered by rank, direction and id, at most `bound` of them. A link counts only between
 * nodes: the frontier holds nodes, and the joined end must be one.
 */
const WALK_HOP_SQL = `
  WITH f AS (SELECT key AS rank, value AS id FROM json_each(?)),
  c AS (
    SELECT f.rank AS rank, 0 AS dir, e.target AS id, e.source AS "from", e.target AS "to", e.text AS text, e.href AS href, e.ordinal AS ordinal
      FROM f JOIN main.edges e ON e.source = f.id
    UNION ALL
    SELECT f.rank, 1, e.source, e.source, e.target, e.text, e.href, e.ordinal
      FROM f JOIN main.edges e INDEXED BY edges_by_target ON e.target = f.id
  ),
  k AS (
    SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.id ORDER BY c.rank, c.dir, c.ordinal) AS n
      FROM c WHERE c.id NOT IN (SELECT value FROM json_each(?))
  )
  SELECT k.id AS id, k.dir AS dir, k."from" AS "from", k."to" AS "to", k.text AS text, k.href AS href,
         d.head_title AS title, d.head_type AS type
    FROM k JOIN main.docs d ON d.id = k.id AND d.node = 1
   WHERE k.n = 1
   ORDER BY k.rank, k.dir, k.id
   LIMIT ?`;

/** A walk (`EdgeSource.walk`) in one read transaction, one query per hop. */
function readWalk(db: Database, state: EdgeSnapshot, start: readonly string[], hops: number, limit: number) {
  return readSnapshot(db, state, () => {
    const nodes = new Set(
      (db.prepare("SELECT id FROM main.docs WHERE node = 1 AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify(start)) as unknown as { id: string }[]).map(
        ({ id }) => id,
      ),
    );
    const reached: string[] = [...new Set(start.filter((id) => nodes.has(id)))];
    let frontier = [...reached];
    const steps: EdgeStepV1[] = [];
    let more = false;
    const hop = db.prepare(WALK_HOP_SQL);
    for (let h = 1; h <= hops && frontier.length > 0 && !more; h++) {
      const room = limit - steps.length;
      const rows = hop.all(JSON.stringify(frontier), JSON.stringify(reached), room + 1) as unknown as {
        id: string; dir: number; from: string; to: string; text: string; href: string; title: string | null; type: string | null;
      }[];
      if (rows.length > room) {
        more = true;
        rows.length = room;
      }
      frontier = [];
      for (const { id, dir, from, to, text, href, title, type } of rows) {
        steps.push(Object.freeze({ id, title, type, hop: h, direction: dir === 0 ? "outgoing" : "incoming", link: { from, to, text, href } }));
        reached.push(id);
        frontier.push(id);
      }
    }
    return { status: "ready" as const, steps, more };
  });
}

/** Description and body of the hits, read again; a file changed since its evidence gives none. */
async function readTexts(
  backend: LocalSearchIndexOptionsV1["backend"],
  hits: readonly { readonly id: string; readonly version: string }[],
): Promise<ReadonlyMap<string, SearchTextV1>> {
  const texts = new Map<string, SearchTextV1>();
  const wanted = new Map(hits.map((hit) => [hit.id, hit.version]));
  if (wanted.size === 0) return texts;
  const results = await readManyExisting(backend, [...wanted.keys()], () => {});
  for (const { doc, version } of results) {
    if (wanted.get(doc.id) !== version) continue;
    texts.set(doc.id, { description: documentDescription({ ...doc, version }) ?? "", body: doc.body });
  }
  return texts;
}
