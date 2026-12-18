/**
 * Response shapes for what the launcher, reader and Views bridge consume, hand-written against the
 * `@superbee/operations` reads the `ui` server runs (`documents.query.v1`, `documents.read.v1`,
 * `documents.edges.v1`). `Frontmatter` is the ONE shared type, imported type-only so it is erased
 * at compile time and never pulls `@superbee/core` runtime code into the browser bundle.
 */
import type { Frontmatter } from "@superbee/core";

export type { Frontmatter };

/** One head `documents.query.v1` answers: full frontmatter (never a body), plus its version. */
export interface DocHead {
  id: string;
  version: string;
  frontmatter: Frontmatter;
}

/** A document the server could not list, and why. */
export interface SkippedDoc {
  id: string;
  reason: string;
}

/** Every listed head, plus the documents the listing had to leave out. */
export interface HeadsListing {
  revision?: string;
  modelRevision?: string;
  heads: DocHead[];
  skipped: SkippedDoc[];
}

/** The document `documents.read.v1` answers (its version travels beside it). */
export interface ReadDocResponse {
  id: string;
  frontmatter: Frontmatter;
  body: string;
}

/** One row `documents.edges.v1` answers: one authored link. */
export interface Edge {
  from: string;
  to: string;
  text: string;
}

/** The `ui` server's JSON error envelope. */
export interface WireErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

// NOTE: no kind-specific enum here — this module stays GENERIC wire shapes only. Any kind/enum
// interpretation (e.g. a page bucketing tasks by status) is the consuming page's own concern,
// read off `DocHead.frontmatter`; the shell never bakes in a kind here.
