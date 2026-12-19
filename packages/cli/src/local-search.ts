// Local search for every CLI door over a bundle folder: `superbee search`, the View workspace's
// search and `op run documents.search.v1`. One source serves all three: Core's search index kept
// on disk in the person's private state, falling back to Core's in-memory source only when that
// index cannot be used here. No corpus size chooses between the two. The same file answers the
// local link reads (`link show`, `link list` and the link operations), with the same fallback.
//
// The index is derived state: one SQLite file per bundle folder (and per index build, through
// `localSearchIndexFileKey()`), under `<state root>/search-index/`. Private state and bundle content
// stay physically disjoint: the file is never written inside the bundle, and Core refuses a path
// that would be.
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { foldPath, type Bundle, type Link } from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import type { EdgeSource } from "@superbee/core/edges";
import { edgeSourceFromBackend, type QueryOptions } from "@superbee/core/engine";
import {
  SearchBroadQueryError,
  SearchLimitError,
  searchSourceFromBackend,
  type SearchSource,
  type SearchStopV1,
} from "@superbee/core/search";
import {
  LocalSearchIndexUnavailableError,
  localSearchIndexFileKey,
  openLocalSearchIndex,
  localCatalogProjection,
  type LocalSearchIndexV1,
} from "@superbee/core/search-index";
import type { StorageBackend } from "@superbee/core/storage";

import { assertBundleOutsidePrivateState } from "./private-state-bundle-boundary.js";
import { CliError } from "./errors.js";
import {
  ensureUserStateRoot,
  privateStateEntryIsSafe,
  userStatePathDisplay,
  userStateWriteRefusal,
  type UserStateInput,
} from "./user-state.js";

/** The folder under the private state root that holds one index file per bundle folder. */
export const SEARCH_INDEX_DIR_NAME = "search-index";

/** A first build over at least this many documents is announced, so it does not look hung. The
 * board's 7,750 documents take about 7.5 s; a thousand take about one second. */
export const SEARCH_INDEX_BUILD_NOTICE_DOCUMENTS = 1_000;

/**
 * The in-memory fallback's corpus is over Core's in-memory bounds. Still a `SearchLimitError`, so
 * an operation answers `result_too_large`; its message says the bundle is too large for in-memory
 * search and why the disk index was not used. No change to the query can fix it.
 */
export class SearchCorpusTooLargeError extends SearchLimitError {
  readonly indexReason: string;
  /** The fix for what kept the index from being used, when there is one (such as the state
   * root's own guidance). */
  readonly help?: string;

  constructor(limit: SearchLimitError, unavailable: IndexUnavailable) {
    super(
      limit.limit,
      limit.max,
      limit.actual,
      `This bundle is too large for in-memory search (over its ${limit.limit} limit of ${limit.max}). ` +
        `The on-disk search index was not used: ${unavailable.message}`,
    );
    this.name = "SearchCorpusTooLargeError";
    this.indexReason = unavailable.reason;
    if (unavailable.help !== undefined) this.help = unavailable.help;
  }
}

/** Why the disk index was not used: Core's reason, or the private state root's own refusal with
 * its guidance. Messages name state paths only as the state root's own refusals display them. */
export interface IndexUnavailable {
  readonly reason: string;
  readonly message: string;
  readonly help?: string;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** A refusal from the private state root keeps its own reason and fix; any other failure there is
 * named by its error code. */
function stateRootUnavailable(error: unknown, home: UserStateInput): IndexUnavailable {
  const refusal = error instanceof CliError ? error : userStateWriteRefusal(error, home);
  if (refusal !== null) {
    const reason = refusal.details?.reason;
    return {
      reason: typeof reason === "string" ? reason : "state_root_unusable",
      message: oneLine(refusal.message),
      ...(refusal.help === undefined ? {} : { help: oneLine(refusal.help) }),
    };
  }
  // `setup harden-state` repairs the state root and its marker; a loose or foreign search-index
  // folder below an already private root is derived state, so the fix is to remove it.
  if (error instanceof SearchIndexFolderNotPrivate)
    return {
      reason: "search_index_not_private",
      message: `${error.display} is not a private directory owned by you`,
      help: `delete ${error.display} (it is derived and rebuilt on the next search)`,
    };
  // A filesystem error's own text names absolute paths, so only its code is shown; the state
  // root's guards throw plain errors whose text names no path.
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const cause = typeof code === "string" ? ` (${code})` : error instanceof Error ? `: ${oneLine(error.message)}` : "";
  return { reason: "index-unusable", message: `Superbee's private state could not hold the search index${cause}.` };
}

/** Core's refusal, with the cause's code when the file could not be written. */
function coreUnavailable(error: LocalSearchIndexUnavailableError, home: UserStateInput): IndexUnavailable {
  if (error.reason === "index-unusable" && error.cause !== undefined) {
    const refusal = userStateWriteRefusal(error.cause, home);
    if (refusal !== null) return stateRootUnavailable(refusal, home);
    const code = (error.cause as NodeJS.ErrnoException).code;
    if (typeof code === "string") return { reason: error.reason, message: `${error.message} (${code})` };
  }
  return { reason: error.reason, message: error.message };
}

class SearchIndexFolderNotPrivate extends Error {
  readonly display: string;

  constructor(display: string) {
    super(`${display} is not a private directory`);
    this.display = display;
  }
}

export interface LocalSearchDeps {
  /** Whose private state root holds the index; the person's home by default. */
  readonly home?: UserStateInput;
  /** Where the one-line notes go; stderr by default. Never stdout. */
  readonly stderr?: (text: string) => void;
  /** Opens the index; Core's by default. A seam for tests. */
  readonly openIndex?: typeof openLocalSearchIndex;
  /** A first build over at least this many documents is announced; a seam for tests. */
  readonly buildNoticeDocuments?: number;
}

/** The index file for `bundleRoot`: its real folder path (case-folded where the filesystem folds
 * case) hashed, plus the key of the index build, so two bundles, two tool versions or two Node
 * versions never share a file. */
export async function searchIndexPath(stateRoot: string, bundleRoot: string): Promise<string> {
  const real = await realpath(bundleRoot);
  const identity = process.platform === "darwin" || process.platform === "win32" ? foldPath(real) : real;
  const folder = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32);
  return path.join(stateRoot, SEARCH_INDEX_DIR_NAME, `${folder}-${localSearchIndexFileKey()}.sqlite`);
}

async function privateIndexPath(root: string, home: UserStateInput): Promise<string> {
  try {
    assertBundleOutsidePrivateState(root, home);
    const stateRoot = await ensureUserStateRoot(home);
    const indexPath = await searchIndexPath(stateRoot, root);
    const folder = path.dirname(indexPath);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!privateStateEntryIsSafe(await lstat(folder), "directory", home))
      throw new SearchIndexFolderNotPrivate(userStatePathDisplay(home, folder));
    const file = await lstat(indexPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (file && (!privateStateEntryIsSafe(file, "file", home) || file.nlink !== 1))
      throw new Error("Invalid private index file");
    return indexPath;
  } catch (error) {
    throw new StateRootUnusable(stateRootUnavailable(error, home));
  }
}

/** Give each reader its own lazy projection. A shared writer or a second home
 * must never inherit this reader's private state. Guards keep their own reads. */
export function localReader(bundle: Bundle, home?: UserStateInput): Bundle {
  return { ...bundle, backend: localReadStore(backendFor(bundle), home) };
}

export function localReadStore(store: StorageBackend, home: UserStateInput = homedir()): StorageBackend {
  const heads = localCatalogProjection(store, root => privateIndexPath(root, home));
  if (!heads) return store;
  return new Proxy(store, {
    get(target, key) {
      if (key === "queryHeads") return heads;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type Opened = { readonly index: LocalSearchIndexV1 } | { readonly unavailable: IndexUnavailable };

/**
 * The local search of one bundle folder. `source()` answers one search: the disk index when it can,
 * else the in-memory source with one note on stderr per `LocalSearch`. The index opens on the first
 * search and stays open until `close()`; each search still sees the folder as it is now.
 */
export class LocalSearch {
  readonly #bundle: Bundle;
  readonly #deps: LocalSearchDeps;
  #opening: Promise<Opened> | undefined;
  readonly #noted = new Set<"build" | "fallback">();
  /** What the first open serves, which its first-build note names. */
  #purpose: "search" | "links" = "search";

  constructor(bundle: Bundle, deps: LocalSearchDeps = {}) {
    this.#bundle = bundle;
    this.#deps = deps;
  }

  /** A source for one search over `store` (the bundle's own backend by default). */
  source(store: StorageBackend = backendFor(this.#bundle)): SearchSource {
    let answered: SearchSource | undefined;
    return {
      evidence: async (terms, filters, bounds, stop) => {
        answered = undefined;
        const opened = await this.#open(store);
        let unavailable: IndexUnavailable;
        if ("index" in opened) {
          try {
            const batch = await opened.index.evidence(terms, filters, bounds, stop);
            answered = opened.index;
            return batch;
          } catch (error) {
            if (!(error instanceof LocalSearchIndexUnavailableError)) throw error;
            unavailable = coreUnavailable(error, this.#home);
          }
        } else {
          unavailable = opened.unavailable;
        }
        this.#note(
          "fallback",
          `note: the local search index is unavailable (${unavailable.reason}: ${unavailable.message.replace(/\.$/, "")}); searching in memory instead.` +
            `${unavailable.help === undefined ? "" : ` To use the index, ${unavailable.help}.`.replace(/\.\.$/, ".")}\n`,
        );
        const memory = await inMemory(store, stop, unavailable);
        const batch = await memory.evidence(terms, filters, bounds, stop);
        answered = memory;
        return batch;
      },
      text: async (hits) => {
        if (answered === undefined) throw new Error("Search text was asked for before any evidence");
        return answered.text(hits);
      },
    };
  }

  /**
   * The bundle's links for one read over `store`: the disk index's edge source when it can (its
   * first read brings the file up to the folder), else Core's in-memory source with the same kind of
   * note as a search's. Unreadable documents go to `onSkip`, as Core's in-memory read reports them.
   *
   * Another process's refresh between two calls makes the index answer `pending` (its state moved).
   * Then the read moves once to a new source, which refreshes and pins the new state, and asks
   * again; still not ready, it throws. It never answers `pending` as an empty read.
   */
  edges(store: StorageBackend = backendFor(this.#bundle), options: Pick<QueryOptions, "onSkip"> = {}): EdgeSource {
    let chosen: Promise<EdgeSource> | undefined;
    const source = () => (chosen ??= this.#edgeSource(store, options));
    // The skipped documents were reported by the first source; a later one keeps its tolerance only.
    const again = () => (chosen = this.#edgeSource(store, options.onSkip === undefined ? {} : { onSkip: () => {} }));
    const ready = async <T extends { readonly status: string }>(read: (source: EdgeSource) => Promise<T>): Promise<T> => {
      const first = await read(await source());
      if (first.status === "ready") return first;
      const second = await read(await again());
      if (second.status === "ready") return second;
      throw new Error("The local index kept changing while links were read. Read again.");
    };
    return {
      edges: (selection, limit, after) => ready((source) => source.edges(selection, limit, after)),
      heads: (ids) => ready((source) => source.heads(ids)),
      walk: (start, hops, limit) => ready((source) => source.walk(start, hops, limit)),
    };
  }

  async #edgeSource(store: StorageBackend, options: Pick<QueryOptions, "onSkip">): Promise<EdgeSource> {
    const source = await this.#withIndex(store, async (index) => {
      const source = index.edgeSource(options.onSkip === undefined ? {} : { onSkip: options.onSkip });
      // Its first read refreshes the file; an index that cannot be used says so here, before any answer.
      await source.heads([]);
      return source;
    });
    return source ?? edgeSourceFromBackend(store, options);
  }

  /**
   * The links of exactly `documents` (read by the caller) from the disk index, or undefined when
   * it holds anything else or cannot be used here (with the same note): the caller derives them.
   */
  async linksOf(
    store: StorageBackend,
    documents: readonly { readonly id: string; readonly version: string }[],
    okfVersion: string | undefined,
  ): Promise<readonly Link[] | undefined> {
    return this.#withIndex(store, (index) => index.linksOf(documents, okfVersion));
  }

  /** `read` over the disk index, or undefined with one note when the index cannot be used here. */
  async #withIndex<T>(store: StorageBackend, read: (index: LocalSearchIndexV1) => Promise<T>): Promise<T | undefined> {
    if (this.#opening === undefined) this.#purpose = "links";
    const opened = await this.#open(store);
    let unavailable: IndexUnavailable;
    if ("index" in opened) {
      try {
        return await read(opened.index);
      } catch (error) {
        if (!(error instanceof LocalSearchIndexUnavailableError)) throw error;
        unavailable = coreUnavailable(error, this.#home);
      }
    } else {
      unavailable = opened.unavailable;
    }
    this.#note(
      "fallback",
      `note: the local index is unavailable (${unavailable.reason}: ${unavailable.message.replace(/\.$/, "")}); reading links in memory instead.` +
        `${unavailable.help === undefined ? "" : ` To use the index, ${unavailable.help}.`.replace(/\.\.$/, ".")}\n`,
    );
    return undefined;
  }

  /** Releases the index file. Later searches open it again. */
  close(): void {
    const opening = this.#opening;
    this.#opening = undefined;
    void opening?.then((opened) => ("index" in opened ? opened.index.close() : undefined), () => undefined);
  }

  get #home(): UserStateInput {
    return this.#deps.home ?? homedir();
  }

  #note(kind: "build" | "fallback", line: string): void {
    if (this.#noted.has(kind)) return;
    this.#noted.add(kind);
    (this.#deps.stderr ?? ((text: string) => void process.stderr.write(text)))(line);
  }

  #open(store: StorageBackend): Promise<Opened> {
    this.#opening ??= this.#openIndex(store).then(
      (index) => ({ index }),
      (error: unknown) => {
        if (error instanceof StateRootUnusable) return { unavailable: error.unavailable };
        if (error instanceof LocalSearchIndexUnavailableError) return { unavailable: coreUnavailable(error, this.#home) };
        throw error;
      },
    );
    return this.#opening;
  }

  async #openIndex(store: StorageBackend): Promise<LocalSearchIndexV1> {
    const indexPath = await privateIndexPath(this.#bundle.root, this.#home);
    return (this.#deps.openIndex ?? openLocalSearchIndex)({
      backend: store, root: this.#bundle.root, indexPath, onBuild: documents => this.#announceFirstBuild(documents),
    });
  }

  #announceFirstBuild(documents: number): void {
    if (documents < (this.#deps.buildNoticeDocuments ?? SEARCH_INDEX_BUILD_NOTICE_DOCUMENTS)) return;
    this.#note(
      "build",
      this.#purpose === "search"
        ? `note: building this bundle's search index (${documents.toLocaleString("en-US")} documents); ` +
            "this first search takes a few seconds, later ones are fast.\n"
        : `note: building this bundle's local index (${documents.toLocaleString("en-US")} documents); ` +
            "this first read takes a few seconds, later ones are fast.\n",
    );
  }
}

class StateRootUnusable extends Error {
  readonly unavailable: IndexUnavailable;

  constructor(unavailable: IndexUnavailable) {
    super(unavailable.message);
    this.unavailable = unavailable;
  }
}

/** Core's in-memory source, with a corpus-limit refusal that says why the disk index was not used. */
async function inMemory(
  store: StorageBackend,
  stop: SearchStopV1 | undefined,
  unavailable: IndexUnavailable,
): Promise<SearchSource> {
  try {
    return await searchSourceFromBackend(store, stop === undefined ? {} : { stop });
  } catch (error) {
    if (error instanceof SearchLimitError && !(error instanceof SearchBroadQueryError))
      throw new SearchCorpusTooLargeError(error, unavailable);
    throw error;
  }
}
