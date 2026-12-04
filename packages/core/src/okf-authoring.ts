import { InvalidInputError } from "./errors.js";

export const SUPPORTED_OKF_AUTHORING_VERSIONS = ["0.1", "0.2", "0.3"] as const;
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
const SUPPORTED_EDITIONS_TEXT = `${SUPPORTED_OKF_AUTHORING_VERSIONS.slice(0, -1).join(", ")} and ${SUPPORTED_OKF_AUTHORING_VERSIONS.at(-1)}`;
export type OkfDocumentMutationMode = "create-only" | "overwrite" | "patch" | "replace-document";

function canAuthor(version: string): version is OkfAuthoringVersion {
  return (SUPPORTED_OKF_AUTHORING_VERSIONS as readonly string[]).includes(version);
}

export function resolveOkfAuthoringVersion(requested?: string): OkfAuthoringVersion {
  const version = requested ?? DEFAULT_OKF_AUTHORING_VERSION;
  if (!canAuthor(version)) {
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
  if (!canAuthor(version)) {
    throw new InvalidInputError(
      `This bundle declares OKF edition '${version}', which this version of Superbee does not know. ` +
        `It can still read the bundle but will not write to it; it writes OKF ${SUPPORTED_EDITIONS_TEXT}.`,
    );
  }
}
