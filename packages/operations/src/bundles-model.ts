/** `bundles.model.v1`: the bundle's declared Kinds and relationships, over the store. */
import type { z } from "zod";
import { readBundleOkfVersion } from "@superbee/core/bundle-ops";
import { resolveOkfEdition } from "@superbee/core/okf-authoring";
import { projectDomainModelV0 } from "@superbee/core/domain-model";
import { CONVENTIONS_PREFIX, freshnessHorizonMs, kindDeprecationProblems } from "@superbee/core/kinds";
import { loadKinds } from "@superbee/core/kinds-load";
import type { ReadResult, ReservedReadResult, StorageBackend } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import {
  MODEL_MAX_CANDIDATES,
  MODEL_MAX_REGISTRY_WARNINGS,
  bundlesModelContract,
  domainModelSchema,
  modelEditionSchema,
} from "./bundles-model-contract.js";
import { canonicalJson } from "./canonical-json.js";
import { OperationRefusal, defineOperation, type StorePorts } from "./operation.js";
import { checkActive } from "./run.js";

const validVersion = (version: string) => /^sha256:[a-f0-9]{64}$/.test(version);

// The store is read through a fence: only the root `index.md` and the documents under the
// conventions folder, each at one version for the whole read. A store that answers anything else
// is unavailable, never a model built from what it happened to return.
export const bundlesModel = defineOperation(bundlesModelContract, async ({ store }: StorePorts, _input, context) => {
  const active = () => checkActive(context);
  const versions = new Map<string, string>();
  let candidates: Set<string> | undefined;
  let root: ReservedReadResult | null | undefined;
  const read = async (id: string): Promise<ReadResult> => {
    active();
    if (!candidates?.has(id)) throw new OperationRefusal("backend_unavailable");
    const result = await store.read(id);
    active();
    if (
      result.doc.id !== id ||
      !validVersion(result.version) ||
      (versions.has(id) && versions.get(id) !== result.version)
    )
      throw new OperationRefusal("backend_unavailable");
    versions.set(id, result.version);
    return result;
  };
  const backend = new Proxy(store, {
    get(target, property) {
      if (property === "read") return read;
      // One at a time, so a source limit fails before a whole batch is buffered.
      if (property === "readMany")
        return async (ids: string[]) => {
          if (ids.length > MODEL_MAX_CANDIDATES) throw new OperationRefusal("result_too_large");
          const results: ReadResult[] = [];
          for (const id of ids) results.push(await read(id));
          return results;
        };
      if (property === "list")
        return async (prefix?: string) => {
          active();
          if (prefix !== CONVENTIONS_PREFIX) throw new OperationRefusal("backend_unavailable");
          const ids = await target.list(prefix);
          if (ids.length > MODEL_MAX_CANDIDATES) throw new OperationRefusal("result_too_large");
          if (new Set(ids).size !== ids.length || ids.some((id) => !id.startsWith(CONVENTIONS_PREFIX)))
            throw new OperationRefusal("backend_unavailable");
          candidates = new Set(ids);
          return ids;
        };
      if (property === "readReserved")
        return async (dir: string, name: string) => {
          active();
          if (dir !== "" || name !== "index.md") throw new OperationRefusal("backend_unavailable");
          if (root === undefined) root = await target.readReserved("", "index.md");
          return root;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
  const bundle = { root: "/bound-bundle", backend };
  let okfVersion: string | undefined;
  try {
    okfVersion = await readBundleOkfVersion(bundle);
  } catch (error) {
    if (error instanceof OperationRefusal) throw error;
    throw new OperationRefusal("validation_failed");
  }
  // A root that names no edition, or no root at all, is OKF 0.1, as every write reads it.
  const edition = modelEditionSchema.safeParse(resolveOkfEdition(okfVersion));
  if (!edition.success || (root && !validVersion(root.version))) throw new OperationRefusal("validation_failed");
  const registry = await loadKinds(bundle);
  // A broken declaration is answered as a warning beside the Kinds that read, never a refusal.
  if (registry.warnings.length > MODEL_MAX_REGISTRY_WARNINGS) throw new OperationRefusal("result_too_large");
  const projected = projectDomainModelV0(registry);
  // The keys the wire carries; Core may add metadata to a warning that the model does not.
  const wireWarning = ({ code, message, field, severity }: { code: string; message: string; field?: string; severity?: string }) => ({
    code,
    message,
    ...(field === undefined ? {} : { field }),
    ...(severity === undefined ? {} : { severity }),
  });
  const model = {
    ...projected,
    registryWarnings: projected.registryWarnings.map(wireWarning),
    kinds: projected.kinds.map((kind) => {
      const convention = registry.kinds.get(kind.governs);
      const horizon = convention ? freshnessHorizonMs(convention) : undefined;
      const types = convention?.fields.types;
      // A key only where the Kind declares it, so a model without one (and its version) is unchanged.
      const typed =
        types && Object.keys(types).length > 0 ? { ...kind, fields: { ...kind.fields, types: { ...types } } } : kind;
      const deprecated = convention?.deprecated;
      const problems = deprecated && convention ? kindDeprecationProblems(convention, registry) : [];
      return {
        ...typed,
        ...(horizon === undefined ? {} : { freshnessHorizonMs: horizon }),
        ...(convention?.order === undefined ? {} : { order: convention.order }),
        ...(convention?.undeclaredFields === undefined ? {} : { undeclaredFields: convention.undeclaredFields }),
        ...(deprecated === undefined
          ? {}
          : {
              deprecated: {
                fields: [...deprecated.fields],
                values: Object.fromEntries(Object.entries(deprecated.values).map(([field, values]) => [field, [...values]])),
                links: [...deprecated.links],
                ...(problems.length === 0 ? {} : { problems: problems.map(wireWarning) }),
              },
            }),
      };
    }),
  };
  if (!domainModelSchema.safeParse(model).success) throw new OperationRefusal("validation_failed");
  const definitions = model.kinds
    .map((kind) => {
      const version = versions.get(kind.id);
      if (!version) throw new OperationRefusal("backend_unavailable");
      return { documentId: kind.id, version };
    })
    .sort((a, b) => (a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0));
  // The model as Core projected it, checked above; parsing would rebuild it in schema key order.
  const data = {
    okfVersion: edition.data,
    rootVersion: root?.version ?? null,
    definitions,
    model: model as z.output<typeof domainModelSchema>,
  };
  // The model's version is over the model alone, so a door's own keys never change it.
  const modelVersion = versionOfBytes(canonicalJson(data));
  active();
  return { ...data, modelVersion };
});
