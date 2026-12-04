import { compareCodePoints } from "./code-point-order.js";
import { compareCodeUnits } from "./code-unit-order.js";
import { resolveOkfEdition } from "./okf-authoring.js";
import type { EdgeSource } from "./edges/source.js";
import type { ConceptId, Link, Version } from "./types.js";
import { versionOfBytes } from "./versioning.js";

/** Derived index generation. Advance when parsing or grouping changes the stored occurrences. */
export const RELATIONSHIP_PARSER_VERSION = "links/v3";
export const CONCEPT_RELATIONSHIP_PARSER_VERSION = `${RELATIONSHIP_PARSER_VERSION}/okf-0.3` as const;
const legacyProjection = { parserVersion: RELATIONSHIP_PARSER_VERSION, conceptsOnly: false } as const;
const conceptProjection = { parserVersion: CONCEPT_RELATIONSHIP_PARSER_VERSION, conceptsOnly: true } as const;

export type RelationshipProjection = typeof legacyProjection | typeof conceptProjection;
export const RELATIONSHIP_PROJECTION_VERSIONS = [legacyProjection.parserVersion, conceptProjection.parserVersion] as const;

/** Reuse an identity only when both the occurrences and the endpoint decisions agree. */
export function relationshipProjectionForEdition(edition?: string): RelationshipProjection | null {
  switch (resolveOkfEdition(edition)) {
    case "0.1":
    case "0.2":
      return legacyProjection;
    case "0.3":
      return conceptProjection;
    default:
      return null;
  }
}

export const MAX_RELATIONSHIP_PAGE_ROWS = 30;

export interface RelationshipPosition {
  direction: "incoming" | "outgoing";
  documentId: ConceptId;
  labelKey: Version;
}

/** A label may be bounded for presentation. Use labelKey from the full authored label to seek. */
export type IndexedRelationshipPage =
  | { status: "uninstalled" | "pending" | "not_found" }
  | { status: "ready"; rows: (RelationshipPosition & { label: string; title: string | null })[]; more: boolean };

/**
 * Page the relationships of a document in an already selected bundle. Exclude self-links and
 * absent endpoints. Return one row per direction, neighbor and full label, ordered by
 * compareRelationshipPositions, starting strictly after the supplied position. The adapter
 * reports missing or incomplete index state before returning any partial rows.
 */
export type RelationshipPageReader = (
  documentId: ConceptId,
  limit: number,
  after?: RelationshipPosition,
) => Promise<IndexedRelationshipPage>;

/** Match UTF-8 binary ordering for canonical document IDs, including supplementary characters. */
export function compareRelationshipPositions(a: RelationshipPosition, b: RelationshipPosition): number {
  return compareCodeUnits(a.direction, b.direction) ||
    compareCodePoints(a.documentId, b.documentId) ||
    compareCodeUnits(a.labelKey, b.labelKey);
}

interface RelationshipOccurrenceGroup {
  target: ConceptId;
  label: string;
  labelKey: Version;
  occurrences: [ordinal: number, href: string][];
}

/** Group one document's local parser output while keeping each authored occurrence for a graph read. */
export function groupRelationshipOccurrences(
  links: readonly Pick<Link, "to" | "text" | "href">[],
): RelationshipOccurrenceGroup[] {
  const groups = new Map<string, RelationshipOccurrenceGroup>();
  for (const [ordinal, { to, text, href }] of links.entries()) {
    const key = JSON.stringify([to, text]);
    const group = groups.get(key) ?? { target: to, label: text, labelKey: versionOfBytes(text), occurrences: [] };
    groups.set(key, group);
    group.occurrences.push([ordinal, href]);
  }
  return [...groups.values()];
}

/** One document's raw link occurrences: the source of both queryEdges and the relationship page. */
export interface RelationshipSource {
  id: ConceptId;
  title: string | null;
  /** The trimmed `type`, or null; absent only from a producer that does not classify. */
  type?: string | null;
  links: Link[];
  /** Required when the producer classified an OKF 0.3 source. */
  concept?: boolean;
}

/** Keep v0.3 graph edges between concepts while leaving authored link diagnostics intact. */
export function resolveRelationshipSources(sources: RelationshipSource[], okfVersion?: string): RelationshipSource[] {
  if (!relationshipProjectionForEdition(okfVersion)?.conceptsOnly) return sources;
  const concepts = sources.filter((source) => source.concept);
  const ids = new Set(concepts.map(({ id }) => id));
  return concepts.map((source) => ({ ...source, links: source.links.filter(({ to }) => ids.has(to)) }));
}

/**
 * One page of a document's direct links over an edge source: one row per direction, neighbor and
 * full label, ordered by compareRelationshipPositions, starting strictly after `after`. Self links
 * and links to documents that are no nodes are left out; a document that is no node is `not_found`.
 */
export async function relationshipPage(
  source: EdgeSource,
  documentId: ConceptId,
  limit: number,
  after?: RelationshipPosition,
): Promise<IndexedRelationshipPage> {
  const self = await source.heads([documentId]);
  if (self.status !== "ready") return { status: self.status };
  if (!self.heads.has(documentId)) return { status: "not_found" };
  const only = { ids: [documentId], prefixes: [] };
  const [outgoing, incoming] = await Promise.all([source.edges({ from: only }), source.edges({ to: only })]);
  if (outgoing.status !== "ready") return { status: outgoing.status };
  if (incoming.status !== "ready") return { status: incoming.status };
  const links = [
    ...outgoing.edges.map((link) => ["outgoing", link.to, link.text] as const),
    ...incoming.edges.map((link) => ["incoming", link.from, link.text] as const),
  ].filter(([, neighbor]) => neighbor !== documentId);
  const neighbors = await source.heads([...new Set(links.map(([, neighbor]) => neighbor))]);
  if (neighbors.status !== "ready") return { status: neighbors.status };
  type Row = Extract<IndexedRelationshipPage, { status: "ready" }>["rows"][number];
  const rows = new Map<string, Row>();
  for (const [direction, neighbor, label] of links) {
    const head = neighbors.heads.get(neighbor);
    const key = JSON.stringify([direction, neighbor, label]);
    if (head === undefined || rows.has(key)) continue;
    rows.set(key, { direction, documentId: neighbor, label, labelKey: versionOfBytes(label), title: head.title });
  }
  const sorted = [...rows.values()].sort(compareRelationshipPositions);
  const start = after ? sorted.findIndex((row) => compareRelationshipPositions(row, after) > 0) : 0;
  if (start < 0) return { status: "ready", rows: [], more: false };
  return { status: "ready", rows: sorted.slice(start, start + limit), more: sorted.length > start + limit };
}
