/** Browser/Worker-safe parsing for the bundle-root OKF edition marker. */

import { loadBoundedYaml } from "./bounded-yaml.js";
import { FrontmatterRefusedError } from "./errors.js";
import { MalformedDocumentError } from "./frontmatter-contract.js";
import { parseFrontmatter } from "./frontmatter.js";
import { SUPPORTED_OKF_AUTHORING_VERSIONS } from "./okf-authoring.js";
import { splitLeadingFrontmatter } from "./frontmatter-splitter.js";
import type { Frontmatter } from "./types.js";

/**
 * Parse only a leading YAML frontmatter block. This deliberately avoids gray-matter: that package
 * constructs a Node Buffer while parsing even a string, so it cannot execute in a Worker runtime.
 */
export function parseLeadingFrontmatter(raw: string, context?: string): Frontmatter {
  return parseReservedMarkdown(raw, context).frontmatter;
}

/**
 * The OKF edition a bundle-root `index.md` declares, or undefined when it declares none (no key, or
 * an empty or blank value). Throws {@link MalformedDocumentError} for frontmatter that does not
 * parse. Pure, so a caller that already holds the root's text needs no backend to read it.
 */
export function okfVersionOfRootIndex(content: string): string | undefined {
  return okfEditionOfDeclaredValue(parseLeadingFrontmatter(content, "index.md").okf_version);
}

/**
 * {@link okfVersionOfRootIndex} for a stored root record, where a missing record and frontmatter
 * that does not parse both declare no edition.
 */
export function okfVersionOfStoredRoot(index: { content: string } | null | undefined): string | undefined {
  if (!index) return undefined;
  try {
    return okfVersionOfRootIndex(index.content);
  } catch (error) {
    if (error instanceof MalformedDocumentError) return undefined;
    throw error;
  }
}

/**
 * The edition an `okf_version` value names. A string is returned as written. OKF asks producers to
 * quote the value, and readers to be tolerant, so an unquoted YAML number whose text is a known
 * edition (`okf_version: 0.2`) is that edition. Any other present value is returned as its text,
 * which no edition branch matches: it is an unknown edition, never the 0.1 an absent one means.
 */
function okfEditionOfDeclaredValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (typeof value === "number" && (SUPPORTED_OKF_AUTHORING_VERSIONS as readonly string[]).includes(String(value))) return String(value);
  return typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
}

/** Parse a reserved Markdown file using the same metadata rules as the edition reader. */
export function parseReservedMarkdown(raw: string, context?: string): { frontmatter: Frontmatter; body: string } {
  const split = splitLeadingFrontmatter(raw, context);
  if (!("yamlSource" in split)) return { frontmatter: {} as Frontmatter, body: split.body };

  try {
    const parsed = loadBoundedYaml(split.yamlSource);
    if (parsed === undefined || parsed === null) return { frontmatter: {} as Frontmatter, body: split.body };
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("YAML frontmatter must be a mapping");
    }
    return { frontmatter: parsed as Frontmatter, body: split.body };
  } catch (error) {
    if (error instanceof MalformedDocumentError) throw error;
    throw new MalformedDocumentError(context, error);
  }
}

/**
 * Refuse markdown whose leading frontmatter a frontmatter limit refuses, before it is stored as
 * is. Throws {@link FrontmatterRefusedError} carrying the limit's code. Invalid YAML is not refused
 * here: readers of reserved files already treat it as an unreadable marker and fall back.
 */
export function assertStorableFrontmatter(raw: string): void {
  try {
    parseLeadingFrontmatter(raw);
    // Reserved files are also read with the document schema, which keeps timestamps as strings
    // and so measures them differently; refuse whatever either reader would refuse.
    const split = splitLeadingFrontmatter(raw);
    if ("yamlSource" in split) parseFrontmatter(split.yamlSource);
  } catch (error) {
    if (error instanceof MalformedDocumentError && error.code !== "FRONTMATTER_MALFORMED") {
      throw new FrontmatterRefusedError(error.code, error.detail);
    }
    if (!(error instanceof MalformedDocumentError)) throw error;
  }
}
