/** Type-only wire shapes, shared with the local operation and listing walker. */
import type { Frontmatter } from "@superbee/core";
import type { HeadsListing } from "@superbee/ui-server/listing";

export type { Frontmatter, HeadsListing };
export type { HeadResult as DocHead } from "@superbee/core/storage";
export type SkippedDoc = HeadsListing["skipped"][number];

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
