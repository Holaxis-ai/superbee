import { compareCodePoints } from "./code-point-order.js";
import { compareCodeUnits } from "./code-unit-order.js";
import { captureBodyReplacePosture, guardBodyReplace } from "./body-replace-guards.js";
import { inventoryGuardFor, InventoryGuardConflict, type InventoryGuardRequest } from "./inventory-guard.js";
import { VersionConflict } from "./version-transport.js";
/**
 * Runtime-neutral Superbee engine operations.
 *
 * Every operation receives its {@link StorageBackend} explicitly. Node filesystem defaults live
 * only in the legacy root adapter (`bundle.ts`); Worker and browser consumers import this module.
 */

import {
  normalizeV01DocumentForWrite,
  normalizeV02DocumentForWrite,
} from "./document-write-policy.js";
import { InvalidInputError } from "./errors.js";
import { isUsableTimestamp, MalformedDocumentError } from "./frontmatter-contract.js";
import { parseLinksFromDoc, parsePathFieldLinks, resolveDocumentLinks } from "./links.js";
import { assertOkfMutationVersion } from "./okf-authoring.js";
import { assertSafeConceptId, isReservedFile, pathFromConceptId } from "./paths.js";
import { okfVersionOfRootIndex } from "./portable-frontmatter.js";
import { MAX_RELATIONSHIP_PAGE_ROWS, pageRelationshipSources, resolveRelationshipSources, type IndexedRelationshipPage, type RelationshipPosition, type RelationshipSource } from "./relationships.js";
import { matchesFilter } from "./query-filter.js";
import type {
  BlobKey,
  ConceptId,
  DeleteOptions,
  EdgeFilter,
  HeadResult,
  Link,
  OkfDocument,
  QueryFilter,
  ReadBlobResult,
  ReadResult,
  StorageBackend,
  Version,
  VersionInfo,
  WriteOptions,
} from "./types.js";

import { readManyExisting, type QueryOptions, type SkippedDoc } from "./document-scan.js";
export { readManyExisting } from "./document-scan.js";
export type { QueryOptions, SkippedDoc } from "./document-scan.js";

export { MalformedDocumentError } from "./frontmatter-contract.js";
export { okfVersionOfRootIndex } from "./portable-frontmatter.js";
export type { EdgeFilter, Link } from "./types.js";

/** A normalized written document together with the backend version recorded for it. */
export interface WriteResult {
  doc: OkfDocument;
  version: Version;
}

/** Read the bundle-root OKF edition through an explicit backend. */
export async function readBundleOkfVersion(backend: Pick<StorageBackend, "readReserved">): Promise<string | undefined> {
  const index = await backend.readReserved("", "index.md");
  return index ? okfVersionOfRootIndex(index.content) : undefined;
}

function assertWritableConceptDocument(doc: OkfDocument): string {
  assertSafeConceptId(doc.id);
  const rel = pathFromConceptId(doc.id);
  if (isReservedFile(rel)) {
    throw new InvalidInputError(
      `'${doc.id}' maps to a reserved file (${rel}); use the index/log accessors, not writeDoc.`,
    );
  }
  const type = doc.frontmatter?.type;
  if (typeof type !== "string" || type.trim() === "") {
    throw new InvalidInputError(
      `OKF conformance: frontmatter.type is required and must be non-empty (concept '${doc.id}').`,
    );
  }
  return type;
}

export type DocumentInventoryPremise = Pick<InventoryGuardRequest, "target" | "domain" | "inventory">;

async function persistDocForEdition(
  backend: StorageBackend,
  doc: OkfDocument,
  type: string,
  okfVersion: string,
  options?: WriteOptions,
  inventoryPremise?: DocumentInventoryPremise,
): Promise<WriteResult> {
  assertOkfMutationVersion(okfVersion);
  let saved: OkfDocument;
  if (okfVersion === "0.1") {
    const existingTimestamp = doc.frontmatter.timestamp;
    const timestamp = isUsableTimestamp(existingTimestamp)
      ? { preserveExisting: true as const, existingTimestamp }
      : { preserveExisting: false as const, fallbackTimestamp: new Date().toISOString() };
    saved = normalizeV01DocumentForWrite(doc, type, timestamp);
  } else {
    saved = normalizeV02DocumentForWrite(doc, type);
  }
  let version: Version;
  if (inventoryPremise) {
    if (inventoryPremise.target.edition !== okfVersion) throw new InventoryGuardConflict("edition");
    if (typeof options?.expectedVersion !== "string") throw new InvalidInputError("Inventory-guarded persistence requires a target version.");
    const result = await inventoryGuardFor(backend).compareInventoryAndWrite({ ...inventoryPremise, id: doc.id, expectedVersion: options.expectedVersion, doc: saved,
      options: { ...(options.actor === undefined ? {} : { actor: options.actor }), ...(options.agent === undefined ? {} : { agent: options.agent }) } });
    version = result.version;
  } else version = await backend.write(doc.id, saved, options);
  return { doc: saved, version };
}

/** Validate, normalize for the backend's bundle edition, and atomically persist a document. */
export async function writeDocVersioned(
  backend: StorageBackend,
  doc: OkfDocument,
  options?: WriteOptions,
): Promise<WriteResult> {
  const type = assertWritableConceptDocument(doc);
  const okfVersion = (await readBundleOkfVersion(backend)) ?? "0.1";
  return persistDocForEdition(backend, doc, type, okfVersion, options);
}

/** Edition-pinned sibling for mutation policy after it has read the root once. */
export async function writeDocVersionedForEdition(
  backend: StorageBackend,
  doc: OkfDocument,
  okfVersion: string,
  options?: WriteOptions,
  inventoryPremise?: DocumentInventoryPremise,
): Promise<WriteResult> {
  return persistDocForEdition(backend, doc, assertWritableConceptDocument(doc), okfVersion, options, inventoryPremise);
}

/** Persist a document while keeping the historical document-only result. */
export async function writeDoc(
  backend: StorageBackend,
  doc: OkfDocument,
  options?: WriteOptions,
): Promise<OkfDocument> {
  return (await writeDocVersioned(backend, doc, options)).doc;
}

/** The one rule for an id a document read accepts: safe, and not a reserved file. */
export function assertReadableConceptId(id: ConceptId): void {
  assertSafeConceptId(id);
  const rel = pathFromConceptId(id);
  if (isReservedFile(rel)) {
    throw new InvalidInputError(`'${id}' is a reserved file (index.md / log.md), not a concept document.`);
  }
}

export async function readDocVersioned(backend: StorageBackend, id: ConceptId): Promise<ReadResult> {
  assertReadableConceptId(id);
  return backend.read(id);
}

export async function readDoc(backend: StorageBackend, id: ConceptId): Promise<OkfDocument> {
  return (await readDocVersioned(backend, id)).doc;
}

export async function existsDoc(backend: StorageBackend, id: ConceptId): Promise<boolean> {
  assertReadableConceptId(id);
  return backend.exists(id);
}

export async function docVersions(backend: StorageBackend, id: ConceptId): Promise<VersionInfo[]> {
  assertReadableConceptId(id);
  return backend.versions(id);
}

export async function deleteDoc(
  backend: StorageBackend,
  id: ConceptId,
  options?: DeleteOptions,
): Promise<boolean> {
  assertSafeConceptId(id);
  const rel = pathFromConceptId(id);
  if (isReservedFile(rel)) {
    throw new InvalidInputError(`'${id}' is a reserved file (${rel}); reserved files cannot be deleted.`);
  }
  assertOkfMutationVersion((await readBundleOkfVersion(backend)) ?? "0.1");
  return backend.delete(id, options);
}

async function scanMatching(
  backend: StorageBackend,
  filter: QueryFilter,
  onSkip?: (skip: SkippedDoc) => void,
): Promise<ReadResult[]> {
  const ids = await backend.list(filter.prefix);
  const results: ReadResult[] = [];
  for (const result of await readManyExisting(backend, ids, onSkip, undefined, onSkip)) {
    if (matchesFilter(result.doc, filter)) results.push(result);
  }
  results.sort((a, b) => compareCodeUnits(a.doc.id, b.doc.id));
  return results;
}

export async function query(
  backend: StorageBackend,
  filter: QueryFilter = {},
  options: QueryOptions = {},
): Promise<OkfDocument[]> {
  return (await scanMatching(backend, filter, options.onSkip)).map((result) => result.doc);
}

export const list = query;

export async function queryHeads(
  backend: StorageBackend,
  filter: QueryFilter = {},
  options: QueryOptions = {},
): Promise<HeadResult[]> {
  if (backend.queryHeads) {
    const rows = (await backend.queryHeads(filter, options.onSkip ? { onSkip: options.onSkip } : undefined))
      .filter((row) => matchesFilter(row, filter));
    rows.sort((a, b) => compareCodeUnits(a.id, b.id));
    return rows;
  }
  return (await scanMatching(backend, filter, options.onSkip)).map(({ doc, version }) => ({
    id: doc.id,
    frontmatter: doc.frontmatter,
    version,
  }));
}

export function parseLinks(doc: OkfDocument): Link[] {
  return parseLinksFromDoc(doc);
}

function normalizeEdgeSelector(raw: string): string {
  if (raw.endsWith("/")) {
    const stem = raw.slice(0, -1);
    assertSafeConceptId(stem);
    return `${stem}/`;
  }
  assertSafeConceptId(raw);
  return raw;
}

function matchesEdgeSelector(value: ConceptId, selectors: string[] | undefined): boolean {
  if (selectors === undefined) return true;
  return selectors.some((selector) =>
    selector.endsWith("/") ? value.startsWith(selector) : value === selector,
  );
}

function toSelectorList(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value : [value];
}

export async function queryEdges(
  backend: StorageBackend,
  filter: EdgeFilter = {},
  options: QueryOptions = {},
): Promise<Link[]> {
  const fromSelectors = toSelectorList(filter.from)?.map(normalizeEdgeSelector);
  const toSelectors = toSelectorList(filter.to)?.map(normalizeEdgeSelector);
  const sources = await readRelationshipSources(backend, options);
  const edges: Link[] = [];
  for (const { links } of sources) {
    for (const link of links) {
      if (!matchesEdgeSelector(link.from, fromSelectors)) continue;
      if (!matchesEdgeSelector(link.to, toSelectors)) continue;
      if (filter.text !== undefined && link.text !== filter.text) continue;
      edges.push(link);
    }
  }
  // Code point order is UTF-8 byte order, the order an indexed store sorts and seeks in, and the
  // order the relationship page uses. The sort is stable, so equal rows keep authored order.
  edges.sort((a, b) => compareCodePoints(a.from, b.from) || compareCodePoints(a.to, b.to) || compareCodePoints(a.text, b.text));
  return edges;
}

/** Read a bounded neighborhood from the same source as edge queries. */
export async function readRelationshipPage(
  backend: StorageBackend,
  documentId: ConceptId,
  limit: number,
  after?: RelationshipPosition,
  options: QueryOptions = {},
): Promise<IndexedRelationshipPage> {
  assertReadableConceptId(documentId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RELATIONSHIP_PAGE_ROWS) {
    throw new InvalidInputError(`Relationship page limit must be between 1 and ${MAX_RELATIONSHIP_PAGE_ROWS}.`);
  }
  const sources = await readRelationshipSources(backend, options);
  return pageRelationshipSources(sources, documentId, limit, after);
}

async function readRelationshipSources(backend: StorageBackend, options: QueryOptions): Promise<RelationshipSource[]> {
  const indexed = await backend.relationshipSources?.(options);
  if (indexed !== undefined) return indexed;
  const [docs, edition] = await Promise.all([
    query(backend, {}, options),
    readBundleOkfVersion(backend).catch((error: unknown) => {
      if (!(error instanceof MalformedDocumentError)) throw error;
      return undefined;
    }),
  ]);
  const deriveSource = await relationshipSourceForEdition(edition);
  return resolveRelationshipSources(docs.map(deriveSource), edition);
}

function relationshipTitle(doc: OkfDocument): string | null {
  const title = doc.frontmatter.title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
}

export function relationshipSource(doc: OkfDocument): RelationshipSource {
  return { id: doc.id, title: relationshipTitle(doc), links: parseLinksFromDoc(doc) };
}

export async function relationshipSourceForEdition(okfVersion?: string): Promise<typeof relationshipSource> {
  if (okfVersion !== "0.3") return relationshipSource;
  const { readCommonMarkLinks } = await import("./markdown-syntax.js");
  return (doc) => {
    const source = { id: doc.id, title: relationshipTitle(doc) };
    const type = doc.frontmatter.type;
    if (typeof type !== "string" || type.trim() === "") return { ...source, concept: false, links: [] };
    const bodyLinks = readCommonMarkLinks(doc.body);
    if (bodyLinks === null) throw new InvalidInputError(`Cannot derive links for '${doc.id}': Markdown exceeds parser limits.`);
    return { ...source, concept: true, links: [...resolveDocumentLinks(doc.id, bodyLinks, okfVersion), ...parsePathFieldLinks(doc)] };
  };
}

export async function backlinks(backend: StorageBackend, target: ConceptId, options: QueryOptions = {}): Promise<Link[]> {
  if (target.endsWith("/")) return [];
  return queryEdges(backend, { to: target }, options);
}

export async function readBlob(backend: StorageBackend, key: BlobKey): Promise<ReadBlobResult | null> {
  return backend.readBlob(key);
}

export async function writeBlob(
  backend: StorageBackend,
  key: BlobKey,
  bytes: Uint8Array,
  contentType?: string,
  options?: WriteOptions,
): Promise<Version> {
  return backend.writeBlob(key, bytes, contentType, options);
}

export async function existsBlob(backend: StorageBackend, key: BlobKey): Promise<boolean> {
  return backend.existsBlob(key);
}

export async function listBlobs(backend: StorageBackend, prefix?: string): Promise<BlobKey[]> {
  return backend.listBlobs(prefix);
}

export async function deleteBlob(
  backend: StorageBackend,
  key: BlobKey,
  options?: DeleteOptions,
): Promise<boolean> {
  return backend.deleteBlob(key, options);
}

/** Whole-document replacement policy without Kind authoring or metadata synthesis.
 * A decision is persisted only against the head it inspected; a concurrent change is terminal.
 * Raw writeDocVersioned remains available to storage and trusted transport adapters.
 */
export async function writeDocVersionedGuarded(
  backend: StorageBackend,
  doc: OkfDocument,
  options: WriteOptions = {},
): Promise<WriteResult> {
  const candidate = structuredClone(doc);
  assertWritableConceptDocument(candidate);
  const posture = captureBodyReplacePosture(options.bodyReplace);
  const captured = { ...options, ...(posture === undefined ? {} : { bodyReplace: posture }) };
  let existing: ReadResult | undefined;
  try {
    existing = await backend.read(candidate.id);
  } catch (error) {
    if ((error as { code?: string })?.code !== "ENOENT") throw error;
  }
  const observed = existing?.version ?? null;
  if (captured.expectedVersion !== undefined && captured.expectedVersion !== observed) {
    throw new VersionConflict(candidate.id, captured.expectedVersion, observed);
  }
  if ((posture?.replaceLinks || posture?.acceptTruncatedBody) && captured.expectedVersion === undefined) {
    throw new InvalidInputError("bodyReplace overrides require an explicit expected version (If-Match or If-None-Match: *).");
  }
  if (existing) guardBodyReplace({ root: "", backend }, existing.doc, candidate.body, posture);
  return writeDocVersioned(backend, candidate, { ...captured, expectedVersion: observed });
}

export { BodyReplaceError, captureBodyReplacePosture } from "./body-replace-guards.js";

export type { BodyReplacePosture } from "./body-replace-guards.js";
