/**
 * OKF `verified` events and the trust tier consumers derive from them (SPEC 5.2, 5.3).
 *
 * Read side: `verified` is a list of `{ by, at }` events. A producer MAY write a single event as
 * a bare mapping; consumers MUST treat it as a one-element list. Every surface that classifies
 * trust reads through {@link verificationEvents} so the normalization exists exactly once.
 *
 * Write side: {@link appendVerificationEvent} is the one policy that adds an event. It preserves
 * existing events byte-for-byte (including producer extras such as `method`), normalizes a bare
 * mapping into the list it already meant, and refuses to append onto a `verified` value that is
 * not a list of events rather than silently replacing it.
 *
 * Pure and dependency-light on purpose: the browser UI consumes it through the
 * `@superbee/core/verification` subpath without pulling the storage engine.
 */
import { supportsEdition } from "./okf-authoring.js";
import { InvalidInputError, OkfActorError } from "./errors.js";
import { authoredOkfActorForms, isHumanActor, isOkfActor } from "./okf-actor.js";
import { compareCodeUnits } from "./code-unit-order.js";
import { isAbsentOkfValue } from "./okf-authored-values.js";

/** One verification event. Producer extras beyond `by`/`at` are preserved, never interpreted. */
export interface VerificationEvent {
  by: string;
  at?: string;
  [extra: string]: unknown;
}

/** Trust tiers, lowest to highest (SPEC 5.3). */
export type TrustTier = "unverified" | "machine-confirmed" | "human-reviewed";

/** The three tiers in ascending order — the one place a consumer iterates them. */
export const TRUST_TIERS: readonly TrustTier[] = Object.freeze([
  "unverified",
  "machine-confirmed",
  "human-reviewed",
]);

/** The derived projection name surfaces expose (`list --fields trust`, receipts, status counts). */
export const TRUST_TIER_FIELD = "trust";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEvent(value: unknown): value is VerificationEvent {
  return isRecord(value) && typeof value.by === "string" && value.by.trim() !== "";
}

/**
 * The document's verification events as the list the spec defines, or `[]` when the key is absent.
 * A bare `{ by, at }` mapping reads as a one-element list (SPEC 5.2 MUST). Entries that carry no
 * usable `by` cannot name a verifier and therefore cannot raise a tier; they are skipped here, and
 * {@link appendVerificationEvent} refuses to write around them.
 */
export function verificationEvents(frontmatter: Readonly<Record<string, unknown>>): VerificationEvent[] {
  const raw = frontmatter.verified;
  if (raw === undefined || raw === null) return [];
  const entries = Array.isArray(raw) ? raw : [raw];
  return entries.filter(isEvent).map((event) => ({ ...event }));
}

/** OKF 0.3 requires current events. Earlier readers retain their historical behavior. */
export function trustTier(frontmatter: Readonly<Record<string, unknown>>, okfVersion?: string): TrustTier {
  let events = verificationEvents(frontmatter);
  if (okfVersion === "0.3") {
    const generated = frontmatter.generated;
    const clock = isRecord(generated) ? readOkfTimestamp(generated.at) : null;
    if (clock === null && !isAbsentOkfValue(generated)) return "unverified";
    events = events.filter((event) => {
      const at = readOkfTimestamp(event.at);
      return at !== null && (clock === null || compareExactInstants(at, clock) >= 0);
    });
  }
  if (events.length === 0) return "unverified";
  return events.some((event) => isHumanActor(event.by)) ? "human-reviewed" : "machine-confirmed";
}

/** The latest parseable `at` across the events ("how recently" per SPEC 5.2), or `undefined`. */
export function latestVerifiedAt(events: readonly VerificationEvent[], okfVersion?: string): string | undefined {
  let latest: { at: string; instant: ExactInstant } | undefined;
  for (const event of events) {
    const value: unknown = event.at;
    const parsed = okfVersion === "0.3" ? readOkfTimestamp(value) : storedInstant(value);
    if (parsed === null) continue;
    const instant = typeof parsed === "number" ? { ms: parsed, fraction: "" } : parsed;
    const at = typeof value === "string" ? value : new Date(instant.ms).toISOString();
    if (latest === undefined || compareExactInstants(instant, latest.instant) > 0) latest = { at, instant };
  }
  return latest?.at;
}

/** Documents per tier — the one fold `status` and `home` both render. */
export type TrustTierCounts = Record<TrustTier, number>;

export function trustTierCounts(
  docs: Iterable<{ frontmatter: Readonly<Record<string, unknown>> }>,
  okfVersion?: string,
): TrustTierCounts {
  const counts: TrustTierCounts = { unverified: 0, "machine-confirmed": 0, "human-reviewed": 0 };
  for (const doc of docs) counts[trustTier(doc.frontmatter, okfVersion)] += 1;
  return counts;
}

/** Trust summaries are available for a populated bundle with a known trust family. */
export function bundleTrustTierCounts(
  okfVersion: string | null | undefined,
  docs: readonly { frontmatter: Readonly<Record<string, unknown>> }[],
): TrustTierCounts | null {
  if (!supportsEdition("verification", okfVersion) || docs.length === 0) return null;
  return trustTierCounts(docs, okfVersion);
}

/**
 * Strict ISO-8601 instant grammar: calendar date, `T`, time, and a REQUIRED zone designator
 * (`Z`, `±hh`, `±hhmm`, or `±hh:mm`). Fractional seconds optional. Lowercase `t`/`z` accepted as
 * ISO permits.
 */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2})(?:(:?)(\d{2}))?)$/;

/**
 * Parse an instant a verifier supplies, or return `null`. Unlike `Date.parse`, this refuses what
 * a caller did not say: an impossible calendar date (`2026-02-30`, a non-leap `02-29`), an
 * out-of-range time, or a value without a zone designator (which would name a different instant
 * on every host). Read-side consumers stay permissive (see {@link latestVerifiedAt}); this rule
 * guards what gets WRITTEN. Defaults to millisecond truncation; `ceil` compares expiration
 * deadlines against a millisecond clock without expiring before a fractional deadline.
 */
export function parseIsoInstant(raw: string, rounding: "truncate" | "ceil" = "truncate"): number | null {
  return roundedMillis(parseExactInstant(raw, false), rounding);
}

/** OKF 0.3 accepts a date at UTC midnight or an RFC 3339 instant. */
export function parseOkfTimestamp(value: unknown, rounding: "truncate" | "ceil" = "truncate"): number | null {
  return roundedMillis(readOkfTimestamp(value), rounding);
}

function roundedMillis(instant: ExactInstant | null, rounding: "truncate" | "ceil"): number | null {
  if (instant === null) return null;
  return instant.ms + (rounding === "ceil" && instant.fraction !== "" ? 1 : 0);
}

// Store sub-millisecond digits separately to keep equal instants comparable across offsets and
// precision. Dropping trailing zeroes gives the remainder its natural lexicographic order.
type ExactInstant = { ms: number; fraction: string };

function compareExactInstants(first: ExactInstant, second: ExactInstant): number {
  return first.ms - second.ms || compareCodeUnits(first.fraction, second.fraction);
}

function readOkfTimestamp(value: unknown): ExactInstant | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? { ms, fraction: "" } : null;
  }
  if (typeof value !== "string") return null;
  const instant = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  return parseExactInstant(instant, true);
}

function parseExactInstant(raw: string, rfc3339: boolean): ExactInstant | null {
  const match = ISO_INSTANT.exec(raw);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec, frac = "", zulu, sign, oh, offsetColon, om = "0"] = match;
  if (rfc3339 ? !sec || (!zulu && offsetColon !== ":") : frac.length > 9) return null;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(sec ?? "0");
  if (month < 1 || month > 12) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month, 0); // day 0 of the NEXT month = last day of this one
  if (day < 1 || day > probe.getUTCDate()) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (!zulu) {
    const offsetHours = Number(oh);
    const offsetMins = Number(om);
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = (sign === "-" ? -1 : 1) * (offsetHours * 60 + offsetMins);
  }
  const millis = Number(frac.padEnd(3, "0").slice(0, 3));
  const instant = new Date(0);
  instant.setUTCFullYear(year, month - 1, day);
  instant.setUTCHours(hour, minute, second, millis);
  return {
    ms: instant.getTime() - offsetMinutes * 60_000,
    fraction: frac.slice(3).replace(/(?:^|(?<=[1-9]))0+$/, ""),
  };
}

/**
 * The instant a stored `at` denotes, for comparison and "how recently" selection: the strict
 * grammar first (so every spelling the write path accepts resolves identically), then the
 * permissive `Date.parse` for legacy producer spellings the read side must not drop. `null` when
 * neither understands the value.
 */
export function storedInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const strict = parseIsoInstant(value.trim());
  if (strict !== null) return strict;
  const legacy = Date.parse(value);
  return Number.isNaN(legacy) ? null : legacy;
}

export interface AppendVerificationOptions {
  /** The verifier; must satisfy the OKF actor convention (SPEC 7). */
  by: string;
  /** An explicit instant. OKF 0.3 also accepts a date at UTC midnight. */
  at: string;
}

type VerificationAppendResult<F> = F | ({
  [Key in keyof F as Exclude<Key, "verified">]: F[Key];
} & { verified: readonly Record<string, unknown>[] });

/**
 * Append one verification event to the admitted edition's history. An absent key creates a list,
 * a bare mapping becomes its first event, and a list grows by one. Invalid history is refused
 * so existing events remain available for repair.
 *
 * Idempotent: an event that already exists (same `by`, same instant) is already recorded, so the
 * frontmatter is returned as-is and the caller's mutation converges to a no-op — repeating a
 * satisfied verification never manufactures a duplicate confirmation or a new revision.
 */
export function appendVerificationEvent<F extends Readonly<Record<string, unknown>>>(
  frontmatter: F,
  options: AppendVerificationOptions,
  okfVersion?: "0.2",
): F & { verified: VerificationEvent[] };
export function appendVerificationEvent<F extends Readonly<Record<string, unknown>>>(
  frontmatter: F,
  options: AppendVerificationOptions,
  okfVersion: "0.2" | "0.3",
): VerificationAppendResult<F>;
export function appendVerificationEvent<F extends Readonly<Record<string, unknown>>>(
  frontmatter: F,
  options: AppendVerificationOptions,
  okfVersion: "0.2" | "0.3" = "0.2",
): VerificationAppendResult<F> {
  const currentEdition = okfVersion === "0.3";
  if (!isOkfActor(options.by, okfVersion)) {
    throw new OkfActorError(
      options.by,
      `OKF v${okfVersion} verifier '${options.by}' must be ${authoredOkfActorForms(okfVersion)}`,
      okfVersion,
    );
  }
  const instant = typeof options.at === "string"
    ? currentEdition ? readOkfTimestamp(options.at) : parseIsoInstant(options.at)
    : null;
  if (instant === null) {
    throw new InvalidInputError(
      currentEdition
        ? "OKF v0.3 verified.at must be a valid date or RFC 3339 date-time (e.g. 2026-09-07 or 2026-09-07T12:00:00Z)"
        : "OKF v0.2 verified.at must be a real ISO-8601 date-time with a timezone designator (e.g. 2026-09-07T12:00:00Z)",
    );
  }
  const raw = frontmatter.verified;
  let existing: VerificationEvent[];
  if (raw == null || currentEdition && isAbsentOkfValue(raw)) {
    existing = [];
  } else {
    const entries = Array.isArray(raw) ? raw : [raw];
    if (!entries.every(isEvent)) {
      throw new InvalidInputError(
        `OKF v${okfVersion} verified must be a list of { by, at } events (or one bare event) before a verification can be appended`,
      );
    }
    existing = entries;
  }
  // Same resolver as the read side, so any spelling the grammar accepts on write (including an
  // imported `+02` offset) is recognized as the same instant on repeat.
  const alreadyRecorded = existing.some((prior) => {
    if (prior.by !== options.by) return false;
    if (typeof instant === "number") return storedInstant(prior.at) === instant;
    const previous = readOkfTimestamp(prior.at);
    return previous !== null && compareExactInstants(previous, instant) === 0;
  });
  if (alreadyRecorded) return frontmatter;
  const event: VerificationEvent = { by: options.by, at: options.at };
  return { ...frontmatter, verified: [...existing, event] };
}
