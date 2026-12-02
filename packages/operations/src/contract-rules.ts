/**
 * The rules and constants of Core's that the contracts carry, copied here so that
 * `@superbee/operations/contracts` imports no Core: a client that only validates and advertises
 * (a browser bundle that may not load Core) can import every contract. `test/contract-rules.test.ts`
 * checks each copy against Core's: the constants for equality, and the concept-id rule by
 * comparing answers over a sweep of ids and by pinning the source text of Core's functions, so an
 * edit to them fails the test and points here.
 */

/**
 * Whether `id` is a safe concept id: Core's `assertSafeConceptId` (`@superbee/core/storage`), as a
 * predicate. Non-empty after trimming; no control character and no drive prefix; no backslash; no
 * empty, `.` or `..` segment; and no segment before the last that ends in `.md`, in any case.
 */
export function isSafeConceptId(id: unknown): id is string {
  if (typeof id !== "string" || id.trim() === "") return false;
  if (/[\u0000-\u001f\u007f]/u.test(id) || /^[a-z]:/i.test(id)) return false;
  if (id.includes("\\")) return false;
  const segments = id.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return !segments.slice(0, -1).some((segment) => segment.toLowerCase().endsWith(".md"));
}

/** Whether `id` is a portable bundle id: Core's `isHostedBundleId` (`@superbee/core/dependencies`).
 * Lower-case letters and digits joined by `.`, `_` or `-`, starting with a letter, at most 128
 * characters. */
export const BUNDLE_ID_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
export function isBundleId(id: string): boolean {
  return id.length <= 128 && BUNDLE_ID_PATTERN.test(id);
}

/** Core's `BUNDLE_SECTIONS` (`@superbee/core/system-documents`). */
export const BUNDLE_SECTIONS = Object.freeze(["documents", "conventions", "views", "superbee"] as const);
export type BundleSection = (typeof BUNDLE_SECTIONS)[number];

/** Core's `TRUST_TIERS` (`@superbee/core/verification`), lowest to highest. */
export const TRUST_TIERS = Object.freeze(["unverified", "machine-confirmed", "human-reviewed"] as const);

/** Core's `SEARCH_LIMITS` (`@superbee/core/search`). */
export const SEARCH_LIMITS = Object.freeze({
  maxQueryBytes: 1_024,
  maxQueryTerms: 16,
  defaultRows: 10,
  maxRows: 50,
  excerptBytes: 512,
  maxFilterBytes: 256,
  maxPrefixBytes: 512,
  maxCursorBytes: 2_048,
  maxFacetValues: 50,
  maxIndexDocuments: 20_000,
  maxIndexSourceBytes: 67_108_864,
  maxTermsPerDocument: 65_536,
  maxTermBytes: 32_768,
  maxEvidenceInstances: 400_000,
} as const);
/** Core's `SEARCH_MATCHES`. */
export const SEARCH_MATCHES = Object.freeze(["auto", "all", "any"] as const);
/** Core's `SEARCH_FACETS`. */
export const SEARCH_FACETS = Object.freeze(["type", "tags"] as const);
/** Core's `SEARCH_MATCH_FIELDS`. */
export const SEARCH_MATCH_FIELDS = Object.freeze(["title", "type", "tag", "description", "id", "body"] as const);
