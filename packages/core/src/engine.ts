import { compareCodeUnits } from "./code-unit-order.js";
import { captureBodyReplacePosture, guardBodyReplace } from "./body-replace-guards.js";
import { VersionConflict } from "./version-transport.js";
/**
 * Runtime-neutral Superbee engine operations.
 *
 * Every operation receives its {@link StorageBackend} explicitly. Node filesystem defaults live
 * only in the legacy root adapter (`bundle.ts`); Worker and browser consumers import this module.
 */

import { assertWritableConceptDocument, persistDocForEdition, type WriteResult } from "./document-persistence.js";
import { InvalidInputError } from "./errors.js";
import { MalformedDocumentError } from "./frontmatter-contract.js";
import { parseLinksFromDoc, parsePathFieldLinks, resolveDocumentLinks } from "./links.js";
import { readCommonMarkLinks } from "./markdown-syntax.js";
import { assertOkfMutationVersion, resolveOkfEdition } from "./okf-authoring.js";
import { parseQualifiedLinks } from "./qualified-links.js";
import { edgeInventory } from "./edges/inventory.js";
import { assertSafeConceptId, isReservedFile, pathFromConceptId } from "./paths.js";
import { okfVersionOfRootIndex } from "./portable-frontmatter.js";
import { MAX_RELATIONSHIP_PAGE_ROWS, relationshipPage, relationshipProjectionForEdition, resolveRelationshipSources, type IndexedRelationshipPage, type RelationshipPosition, type RelationshipProjection, type RelationshipSource } from "./relationships.js";
import { edgeScope } from "./edges/find.js";
import { scopedMemoryEdgeSource } from "./edges/memory-source.js";
import { edgeSelection, findEdges, memoryEdgeSource, type EdgeSelectionV1, type EdgeSource } from "./edges/index.js";
import { documentReaders } from "./head-query.js";
import type { DocumentHead } from "./heads-digest.js";
import { matchesFilter } from "./query-filter.js";
import type {
  BlobKey,
  ConceptId,
  DeleteOptions,
  EdgeFilter,
  HeadQueryOptions,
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

import { scanHeads, scanDocuments, type QueryOptions, type SkippedDoc } from "./document-scan.js";
export { headQueryStore } from "./head-query.js";
export { readManyExisting } from "./document-scan.js";
export type { QueryOptions, SkippedDoc } from "./document-scan.js";

export { MalformedDocumentError } from "./frontmatter-contract.js";
export { okfVersionOfRootIndex, okfVersionOfStoredRoot } from "./portable-frontmatter.js";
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

/** The edition the bundle is read and written under: its root's declaration, by {@link resolveOkfEdition}. */
export async function readBundleEdition(
  backend: Pick<StorageBackend, "readReserved">,
  options: BundleEditionReadOptions = {},
): Promise<string> {
  return resolveOkfEdition(await readBundleOkfVersion(backend, options));
}

/** Validate, normalize for the backend's bundle edition, and atomically persist a document. */
export async function writeDocVersioned(
  backend: StorageBackend,
  doc: OkfDocument,
  options?: WriteOptions,
): Promise<WriteResult> {
  const type = assertWritableConceptDocument(doc);
  const okfVersion = await readBundleEdition(backend);
  assertOkfMutationVersion(okfVersion);
  return persistDocForEdition(backend, doc, type, okfVersion, options);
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
  const deletion = { ...options };
  const edition = await readBundleEdition(backend);
  assertOkfMutationVersion(edition, "delete", deletion.expectedVersion);
  return backend.delete(id, { ...deletion, expectedEdition: edition });
}

function matchingRows<T extends Pick<OkfDocument, "id" | "frontmatter">>(rows: T[], filter: QueryFilter): T[] {
  return rows.filter(row => matchesFilter(row, filter)).sort((a, b) => compareCodeUnits(a.id, b.id));
}

export async function query(
  backend: StorageBackend,
  filter: QueryFilter = {},
  options: QueryOptions = {},
): Promise<OkfDocument[]> {
  const rows = await scanDocuments(backend, filter.prefix, options);
  return matchingRows(rows.map(result => result.doc), filter);
}

export const list = query;

/** Current readable IDs and versions in ID order, with the same skip policy as queryHeads. */
export async function queryDocumentVersions(backend: StorageBackend, options: QueryOptions = {}): Promise<DocumentHead[]> {
  const versions = documentReaders.get(backend)?.versions?.({ onSkip: options.onSkip });
  const rows = versions ? (await versions).sort((a, b) => compareCodeUnits(a.id, b.id)) : await queryHeads(backend, {}, { onSkip: options.onSkip });
  return rows.map(({ id, version }) => ({ id, version }));
}

export async function queryHeads(
  backend: StorageBackend,
  filter: QueryFilter = {},
  options: HeadQueryOptions = {},
): Promise<HeadResult[]> {
  const rows = backend.queryHeads
    ? await backend.queryHeads(filter, options)
    : await scanHeads(backend, filter.prefix, options);
  return matchingRows(rows, filter);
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
  const trimmed = doc.body.trimEnd();
  return `${trimmed}${trimmed ? "\n\n" : ""}[${text}](${href})\n`;
}

function parseRelationshipBodyLinks(doc: OkfDocument, projection: RelationshipProjection | null): Link[] {
  if (!projection?.conceptsOnly) return parseLinksFromDoc(doc);
  const bodyLinks = readCommonMarkLinks(doc.body);
  if (bodyLinks === null) throw new InvalidInputError(`Cannot derive links for '${doc.id}': Markdown exceeds parser limits.`);
  return resolveDocumentLinks(doc.id, bodyLinks, "0.3");
}

export interface EdgeScanOptions extends QueryOptions {
  /** Check the edition used to resolve these links. Diagnostic reads may omit this and tolerate a malformed root. */
  readonly validateEdition?: (edition: string) => void;
}

/** Use one observation of the root for validation and link derivation, including on a retry. */
export async function readEdgeEdition(
  backend: Pick<StorageBackend, "readReserved">,
  validate?: EdgeScanOptions["validateEdition"],
): Promise<string | undefined> {
  const edition = await readBundleOkfVersion(backend, { allowMalformedRoot: !validate });
  validate?.(resolveOkfEdition(edition));
  return edition;
}

/** Read links from a folder's cached facts or the documents themselves. With a source selector,
 * read only those sources and their selected or discovered targets. Wider reads then return pending. */
export async function edgeSourceFromBackend(
  backend: StorageBackend,
  options: EdgeScanOptions & { readonly selection?: EdgeSelectionV1 } = {},
): Promise<EdgeSource> {
  const scope = edgeScope(options.selection);
  // Cached source arrays have no edition to validate.
  if (!scope && !options.validateEdition) {
    const indexed = await backend.relationshipSources?.(options);
    if (indexed !== undefined) return memoryEdgeSource(indexed);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await readEdgeInventory(backend, options, scope);
    if (result) return result;
  }
  throw new InvalidInputError("Source documents changed while reading their links. Read again.");
}

/** After discovering targets from sources, check that both still belong to
 * the same inventory and edition. Readers separately validate source versions. */
export async function confirmEdgeInventory(
  backend: Pick<StorageBackend, "list" | "readReserved">,
  inventory: readonly string[],
  includes: (id: string) => boolean,
  edition: string | undefined,
): Promise<string[] | undefined> {
  const before = inventory.filter(includes);
  const after = (await backend.list()).filter(includes);
  if (before.length !== after.length || before.some((id, i) => id !== after[i])) return undefined;
  return (await readBundleOkfVersion(backend, { allowMalformedRoot: true })) === edition ? before : undefined;
}

async function readEdgeInventory(backend: StorageBackend, options: EdgeScanOptions, scope: ReturnType<typeof edgeScope>) {
  const { ids, includes, outgoing, expand } = await edgeInventory(backend, scope);
  // Both passes report skips in the original listing order, just like the index.
  const skipped = new Map<string, SkippedDoc>();
  const { onSkip } = options;
  const scan = outgoing && onSkip ? { onSkip: (row: SkippedDoc) => void skipped.set(row.id, row) } : options;
  const [docs, edition] = await Promise.all([
    scanDocuments(backend, undefined, scan, ids),
    readEdgeEdition(backend, options.validateEdition),
  ]);
  const sources = docs.map(({ doc }) => relationshipSource(doc, edition));
  if (!scope) return memoryEdgeSource(resolveRelationshipSources(sources, edition));
  if (!outgoing) return scopedMemoryEdgeSource(sources, { ...scope, includes: includes ?? (() => true) });

  const targets = new Set<string>();
  for (const source of sources) for (const link of source.links) {
    if ((outgoing.text === undefined || link.text === outgoing.text) && !includes(link.to)) targets.add(link.to);
  }
  const { other, covered, inventory, reader } = await expand(targets);
  for (const { doc } of await scanDocuments(backend, undefined, scan, other)) sources.push(relationshipSource(doc, edition));
  if (targets.size) {
    if (!await confirmEdgeInventory(reader, inventory, covered, edition)) return undefined;
    const checked = await scanDocuments(backend, undefined, { onSkip: () => {} }, ids);
    if (docs.length !== checked.length || docs.some(({ doc, version }, i) =>
      doc.id !== checked[i]!.doc.id || version !== checked[i]!.version)) return undefined;
  }
  if (onSkip && skipped.size) for (const id of inventory) {
    const row = skipped.get(id);
    if (row) onSkip(row);
  }
  return scopedMemoryEdgeSource(sources, { ...scope, includes: covered });
}

export async function queryEdges(
  backend: StorageBackend,
  filter: EdgeFilter = {},
  options: QueryOptions = {},
): Promise<Link[]> {
  const selection = edgeSelection(filter);
  const read = await findEdges(await edgeSourceFromBackend(backend, options), selection);
  return read.status === "ready" ? [...read.edges] : [];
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
  return relationshipPage(await edgeSourceFromBackend(backend, options), documentId, limit, after);
}

function trimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Derive unfiltered relationships from a document using its admitted root edition. */
export function relationshipSource(doc: OkfDocument, okfVersion?: string): RelationshipSource {
  return deriveRelationshipSource(doc, relationshipProjectionForEdition(okfVersion));
}

/** Derive occurrences using the same semantics identified by the persisted projection key. */
export function deriveRelationshipSource(doc: OkfDocument, projection: RelationshipProjection | null): RelationshipSource {
  const source = { id: doc.id, title: trimmedString(doc.frontmatter.title), type: trimmedString(doc.frontmatter.type) };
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

export { bundleSkillName, parseBundleSkill } from "./bundle-skill.js";
