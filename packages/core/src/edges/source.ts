/**
 * The seam a store implements so link reads can be answered from it. One source is one bundle at
 * one snapshot for its whole life: reads written on it (a relationship page makes several calls)
 * rely on every call answering from the same state.
 *
 * A source seeks authored link occurrences by their source, their target and their text, and names
 * the documents that are graph nodes. The reads built on it (Core's `findEdges` and
 * `relationshipPage`, the graph) are written once, so two sources that answer the same rows for
 * the same folder give byte-identical results.
 * `@superbee/core/edge-harness` holds the rows every source must answer.
 */
import type { Link } from "../types.js";

/** Ids matched exactly, and prefixes ending in `/` matched as a string prefix. */
export interface EdgeFacetV1 {
  readonly ids: readonly string[];
  readonly prefixes: readonly string[];
}

/** A row matches every facet given; a facet matches when any of its ids or prefixes does, so an
 * empty facet matches nothing. `text` is the link text, exactly. */
export interface EdgeSelectionV1 {
  readonly from?: EdgeFacetV1;
  readonly to?: EdgeFacetV1;
  readonly text?: string;
}

/**
 * A row's place in a source's order: the document it was written in and its written position
 * there. `ordinal` is the source's own (it increases in written order within one document, and two
 * sources may number the same document differently), so a position is handed back only to the
 * source that answered it.
 */
export interface EdgePositionV1 {
  readonly from: string;
  /** A non-negative integer. */
  readonly ordinal: number;
}

/**
 * A source's answer. `ready`: the matching occurrences, grouped by `from` in code point order (UTF-8
 * byte order, an index's sort order) and in written order within one document; `more` when over
 * `limit` rows match, and then `edges` is exactly the first `limit` of them in that order, and
 * `next` the position of the last of them (absent when `limit` is 0). `pending`: the source does
 * not yet cover the bundle; `uninstalled`: the bundle has no link index. Never a partial answer.
 */
export type EdgeReadV1 =
  | {
      readonly status: "ready";
      readonly edges: readonly Link[];
      readonly more: boolean;
      /** With `more`: pass it as `after` to read the rows that follow. */
      readonly next?: EdgePositionV1;
    }
  | { readonly status: "pending" | "uninstalled" };

/** A graph node: a document whose links count (in OKF 0.3, only a document with a `type`). */
export interface EdgeHeadV1 {
  readonly id: string;
  /** The trimmed `title`, or null when the document has none. */
  readonly title: string | null;
  /** The trimmed `type`, or null when the document has none. */
  readonly type: string | null;
}

export type EdgeHeadsReadV1 =
  | { readonly status: "ready"; readonly heads: ReadonlyMap<string, EdgeHeadV1> }
  | { readonly status: "pending" | "uninstalled" };

/** A document a walk reached, and the one link that reached it. */
export interface EdgeStepV1 {
  readonly id: string;
  /** The trimmed `title`, or null, as its head carries it. */
  readonly title: string | null;
  /** The trimmed `type`, or null, as its head carries it. */
  readonly type: string | null;
  /** How many links from a start: 1 for a start's neighbor. */
  readonly hop: number;
  /** `outgoing`: `link` was written in the document reached before this one (`link.to` is this
   * one); `incoming`: written in this one, to it (`link.from` is this one, a backlink). */
  readonly direction: "outgoing" | "incoming";
  /** The link, as `edges` answers it. The other end is a start or a step listed before this one. */
  readonly link: Link;
}

/** A walk's answer: `ready` with the documents reached in walk order, `more` when the walk reached
 * more than its limit within its hops (then `steps` is exactly the first `limit`); otherwise as
 * {@link EdgeReadV1}. Never a partial answer. */
export type EdgeWalkReadV1 =
  | { readonly status: "ready"; readonly steps: readonly EdgeStepV1[]; readonly more: boolean }
  | { readonly status: "pending" | "uninstalled" };

export interface EdgeSource {
  /**
   * The link occurrences matching `selection`, at most `limit` of them (every one when absent). A
   * link counts as its edition counts it: before OKF 0.3 every body link, to a missing document
   * too; in OKF 0.3 only links between nodes, path fields included. `okf://` links across bundles
   * are not rows (an `okf:` href without `//` resolves as a local path, and is). Self links and
   * repeated links are rows, each occurrence its own.
   *
   * With `after`, only the rows past that position: written in a document whose id sorts after
   * `after.from` in code points, or in `after.from` itself at a greater ordinal. `after` is a
   * `next` this source answered, or any position: one whose `from` holds no row skips to the next
   * document. A malformed `after` or `limit` throws a `TypeError`.
   */
  edges(selection: EdgeSelectionV1, limit?: number, after?: EdgePositionV1): Promise<EdgeReadV1>;
  /** The nodes among `ids`; an id that is no node is absent from the map. */
  heads(ids: readonly string[]): Promise<EdgeHeadsReadV1>;
  /**
   * The nodes within `hops` links of `start`, following links both ways, breadth first, each node
   * once, at most `limit` of them (starts not counted). Only links between nodes are followed, so a
   * link to a missing document, a self link and a link across bundles never are. A start that is no
   * node is left out; a repeated start counts once.
   *
   * The order is exact, so every source answers the same steps. Starts are ranked as given. Hop
   * `h` holds every node not reached before it that one link joins to a node of hop `h - 1`. Each
   * is reached by its least candidate link, by: the rank of the node it is reached from; `outgoing`
   * before `incoming`; then the link's written position in its own document. Hop `h` is ordered by
   * that rank, that direction, then the node id in code points, and ranked in that order for hop
   * `h + 1`. Steps run hop by hop. A source that cannot hold one state across hops may answer
   * different hops from different states.
   */
  walk(start: readonly string[], hops: number, limit: number): Promise<EdgeWalkReadV1>;
}
