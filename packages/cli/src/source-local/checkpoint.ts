/** Private files stay small enough for Git's private-state detector, including after a rename.
 * Only the manifest publishes a new generation. The feed lock serializes writers. */
import { PRIVATE_STATE_MAX_RECORD_BYTES } from "@superbee/board-git";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalUserStateDir, readUserStateFile, writeReadyUserStateFileAtomic0600, type UserStateInput } from "../user-state.js";

// The local adapter still materializes a checkpoint in memory. Bound the entire recovery
// estimate independently of the size of any one file or incoming page.
export const SNAPSHOT_CHECKPOINT_BYTES = 128 * 1024 * 1024;
const chunkBytes = Math.floor((PRIVATE_STATE_MAX_RECORD_BYTES - 128) / 4) * 3;
const marker = { product: "superbee", schema_version: 1 };
const read = (home: UserStateInput, name: string) =>
  readUserStateFile(home, join(canonicalUserStateDir(home), name), PRIVATE_STATE_MAX_RECORD_BYTES);
const part = (file: string, slot: number, i: number) => file + "." + slot + "." + i + ".json";

export async function readCheckpoint(home: UserStateInput, file: string): Promise<unknown> {
  const raw = await read(home, file);
  const manifest = JSON.parse(raw);
  if (!Object.hasOwn(manifest, "chunks")) return manifest;
  const { chunks, slot, digest, bytes } = manifest;
  if (manifest.product !== marker.product || manifest.schema_version !== 1) throw new Error("Invalid manifest");
  if ((slot !== 0 && slot !== 1) || !Number.isSafeInteger(bytes) || bytes <= PRIVATE_STATE_MAX_RECORD_BYTES
      || bytes > SNAPSHOT_CHECKPOINT_BYTES || chunks !== Math.ceil(bytes / chunkBytes)) throw new Error("Invalid checkpoint");
  const result = Buffer.alloc(bytes);
  for (let i = 0; i < chunks; i++) {
    // A missing part is corruption, never an unbound feed.
    const rawPart = await read(home, part(file, slot, i)).catch(() => { throw new Error("Incomplete checkpoint"); });
    const row = JSON.parse(rawPart);
    const data = Buffer.from(row.data, "base64");
    if (row.product !== marker.product || row.schema_version !== 1 || data.length !== Math.min(chunkBytes, bytes - i * chunkBytes))
      throw new Error("Invalid checkpoint part");
    data.copy(result, i * chunkBytes);
  }
  if (createHash("sha256").update(result).digest("hex") !== digest) throw new Error("Checkpoint mismatch");
  return JSON.parse(result.toString("utf8"));
}

export async function writeCheckpoint(home: UserStateInput, file: string, raw: string): Promise<void> {
  const bytes = Buffer.byteLength(raw);
  if (bytes <= PRIVATE_STATE_MAX_RECORD_BYTES) return writeReadyUserStateFileAtomic0600(home, file, raw);
  if (bytes > SNAPSHOT_CHECKPOINT_BYTES) throw new Error("Checkpoint too large");
  const previous = JSON.parse(await read(home, file));
  const slot = previous.slot === 0 ? 1 : 0;
  const data = Buffer.from(raw);
  const digest = createHash("sha256").update(data).digest("hex");
  const chunks = Math.ceil(bytes / chunkBytes);
  for (let i = 0; i < chunks; i++) {
    const value = data.subarray(i * chunkBytes, (i + 1) * chunkBytes).toString("base64");
    await writeReadyUserStateFileAtomic0600(home, part(file, slot, i), JSON.stringify({ ...marker, data: value }));
  }
  await writeReadyUserStateFileAtomic0600(home, file, JSON.stringify({ ...marker, chunks, slot, bytes, digest }));
}
