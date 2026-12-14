/**
 * Bundle identity and the `docs/dependencies` declaration.
 *
 * A bundle names the other bundles it links into in ONE committed document, `docs/dependencies`
 * (type `Bundle Dependencies`). Each entry maps a local alias (the `<alias>` in
 * `okf://<alias>/<path>.md`) to the target's portable `bundle_id`, plus optional `source`, `pin`
 * and `path`. A target confirms its own identity with `bundle_id` in its `docs/bundle` document.
 *
 * Pure and browser-safe: no `node:*` import, no I/O. Consumers read the documents through their
 * own backend and hand them here.
 */

import { InvalidInputError } from "./errors.js";
import { okfValuesEqual } from "./okf-authored-values.js";
import type { Frontmatter, OkfDocument } from "./types.js";
import type { ValidationWarning } from "./validation.js";

// ── Bundle identity ─────────────────────────────────────────────────────────

// A portable bundle id: lower-case letters and digits joined by `.`, `_` or `-`, starting with a
// letter, at most 128 characters. The one rule hosted `checkout`, `export` and `publish` accept an
// id by, and the one a printed `checkout <id>` command is emitted for: an id it rejects (one
// starting with `-` would read as an option) never appears in a command.
const BUNDLE_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

const BUNDLE_ID_MAX_LENGTH = 128;

/** True when `id` is a portable bundle id (the hosted bundle-id grammar). */
export function isHostedBundleId(id: string): boolean {
  return id.length <= BUNDLE_ID_MAX_LENGTH && BUNDLE_ID.test(id);
}

/**
 * The well-known concept id carrying a bundle's explicit display name and portable id. NOT the
 * bundle-root `index.md` — OKF §3.1 reserves that file's frontmatter solely for `okf_version`, so
 * the name needs its own small doc.
 */
export const BUNDLE_NAME_DOC_ID = "docs/bundle";

/**
 * The ownership marker: `docs/bundle` speaks for the bundle ONLY when it carries exactly this
 * `type`. A `docs/bundle` doc of any other type is an ordinary document and is ignored, so an
 * unrelated pre-existing doc is never appropriated as the bundle's name or id.
 */
export const BUNDLE_NAME_DOC_TYPE = "Bundle Name";

function namesBundle(fields: Frontmatter): boolean {
  return typeof fields.type === "string" && fields.type.trim() === BUNDLE_NAME_DOC_TYPE;
}

/**
 * The bundle's self-declared portable id: `bundle_id` in `docs/bundle` under the marker type, when
 * it satisfies {@link isHostedBundleId}. Anything else (absent doc, other type, missing or
 * malformed id) is `undefined`; the caller decides what a bundle without a declared id means.
 */
export function declaredBundleId(doc: OkfDocument | null | undefined): string | undefined {
  if (!doc || doc.id !== BUNDLE_NAME_DOC_ID) return undefined;
  if (!namesBundle(doc.frontmatter)) return undefined;
  const id = doc.frontmatter.bundle_id;
  return typeof id === "string" && isHostedBundleId(id) ? id : undefined;
}

export type BundleIdRefusal =
  /** A new declaration must use the portable bundle id grammar. */
  | { reason: "invalid_bundle_id" }
  /** `docs/bundle` exists with another type, so it does not name this bundle. */
  | { reason: "not_bundle_name_doc"; type: unknown }
  /** The bundle already declares a different `bundle_id`, and replacing it was not asked for. */
  | { reason: "bundle_id_differs"; current: unknown; requested: string };

/** A `bundle_id` declaration the engine refuses. `refusal` carries the reason and its facts. */
export class BundleIdRefusedError extends InvalidInputError {
  readonly reason: BundleIdRefusal["reason"];
  readonly refusal: BundleIdRefusal;
  constructor(refusal: BundleIdRefusal) {
    super(refusal.reason === "invalid_bundle_id"
      ? "Use a portable bundle id: lower-case letters and digits joined by '.', '_' or '-', starting with a letter, at most 128 characters."
      : refusal.reason === "not_bundle_name_doc"
        ? `${BUNDLE_NAME_DOC_ID} exists with type ${JSON.stringify(refusal.type ?? null)}, so it does not name this bundle.`
        : `This bundle already declares bundle_id ${JSON.stringify(refusal.current)}; links other bundles resolve against it stop resolving if it changes.`);
    this.name = "BundleIdRefusedError";
    this.reason = refusal.reason;
    this.refusal = refusal;
  }
}

/** Only a portable id establishes identity. A malformed legacy value can be repaired in place. */
function assertDeclaration(existing: OkfDocument | undefined, requested: unknown): void {
  if (existing && !namesBundle(existing.frontmatter)) {
    throw new BundleIdRefusedError({ reason: "not_bundle_name_doc", type: existing.frontmatter.type });
  }
  const current = declaredBundleId(existing);
  if (current !== undefined && current !== requested) {
    throw new BundleIdRefusedError({ reason: "bundle_id_differs", current, requested: typeof requested === "string" ? requested : "" });
  }
  if (typeof requested !== "string" || !isHostedBundleId(requested)) {
    throw new BundleIdRefusedError({ reason: "invalid_bundle_id" });
  }
}

/** A generic write may preserve a legacy field, but only a valid declaration may introduce or change it. */
export function assertBundleNameDocument(existing: OkfDocument | undefined, candidate: OkfDocument): void {
  const requested = namesBundle(candidate.frontmatter) ? candidate.frontmatter.bundle_id : undefined;
  const previous = existing && namesBundle(existing.frontmatter) ? existing.frontmatter.bundle_id : undefined;
  if (okfValuesEqual(previous, requested)) return;
  assertDeclaration(existing, requested);
}

/** Declare the bundle's id, keeping the document's other fields and body. */
export function bundleIdDeclaration(existing: OkfDocument | undefined, bundleId: string): { frontmatter: Frontmatter; body: string } {
  assertDeclaration(existing, bundleId);
  const fields = existing?.frontmatter ?? { type: BUNDLE_NAME_DOC_TYPE };
  return { frontmatter: { ...fields, bundle_id: bundleId }, body: existing?.body ?? "" };
}

// ── docs/dependencies ───────────────────────────────────────────────────────

export const DEPENDENCIES_DOC_ID = "docs/dependencies";
export const DEPENDENCIES_DOC_TYPE = "Bundle Dependencies";

/** The alias grammar shared by `okf://<alias>/…` hrefs, dependency keys and qualified Kind targets. */
export const BUNDLE_ALIAS = /^[a-z][a-z0-9-]{0,62}$/;

export function isBundleAlias(alias: string): boolean {
  return BUNDLE_ALIAS.test(alias);
}

/**
 * A dependency pin. Hex is lower-case only; an upper-case pin is rejected (`DEP_PIN`) rather than
 * folded, so the declaration is the exact string git and a host compare. A `commit` pin (7-40 hex) is checked by an injected `PinCheck` against the
 * bound copy's subtree. A `digest` pin (`sha256:<64 hex>`) parses, but only a hosted resolver can
 * verify it; a local resolver fails it closed.
 */
export type DependencyPin =
  | { kind: "commit"; value: string }
  | { kind: "digest"; value: string };

export interface DependencyEntry {
  alias: string;
  bundle_id: string;
  /** Where to get the bundle (git URL or `hosted:<host>/<bundle_id>`). Informational only. */
  source?: string;
  pin?: DependencyPin;
  /** Relative to the declaring bundle's root; used only by an explicit `--with-deps`. */
  path?: string;
}

/** Alias -> entry. A Map, so an alias such as `constructor` can never hit an inherited property. */
export type DependencyMap = ReadonlyMap<string, DependencyEntry>;

export type DependencyProblemCode =
  | "DEP_TYPE"
  | "DEP_SHAPE"
  | "DEP_ALIAS"
  | "DEP_BUNDLE_ID"
  | "DEP_PIN"
  | "DEP_PATH_ABSOLUTE"
  | "DEP_DUPLICATE_BUNDLE"
  | "DEP_SELF"
  | "DEP_UNKNOWN_KEY"
  | "DEP_RESERVED_KEY";

export interface DependencyProblem {
  code: DependencyProblemCode;
  alias?: string;
  detail: string;
}

export interface ParsedDependencies {
  dependencies: DependencyMap;
  problems: DependencyProblem[];
  /**
   * Aliases that are declared but whose entry was dropped, with the code that dropped it, so a
   * link under one can say "declared but rejected" instead of "not declared".
   */
  rejected: ReadonlyMap<string, DependencyProblemCode>;
}

export interface ParseDependenciesOptions {
  /** The declaring bundle's own id; an entry naming it is `DEP_SELF`. */
  selfBundleId?: string;
}

const KNOWN_KEYS = new Set(["bundle_id", "source", "pin", "path"]);
/** Reserved for recipe dependencies, which will reuse this declaration. */
const RESERVED_KEYS = new Set(["use", "version", "channel"]);

const COMMIT_PIN = /^[0-9a-f]{7,40}$/;
const DIGEST_PIN = /^sha256:[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/**
 * Absolute under POSIX or win32 rules, or carrying a backslash. Pure string checks (no
 * `node:path`) so the verdict is the same on every host: `/x`, `\x`, `\\server\share`, `C:\x`,
 * `C:/x` and the drive-relative `C:x` are all refused.
 */
export function isNonPortableDependencyPath(value: string): boolean {
  return value.startsWith("/") || value.includes("\\") || /^[A-Za-z]:/.test(value);
}

function parsePin(value: unknown): DependencyPin | null {
  if (typeof value !== "string") return null;
  if (COMMIT_PIN.test(value)) return { kind: "commit", value };
  if (DIGEST_PIN.test(value)) return { kind: "digest", value };
  return null;
}

/**
 * Parse `docs/dependencies`. Never throws: every defect is a problem, and an entry whose alias,
 * `bundle_id` or `pin` is unusable is dropped (fail closed: a link under it reads as
 * `unknown_alias`, never as resolved against the wrong copy). An unusable `source` or `path` drops
 * only that field. Unknown and reserved keys are reported and the entry is kept.
 */
export function parseDependencies(
  doc: OkfDocument | null | undefined,
  options: ParseDependenciesOptions = {},
): ParsedDependencies {
  const dependencies = new Map<string, DependencyEntry>();
  const problems: DependencyProblem[] = [];
  const rejected = new Map<string, DependencyProblemCode>();
  const result = (): ParsedDependencies => ({ dependencies, problems, rejected });
  const reject = (alias: string, code: DependencyProblemCode, detail: string): void => {
    problems.push({ code, alias, detail });
    rejected.set(alias, code);
  };
  if (!doc) return result();

  const type = doc.frontmatter.type;
  if (typeof type !== "string" || type.trim() !== DEPENDENCIES_DOC_TYPE) {
    problems.push({ code: "DEP_TYPE", detail: `type must be '${DEPENDENCIES_DOC_TYPE}'` });
    return result();
  }
  const declared = doc.frontmatter.dependencies;
  if (declared === undefined || declared === null) return result();
  if (!isRecord(declared)) {
    problems.push({ code: "DEP_SHAPE", detail: "dependencies must be a mapping of alias to entry" });
    return result();
  }

  const aliasByBundle = new Map<string, string>();
  for (const [alias, raw] of Object.entries(declared)) {
    if (!isBundleAlias(alias)) {
      problems.push({ code: "DEP_ALIAS", alias, detail: "alias must match ^[a-z][a-z0-9-]{0,62}$" });
      continue;
    }
    if (!isRecord(raw)) {
      reject(alias, "DEP_SHAPE", "entry must be a mapping");
      continue;
    }

    const bundleId = raw.bundle_id;
    if (typeof bundleId !== "string" || !isHostedBundleId(bundleId)) {
      reject(alias, "DEP_BUNDLE_ID", "bundle_id is required and must be a portable bundle id");
      continue;
    }

    let pin: DependencyPin | undefined;
    if (raw.pin !== undefined) {
      const parsed = parsePin(raw.pin);
      if (parsed === null) {
        // A YAML scalar such as 1234567 or 3e45678 arrives as a number, so the hint says to quote.
        reject(alias, "DEP_PIN", "pin must be a quoted commit (7-40 lower-case hex) or sha256:<64 lower-case hex>");
        continue;
      }
      pin = parsed;
    }

    if (options.selfBundleId !== undefined && bundleId === options.selfBundleId) {
      reject(alias, "DEP_SELF", `bundle_id '${bundleId}' is this bundle`);
      continue;
    }
    const earlier = aliasByBundle.get(bundleId);
    if (earlier !== undefined) {
      reject(alias, "DEP_DUPLICATE_BUNDLE", `bundle_id '${bundleId}' is already declared as '${earlier}'`);
      continue;
    }

    const entry: DependencyEntry = { alias, bundle_id: bundleId };
    if (raw.source !== undefined) {
      if (typeof raw.source === "string" && raw.source.trim() !== "") entry.source = raw.source;
      else problems.push({ code: "DEP_SHAPE", alias, detail: "source must be a non-empty string" });
    }
    if (pin) entry.pin = pin;
    if (raw.path !== undefined) {
      if (typeof raw.path !== "string" || raw.path.trim() === "") {
        problems.push({ code: "DEP_SHAPE", alias, detail: "path must be a non-empty string" });
      } else if (isNonPortableDependencyPath(raw.path)) {
        problems.push({ code: "DEP_PATH_ABSOLUTE", alias, detail: "path must be relative to this bundle's root, with '/' separators" });
      } else {
        entry.path = raw.path;
      }
    }
    for (const key of Object.keys(raw)) {
      if (KNOWN_KEYS.has(key)) continue;
      if (RESERVED_KEYS.has(key)) {
        problems.push({ code: "DEP_RESERVED_KEY", alias, detail: `'${key}' is reserved for recipe dependencies` });
      } else {
        problems.push({ code: "DEP_UNKNOWN_KEY", alias, detail: `unknown key '${key}'` });
      }
    }

    aliasByBundle.set(bundleId, alias);
    dependencies.set(alias, entry);
  }
  return result();
}

// ── Declaring a dependency ──────────────────────────────────────────────────

/** Problems a declaration write refuses rather than stores: each one drops the entry or a field. */
const DROPPING = new Set<DependencyProblemCode>([
  "DEP_ALIAS",
  "DEP_SHAPE",
  "DEP_BUNDLE_ID",
  "DEP_PIN",
  "DEP_PATH_ABSOLUTE",
  "DEP_SELF",
  "DEP_DUPLICATE_BUNDLE",
  "DEP_RESERVED_KEY",
]);

/** The keys a declaration sets; every other key in a stored entry is carried as it is. */
const ENTRY_FIELDS: readonly string[] = ["bundle_id", "source", "pin", "path"];

export type DependencyDeclarationRefusal =
  /** The entry as given is unusable on its own; `code` and `detail` are the parser's. */
  | { reason: "entry_invalid"; alias: string; code: DependencyProblemCode; detail: string }
  /** `docs/dependencies` exists with another type. */
  | { reason: "document_type"; type: unknown }
  /** `docs/dependencies`'s `dependencies` field is not a mapping. */
  | { reason: "document_shape" }
  /** The alias is declared with a different entry, and replacing it was not asked for. */
  | { reason: "alias_exists"; alias: string; current: unknown }
  /**
   * The write would introduce a problem the parser drops. `alias` is the one being declared;
   * `problemAlias` is the entry the problem names, which may be another one (a duplicate bundle).
   */
  | { reason: "problem_introduced"; alias: string; problemAlias: string; code: DependencyProblemCode; detail: string };

/** A `docs/dependencies` write the engine refuses. `refusal` carries the reason and its facts. */
export class DependencyDeclarationRefusedError extends InvalidInputError {
  readonly reason: DependencyDeclarationRefusal["reason"];
  readonly refusal: DependencyDeclarationRefusal;
  constructor(refusal: DependencyDeclarationRefusal) {
    super(dependencyRefusalMessage(refusal));
    this.name = "DependencyDeclarationRefusedError";
    this.reason = refusal.reason;
    this.refusal = refusal;
  }
}

function dependencyRefusalMessage(refusal: DependencyDeclarationRefusal): string {
  switch (refusal.reason) {
    case "entry_invalid":
    case "problem_introduced":
      return `Cannot declare '${refusal.alias}': ${refusal.detail}`;
    case "document_type":
      return `${DEPENDENCIES_DOC_ID} exists with type ${JSON.stringify(refusal.type ?? null)}; it must be '${DEPENDENCIES_DOC_TYPE}'.`;
    case "document_shape":
      return `${DEPENDENCIES_DOC_ID}'s dependencies field is not a mapping of alias to entry.`;
    case "alias_exists":
      return `'${refusal.alias}' is already declared with a different entry.`;
  }
}

function declarationDoc(frontmatter: Frontmatter): OkfDocument {
  return { id: DEPENDENCIES_DOC_ID, frontmatter, body: "" };
}

function problemKey(p: DependencyProblem): string {
  return `${p.code}\u0000${p.alias ?? ""}\u0000${p.detail}`;
}

/** The stored alias map, refusing a document a declaration write must not appropriate or flatten. */
function declaredDependencyMap(existing: OkfDocument | undefined): Record<string, unknown> {
  if (!existing) return {};
  const type = existing.frontmatter.type;
  if (typeof type !== "string" || type.trim() !== DEPENDENCIES_DOC_TYPE) {
    throw new DependencyDeclarationRefusedError({ reason: "document_type", type });
  }
  const declared = existing.frontmatter.dependencies;
  if (declared === undefined || declared === null) return {};
  if (!isRecord(declared)) throw new DependencyDeclarationRefusedError({ reason: "document_shape" });
  return declared;
}

/**
 * Check one entry on its own, before any bundle is read: the entry `given` under `alias` must parse
 * without being dropped. Refuses with reason `entry_invalid`.
 */
export function assertDependencyEntry(alias: string, given: Record<string, unknown>): void {
  const alone = parseDependencies(declarationDoc({ type: DEPENDENCIES_DOC_TYPE, dependencies: { [alias]: given } }));
  const defect = alone.problems.find((p) => DROPPING.has(p.code));
  if (defect) throw new DependencyDeclarationRefusedError({ reason: "entry_invalid", alias, code: defect.code, detail: defect.detail });
}

export interface DependencyDeclarationResult {
  frontmatter: Frontmatter;
  body: string;
  /** `unchanged` when the stored entry already equals the one given. */
  outcome: "unchanged" | "added" | "replaced";
  /** Problems this write introduces for `alias` that do not drop anything. */
  warnings: ValidationWarning[];
}

/**
 * The `docs/dependencies` document with `alias` declared as `given` (its `bundle_id`, `source`,
 * `pin` and `path`), from the stored one (`undefined` when absent). Every other entry, field and
 * key is kept. Judged by {@link parseDependencies} against what the stored document already
 * reported, so only a problem this write introduces is refused and a defect elsewhere never blocks
 * an unrelated declaration. Refuses a declared alias with a different entry unless `replace`.
 */
export function addDependencyDeclaration(
  existing: OkfDocument | undefined,
  alias: string,
  given: Record<string, unknown>,
  options: { replace?: boolean; selfBundleId?: string } = {},
): DependencyDeclarationResult {
  const map = declaredDependencyMap(existing);
  const previous = Object.hasOwn(map, alias) ? map[alias] : undefined;
  const kept: Record<string, unknown> = {};
  if (isRecord(previous)) {
    for (const [key, value] of Object.entries(previous)) {
      if (!ENTRY_FIELDS.includes(key)) kept[key] = value;
    }
  }
  const entry = { ...given, ...kept };
  if (previous !== undefined && okfValuesEqual(previous, entry)) {
    return { frontmatter: existing!.frontmatter, body: existing!.body, outcome: "unchanged", warnings: [] };
  }
  if (previous !== undefined && !options.replace) {
    throw new DependencyDeclarationRefusedError({ reason: "alias_exists", alias, current: previous });
  }
  const frontmatter: Frontmatter = existing
    ? { ...existing.frontmatter, dependencies: { ...map, [alias]: entry } }
    : { type: DEPENDENCIES_DOC_TYPE, title: "Dependencies", dependencies: { [alias]: entry } };

  const parseOptions = options.selfBundleId === undefined ? {} : { selfBundleId: options.selfBundleId };
  const before = new Set(parseDependencies(existing ?? null, parseOptions).problems.map(problemKey));
  const introduced = parseDependencies(declarationDoc(frontmatter), parseOptions).problems.filter(
    (p) => !before.has(problemKey(p)) || p.alias === alias,
  );
  const refusal = introduced.find((p) => DROPPING.has(p.code));
  if (refusal) {
    throw new DependencyDeclarationRefusedError({
      reason: "problem_introduced",
      alias,
      problemAlias: refusal.alias ?? alias,
      code: refusal.code,
      detail: refusal.detail,
    });
  }
  const warnings = introduced
    .filter((p) => p.alias === alias && !before.has(problemKey(p)))
    .map((p) => ({ code: p.code, message: p.detail, field: "dependencies", severity: "warning" as const }));
  return { frontmatter, body: existing?.body ?? "", outcome: previous === undefined ? "added" : "replaced", warnings };
}

/**
 * Refuse a whole `docs/dependencies` document a write would save (`candidate`) over the stored one
 * (`existing`, `undefined` for a create), as a declaration write refuses one: a declaration over a
 * stored document of another type, a `dependencies` field that is not a mapping, and a problem the
 * parser drops that the stored document did not already have. A candidate of another type
 * declares nothing and passes, so the document can still be retyped or emptied.
 */
export function assertDependencyDocument(
  existing: OkfDocument | undefined,
  candidate: OkfDocument,
  options: { selfBundleId?: string } = {},
): void {
  const type = candidate.frontmatter.type;
  if (typeof type !== "string" || type.trim() !== DEPENDENCIES_DOC_TYPE) return;
  const stored = existing?.frontmatter.type;
  if (existing && (typeof stored !== "string" || stored.trim() !== DEPENDENCIES_DOC_TYPE)) {
    throw new DependencyDeclarationRefusedError({ reason: "document_type", type: stored });
  }
  const declared = candidate.frontmatter.dependencies;
  if (declared !== undefined && declared !== null && !isRecord(declared)) {
    throw new DependencyDeclarationRefusedError({ reason: "document_shape" });
  }
  const parseOptions = options.selfBundleId === undefined ? {} : { selfBundleId: options.selfBundleId };
  const before = new Set(parseDependencies(existing ?? null, parseOptions).problems.map(problemKey));
  const refusal = parseDependencies(candidate, parseOptions).problems.find((p) => DROPPING.has(p.code) && !before.has(problemKey(p)));
  if (refusal) {
    const alias = refusal.alias ?? DEPENDENCIES_DOC_ID;
    throw new DependencyDeclarationRefusedError({ reason: "problem_introduced", alias, problemAlias: alias, code: refusal.code, detail: refusal.detail });
  }
}

/**
 * The stored `docs/dependencies` document without `alias`; `removed` is false (and the document
 * unchanged) when the alias is not declared. Refuses the same document defects as
 * {@link addDependencyDeclaration}.
 */
export function removeDependencyDeclaration(
  existing: OkfDocument,
  alias: string,
): { frontmatter: Frontmatter; body: string; removed: boolean } {
  const map = declaredDependencyMap(existing);
  if (!Object.hasOwn(map, alias)) return { frontmatter: existing.frontmatter, body: existing.body, removed: false };
  const { [alias]: _gone, ...remaining } = map;
  return { frontmatter: { ...existing.frontmatter, dependencies: remaining }, body: existing.body, removed: true };
}
