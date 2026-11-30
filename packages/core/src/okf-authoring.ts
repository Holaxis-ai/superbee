import { InvalidInputError } from "./errors.js";

export const SUPPORTED_OKF_AUTHORING_VERSIONS = ["0.1", "0.2"] as const;
export const DEFAULT_OKF_AUTHORING_VERSION = "0.2";
export type OkfAuthoringVersion = (typeof SUPPORTED_OKF_AUTHORING_VERSIONS)[number];
export type OkfEdition = OkfAuthoringVersion | "0.3";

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

export function assertOkfMutationVersion(version: string): asserts version is OkfAuthoringVersion {
  if (!canAuthor(version)) {
    throw new InvalidInputError(
      `Unsupported OKF mutation version '${version}'. This build can mutate ${SUPPORTED_OKF_AUTHORING_VERSIONS.join(" and ")} bundles.`,
    );
  }
}
