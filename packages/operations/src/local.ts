/**
 * Ports for a door over a local bundle: the link index, folder listing, document list, paged
 * history, search source and bundle description that some operations need beyond the store, each
 * built from Core over the store itself. A store keeps no index, so each port reads the documents
 * it needs on every call; that is the cost of a bundle that is plain files. Node only: this entry
 * may reach Core's filesystem code, and nothing in `@superbee/operations/contracts` imports it.
 */
import { builtinRecipeSource } from "@superbee/core/builtin-recipes";
import { BUNDLE_NAME_DOC_ID, BUNDLE_NAME_DOC_TYPE, declaredBundleId } from "@superbee/core/dependencies";
import type { EdgeSelectionV1, EdgeSource } from "@superbee/core/edges";
import { docVersions, edgeSourceFromBackend, query, queryHeads, type EdgeScanOptions } from "@superbee/core/engine";
import { stringifyDoc, type Frontmatter } from "@superbee/core/document-codec";
import { FilesystemBackend } from "@superbee/core/filesystem";
import { readRawFilesystemDocument } from "@superbee/core/publication-filesystem";
import type { RecipeSource } from "@superbee/core/recipe-sources";
import { searchSourceFromBackend, type SearchSource, type SearchStopV1 } from "@superbee/core/search";
import { InvalidInputError, MalformedDocumentError, type OkfDocument, type StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import { sectionOf } from "@superbee/core/system-documents";
import { versionOfBytes } from "@superbee/core/versioning";
import { FOLDER_PAGE_SIZE } from "./bundles-folder-contract.js";
import { bundlesFolder, type FolderLister } from "./bundles-folder.js";
import { bundlesGraph, type GraphPorts } from "./bundles-graph.js";
import type { BundleCapabilities, PublicBundle } from "./bundles-inspect-contract.js";
import { bundlesInspect, type InspectPorts } from "./bundles-inspect.js";
import { modelEditionSchema } from "./bundles-model-contract.js";
import { bundlesModel } from "./bundles-model.js";
import { isSafeConceptId } from "./contract-rules.js";
import { documentsConnected } from "./documents-connected.js";
import { documentsCreate } from "./documents-create.js";
import type { WriteRule } from "./write-rules.js";
import { documentsDelete, type DocumentDeleter } from "./documents-delete.js";
import { documentsEdges } from "./documents-edges.js";
export { EdgeSourceMoved, readEdgeAnswer } from "./documents-edges.js";
import { documentsHistory, type HistoryReader, type HistoryVersion } from "./documents-history.js";
import { documentsQuery } from "./documents-query.js";
import { viewsList } from "./views-list.js";
import { documentsRead } from "./documents-read.js";
import { documentsRelationships, type RelationshipsBeyondGraph } from "./documents-relationships.js";
import { documentsReplace } from "./documents-replace.js";
import { documentsSearch } from "./documents-search.js";
import { documentsUpdate } from "./documents-update.js";
import { documentsVerify } from "./documents-verify.js";
import { kindsChangeField } from "./kinds-change-field.js";
import { kindsApplyDraft, kindsPreviewDraft } from "./kinds-draft.js";
import { linksAdd } from "./links-add.js";
import { OperationRefusal, type Operation, type OperationAnswer, type OperationContext, type OperationContract } from "./operation.js";
import { checkedScanStore } from "./query-heads.js";
import { recipesApplyEvolution, recipesPreviewEvolution } from "./recipes-evolution.js";
import { recipesApplyInstall, recipesPreviewInstall } from "./recipes-install.js";
import { runOperation } from "./run.js";
import { operationTool } from "./tools.js";

/** Whole local documents in id order. A paged query names only a sample of the heads it omits. */
export async function localInventory(store: StorageBackend, prefix?: string): Promise<{ documents: OkfDocument[]; skipped: string[] }> {
  const skipped: string[] = [];
  const documents = await query(checkedScanStore(store), prefix === undefined ? {} : { prefix }, {
    onSkip: ({ id }) => skipped.push(id),
  });
  return { documents, skipped: skipped.sort() };
}

/** Code point order: UTF-8 byte order, the order an indexed store sorts ids in. */
function compareCodePoints(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1;
    const difference = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
}

/**
 * The store's links as Core's edge source, derived when first asked and kept for the life of this
 * source: one operation's reads see one set of facts. Diagnostic reads skip unreadable documents.
 * Relationship pages require a known edition and propagate unreadable documents.
 */
export function localEdgeSource(store: StorageBackend, selection?: EdgeSelectionV1, scan: EdgeScanOptions = { onSkip: () => {} }): EdgeSource {
  let built: Promise<EdgeSource> | undefined;
  const source = () => (built ??= edgeSourceFromBackend(store, { ...scan, ...(selection && { selection }) }));
  return {
    edges: async (selection, limit, after) => (await source()).edges(selection, limit, after),
    heads: async (ids) => (await source()).heads(ids),
    walk: async (start, hops, limit) => (await source()).walk(start, hops, limit),
  };
}

/**
 * `bundles.folder.v1`'s folder listing, from the store's ids. Entries come in id order, a folder
 * at the place of its first id; `after` resumes past a document entry, or past a folder's whole
 * subtree. With `section`, documents are typed by their frontmatter, and one whose frontmatter does
 * not parse is placed by its id alone.
 */
export function localFolderLister(store: StorageBackend): FolderLister {
  return async (folder, after, { section }) => {
    const prefix = folder === "" ? "" : `${folder}/`;
    let ids: string[];
    if (section === undefined) {
      ids = await store.list(prefix === "" ? undefined : prefix);
    } else {
      const unparsed: string[] = [];
      const heads = await queryHeads(store, prefix === "" ? {} : { prefix }, { onSkip: ({ id }) => void unparsed.push(id) });
      ids = [
        ...heads.filter((head) => sectionOf(head) === section).map((head) => head.id),
        ...unparsed.filter((id) => sectionOf({ id, frontmatter: {} as Frontmatter }) === section),
      ];
    }
    // A document entry resumes just past its id; a folder entry ("x/") past everything under it.
    const bound =
      after === "" ? undefined : after.endsWith("/") ? `${prefix}${after.slice(0, -1)}0` : `${prefix}${after}\0`;
    const entries: string[] = [];
    for (const id of ids.filter((id) => id.startsWith(prefix) && isSafeConceptId(id)).sort(compareCodePoints)) {
      if (bound !== undefined && compareCodePoints(id, bound) < 0) continue;
      const rest = id.slice(prefix.length);
      const slash = rest.indexOf("/");
      const entry = slash === -1 ? rest : rest.slice(0, slash + 1);
      if (entries.at(-1) === entry) continue;
      entries.push(entry);
      if (entries.length > FOLDER_PAGE_SIZE) break;
    }
    if (entries.length <= FOLDER_PAGE_SIZE) return { entries };
    const page = entries.slice(0, FOLDER_PAGE_SIZE);
    return { entries: page, next: page.at(-1)! };
  };
}

/**
 * The stored bytes of `id` at `version`, when the store still holds that version. A plain folder
 * holds only the current one, read as its exact bytes; another store's current document is
 * serialized and kept only when that reproduces the version.
 */
async function contentAt(store: StorageBackend, id: string, version: string): Promise<string> {
  const raw = store instanceof FilesystemBackend ? await rawRead(store, id) : undefined;
  if (raw !== undefined) {
    if (raw.version === version) return new TextDecoder().decode(raw.bytes);
  } else {
    const { doc, version: current } = await store.read(id);
    const text = stringifyDoc(doc.frontmatter, doc.body);
    if (current === version && versionOfBytes(text) === version) return text;
  }
  throw new Error(`The store does not keep the content of '${id}' at ${version}`);
}

/** A folder's exact bytes, or undefined for a wrapped folder (a hosted checkout's guard) Core cannot
 * read raw: `instanceof` sees through the wrapper, the raw read's lookup by identity does not. */
async function rawRead(store: FilesystemBackend, id: string): Promise<{ version: string; bytes: Uint8Array } | undefined> {
  try {
    return await readRawFilesystemDocument(store, id);
  } catch (error) {
    if (error instanceof InvalidInputError) return undefined;
    throw error;
  }
}

/**
 * `documents.history.v1`'s paged history, from Core's `docVersions` (newest first). A version's
 * `seq` counts from the oldest, 1. Content is read only for a version the store still holds;
 * a plain folder holds one.
 */
export function localHistoryReader(store: StorageBackend): HistoryReader {
  return async (documentId, { limit, before, includeContent, active }) => {
    const all = await docVersions(store, documentId);
    if (all.length === 0) {
      throw Object.assign(new Error(`No document '${documentId}'`), { code: "ENOENT" });
    }
    const listed = all
      .map((info, index) => ({ ...info, seq: all.length - index }))
      .filter((row) => before === undefined || row.seq < before);
    const versions: HistoryVersion[] = [];
    for (const row of listed.slice(0, limit)) {
      if (includeContent !== true) {
        versions.push(row);
        continue;
      }
      active?.();
      versions.push({ ...row, content: await contentAt(store, documentId, row.version) });
    }
    return { versions, more: listed.length > limit, ...(before === undefined ? { total: all.length } : {}) };
  };
}

/**
 * `documents.delete.v1`'s removal, with Core's `delete` and its compare-and-swap. A local bundle
 * keeps no record of what it removed, so the receipt's version names the removal by its content:
 * the id and the version that left. No read serves it, and a document absent here is absent
 * (`ENOENT`), never an earlier removal answered again.
 */
export function localDocumentDeleter(store: StorageBackend): DocumentDeleter {
  return async (id, { expectedVersion, expectedEdition }) => {
    if (!(await store.delete(id, { expectedVersion, ...(expectedEdition === undefined ? {} : { expectedEdition }) })))
      throw Object.assign(new Error(`No document '${id}'`), { code: "ENOENT" });
    const version = versionOfBytes(JSON.stringify({ deletedVersion: expectedVersion, id, superbee: "removed" }));
    return { version, deletedVersion: expectedVersion, changed: true };
  };
}

/** `bundles.inspect.v1`'s description of a folder: its `bundle_id` and title from `docs/bundle`
 * (Core's `Bundle Name` document), empty when the folder declares none. A folder keeps no purpose,
 * domains, lifecycle or sensitivity; those are empty too. */
export async function localBundleDescription(store: StorageBackend): Promise<PublicBundle> {
  let named: OkfDocument | undefined;
  try {
    named = (await store.read(BUNDLE_NAME_DOC_ID)).doc;
  } catch (error) {
    const absent = (error as { code?: unknown } | null)?.code === "ENOENT" || error instanceof MalformedDocumentError;
    if (!absent) throw error;
  }
  const { type, title } = named?.frontmatter ?? {};
  const marked = typeof type === "string" && type.trim() === BUNDLE_NAME_DOC_TYPE;
  return {
    bundleId: declaredBundleId(named) ?? "",
    name: marked && typeof title === "string" ? title.trim() : "",
    purpose: "",
    domains: [],
    lifecycle: "",
    sensitivity: "",
  };
}

/** `bundles.inspect.v1`'s capabilities: what the store declares (Core's `capabilities()`), and
 * false for what it does not. */
export function localCapabilities(store: StorageBackend): BundleCapabilities {
  const declared = store.capabilities?.();
  return {
    history: declared?.history ?? false,
    enforcedCas: declared?.enforced_cas ?? false,
    blobs: declared?.blobs ?? false,
    projections: declared?.projections ?? false,
    backlinks: declared?.backlinks ?? false,
  };
}

/** `bundles.inspect.v1`'s tools: the rows of `offered` (operation ids), only those of `selected`
 * when given, in `offered`'s order. */
export function localToolLister(offered: readonly string[]): InspectPorts["offeredTools"] {
  return async (selected) =>
    offered
      .filter((id) => selected === undefined || selected.includes(id))
      .flatMap((id) => {
        const tool = operationTool(id);
        return tool === undefined ? [] : [tool.toolName];
      });
}

/** Builds an edge source over a store, for one operation. Core's in-memory source
 * ({@link localEdgeSource}) is the default; a door may hand in another, such as its disk index.
 * Forward the scan options to Core. A scan without an onSkip handler must propagate unreadable documents. */
export type EdgeSourceBuilder = (store: StorageBackend, selection?: EdgeSelectionV1, scan?: EdgeScanOptions) => EdgeSource;

/** Builds a search source over a store. Core's in-memory source is the default; a door may hand in
 * another, such as a disk-backed index. */
export type SearchSourceBuilder = (store: StorageBackend, stop?: SearchStopV1) => Promise<SearchSource>;

const inMemorySource: SearchSourceBuilder = (store, stop) =>
  searchSourceFromBackend(store, stop === undefined ? {} : { stop });

/**
 * `documents.search.v1`'s source. Each search builds its source afresh when it asks for evidence,
 * so a port kept across calls always sees the store as it is, and a failed or cancelled build
 * leaves nothing behind; that search's excerpts come from the same build. Core's in-memory source
 * bounds the corpus and throws `SearchLimitError` over it, which the operation answers
 * `result_too_large`.
 */
export function localSearchSource(store: StorageBackend, build: SearchSourceBuilder = inMemorySource): SearchSource {
  let current: SearchSource | undefined;
  return {
    evidence: async (terms, filters, bounds, stop) => {
      current = undefined;
      const source = await build(store, stop);
      current = source;
      return source.evidence(terms, filters, bounds, stop);
    },
    text: async (hits) => {
      if (current === undefined) throw new Error("Search text was asked for before any evidence");
      return current.text(hits);
    },
  };
}

/** Every port the local operations take, over one store. Each is built from Core and reads the
 * store when its operation runs, so one set of ports serves a long-lived caller and overlapping
 * runs: `search` is a fresh source on each read of it, one per search. `searchScope` binds search
 * cursors to this bundle, and `searchSource` replaces Core's in-memory search source.
 * `recipeSources` are where recipe install and evolution find a recipe (Core's built-ins unless the
 * door offers its own), `actor` is who the door attributes writes to, and `producer` the content
 * producer its writes record (`generated.by`; the actor when absent). `edgeSource` replaces
 * Core's in-memory edge source, one per operation, and `linksOf` gives the graph its links from the
 * same index. With `relationshipScope` (a bundle id naming this folder), new relationship pages
 * use the edge source, with cursors that name that scope.
 * A write that drops a link is refused, as on every door that has not asked the person. Writes run
 * `convention_schema`: nothing else checks a folder's Conventions. */
export function localPorts(
  store: StorageBackend,
  options: {
    /** Raw history may require the original filesystem handle behind a head projection. */
    readonly history?: HistoryReader;
    readonly searchScope?: string;
    readonly searchSource?: SearchSourceBuilder;
    readonly edgeSource?: EdgeSourceBuilder;
    /** A link index's links of exactly the documents a graph read (`GraphPorts.linksOf`). */
    readonly linksOf?: GraphPorts["linksOf"];
    readonly relationshipScope?: string;
    readonly recipeSources?: readonly RecipeSource[];
    readonly actor?: string;
    /** The content producer writes record when it is not the actor: an agent writing for a person. */
    readonly producer?: string;
    /** The operation ids this door offers, which `bundles.inspect.v1` lists as tools; every local
     * operation by default. */
    readonly operations?: readonly string[];
  } = {},
) {
  const offered = options.operations ?? localOperations.map(({ contract }) => contract.id);
  const buildEdges = options.edgeSource ?? localEdgeSource;
  const edges = (selection?: EdgeSelectionV1) => buildEdges(store, selection);
  const ports = {
    store,
    recipeSources: options.recipeSources ?? [builtinRecipeSource()],
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    ...(options.producer === undefined ? {} : { producer: options.producer }),
    // A folder has no other check of its Conventions.
    rules: ["convention_schema"] as readonly WriteRule[],
    deleteDocument: localDocumentDeleter(store),
    get edges(): EdgeSource {
      return edges();
    },
    get relationshipsBeyondGraph(): RelationshipsBeyondGraph | undefined {
      if (options.relationshipScope === undefined) return undefined;
      return {
        bundleId: options.relationshipScope,
        get edges() {
          return buildEdges(store, undefined, {
            validateEdition(edition) {
              if (!modelEditionSchema.safeParse(edition).success) throw new OperationRefusal("validation_failed");
            },
          });
        },
      };
    },
    listFolder: localFolderLister(store),
    // Every id, whatever the maximum: the graph refuses a list longer than its own.
    listDocumentIds: () => store.list(),
    ...(options.linksOf === undefined ? {} : { linksOf: options.linksOf }),
    describeBundle: async () => localBundleDescription(store),
    offeredTools: localToolLister(offered),
    capabilities: async () => localCapabilities(store),
    history: options.history ?? localHistoryReader(store),
    get search(): SearchSource {
      return localSearchSource(store, options.searchSource);
    },
    ...(options.searchScope === undefined ? {} : { searchScope: options.searchScope }),
  };
  // Spreading these ports captures a fixed source. Never copy a factory alongside it
  // that could silently replace that snapshot or bypass a caller's restricted source.
  return Object.defineProperty(ports, "edgesFor", { value: edges });
}

export type LocalPorts = ReturnType<typeof localPorts>;

/** An operation the local ports answer: its contract, and its run over those ports. */
export interface LocalOperation {
  readonly contract: OperationContract<string, z.ZodObject, z.ZodObject, string>;
  /** `runOperation` over the local ports: never throws, answers the envelope. */
  readonly answer: (input: unknown, ports: LocalPorts, context: OperationContext) => Promise<OperationAnswer>;
}

/** `ports` hands the operation its own ports out of the local ones; an operation whose ports the
 * local ones lack is a type error here. */
function local<Id extends string, I extends z.ZodObject, D extends z.ZodObject, P extends object, C extends string>(
  operation: Operation<Id, I, D, P, C>,
  ports: (all: LocalPorts) => P,
): LocalOperation {
  return { contract: operation, answer: (input, all, context) => runOperation(operation, input, ports(all), context) };
}

/** The operations {@link localPorts} answer, in id order. */
export const localOperations: readonly LocalOperation[] = Object.freeze([
  local(bundlesFolder, (all) => all),
  local(bundlesGraph, (all) => all),
  local(bundlesInspect, (all) => all),
  local(bundlesModel, (all) => all),
  local(documentsConnected, (all) => all),
  local(documentsCreate, (all) => all),
  local(documentsDelete, (all) => all),
  local(documentsEdges, (all) => all),
  local(documentsHistory, (all) => all),
  local(documentsQuery, (all) => all),
  local(documentsRead, (all) => all),
  local(documentsRelationships, (all) => all),
  local(documentsReplace, (all) => all),
  local(documentsSearch, (all) => all),
  local(documentsUpdate, (all) => all),
  // The verifier is the door's actor; without one the operation refuses.
  local(documentsVerify, (all) => all),
  local(kindsApplyDraft, (all) => all),
  local(kindsChangeField, (all) => all),
  local(kindsPreviewDraft, (all) => all),
  local(linksAdd, (all) => all),
  local(recipesApplyEvolution, (all) => all),
  local(recipesApplyInstall, (all) => all),
  local(recipesPreviewEvolution, (all) => all),
  local(recipesPreviewInstall, (all) => all),
  local(viewsList, (all) => all),
]);

export { selectLocalDocuments, selectLocalInventory } from "./documents-query.js";
export { selectViews } from "./views-list.js";
