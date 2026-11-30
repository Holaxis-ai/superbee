import { InvalidInputError } from "./errors.js";

export const SUPPORTED_OKF_AUTHORING_VERSIONS = ["0.1", "0.2", "0.3"] as const;
export const DEFAULT_OKF_AUTHORING_VERSION = "0.2";
export type OkfAuthoringVersion = (typeof SUPPORTED_OKF_AUTHORING_VERSIONS)[number];
export type OkfDocumentMutationMode = "create-only" | "overwrite" | "patch" | "replace-document";

function canAuthor(version: string): version is OkfAuthoringVersion {
  return (SUPPORTED_OKF_AUTHORING_VERSIONS as readonly string[]).includes(version);
}

export function resolveOkfAuthoringVersion(requested?: string): OkfAuthoringVersion {
  const version = requested ?? DEFAULT_OKF_AUTHORING_VERSION;
  if (!canAuthor(version)) {
    throw new InvalidInputError(
      `Unsupported OKF authoring version '${version}'. This build can author ${SUPPORTED_OKF_AUTHORING_VERSIONS.join(" and ")}; ` +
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
      `Unsupported OKF mutation version '${version}'. This build can mutate ${SUPPORTED_OKF_AUTHORING_VERSIONS.join(" and ")} bundles.`,
    );
  }
}
