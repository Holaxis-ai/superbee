import { compareCodePoints } from "./code-point-order.js";
import { compareCodeUnits } from "./code-unit-order.js";
import { captureBodyReplacePosture, guardBodyReplace } from "./body-replace-guards.js";
import { VersionConflict } from "./version-transport.js";
/**
 * Runtime-neutral Superbee engine operations.
 *
 * Every operation receives its {@link StorageBackend} explicitly. Node filesystem defaults live
 * only in the legacy root adapter (`bundle.ts`); Worker and browser consumers import this module.
 */

import { assertWritableConceptDocument, persistDocForEdition, type DocumentInventoryPremise, type WriteResult } from "./document-persistence.js";
import { InvalidInputError } from "./errors.js";
import { MalformedDocumentError } from "./frontmatter-contract.js";
import { parseLinksFromDoc, parsePathFieldLinks, resolveDocumentLinks } from "./links.js";
import { readCommonMarkLinks } from "./markdown-syntax.js";
import { assertOkfMutationVersion } from "./okf-authoring.js";
import { parseQualifiedLinks } from "./qualified-links.js";
import { assertSafeConceptId, isReservedFile, pathFromConceptId } from "./paths.js";
import { okfVersionOfRootIndex } from "./portable-frontmatter.js";
import { MAX_RELATIONSHIP_PAGE_ROWS, pageRelationshipSources, relationshipProjectionForEdition, resolveRelationshipSources, type IndexedRelationshipPage, type RelationshipPosition, type RelationshipProjection, type RelationshipSource } from "./relationships.js";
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

export type { DocumentInventoryPremise, WriteResult } from "./document-persistence.js";

export interface BundleEditionReadOptions {
  /** Repair readers can still read documents when a damaged root has no interpretable edition. */
  allowMalformedRoot?: boolean;
}

/** Read the bundle-root OKF edition through an explicit backend. */
export async function readBundleOkfVersion(
  backend: Pick<StorageBackend, "readReserved">,
  options: BundleEditionReadOptions = {},
): Promise<string | undefined> {
  try {
    const index = await backend.readReserved("", "index.md");
    return index ? okfVersionOfRootIndex(index.content) : undefined;
  } catch (error) {
    if (options.allowMalformedRoot && error instanceof MalformedDocumentError) return undefined;
    throw error;
  }
}

/** Validate, normalize for the backend's bundle edition, and atomically persist a document. */
export async function writeDocVersioned(
  backend: StorageBackend,
  doc: OkfDocument,
  options?: WriteOptions,
): Promise<WriteResult> {
  const type = assertWritableConceptDocument(doc);
  const okfVersion = (await readBundleOkfVersion(backend)) ?? "0.1";
  assertOkfMutationVersion(okfVersion);
  return persistDocForEdition(backend, doc, type, okfVersion, options);
}

/** Write against an explicit compatibility premise, checked against the authoritative root. */
export async function writeDocVersionedForEdition(
  backend: StorageBackend,
  doc: OkfDocument,
  okfVersion: string,
  options?: WriteOptions,
  inventoryPremise?: DocumentInventoryPremise,
): Promise<WriteResult> {
  const type = assertWritableConceptDocument(doc);
  const storedEdition = (await readBundleOkfVersion(backend)) ?? "0.1";
  assertOkfMutationVersion(storedEdition);
  if (storedEdition !== okfVersion) throw new InvalidInputError("The bundle edition changed. Retry against its current declaration.");
  return persistDocForEdition(backend, doc, type, storedEdition, options, inventoryPremise);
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
  const deletion = options === undefined ? undefined : { ...options };
  assertOkfMutationVersion((await readBundleOkfVersion(backend)) ?? "0.1", "delete", deletion?.expectedVersion);
  return backend.delete(id, deletion);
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

export function parseLinks(doc: OkfDocument, okfVersion?: string): Link[] {
  return parseRelationshipBodyLinks(doc, relationshipProjectionForEdition(okfVersion));
}

/** What an appended link points at: a document in this bundle, or one in the bundle declared as
 * `alias`. */
export type AppendedLinkTarget = { kind: "local"; to: ConceptId } | { kind: "qualified"; alias: string; id: ConceptId };

/**
 * The body of `doc` with `[text](href)` appended, after the stored body's trailing whitespace and a
 * blank line, or `undefined` when `doc` already carries a link to `target` with exactly `text`. Link
 * text is the relationship-type signal, so a link's identity is its target plus its exact text: the
 * same text again is no change, and other text to the same target is another link. `href` and
 * `text` come from the link-add plan (`planLocalLinkAdd`, `planQualifiedLinkAdd`).
 */
export function appendedLinkBody(
  doc: OkfDocument,
  link: { href: string; text: string; target: AppendedLinkTarget },
  okfVersion?: string,
): string | undefined {
  const { href, text, target } = link;
  const already = target.kind === "local"
    ? parseLinks(doc, okfVersion).some((l) => l.to === target.to && l.text === text)
    : parseQualifiedLinks(doc, okfVersion).some((l) => l.ref?.alias === target.alias && l.ref.id === target.id && l.text === text);
  if (already) return undefined;
  const trimmed = doc.body.replace(/\s*$/, "");
  return `${trimmed}${trimmed ? "\n\n" : ""}[${text}](${href})\n`;
}

function parseRelationshipBodyLinks(doc: OkfDocument, projection: RelationshipProjection | null): Link[] {
  if (!projection?.conceptsOnly) return parseLinksFromDoc(doc);
  const bodyLinks = readCommonMarkLinks(doc.body);
  if (bodyLinks === null) throw new InvalidInputError(`Cannot derive links for '${doc.id}': Markdown exceeds parser limits.`);
  return resolveDocumentLinks(doc.id, bodyLinks, "0.3");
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
    readBundleOkfVersion(backend, { allowMalformedRoot: true }),
  ]);
  return resolveRelationshipSources(docs.map(doc => relationshipSource(doc, edition)), edition);
}

function relationshipTitle(doc: OkfDocument): string | null {
  const title = doc.frontmatter.title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
}

/** Derive unfiltered relationships from a document using its admitted root edition. */
export function relationshipSource(doc: OkfDocument, okfVersion?: string): RelationshipSource {
  return deriveRelationshipSource(doc, relationshipProjectionForEdition(okfVersion));
}

/** Derive occurrences using the same semantics identified by the persisted projection key. */
export function deriveRelationshipSource(doc: OkfDocument, projection: RelationshipProjection | null): RelationshipSource {
  const source = { id: doc.id, title: relationshipTitle(doc) };
  if (!projection?.conceptsOnly) return { ...source, links: parseRelationshipBodyLinks(doc, projection) };
  const type = doc.frontmatter.type;
  if (typeof type !== "string" || type.trim() === "") return { ...source, concept: false, links: [] };
  return { ...source, concept: true, links: [...parseRelationshipBodyLinks(doc, projection), ...parsePathFieldLinks(doc)] };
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
