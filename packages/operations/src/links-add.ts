/**
 * `links.add.v1`: add one link to a stored document with Core's link-add plan and its append, as a
 * patch through Core's mutation.
 *
 * Core plans the link (`planLocalLinkAdd`, `planQualifiedLinkAdd`): it refuses a reserved target,
 * text the link scanner cannot read back, and a target whose href would not read back as this one
 * link. Core's `appendedLinkBody` appends it unless the document already carries a link to the
 * same target with the same text, which answers `changed: false`. The result is validated strictly
 * against the document's Kind and saved with a compare-and-swap: on `expectedVersion` when the
 * caller sends one (a concurrent write answers `version_conflict`), else on the version each
 * attempt read. After a save, Core's link findings ride on the receipt as warnings; they never
 * block the link.
 *
 * Every refusal says what was saved (`document-writes.ts`).
 */
import { mutateDocument, DocumentNotFoundError } from "@superbee/core/document-mutation";
import { DEPENDENCIES_DOC_ID, parseDependencies } from "@superbee/core/dependencies";
import { appendedLinkBody, type AppendedLinkTarget } from "@superbee/core/engine";
import type { KindRegistry } from "@superbee/core/kinds";
import {
  LinkAddRefusedError,
  assertLinkTextWritable,
  planLocalLinkAdd,
  planQualifiedLinkAdd,
  type LinkAddRefusal,
} from "@superbee/core/link-add";
import {
  collectLinkDeclarations,
  linkTargetAbsentFinding,
  linkTypeFinding,
  qualifiedEdgeViolation,
  type LinkTargetReader,
} from "@superbee/core/link-findings";
import { isQualifiedHref } from "@superbee/core/qualified-links";
import type { OkfDocument, StorageBackend } from "@superbee/core/storage";
import type { z } from "zod";
import { documentIdSchema } from "./document-schemas.js";
import {
  bodyPosture,
  bundleEdition,
  checkCandidate,
  invalidInput,
  refreshLegacyClock,
  refuseReservedId,
  reportSaved,
  stillActive,
  watchedStore,
  writeClock,
  writeKinds,
  writeRefusal,
  type CandidateCheckPorts,
  type ChangePorts,
  type DocumentWritePorts,
} from "./document-writes.js";
import { linksAddContract } from "./links-add-contract.js";
import { defineOperation } from "./operation.js";

/** A link add's ports: the document-write ports, the door's candidate check, and whether OKF 0.1's
 * legacy `timestamp` is kept as stored (`keepLegacyTimestamp`, as an update takes it). An append
 * never drops or relabels a link and never changes the type, so those are not the door's to set. */
export interface LinkAddPorts extends DocumentWritePorts, CandidateCheckPorts, Pick<ChangePorts, "keepLegacyTimestamp"> {}

type LinkAddData = z.output<typeof linksAddContract.data>;
type Warning = NonNullable<LinkAddData["warnings"]>[number];

/** Core's refusal at the input it is about, in fixed words that never quote what was sent. */
function refused(refusal: LinkAddRefusal) {
  switch (refusal.reason) {
    case "reserved_target":
      return invalidInput("to", "A bundle's own files (index, log) are never documents and cannot be linked to.");
    case "href_not_readable":
      return invalidInput("to", "This target cannot be written as a link from this document that reads back to it.");
    case "text_not_writable":
      return invalidInput("text", "Link text cannot contain [, ], \\ or a line break.");
    case "qualified_href_invalid":
    case "qualified_target_invalid":
      return invalidInput("to", "This is not a document id another bundle can be linked at, or an okf://alias/id.md link.");
    case "alias_mismatch":
      return invalidInput("alias", "The alias differs from the one in the okf:// link.");
    case "alias_missing":
      return invalidInput("alias", "A link into another bundle needs that bundle's alias.");
  }
}

/** The link Core plans for the input: its target, href and text. */
function plan(input: z.output<typeof linksAddContract.input>): { target: AppendedLinkTarget; href: string; text: string } {
  const { documentId, to, alias } = input;
  try {
    if (alias !== undefined || isQualifiedHref(to)) {
      const planned = planQualifiedLinkAdd(to, alias);
      const text = input.text?.trim() || planned.id;
      assertLinkTextWritable(text);
      return { target: { kind: "qualified", alias: planned.alias, id: planned.id }, href: planned.href, text };
    }
    if (!documentIdSchema.safeParse(to).success)
      throw invalidInput("to", "Send a document id in this bundle, or an alias with an id in that bundle.");
    const text = input.text?.trim() || to;
    const planned = planLocalLinkAdd(documentId, to, text);
    return { target: { kind: "local", to: planned.normalizedTo }, href: planned.href, text };
  } catch (error) {
    if (error instanceof LinkAddRefusedError) throw refused(error.refusal);
    throw error;
  }
}

/** A target reader over the store: absent is `undefined`; another spelling of an existing
 * document, or any other failure, is thrown. */
const targetReader =
  (store: StorageBackend): LinkTargetReader =>
  async (id) => {
    try {
      return (await store.read(id)).doc;
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT" || error instanceof DocumentNotFoundError) return undefined;
      throw error;
    }
  };

/** Refuses a target that names an existing document by another spelling (letter case, Unicode
 * form): that link could never point at a document. Any other read failure is left to the
 * findings after the save, as a link to a document that cannot be read yet is still a link. */
async function refuseAliasedTarget(read: LinkTargetReader, to: string): Promise<void> {
  try {
    await read(to);
  } catch (error) {
    if ((error as { name?: unknown })?.name === "FilesystemIdentityAliasError")
      throw invalidInput("to", "Another document differs from this target only by letter case or Unicode form; link to that document's id.");
  }
}

/** Core's findings on the link just saved, as warnings: never a refusal. */
async function findings(
  read: LinkTargetReader,
  registry: KindRegistry,
  link: { target: AppendedLinkTarget; text: string; sourceType: string },
): Promise<Warning[]> {
  const { target, text, sourceType } = link;
  const warnings: Warning[] = [];
  const warn = (code: Warning["code"], field: Warning["field"]) => warnings.push({ code, severity: "warning", field });
  try {
    if (target.kind === "local") {
      const typed = await linkTypeFinding(registry, { sourceType, text, to: target.to }, read);
      if (typed) warn(typed.code as Warning["code"], "text");
      if (await linkTargetAbsentFinding({ to: target.to }, read)) warn("LINK_TARGET_ABSENT", "to");
    } else {
      const declared = parseDependencies((await read(DEPENDENCIES_DOC_ID)) ?? null);
      if (!declared.dependencies.has(target.alias)) warn("LINK_ALIAS_UNDECLARED", "alias");
      if (qualifiedEdgeViolation(collectLinkDeclarations(registry).get(text), sourceType, target.alias))
        warn("LINK_TYPE_VIOLATION", "text");
    }
  } catch {
    // The link is saved; only the checks about it could not run.
    return [{ code: "LINK_LINT_UNAVAILABLE", severity: "warning", field: "text" }];
  }
  return warnings;
}

export const linksAdd = defineOperation<
  typeof linksAddContract.id,
  typeof linksAddContract.input,
  typeof linksAddContract.data,
  (typeof linksAddContract.refusals)[number],
  LinkAddPorts
>(linksAddContract, async (ports, input, context) => {
  const { store, actor, producer } = ports;
  const { documentId: id, expectedVersion } = input;
  refuseReservedId(id);
  const { target, href, text } = plan(input);

  const { backend, started } = watchedStore(store, context);
  const read = targetReader(backend);
  let registry: KindRegistry | undefined;
  let edition: string | undefined;
  let prior: OkfDocument | undefined;
  let sourceType = "";
  try {
    stillActive(context);
    if (target.kind === "local") await refuseAliasedTarget(read, target.to);
    edition = await bundleEdition(backend);
    registry = await writeKinds(ports, backend);
    stillActive(context);
    const now = writeClock(ports, context);
    const result = await mutateDocument({
      bundle: { root: "/", backend },
      id,
      registry,
      mode: "patch",
      onAbsent: "fail",
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      strict: true,
      ...bodyPosture({}, edition),
      ...(actor === undefined ? {} : { actor }),
      ...(producer === undefined ? {} : { producer }),
      now,
      buildCandidate: (existing, { okfVersion }) => {
        stillActive(context);
        if (!existing) throw new DocumentNotFoundError(id);
        sourceType = typeof existing.frontmatter.type === "string" ? existing.frontmatter.type : "";
        const body = appendedLinkBody(existing, { href, text, target }, okfVersion);
        if (body === undefined) return { frontmatter: existing.frontmatter, body: existing.body };
        return { frontmatter: refreshLegacyClock(existing.frontmatter, okfVersion, now, ports.keepLegacyTimestamp === true), body };
      },
      assertCandidate: async (existing, candidate) => {
        stillActive(context);
        if (!existing) return;
        prior = existing;
        await checkCandidate(ports, existing, { id, ...candidate }, context);
      },
    });
    await reportSaved(ports, { ...result, ...(prior ? { prior } : {}), edition });
    const warnings = result.changed ? await findings(read, registry, { target, text, sourceType }) : [];
    const data: LinkAddData = {
      documentId: id,
      version: result.version,
      changed: result.changed,
      to: target.kind === "local" ? target.to : target.id,
      ...(target.kind === "qualified" ? { alias: target.alias } : {}),
      href,
      text,
      ...(warnings.length ? { warnings } : {}),
    };
    return data;
  } catch (error) {
    throw writeRefusal(linksAddContract, error, { started: started(), registry, conflict: "version_conflict", edition });
  }
});
