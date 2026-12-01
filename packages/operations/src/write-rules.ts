/**
 * Core's rules for writes that a door asks for (`WriteRulePorts.rules`), beyond the ones every write
 * runs. Each is off unless the door names it, because a hosted service has its own check that
 * answers first and decides differently: its definition writers may replace a Convention after its
 * own proof, and its sync pushes `docs/bundle` and `docs/dependencies` as ordinary documents. The
 * local ports (`local.ts`) turn on the three bundle rules; the CLI's `doc write` turns on the two
 * whole-replace guards it has always had.
 *
 * A refusal is `validation_failed`, nothing saved, with Core's typed error as its `cause`, which a
 * door in the same process may word; its text never reaches the answer, since it can quote values.
 */
import { BUNDLE_NAME_DOC_ID, BUNDLE_NAME_DOC_TYPE, BundleIdRefusedError, DEPENDENCIES_DOC_ID, assertDependencyDocument, bundleIdDeclaration, declaredBundleId } from "@superbee/core/dependencies";
import { DocumentReplaceRefusedError, assertWholeDocumentReplace } from "@superbee/core/document-replace-rules";
import type { OkfDocument, StorageBackend } from "@superbee/core/storage";
import { notApplied } from "./document-writes.js";

/**
 * A rule a door may ask a write to run:
 * - `convention_overwrite` (replace): a Kind's Convention is never replaced whole (Core's
 *   whole-replace rule), so its schema is never dropped by a caller that does not send it.
 * - `body_would_blank` (replace): an empty body never blanks a non-empty stored one, for a door
 *   whose empty body means its caller gave none.
 * - `bundle_id` (update, replace): the bundle's declared `bundle_id` in `docs/bundle` never changes
 *   or goes, and another document is never taken over as `docs/bundle`, since links from other
 *   bundles resolve against it.
 * - `dependencies` (create, update, replace): `docs/dependencies` never gains a problem Core's
 *   parser drops, never takes over a document of another type, and its `dependencies` stays a
 *   mapping.
 */
export type WriteRule = "convention_overwrite" | "body_would_blank" | "bundle_id" | "dependencies";

/** The rules a door asks a write to run. */
export interface WriteRulePorts {
  /** Core's rules this write runs beyond its own (`WriteRule`). Absent: none. */
  readonly rules?: readonly WriteRule[];
}

/** The bundle rules a local door runs: the person's own folder has no other check of them. */
export const LOCAL_WRITE_RULES: readonly WriteRule[] = Object.freeze(["convention_overwrite", "bundle_id", "dependencies"]);

const refused = (cause: unknown) => notApplied("validation_failed", {}, cause);

/** Runs `check`, refusing with what Core throws behind it. */
function asRefusal(check: () => void): void {
  try {
    check();
  } catch (error) {
    throw refused(error);
  }
}

/** A replace's whole-document rules the door asked for, over the stored document it read, before
 * anything else judges the replacement (Core's order for a whole replace). */
export function assertWholeReplaceRules(ports: WriteRulePorts, id: string, existing: OkfDocument, body: string): void {
  const rules = ports.rules ?? [];
  if (rules.includes("convention_overwrite")) asRefusal(() => assertWholeDocumentReplace(id, existing, { bodySupplied: true }));
  if (rules.includes("body_would_blank") && body === "" && existing.body.trim() !== "")
    throw refused(new DocumentReplaceRefusedError({ reason: "body_would_blank", id, existingBodyChars: existing.body.length }));
}

/** The bundle rules the door asked for, on the document a write would save (`candidate`) over the
 * stored one (`stored`, absent for a create). */
export async function assertBundleRules(
  ports: WriteRulePorts,
  store: StorageBackend,
  stored: OkfDocument | undefined,
  candidate: OkfDocument,
): Promise<void> {
  const rules = ports.rules ?? [];
  if (rules.includes("bundle_id") && candidate.id === BUNDLE_NAME_DOC_ID && stored) asRefusal(() => assertBundleId(stored, candidate));
  if (rules.includes("dependencies") && candidate.id === DEPENDENCIES_DOC_ID) {
    const selfBundleId = await bundleIdOf(store);
    asRefusal(() => assertDependencyDocument(stored, candidate, selfBundleId === undefined ? {} : { selfBundleId }));
  }
}

const namesBundle = (doc: OkfDocument) => typeof doc.frontmatter.type === "string" && doc.frontmatter.type.trim() === BUNDLE_NAME_DOC_TYPE;

/** `docs/bundle` keeps its declared id: Core's declaration rule for the id the candidate declares,
 * and a declared id the candidate drops (by its field or its type) is a change too. */
function assertBundleId(stored: OkfDocument, candidate: OkfDocument): void {
  const requested = candidate.frontmatter.bundle_id;
  if (namesBundle(candidate) && typeof requested === "string") {
    bundleIdDeclaration(stored, requested);
    return;
  }
  const current = namesBundle(stored) ? (stored.frontmatter.bundle_id ?? null) : null;
  if (current !== null) throw new BundleIdRefusedError({ reason: "bundle_id_differs", current, requested: typeof requested === "string" ? requested : "" });
}

/** The bundle's own declared id, which a dependency may not name; none when it cannot be read. */
async function bundleIdOf(store: StorageBackend): Promise<string | undefined> {
  try {
    return declaredBundleId((await store.read(BUNDLE_NAME_DOC_ID)).doc);
  } catch {
    return undefined;
  }
}
