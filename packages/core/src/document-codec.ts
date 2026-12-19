/**
 * Runtime-neutral document bytes for custom storage backends.
 * Uses the same parser and serializer as the Node adapters; no filesystem, default actor,
 * bundle selection, or mutation policy is implied by encoding or decoding a document.
 */
export {
  parseMarkdown,
  parseFrontmatter,
  stringifyDoc,
  stringifyWithData,
  normalizeDocumentBodyForStorage,
  MalformedDocumentError,
} from "./frontmatter.js";
export { isStackExhaustion } from "./stack-exhaustion.js";
export type { ParseDocumentOptions } from "./frontmatter.js";
export { resolveContentType } from "./content-type.js";
export { FrontmatterRefusedError } from "./errors.js";
export { assertStorableFrontmatter } from "./portable-frontmatter.js";
export { captureRemoteFrontmatter, RemoteDocumentValueError } from "./remote-document-codec.js";
export type { Frontmatter, OkfDocument, Version } from "./types.js";

import { blobVersion } from "./versioning.js";
import type { Version } from "./types.js";

/**
 * SHA-256 version of exact bytes, including binary data. Minted by the same pure
 * implementation as every other version token, so one digest owner serves Node and
 * browser runtimes; the async signature is kept for the codec's existing callers.
 */
export async function versionFromBytes(bytes: Uint8Array): Promise<Version> {
  return blobVersion(bytes);
}
