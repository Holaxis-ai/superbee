/** Storage mechanics shared by the derived local indexes. */
import { stampBatches } from "./filesystem-read-window.js";

export type Database = import("node:sqlite").DatabaseSync;

/** A file's content stamp: equal stamps mean equal bytes once the stamp has settled. */
export interface ContentStampV1 {
  readonly value: string;
  readonly settled: boolean;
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
export function isSqliteError(error: unknown): boolean {
  return sqliteCode(error) !== undefined || (error as { code?: unknown } | null)?.code === "ERR_SQLITE_ERROR";
}

/** SQLITE_CORRUPT or SQLITE_NOTADB: the file is not an index this source can read. */
export function isCorruption(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code !== undefined) return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
  return isSqliteError(error) && /database disk image is malformed|file is not a database/.test(sqliteMessage(error));
}

export function isBusy(error: unknown): boolean {
  const code = sqliteCode(error);
  if (code !== undefined) return code === SQLITE_BUSY;
  return isSqliteError(error) && /database is locked/.test(sqliteMessage(error));
}

export function transaction(db: Database, body: () => void): void {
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

/** Coverage belongs to each projection. Evidence that a file can be reused is shared. */
export async function staleDocuments(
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
