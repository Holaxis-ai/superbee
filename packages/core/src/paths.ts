/**
 * Pure path helpers for OKF concept identity and reserved-file handling.
 *
 * A *Concept ID* is a bundle-relative path with the trailing `.md` removed
 * (`tables/users.md` -> `tables/users`); IDs use forward slashes. Two filenames
 * are RESERVED at any directory level — `index.md` (§6) and `log.md` (§7) — and
 * are NOT concept documents (they carry no `type` and are excluded from queries).
 *
 * Everything here is pure and dependency-free, hence directly unit-testable.
 */

import { EXPORT_MANIFEST, unsafeEntrySegment } from "./portable-export-contract.js";
import { foldPath } from "./path-fold.js";
import type { ConceptId } from "./types.js";
import { InvalidInputError, NonCanonicalDocumentIdError } from "./errors.js";

/** The two OKF reserved filenames, valid at any directory level (§3.1). */
export const RESERVED_FILENAMES = ["index.md", "log.md"] as const;

/** Keep locale ordering, but never let distinct spellings depend on insertion order. */
export function compareStorageKeys(a: string, b: string): number {
  const primary = a.localeCompare(b);
  if (primary !== 0 || a === b) return primary;
  const left = Array.from(a, (character) => character.codePointAt(0)!);
  const right = Array.from(b, (character) => character.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return left.length - right.length;
}

/** Reject spellings that cannot remain the same key across storage and wire adapters. */
function assertPortablePath(value: string, label: string): void {
  if (/[\u0000-\u001f\u007f]/u.test(value) || /^[a-z]:/i.test(value)) {
    throw new InvalidInputError(`${label} must not contain controls or start with a drive prefix.`);
  }
  if (value.includes("\\") || value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new InvalidInputError(`${label} must be canonical and bundle-relative.`);
  }
}

/**
 * Guard a bundle-relative file path that is neither a concept document nor a blob key (a board's
 * conflicted non-document file): canonical and portable, with no traversal or absolute escape.
 * Which files may be written is the caller's rule; this only keeps the path inside the bundle.
 */
export function assertSafeFilePath(rel: string): void {
  if (typeof rel !== "string" || rel.trim() === "") throw new InvalidInputError("File path must be a non-empty string.");
  assertPortablePath(rel, "File path");
  // Never a repository's metadata, a private-state root, or a reserved OKF file, whatever the case.
  if (rel.split("/").some((segment) => UNWRITABLE_FILE_SEGMENTS.has(segment.toLowerCase()))) {
    throw new InvalidInputError("File path must not enter .git or a private-state folder.");
  }
  if (isReservedFile(rel.toLowerCase())) throw new InvalidInputError("File path must not name a reserved OKF file.");
}

const UNWRITABLE_FILE_SEGMENTS: ReadonlySet<string> = new Set([".git", ".superbee-state", ".agentstate"]);

/** Runtime callers must obey the same finite reserved-name type as TypeScript callers. */
export function assertSafeReservedFilename(name: unknown): asserts name is typeof RESERVED_FILENAMES[number] {
  if (!(RESERVED_FILENAMES as readonly unknown[]).includes(name)) {
    throw new InvalidInputError("Reserved filename must be index.md or log.md.");
  }
}

/** Normalize any separators to forward slashes and collapse duplicate slashes. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

/**
 * True when the bundle-relative path's final segment is a reserved OKF filename
 * (`index.md` / `log.md`) at ANY directory level.
 */
export function isReservedFile(relPath: string): boolean {
  const base = toPosix(relPath).split("/").pop() ?? "";
  return (RESERVED_FILENAMES as readonly string[]).includes(base);
}

/** True for a name the filesystem walk never lists or descends into: `.git`, temp files, dot-dirs. */
export function isHiddenWalkEntry(name: string): boolean {
  return name.startsWith(".");
}

/** True for a file name in the concept-document namespace, case-insensitively, which a blob listing excludes. */
export function hasMarkdownExtension(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

/** Where a bundle-relative path sits relative to the filesystem walk. */
export type WalkPathClass = "hidden" | "markdown" | "other";

/** Classify a bundle-relative path by the walk's own rules: any hidden segment hides it, then the final segment's extension decides. */
export function classifyWalkPath(relPath: string): WalkPathClass {
  const segments = toPosix(relPath).split("/").filter((segment) => segment !== "");
  if (segments.some(isHiddenWalkEntry)) return "hidden";
  return hasMarkdownExtension(segments.at(-1) ?? "") ? "markdown" : "other";
}

/**
 * Concept ID from a bundle-relative markdown file path: normalize separators,
 * drop a leading `./` or `/`, and strip the trailing `.md`.
 */
export function conceptIdFromPath(relPath: string): ConceptId {
  const norm = toPosix(relPath)
    .replace(/^\.?\//, "")
    .split("/")
    .filter((segment) => segment !== ".")
    .join("/");
  return norm.endsWith(".md") ? norm.slice(0, -3) : norm;
}

/**
 * Bundle-relative markdown file path for an ALREADY-CANONICAL concept ID.
 *
 * A concept ID is the file path with exactly its FINAL `.md` suffix removed. Therefore an
 * ordinary `x.md` file has id `x`, while a valid `x.md.md` file has id `x.md`. Do not strip a
 * suffix here: doing so aliases those two distinct concepts onto the same physical file. User
 * interfaces that accept file-like spellings normalize them through {@link conceptIdFromPath}
 * before entering the engine/storage seam.
 */
export function pathFromConceptId(id: ConceptId): string {
  assertSafeConceptId(id);
  return `${id}.md`;
}

/**
 * Guard the canonical concept-ID grammar before an id reaches storage. In addition to path
 * traversal / absolute escape, aliases that a filesystem would silently normalize (`./`, `//`,
 * `\\`, or an interior `.` segment) are rejected so every backend keys the SAME identity.
 * File-like user input is normalized before this boundary with {@link conceptIdFromPath}.
 */
export function assertSafeConceptId(id: ConceptId): void {
  if (typeof id !== "string" || id.trim() === "") {
    throw new InvalidInputError("Concept id must be a non-empty string.");
  }
  assertPortablePath(id, "Concept id");
  const segments = id.split("/");
  if (segments.slice(0, -1).some((seg) => seg.toLowerCase().endsWith(".md"))) {
    throw new InvalidInputError(
      `Concept id must not contain a non-final segment ending in '.md': '${id}' (it collides with a concept file at that path).`,
    );
  }
}

/** Why a new document id is outside its one canonical spelling (see {@link nonCanonicalDocumentId}). */
export type NonCanonicalDocumentId = "segment_whitespace" | "format_character" | "not_nfc" | "unportable_path";

const FORMAT_AT_EDGE = /^\p{Cf}|\p{Cf}$/u;
const FORMAT_INSIDE = /(?![\u200c\u200d])\p{Cf}/u;

/**
 * Why a NEW document id is outside its one canonical spelling, or null when it is in it. This
 * governs the spelling a document may be created under; storage keeps reading, updating and
 * deleting ids that predate the rule, and nothing is renamed.
 *
 * - No path segment starts or ends with whitespace as `String.prototype.trim` defines it (every
 *   Unicode space separator, line terminators and U+FEFF); this is checked first.
 * - No path segment starts or ends with a format character (Unicode Cf, such as U+200B), and no
 *   segment holds one inside except ZERO WIDTH NON-JOINER and ZERO WIDTH JOINER, which scripts and
 *   emoji sequences need between visible characters.
 * - The id is in Unicode NFC: normalizing filesystems treat the NFC and NFD spellings as one name,
 *   while storage keys them as two.
 */
export function nonCanonicalSpelling(id: string): Exclude<NonCanonicalDocumentId, "unportable_path"> | null {
  const segments = id.split("/");
  if (segments.some((segment) => segment !== segment.trim())) return "segment_whitespace";
  if (segments.some((segment) => FORMAT_AT_EDGE.test(segment) || FORMAT_INSIDE.test(segment))) return "format_character";
  if (id !== id.normalize("NFC")) return "not_nfc";
  return null;
}

/** Apply extraction rules only to new documents. Existing references retain their spelling rules. */
export function nonCanonicalDocumentId(id: string): NonCanonicalDocumentId | null {
  const spelling = nonCanonicalSpelling(id);
  if (spelling) return spelling;
  // Test the extracted file name, including the extension. The manifest also occupies
  // its root path as a file, so that name cannot be an ancestor of a document.
  const path = `${id}.md`;
  const parts = path.split("/");
  if (foldPath(parts[0]!) === EXPORT_MANIFEST || parts.some((part) => unsafeEntrySegment(part) !== null)
    || new TextEncoder().encode(path).length > 0xffff) return "unportable_path";
  return null;
}

/**
 * Refuse a NEW document id outside its canonical spelling (see {@link nonCanonicalDocumentId}).
 * Callers apply this only where a document is about to be created; existing ids stay readable,
 * writable and deletable. `exists` reports whether the suggested spelling is already a document,
 * so the refusal never steers a create onto it.
 */
export function assertCanonicalNewDocumentId(id: ConceptId, exists: (candidate: ConceptId) => boolean = () => false): void {
  const why = nonCanonicalDocumentId(id);
  if (why === null) return;
  const suggested = suggestCanonicalDocumentId(id);
  throw new NonCanonicalDocumentIdError(id, why, suggested === undefined ? undefined : { id: suggested, exists: exists(suggested) });
}

/**
 * Clean `text` toward the canonical spelling: NFC, no format characters except interior joiners,
 * and no whitespace or format character at a segment edge. Canonical text is returned unchanged.
 */
export function canonicalizeIdText(text: string): string {
  return text
    .normalize("NFC")
    .split("/")
    .map((segment) => trimIdEdge(trimIdEdge(segment).replace(/(?![\u200c\u200d])\p{Cf}/gu, "")))
    .join("/");
}

const ID_EDGE_CHAR = /^[\s\p{Cf}]$/u;

/** Trim whitespace and format characters from both ends in linear time (no backtracking regex). */
function trimIdEdge(segment: string): string {
  const chars = Array.from(segment);
  let start = 0;
  let end = chars.length;
  while (start < end && ID_EDGE_CHAR.test(chars[start]!)) start += 1;
  while (end > start && ID_EDGE_CHAR.test(chars[end - 1]!)) end -= 1;
  return chars.slice(start, end).join("");
}

/** A canonical, safe spelling of `id`, or undefined when cleaning it leaves no usable id. */
export function suggestCanonicalDocumentId(id: string): string | undefined {
  const candidate = canonicalizeIdText(id);
  if (candidate === id || nonCanonicalDocumentId(candidate) !== null) return undefined;
  try {
    assertSafeConceptId(candidate);
  } catch {
    return undefined;
  }
  return isReservedFile(pathFromConceptId(candidate)) ? undefined : candidate;
}

/**
 * Guard a blob key before it is joined onto the bundle root for a filesystem read or
 * write. Same traversal/absolute-escape shape as {@link assertSafeConceptId}, PLUS
 * three blob-specific rejections so the blob and concept-document namespaces stay
 * disjoint in both directions:
 *   - ANY segment ending in `.md`, checked CASE-INSENSITIVELY (`report.MD` would collide
 *     with `report.md` on a case-insensitive filesystem such as APFS, silently bypassing
 *     concept-doc CAS and getting ingested as a doc by the next bundle walk) — not just
 *     the FINAL segment: a key like `report.md/attachment.png` would otherwise pass (its
 *     final segment is `attachment.png`) while creating an on-disk DIRECTORY literally
 *     named `report.md`, which collides with — and blocks — any future concept doc write
 *     to id `report` (`pathFromConceptId("report")` targets that exact path as a FILE).
 *     This also covers the two reserved filenames (`index.md`/`log.md`), which always
 *     carry that extension, at any depth.
 *   - any dot-prefixed path segment (invisible to the concept walk by convention, and
 *     the exact shape `FilesystemBackend.atomicWrite`'s own temp files use — a blob key
 *     must never collide with that).
 *   - a trailing-slash / empty final segment (a blob key must name a file, not a dir).
 * Applies to EVERY blob operation — read and exists included, not just write — so a
 * probing `readBlob`/`existsBlob` can't be used to bypass the guard writes enforce.
 *
 * Note (raw-vs-normalized storage): like a {@link ConceptId}, the key's non-extension
 * segments are stored VERBATIM (case preserved, no other normalization) — this mirrors
 * the engine's pre-existing concept-id behavior (an id's casing/spelling is exactly what
 * the caller wrote) rather than introducing a NEW normalization rule just for blobs.
 */
export function assertSafeBlobKey(key: string): void {
  if (typeof key !== "string" || key.trim() === "") {
    throw new InvalidInputError("Blob key must be a non-empty string.");
  }
  assertPortablePath(key, "Blob key");
  const segments = key.split("/");
  if (segments.some((seg) => seg.startsWith("."))) {
    throw new InvalidInputError(`Blob key must not contain dot-prefixed segments: '${key}'.`);
  }
  if (segments.some((seg) => seg.toLowerCase().endsWith(".md"))) {
    throw new InvalidInputError(
      `Blob key '${key}' has a path segment ending in '.md' (checked case-insensitively, at ` +
        `any depth), which collides with the concept-document namespace — write it as a doc ` +
        `instead.`,
    );
  }
}

/**
 * Guard a reserved-file directory (the `dir` argument to `readReserved`/`writeReserved`,
 * where `""` denotes the bundle root) against path traversal / absolute escape before it
 * is joined onto the bundle root. Unlike {@link assertSafeConceptId}, an empty string IS
 * valid here (it means "the bundle root itself"). Other spellings must be canonical;
 * aliases are rejected rather than silently normalized.
 */
export function assertSafeReservedDir(dir: string): void {
  if (typeof dir !== "string") {
    throw new InvalidInputError("Reserved-file directory must be a string.");
  }
  if (dir !== "") assertPortablePath(dir, "Reserved-file directory");
}

/** Drops every trailing `/`. Scanned rather than `/\/+$/`-replaced, whose unanchored start backtracks quadratically on long slash runs. */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}
