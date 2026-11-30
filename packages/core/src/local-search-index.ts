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
 * The file is derived state: a missing, corrupt, foreign, older-schema or other-text-version file is
 * rebuilt. Several processes may share it: SQLite's WAL journal and a busy timeout serialize the
 * short write transactions, and each search reads one consistent snapshot.
 */
import { mkdir, open as openFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";

import { FilesystemBackend, filesystemDocumentStamp } from "./backend.js";
import { isConventionRecord } from "./convention-record.js";
import { readManyExisting, type SkippedDoc } from "./document-scan.js";
import { readBundleOkfVersion } from "./engine.js";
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
import type { StorageBackend } from "./types.js";

type Sqlite = typeof import("node:sqlite");
type Database = InstanceType<Sqlite["DatabaseSync"]>;

/** Bumped whenever the tables below change shape; an index of another schema is rebuilt. */
const SCHEMA_VERSION = "1";

/**
 * Names what an index file was built by: this file's schema and `textVersion()` (the ranking
 * algorithm, the text revision and the runtime's normalizer fingerprint). Two builds with different
 * keys cannot share a file; put the key in the index file name so two tool versions or two Node
 * versions sharing a state folder each keep their own index instead of rebuilding each other's.
 * Sixteen lowercase hex characters. The file still records and checks these inputs itself.
 */
export function localSearchIndexFileKey(): string {
  return sha256HexOfUtf8(`local-search-index\u0000${SCHEMA_VERSION}\u0000${textVersion()}`).slice(0, 16);
}
/** Documents read and derived between cancellation checks and memory bounds. */
const BATCH = 128;
/** A write transaction's most changes and most token text: each commit flushes and merges FTS5
 * segments, so fewer, larger commits build faster, while a bound keeps the lock and memory short. */
const WRITE_CHANGES = 2_048;
const WRITE_TEXT_UNITS = 16 * 1024 * 1024;
/** Files stamped at once. */
const STAMP_CONCURRENCY = 64;
/** How long a search waits for another process's write transaction. */
const BUSY_TIMEOUT_MS = 10_000;

const INDEXED = 0;
/** Over SEARCH_LIMITS.maxTermsPerDocument body terms: counted, not searched. */
const OVER_TERM_CAP = 1;
/** Unreadable: reported in `skipped` with its reason, as the in-memory path reports it. */
const MALFORMED = 2;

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
}

export interface LocalSearchIndexV1 extends SearchSource {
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
  const { backend } = options;
  if (typeof options.root !== "string" || options.root === "") throw new TypeError("openLocalSearchIndex needs the bundle root");
  if (typeof options.indexPath !== "string" || options.indexPath === "") throw new TypeError("openLocalSearchIndex needs an index path");
  const root = path.resolve(options.root);
  const indexPath = path.resolve(options.indexPath);
  await refuseInsideBundle(root, indexPath);
  let sqlite: Sqlite;
  try {
    sqlite = (await (seams.loadSqlite ?? loadSqlite)()) as Sqlite;
  } catch (error) {
    throw new LocalSearchIndexUnavailableError("sqlite-unavailable", { cause: error });
  }
  await prepareIndexFile(indexPath);
  // Only a filesystem backend's files can vouch for themselves; any other backend is read each search.
  const contentStamp =
    seams.contentStamp ??
    (backend instanceof FilesystemBackend ? (id: string) => filesystemDocumentStamp(backend, id) : async () => undefined);
  const busyTimeoutMs = seams.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  let db = await openDatabase(sqlite, indexPath, busyTimeoutMs);
  let closed = false;

  /** Runs `body`; a corrupt or non-database file is deleted and rebuilt once. */
  const recovering = async <T>(body: () => Promise<T>): Promise<T> => {
    try {
      return await body();
    } catch (error) {
      if (!isCorruption(error)) throw error;
      db = await discardAndReopen(sqlite, db, indexPath, busyTimeoutMs);
      return body();
    }
  };

  const source: LocalSearchIndexV1 = {
    async evidence(terms, filters, bounds, stop) {
      if (closed) throw new TypeError("the local search index is closed");
      stopIfAsked(stop);
      try {
        return await recovering(async () => {
          await refresh(db, backend, contentStamp, stop);
          stopIfAsked(stop);
          return readEvidence(db, terms, filters, bounds, stop);
        });
      } catch (error) {
        // A busy, full, read-only or failing index is one typed condition a caller can fall back on.
        if (isSqliteError(error)) throw new LocalSearchIndexUnavailableError("index-unusable", { cause: error });
        throw error;
      }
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
    .prepare("SELECT type, name FROM main.sqlite_master WHERE name IN ('meta', 'docs', 'fts') OR name LIKE 'fts\\_%' ESCAPE '\\'")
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
      id_phrase TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE main.fts USING fts5(${FTS_COLUMNS.join(", ")}, tokenize = 'ascii', content = '', contentless_delete = 1, detail = full);
  `);
  const put = db.prepare("INSERT INTO main.meta (key, value) VALUES (?, ?)");
  put.run("schema", SCHEMA_VERSION);
  put.run("textVersion", textVersion());
  put.run("edition", edition);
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

function current(meta: Map<string, string> | undefined, edition: string): boolean {
  return (
    meta !== undefined &&
    meta.get("schema") === SCHEMA_VERSION &&
    meta.get("textVersion") === textVersion() &&
    meta.get("edition") === edition
  );
}

/** Rebuilds the tables when the file holds another schema, text version or bundle edition. */
function ensureSchema(db: Database, edition: string): void {
  if (current(readMeta(db), edition)) return ensureVocabulary(db);
  transaction(db, () => {
    // Another process may have rebuilt it while this one waited for the lock.
    if (!current(readMeta(db), edition)) createSchema(db, edition);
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
    }
  | { readonly kind: "delete"; readonly id: string };

/** Brings the index up to the bundle: re-reads every file whose stamp cannot vouch for its row. */
async function refresh(
  db: Database,
  backend: LocalSearchIndexOptionsV1["backend"],
  contentStamp: (id: string) => Promise<ContentStampV1 | undefined>,
  stop: SearchStopV1 | undefined,
): Promise<void> {
  // The edition decides how every document parses, so a change re-derives every row.
  const edition = JSON.stringify((await readBundleOkfVersion(backend, { allowMalformedRoot: true })) ?? null);
  ensureSchema(db, edition);
  const manifest = new Map<string, ManifestRow>();
  for (const row of db.prepare("SELECT id, version, stamp, settled, state FROM main.docs").all() as unknown as (ManifestRow & {
    id: string;
  })[])
    manifest.set(row.id, row);

  const ids = await backend.list();
  const stale: { id: string; stamp: ContentStampV1 | undefined }[] = [];
  for (let start = 0; start < ids.length; start += STAMP_CONCURRENCY) {
    stopIfAsked(stop);
    const batch = ids.slice(start, start + STAMP_CONCURRENCY);
    // Each stamp is taken before its file is read, so a write after it moves the stamp again.
    const stamps = await Promise.all(batch.map((id) => contentStamp(id)));
    for (const [index, id] of batch.entries()) {
      const stamp = stamps[index];
      const row = manifest.get(id);
      if (row !== undefined && stamp !== undefined && row.settled === 1 && row.stamp === stamp.value) continue;
      stale.push({ id, stamp });
    }
  }

  let pending: Change[] = [];
  let pendingText = 0;
  const flush = (): void => {
    apply(db, pending);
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
    const results = await readManyExisting(
      backend,
      batch.map((entry) => entry.id),
      (skip) => void malformed.set(skip.id, skip),
    );
    let next = 0;
    for (const [position, { id, stamp }] of batch.entries()) {
      if (position % SIGNAL_INTERVAL === 0) stopIfAsked(stop);
      const skip = malformed.get(id);
      if (skip !== undefined) {
        queue(malformedRow(id, stamp, skip.reason));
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
      queue(derivedRow({ ...result.doc, version: result.version }, stamp));
    }
    if (next !== results.length) throw new TypeError("Search backend returned a different document identity.");
  }
  const listed = new Set(ids);
  for (const id of manifest.keys()) if (!listed.has(id)) queue({ kind: "delete", id });
  flush();
}

function malformedRow(id: string, stamp: ContentStampV1 | undefined, reason: string): Change {
  return { kind: "row", id, version: null, stamp, state: MALFORMED, reason, title: null, type: null, tags: "[]", titlePhrase: "", idPhrase: "" };
}

function derivedRow(
  document: { readonly id: string; readonly version: string; readonly frontmatter: Readonly<Record<string, unknown>>; readonly body: string },
  stamp: ContentStampV1 | undefined,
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
  };
}

/**
 * One write transaction. Each change is applied against the row as it is now, not as this process
 * last saw it, so two processes refreshing at once both leave a row derived from a real read.
 */
function apply(db: Database, changes: readonly Change[]): void {
  if (changes.length === 0) return;
  const find = db.prepare("SELECT rowid, state FROM main.docs WHERE id = ?");
  const stampOnly = db.prepare("UPDATE main.docs SET stamp = ?, settled = ? WHERE id = ? AND version = ? AND state != ?");
  const update = db.prepare(
    "UPDATE main.docs SET version = ?, stamp = ?, settled = ?, state = ?, reason = ?, title = ?, type = ?, tags = ?, title_phrase = ?, id_phrase = ? WHERE rowid = ?",
  );
  const insert = db.prepare(
    "INSERT INTO main.docs (id, version, stamp, settled, state, reason, title, type, tags, title_phrase, id_phrase) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid",
  );
  const remove = db.prepare("DELETE FROM main.docs WHERE rowid = ?");
  const unindex = db.prepare("DELETE FROM main.fts WHERE rowid = ?");
  const index = db.prepare(`INSERT INTO main.fts (rowid, ${FTS_COLUMNS.join(", ")}) VALUES (?, ${FTS_COLUMNS.map(() => "?").join(", ")})`);
  // A write through FTS5 can report a shadow-table rowid past 2^53 as its last insert rowid, which
  // Node 26 refuses to convert to a number; nothing here reads it.
  for (const statement of [stampOnly, update, insert, remove, unindex, index]) statement.setReadBigInts(true);
  transaction(db, () => {
    for (const change of changes) {
      const existing = find.get(change.id) as { rowid: number; state: number } | undefined;
      if (change.kind === "stamp") {
        stampOnly.run(change.stamp?.value ?? null, change.stamp?.settled ? 1 : 0, change.id, change.version, MALFORMED);
        continue;
      }
      if (existing !== undefined && existing.state === INDEXED) unindex.run(existing.rowid);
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
      ] as const;
      let rowid: number;
      if (existing !== undefined) {
        update.run(...values, existing.rowid);
        rowid = existing.rowid;
      } else {
        rowid = Number((insert.get(change.id, ...values) as { rowid: number | bigint }).rowid);
      }
      if (change.columns !== undefined) index.run(rowid, ...change.columns);
    }
  });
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
  terms: readonly string[],
  filters: SearchFiltersV1,
  bounds: SearchEvidenceBoundsV1,
  stop: SearchStopV1 | undefined,
): SearchEvidenceBatchV1 {
  db.exec("BEGIN");
  try {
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
