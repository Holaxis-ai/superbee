import { InvalidInputError } from "./errors.js";
import { okfValuesEqual } from "./okf-authored-values.js";

/** The editions this build writes. */
const WRITTEN_EDITIONS = ["0.1", "0.2", "0.3"] as const;
type Edition = (typeof WRITTEN_EDITIONS)[number];

/**
 * Which OKF editions each feature supports: the one place that says so. A feature that takes only
 * some editions asks {@link editionSupport}, and a refusal that names the editions it takes words
 * them with {@link supportedEditionsText}, so a message cannot disagree with this list. Every entry
 * names at least one edition: a feature supported on none is removed, not left empty.
 */
export const OKF_EDITION_SUPPORT = {
  /** Writing a document at all. */
  write: WRITTEN_EDITIONS,
  /** Importing documents into a target bundle. */
  import: WRITTEN_EDITIONS,
  /** The record overlay's writes. */
  "record-overlay": WRITTEN_EDITIONS,
  /** Local source runs: binding a feed and keeping its state. */
  "source-runs": WRITTEN_EDITIONS,
  /** Verification events (`verified`) and the trust summary built from them. */
  verification: ["0.2", "0.3"],
  /** The expiry fields `stale_after` and `usage_window`. */
  expiry: ["0.2", "0.3"],
  /** `sources` field actions, and the record overlay's grouped `sources` write. */
  "sources-actions": ["0.2", "0.3"],
  /** List fields a source feed owns, which field actions write. */
  "owned-list-fields": ["0.2", "0.3"],
  /** Creating documents for a source target. */
  "source-target": ["0.2"],
  /** The inventory guard's established root. */
  "inventory-guard": ["0.1", "0.2"],
  /** Governed body delivery, in Core and in the browser. */
  "body-delivery": ["0.1", "0.2"],
  /** The hosted document backend. */
  "hosted-document-backend": ["0.1", "0.2"],
  /** Materializing a portable export into a folder (an export that declares no edition is 0.1). */
  "export-materialize": ["0.1", "0.2"],
  /** Inspecting a recipe declaration retirement. */
  "recipe-retirement": ["0.1", "0.2"],
  /** The consumer preflight inside a retirement inspection; on other editions the result is partial. */
  "recipe-retirement-consumer-preflight": ["0.1", "0.2"],
} as const satisfies Record<string, readonly [Edition, ...Edition[]]>;
export type OkfEditionFeature = keyof typeof OKF_EDITION_SUPPORT;
export type OkfFeatureEdition<F extends OkfEditionFeature> = (typeof OKF_EDITION_SUPPORT)[F][number];

/**
 * Does `feature` support `edition`? "supported"; "unsupported" for an edition this build knows but
 * the feature does not take; "unknown" for any other value, which the write path refuses. The
 * edition is compared exactly as given: resolve an undeclared one first (`readBundleEdition`).
 */
export function editionSupport(feature: OkfEditionFeature, edition: unknown): "supported" | "unsupported" | "unknown" {
  if ((OKF_EDITION_SUPPORT[feature] as readonly unknown[]).includes(edition)) return "supported";
  return (WRITTEN_EDITIONS as readonly unknown[]).includes(edition) ? "unsupported" : "unknown";
}

/** Whether `feature` supports `edition`: {@link editionSupport} is "supported". */
export function supportsEdition<F extends OkfEditionFeature>(feature: F, edition: unknown): edition is OkfFeatureEdition<F> {
  return editionSupport(feature, edition) === "supported";
}

/** The editions `feature` supports, as a refusal names them: "0.1, 0.2 and 0.3", "v0.2 or v0.3". */
export function supportedEditionsText(feature: OkfEditionFeature, join: "and" | "or", prefix: "" | "v" = ""): string {
  const names = OKF_EDITION_SUPPORT[feature].map((edition) => `${prefix}${edition}`);
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} ${join} ${names.at(-1)}`;
}

/** The fields the `expiry` feature owns. */
export const EXPIRY_FIELDS: ReadonlySet<string> = new Set(["stale_after", "usage_window"]);

/** A write that sets `field` on a bundle whose edition does not define it. */
export class EditionUnsupportedFieldError extends InvalidInputError {
  readonly field: string;
  readonly edition: string;
  constructor(field: string, edition: string) {
    super(`'${field}' requires OKF ${supportedEditionsText("expiry", "or", "v")}.`);
    this.name = "EditionUnsupportedFieldError";
    this.field = field;
    this.edition = edition;
  }
}

/**
 * Refuses a candidate that sets or changes an expiry field on an edition without expiry. A value
 * the stored document already has, unchanged, is kept; removing one is allowed. Authoring runs it:
 * the document write operations and field actions. Raw `mutateDocument` does not, so paths that
 * copy documents (import, recipes, record overlay, sync pull) carry the field through as stored.
 */
export function assertExpiryFields(edition: string, candidate: Readonly<Record<string, unknown>>, stored?: Readonly<Record<string, unknown>>): void {
  if (editionSupport("expiry", edition) !== "unsupported") return;
  for (const field of EXPIRY_FIELDS) {
    if (!Object.hasOwn(candidate, field)) continue;
    if (stored && Object.hasOwn(stored, field) && okfValuesEqual(stored[field], candidate[field])) continue;
    throw new EditionUnsupportedFieldError(field, edition);
  }
}

export const SUPPORTED_OKF_AUTHORING_VERSIONS = OKF_EDITION_SUPPORT.write;
// 0.2, unlike init's 0.3: on 0.3, writeDoc after initBundle with no edition is refused (guarded writes only).
export const DEFAULT_OKF_AUTHORING_VERSION = "0.2";
export type OkfAuthoringVersion = (typeof SUPPORTED_OKF_AUTHORING_VERSIONS)[number];
/** The edition of a bundle whose root declares none: no `index.md`, no `okf_version`, or a blank one. */
const UNDECLARED_OKF_EDITION = "0.1";

/**
 * 0.1 when nothing is declared, else the value as written. This is the step 0 edition rule only
 * when given the root reader's output (`okfVersionOfRootIndex`), which has already turned a blank
 * value into none; given a raw frontmatter value it treats an empty or padded string as an edition.
 * Build on `readBundleEdition`, which reads the root and applies this, rather than on this alone.
 */
export function resolveOkfEdition<T extends string>(declared: T | null | undefined): T | "0.1" {
  return declared ?? UNDECLARED_OKF_EDITION;
}
const SUPPORTED_EDITIONS_TEXT = supportedEditionsText("write", "and");
export type OkfDocumentMutationMode = "create-only" | "overwrite" | "patch" | "replace-document";


export function resolveOkfAuthoringVersion(requested?: string): OkfAuthoringVersion {
  const version = requested ?? DEFAULT_OKF_AUTHORING_VERSION;
  if (!supportsEdition("write", version)) {
    throw new InvalidInputError(
      `Unsupported OKF authoring version '${version}'. This build can author ${SUPPORTED_EDITIONS_TEXT}; ` +
        "bundles declaring other versions can still be read or transported.",
    );
  }
  return version;
}

export function assertOkfMutationVersion(
  version: string,
  mode?: OkfDocumentMutationMode | "delete",
  expectedVersion?: string,
): asserts version is OkfAuthoringVersion {
  if (version === "0.3") {
    if (mode === "replace-document" || mode === "delete") {
      if (typeof expectedVersion !== "string" || expectedVersion.length === 0) {
        throw new InvalidInputError("OKF 0.3 replacement and deletion require expectedVersion from an observed document.");
      }
    } else if (mode !== "create-only" && mode !== "patch") {
      throw new InvalidInputError("Unsupported OKF mutation version '0.3' for this operation. Use a guarded create or patch.");
    }
  }
  if (!supportsEdition("write", version)) {
    throw new InvalidInputError(
      `This bundle declares OKF edition '${version}', which this version of Superbee does not know. ` +
        `It can still read the bundle but will not write to it; it writes OKF ${SUPPORTED_EDITIONS_TEXT}.`,
    );
  }
}
