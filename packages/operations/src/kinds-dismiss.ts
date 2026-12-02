/**
 * `kinds.dismiss.v1`: Core's Kind decline (`prepareKindDismissal`) over a store. Core decides:
 * a type a Kind declares anything for is refused, a type already declined is left as it is, and
 * otherwise it creates the definition at the type's own id with the bundle's text for a decline
 * (create-only, so an id something else holds answers `document_exists` and is never overwritten).
 *
 * Every refusal says what was saved (`document-writes.ts`); Core's own refusal is its `cause`.
 */
import { mutateDocument } from "@superbee/core/document-mutation";
import { KindAuthoringError, prepareKindDismissal } from "@superbee/core/kind-authoring";
import type { KindRegistry } from "@superbee/core/kinds";
import {
  bundleEdition,
  invalidInput,
  reportSaved,
  stillActive,
  watchedStore,
  writeClock,
  writeRefusal,
  type DocumentWritePorts,
} from "./document-writes.js";
import { authoringRefusal } from "./kinds-draft.js";
import { kindsDismissContract } from "./kinds-dismiss-contract.js";
import { defineOperation } from "./operation.js";

export const kindsDismiss = defineOperation(kindsDismissContract, async (ports: DocumentWritePorts, input, context) => {
  const { store, actor, producer } = ports;
  if (input.kind.trim() !== input.kind) throw invalidInput("kind", "Send the type exactly as the documents spell it, without leading or trailing spaces.");
  const { backend, started } = watchedStore(store, context);
  let registry: KindRegistry | undefined;
  try {
    stillActive(context);
    const edition = await bundleEdition(backend);
    const bundle = { root: "/", backend };
    const prepared = await prepareKindDismissal(bundle, input.kind, {
      ...(actor === undefined ? {} : { actor }),
      now: writeClock(ports, context),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    stillActive(context);
    if (!prepared.options) {
      // Already declined: the definition as it is.
      const { version } = await backend.read(prepared.id);
      return { kind: input.kind, documentId: prepared.id, version, changed: false };
    }
    registry = prepared.options.registry;
    const result = await mutateDocument({ ...prepared.options, ...(producer === undefined ? {} : { producer }) });
    await reportSaved(ports, { ...result, edition });
    return {
      kind: input.kind,
      documentId: prepared.id,
      version: result.version,
      changed: result.changed,
      ...(prepared.catalog ? { catalog: { recipe: prepared.catalog.recipeId } } : {}),
    };
  } catch (error) {
    if (error instanceof KindAuthoringError) throw authoringRefusal(error, true);
    throw writeRefusal(kindsDismissContract, error, { started: started(), registry, conflict: "document_exists" });
  }
});
