/** The reusable local document heads. A listing can populate these on its own.
 * A full-text or graph refresh can contribute the same rows from its parsed documents.
 * No cached row is authoritative. Every reader verifies the root, access and stamp. */
import { isDeepStrictEqual } from "node:util";
import { filesystemDocumentStamp, type FilesystemBackend } from "./backend.js";
import { MAX_OBSERVATION_BATCH, type ContentStampV1 } from "./filesystem-read-window.js";
import { nameFilterSql, isSqliteError, staleDocuments, transaction, type Database } from "./local-index-storage.js";
import type { DocumentHead } from "./heads-digest.js";
import type { HeadResult } from "./types.js";

interface StoredHead {
  id: string;
  version: string;
  stamp: string;
  metadata: string;
  settled: number;
}

export type HeadUpdate = Omit<StoredHead, "settled">;

function ensureHeads(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS main.catalog_v1 (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, stamp TEXT NOT NULL, version TEXT NOT NULL, metadata TEXT NOT NULL
    ) WITHOUT ROWID`);
}

/** Only settled, losslessly representable heads can replace a file read. */
export function reusableHead(head: HeadResult, stamp?: ContentStampV1): HeadUpdate | undefined {
  if (!stamp?.settled) return;
  try {
    const metadata = JSON.stringify(head.frontmatter);
    if (isDeepStrictEqual(JSON.parse(metadata), head.frontmatter))
      return { id: head.id, stamp: stamp.value, version: head.version, metadata };
  } catch { /* A non-JSON value stays on the authoritative path. */ }
}

/** Independent of search publication. Failure here costs a later re-read. */
export function saveHeads(db: Database, root: string, updates: HeadUpdate[], removed: string[] = []) {
  if (!updates.length && !removed.length) return;
  try {
    transaction(db, () => {
      ensureHeads(db);
      const discard = db.prepare("DELETE FROM main.catalog_v1 WHERE id = ?");
      const put = db.prepare(`INSERT INTO main.catalog_v1 VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET root=excluded.root, stamp=excluded.stamp, version=excluded.version, metadata=excluded.metadata
        WHERE root <> excluded.root OR stamp <> excluded.stamp OR version <> excluded.version OR metadata <> excluded.metadata`);
      // A pre-existing table may use rowids beyond JavaScript's safe integer range.
      discard.setReadBigInts(true);
      put.setReadBigInts(true);
      for (const id of removed) discard.run(id);
      for (const row of updates) put.run(row.id, root, row.stamp, row.version, row.metadata);
    });
  } catch (error) {
    if (!isSqliteError(error)) throw error;
  }
}

export interface HeadColumns<T extends DocumentHead> {
  metadata: boolean;
  decode(row: StoredHead): T;
}

export const fullHeads: HeadColumns<HeadResult> = {
  metadata: true,
  decode: ({ id, version, metadata }) => ({ id, version, frontmatter: JSON.parse(metadata) }),
};

export const versions: HeadColumns<DocumentHead> = {
  metadata: false,
  decode: ({ id, version }) => ({ id, version }),
};

export async function catalogHeads<T extends DocumentHead>(
  columns: HeadColumns<T>,
  db: Database, store: FilesystemBackend, readHeads: (ids: string[]) => Promise<HeadResult[]>,
  root: string, prefix: string | undefined, batch?: string[],
) {
  const manifest = new Map<string, StoredHead>();
  // A single SELECT reads one SQLite snapshot. Never join it to a later writer's rows.
  try {
    ensureHeads(db);
    const select = `SELECT id, version, stamp, 1 AS settled${columns.metadata ? ", metadata" : ""} FROM main.catalog_v1 WHERE root = ?`;
    const names = batch ? { ids: batch, prefixes: [] } : prefix ? { ids: [], prefixes: [prefix] } : undefined;
    const params: string[] = [root];
    const where = names ? " AND " + nameFilterSql("id", names, params) : "";
    const rows = db.prepare(select + where).all(...params);
    for (const row of rows as unknown as StoredHead[]) {
      manifest.set(row.id, row);
    }
  } catch {
    return readHeads(batch ?? await store.list(prefix));
  }
  const ids = batch ?? await store.list(prefix);
  const stale = await staleDocuments(ids, manifest, id => filesystemDocumentStamp(store, id));
  const changes = new Map(stale.map(({ id, stamp }) => [id, stamp]));
  const heads: (T | HeadResult)[] = [];
  for (const id of ids) {
    const row = manifest.get(id);
    if (!row || changes.has(id)) continue;
    try {
      heads.push(columns.decode(row));
    } catch {
      changes.set(id, undefined);
    }
  }
  const updates: HeadUpdate[] = [];
  const pending = [...changes.keys()];
  for (let i = 0; i < pending.length; i += MAX_OBSERVATION_BATCH) {
    for (const head of await readHeads(pending.slice(i, i + MAX_OBSERVATION_BATCH))) {
      heads.push(head);
      const update = reusableHead(head, changes.get(head.id));
      if (update) updates.push(update);
    }
  }

  const listed = new Set(ids);
  for (const { id } of updates) changes.delete(id);
  const removed = [...manifest.keys()].filter(id => (!prefix || id.startsWith(prefix)) && (!listed.has(id) || changes.has(id)));
  saveHeads(db, root, updates, removed);
  return heads;
}
