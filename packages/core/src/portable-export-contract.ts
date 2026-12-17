/**
 * The portable export's path and archive rules, apart from the verifier: the manifest's name and
 * format, the per-segment path rule, the fold-collision check and the zip CRC. It imports no Node
 * built-in, so a writer in a runtime without them applies the rules `verifyExport` holds an archive
 * to (`@superbee/core/portable-export`) instead of a copy.
 */
import { FoldedPaths, foldPath } from "./path-fold.js";

export const EXPORT_MANIFEST = "superbee-export.json";

export const EXPORT_FORMAT = "superbee-export/1";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const WINDOWS_DEVICE_NAMES = new Set(["CON", "PRN", "AUX", "NUL", ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)]);

/**
 * Why one archive path segment is one a bundle cannot keep, or null. Dot-prefixed segments are
 * invisible to the bundle walk (and `.git` would be Git's own); a segment ending in a dot or a space
 * and a Windows device name, with any extension, cannot be extracted on Windows.
 */
export type UnsafeEntrySegmentReason = "a dot-prefixed segment" | "a segment ending in a dot or a space" | "a reserved device name";

export function unsafeEntrySegment(segment: string): UnsafeEntrySegmentReason | null {
  if (segment.startsWith(".")) return "a dot-prefixed segment";
  if (segment.endsWith(".") || segment.endsWith(" ")) return "a segment ending in a dot or a space";
  if (WINDOWS_DEVICE_NAMES.has(segment.split(".")[0]!.toUpperCase())) return "a reserved device name";
  return null;
}

/** Archive-only constraints on an otherwise safe bundle-relative file path.
 * The manifest occupies its root path as a file, so it cannot be a folder either. */
export function unportableEntryPath(path: string): boolean {
  const parts = path.split("/");
  return foldPath(parts[0]!) === EXPORT_MANIFEST || parts.some(part => unsafeEntrySegment(part) !== null)
    || new TextEncoder().encode(path).length > 0xffff;
}

/**
 * The first two paths that one folder cannot hold apart: the same file under folding, a file where
 * a folder must be, or one folder spelled two ways (a case-insensitive disk would merge them, and
 * the files in it would no longer be at the paths their ids name).
 */
export function findEntryCollision(paths: readonly string[]): readonly [string, string] | null {
  const index = new FoldedPaths<string>();
  for (const entryPath of paths) {
    const met = index.meets(entryPath);
    if (met.length > 0) {
      // The pair this check has always named: a path at the entry's own folded path (the same file,
      // or a folder the entry would be a file over) first, else the first path the entry meets.
      const key = foldPath(entryPath);
      const atKey = met.find((other) => {
        const folded = foldPath(other);
        return folded === key || folded.startsWith(`${key}/`);
      });
      return [atKey ?? met[0]!, entryPath];
    }
    index.add(entryPath, entryPath);
  }
  return null;
}
