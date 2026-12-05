/**
 * Core's rules for the bundle's own documents, which every create, update and replace runs: the
 * bundle's declared `bundle_id` in `docs/bundle`, and `docs/dependencies`. One more a door asks for
 * (`WriteRulePorts.rules`): `convention_schema`, which a folder runs and the hosted service does
 * not, since its model apply proves a whole-Convention change against every stored document
 * before it saves.
 *
 * A refusal is `invalid_input`, nothing saved, with a fixed message per rule (and an input issue at
 * the field it is about) saying what was refused and what to do instead. It never quotes a value.
 * Core's typed error is its `cause`, which a door in the same process may word.
 */
import {
  BUNDLE_NAME_DOC_ID,
  BUNDLE_NAME_DOC_TYPE,
  BundleIdRefusedError,
  DEPENDENCIES_DOC_ID,
  DependencyDeclarationRefusedError,
  assertDependencyDocument,
  bundleIdDeclaration,
  declaredBundleId,
  type DependencyProblemCode,
} from "@superbee/core/dependencies";
import { DocumentReplaceRefusedError } from "@superbee/core/document-replace-rules";
import { assertExpiryFields, EditionUnsupportedFieldError } from "@superbee/core/okf-authoring";
import { kindTypeKey } from "@superbee/core/kind-undeclared-fields";
import type { KindConvention, KindRegistry } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
import type { OkfDocument, StorageBackend } from "@superbee/core/storage";
import { canonicalJson } from "./canonical-json.js";
import { issuePath } from "./document-writes.js";
import { OperationRefusal } from "./operation.js";

/**
 * A rule a door may ask a write to run: `convention_schema` (create, update, replace), a Kind's
 * Convention stays a Convention, and keeps what it `governs` and its field declarations (`fields`:
 * required, optional, values, types...), which change only through `kinds.change-field.v1`, which
 * checks the documents of that Kind; and a new Convention never governs a type a stored Convention
 * already governs (compared with case, spacing, hyphens and underscores ignored, as the registry's
 * near-miss check reads a type). Anything else about a Convention (title, body, links, nested
 * settings such as `links` or `claim`) may change.
 *
 * Every write also runs, whatever the door says: `docs/bundle`'s declared `bundle_id` never changes
 * or goes, and another document is never taken over as `docs/bundle`, since links from other
 * bundles resolve against it (update, replace); and `docs/dependencies` never gains a problem
 * Core's parser drops, never takes over a document of another type, and its `dependencies` stays a
 * mapping (create, update, replace).
 */
export type WriteRule = "convention_schema";

/** The rules a door asks a write to run. */
export interface WriteRulePorts {
  /** Core's rules this write runs beyond the ones every write runs (`WriteRule`). Absent: none. */
  readonly rules?: readonly WriteRule[];
}

/** Each rule's answer: what was refused, and what to do instead. */
export const WRITE_RULE_MESSAGES = Object.freeze({
  convention_schema:
    "A Kind's Convention keeps its type, what it governs and its field declarations through a document write: nothing was saved. Change a field with change_kind_field, which checks the documents of that Kind; send type, governs and fields as read.",
  convention_governed:
    "A Kind this bundle already governs keeps its one Convention: nothing was saved. Change that Kind's fields with change_kind_field; a new Convention may govern only a type no Kind governs yet.",
  bundle_id:
    "docs/bundle keeps its declared bundle_id, which links from other bundles resolve against: nothing was saved. A document write cannot change or remove it; send it as read.",
  not_bundle_name_doc: "docs/bundle holds another document, which a write cannot turn into the bundle's name and id: nothing was saved.",
  dependencies_type: "docs/dependencies holds another document, which a write cannot turn into the bundle's dependency declaration: nothing was saved.",
  dependencies_shape: "docs/dependencies would not be a mapping of alias to entry: nothing was saved. Send dependencies as a mapping.",
} as const);

/** What a dependency declaration needs, per problem Core's parser drops an entry for. */
const DEPENDENCY_PROBLEMS: Readonly<Partial<Record<DependencyProblemCode, string>>> = Object.freeze({
  DEP_ALIAS: "each alias is a lowercase letter followed by lowercase letters, digits or hyphens, at most 63 characters",
  DEP_SHAPE: "each entry is a mapping with a bundle_id",
  DEP_BUNDLE_ID: "each bundle_id is lowercase letters and digits joined by '.', '_' or '-'",
  DEP_PIN: "a pin is a commit of 7 to 40 hex digits or a sha256: digest",
  DEP_PATH_ABSOLUTE: "a path is relative, with forward slashes",
  DEP_SELF: "no entry names this bundle's own bundle_id",
  DEP_DUPLICATE_BUNDLE: "no two aliases name the same bundle_id",
  DEP_RESERVED_KEY: "no entry uses the reserved keys use, version or channel",
});

/** A rule's refusal: `message` as the answer and as the issue at `path`, Core's `cause` behind it. */
const refused = (message: string, path: string, cause: unknown) =>
  new OperationRefusal("invalid_input", message, { writeState: "not_applied", inputIssues: [{ path: issuePath(path), message }] }, { cause });

/** The bundle rules every write operation runs (the edition's expiry fields among them), and the ones the door asked for, on the document a write would save (`candidate`) over the
 * stored one (`stored`, absent for a create) on the bundle's `edition`. `at` is where the write's input carries frontmatter
 * (`frontmatter`, or an update's `setFields`). */
export async function assertBundleRules(
  ports: WriteRulePorts,
  store: StorageBackend,
  stored: OkfDocument | undefined,
  candidate: OkfDocument,
  at: string,
  edition: string,
): Promise<void> {
  try {
    assertExpiryFields(edition, candidate.frontmatter, stored?.frontmatter);
  } catch (error) {
    if (!(error instanceof EditionUnsupportedFieldError)) throw error;
    throw refused(error.message, `${at}.${error.field}`, error);
  }
  const rules = ports.rules ?? [];
  if (rules.includes("convention_schema") && stored) assertConventionSchema(stored, candidate, at);
  if (rules.includes("convention_schema") && !stored) await assertNewConvention(store, candidate, at);
  if (candidate.id === BUNDLE_NAME_DOC_ID && stored) {
    try {
      assertBundleId(stored, candidate);
    } catch (error) {
      if (!(error instanceof BundleIdRefusedError)) throw error;
      if (error.reason === "not_bundle_name_doc") throw refused(WRITE_RULE_MESSAGES.not_bundle_name_doc, `${at}.type`, error);
      throw refused(WRITE_RULE_MESSAGES.bundle_id, `${at}.bundle_id`, error);
    }
  }
  if (candidate.id === DEPENDENCIES_DOC_ID) {
    const selfBundleId = await bundleIdOf(store);
    try {
      assertDependencyDocument(stored, candidate, selfBundleId === undefined ? {} : { selfBundleId });
    } catch (error) {
      if (!(error instanceof DependencyDeclarationRefusedError)) throw error;
      throw dependencyRefusal(error, at);
    }
  }
}

/** A stored Convention keeps its type, what it governs and its field declarations. */
function assertConventionSchema(stored: OkfDocument, candidate: OkfDocument, at: string): void {
  if (!stored.id.startsWith("conventions/") || stored.frontmatter.type !== "Convention") return;
  const same = (key: string) => canonicalJson(stored.frontmatter[key] ?? null) === canonicalJson(candidate.frontmatter[key] ?? null);
  const changed = ["type", "governs", "fields"].find((key) => !same(key));
  if (changed === undefined) return;
  const cause = new DocumentReplaceRefusedError({
    reason: "convention_overwrite",
    id: stored.id,
    governs: typeof stored.frontmatter.governs === "string" ? stored.frontmatter.governs : undefined,
  });
  throw refused(WRITE_RULE_MESSAGES.convention_schema, `${at}.${changed}`, cause);
}

/** The types whose Kind is the model's own: never changed by a Kind field change, drafted or
 * declined. */
export const RESERVED_GOVERNED_TYPES: ReadonlySet<string> = new Set(["Convention", "Connector", "View", "Site"]);
const RESERVED_KEYS: ReadonlySet<string> = new Set([...RESERVED_GOVERNED_TYPES].map(kindTypeKey));

/** Whether `type` is one of {@link RESERVED_GOVERNED_TYPES}, in any spelling the registry's
 * near-miss check treats as the same type. */
export const isReservedGovernedType = (type: string): boolean => RESERVED_KEYS.has(kindTypeKey(type));

/** The Kind of `registry` that governs `type` or a near-miss spelling of it (case, spacing,
 * hyphens and underscores ignored, as the registry's near-miss check reads a type), if any. */
export function kindGoverning(registry: KindRegistry, type: string): KindConvention | undefined {
  return [...registry.kinds.values()].find((kind) => kindTypeKey(kind.governs) === kindTypeKey(type));
}

/** A new Convention governs only a type no stored Convention governs, in any spelling the
 * registry's near-miss check treats as the same type. A Convention for one of the model's own types
 * (`RESERVED_GOVERNED_TYPES`) may still be created here: no recipe defines the View Kind, so a
 * hand-authored one is how a folder declares it. */
async function assertNewConvention(store: StorageBackend, candidate: OkfDocument, at: string): Promise<void> {
  const governs = candidate.frontmatter.governs;
  if (!candidate.id.startsWith("conventions/") || candidate.frontmatter.type !== "Convention" || typeof governs !== "string") return;
  const existing = kindGoverning(await loadKinds({ root: "/", backend: store }), governs);
  if (existing === undefined) return;
  const cause = new DocumentReplaceRefusedError({ reason: "convention_overwrite", id: existing.id, governs: existing.governs });
  throw refused(WRITE_RULE_MESSAGES.convention_governed, `${at}.governs`, cause);
}

/** A dependency refusal in a fixed message per reason, at the entry it is about. */
function dependencyRefusal(error: DependencyDeclarationRefusedError, at: string): OperationRefusal {
  const { refusal } = error;
  if (refusal.reason === "document_type") return refused(WRITE_RULE_MESSAGES.dependencies_type, `${at}.type`, error);
  if (refusal.reason === "problem_introduced" || refusal.reason === "entry_invalid") {
    const need = DEPENDENCY_PROBLEMS[refusal.code] ?? "each entry parses";
    const message = `docs/dependencies would gain a declaration its parser drops: nothing was saved. Check that ${need}, then send it again.`;
    const alias = "problemAlias" in refusal ? refusal.problemAlias : refusal.alias;
    return refused(message, alias === DEPENDENCIES_DOC_ID ? `${at}.dependencies` : `${at}.dependencies.${alias}`, error);
  }
  return refused(WRITE_RULE_MESSAGES.dependencies_shape, `${at}.dependencies`, error);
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
