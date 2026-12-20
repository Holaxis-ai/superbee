import { captureRuntimeCallback } from "../runtime-context.js";
// CLI-owned adapter for the reusable loopback UI runtime. Generated asset bytes and bundle-name
// policy stay in this package; the listener/session/View/SSE mechanics live below it.
import {
  UI_READ_OPERATIONS,
  bootUiServer as bootUiServerRuntime,
  type UiServerHandle,
  type UiServerOptions as RuntimeUiServerOptions,
} from "@superbee/ui-server";
import type { Bundle } from "@superbee/core";
import { renderDocumentToStaticHtml } from "@superbee/markdown-renderer/static";
import { deriveBundleDisplayName } from "../bundle-name.js";
import { backendFor } from "@superbee/core/bundle-ops";
import { selectLocalInventory } from "@superbee/operations/local";
import { cliOperationContext, localRelationshipReader, runLocalOperation } from "../local-operations.js";
import { localReader } from "../local-search.js";
import { serveEmbeddedUiAsset } from "./assets.js";
import { createSharingLoader, createWorkspacesLoader } from "./sharing.js";
import { LocalViewAuthorizationStore } from "./view-authorizations.js";

export type { UiServerHandle };

type InjectedUiServerOption =
  | "serveAsset"
  | "resolveBundleDisplayName"
  | "loadSharingSummary"
  | "loadWorkspaces"
  | "relationshipReader"
  | "runOperation"
  | "selectInventory"
  | "renderDocument";
export type UiServerOptions = Omit<RuntimeUiServerOptions, InjectedUiServerOption>;

export function bootUiServer(options: UiServerOptions): Promise<UiServerHandle> {
  return bootUiServerRuntime({
    ...options,
    bundle: localReader(options.bundle),
    viewAuthorization: new LocalViewAuthorizationStore(options.bundle.root),
    renderDocument: renderDocumentToStaticHtml,
    serveAsset: serveEmbeddedUiAsset,
    resolveBundleDisplayName: captureRuntimeCallback(async (bundle: Bundle) => (await deriveBundleDisplayName(bundle)).name),
    loadSharingSummary: createSharingLoader(options.bundle.root),
    loadWorkspaces: createWorkspacesLoader(options.bundle.root),
    selectInventory: (inventory, signal) =>
      selectLocalInventory(backendFor(options.bundle), inventory, cliOperationContext(signal)),
    relationshipReader: signal => localRelationshipReader(options.bundle, { signal }),
    runOperation: (operationId, input, signal, inventory) =>
      runLocalOperation(options.bundle, operationId, input, { operations: UI_READ_OPERATIONS, signal, inventory }),
  });
}
