import test from "node:test";
import assert from "node:assert/strict";
import { KIND_FIELD_TYPES as CORE_FIELD_TYPES, UNDECLARED_FIELDS_POLICIES } from "@superbee/core/kinds";
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { StorageBackend } from "@superbee/core/storage";
import { versionOfBytes } from "@superbee/core/versioning";
import { KIND_FIELD_TYPES, KIND_UNDECLARED_FIELDS, bundlesModel, canonicalJson, runOperation, type OperationContext } from "../dist/index.js";

const context = (overrides: Partial<OperationContext> = {}): OperationContext => ({
  requestId: "request-1",
  now: new Date(),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
  ...overrides,
});

const refusal = (code: string, message: string, retryable = false) => ({
  ok: false,
  operationId: "bundles.model.v1",
  error: { code, message, retryable },
});
const UNAVAILABLE = refusal("backend_unavailable", "The bundle backend is unavailable.", true);
const INVALID_DATA = refusal("validation_failed", "Stored bundle data failed validation.");

const ROOT = '---\nokf_version: "0.2"\ntitle: Example\n---\n# Example\n';
const TASK = {
  type: "Convention",
  title: "Task",
  governs: "Task",
  fields: {
    required: ["stage"],
    optional: ["owner", "due"],
    values: { stage: ["open", "done"] },
    types: { due: "date" },
    descriptions: { stage: "Where it stands" },
  },
  links: { owner: "Person" },
  freshness_horizon: "7d",
};
const PERSON = { type: "Convention", title: "Person", governs: "Person", fields: { required: [], optional: [] } };

async function bundle(root: string | null = ROOT, conventions: Record<string, object> = { task: TASK, person: PERSON }) {
  const store = new MemoryBackend();
  if (root !== null) await store.writeReserved("", "index.md", root);
  for (const [name, frontmatter] of Object.entries(conventions))
    await store.write(`conventions/${name}`, { id: `conventions/${name}`, frontmatter, body: "" });
  await store.write("tasks/a", { id: "tasks/a", frontmatter: { type: "Task", stage: "open" }, body: "" });
  return store;
}

test("a model answers Core's projection, its sources' versions in id order, and a version over the rest", async () => {
  const store = await bundle();
  const answer = await runOperation(bundlesModel, {}, { store }, context());
  assert.equal(answer.ok, true);
  const data = (answer as { data: Record<string, any> }).data;
  // Key order on the wire is the order the model is built in, not the schema's.
  assert.deepEqual(Object.keys(data), ["okfVersion", "rootVersion", "definitions", "model", "modelVersion"]);
  assert.equal(data.okfVersion, "0.2");
  assert.equal(data.rootVersion, (await store.readReserved("", "index.md"))!.version);
  assert.deepEqual(
    data.definitions,
    await Promise.all(
      ["conventions/person", "conventions/task"].map(async (id) => ({ documentId: id, version: (await store.read(id)).version })),
    ),
  );
  const { modelVersion, ...rest } = data;
  assert.equal(modelVersion, versionOfBytes(canonicalJson(rest)));
  const task = data.model.kinds.find((kind: { governs: string }) => kind.governs === "Task");
  // Core's parse of the horizon and the declared field types, only where the Kind declares them.
  assert.equal(task.freshnessHorizonMs, 7 * 24 * 60 * 60 * 1000);
  assert.deepEqual(task.fields.types, { due: "date" });
  const person = data.model.kinds.find((kind: { governs: string }) => kind.governs === "Person");
  assert.equal(Object.hasOwn(person, "freshnessHorizonMs"), false);
  assert.equal(Object.hasOwn(person.fields, "types"), false);
});

test("a Kind's reading order, undeclared-field policy and deprecation policy are answered only where declared", async () => {
  const task = { ...TASK, order: 20, undeclared_fields: "error", deprecated: { fields: ["owner"], links: ["owner"] } };
  const person = { ...PERSON, expects_inbound: { owner: "Task" } };
  const answer = await runOperation(bundlesModel, {}, { store: await bundle(ROOT, { task, person }) }, context());
  assert.equal(answer.ok, true);
  const kinds = (answer as { data: { model: { kinds: Record<string, any>[] } } }).data.model.kinds;
  const declared = kinds.find((kind) => kind.governs === "Task")!;
  assert.equal(declared.order, 20);
  assert.equal(declared.undeclaredFields, "error");
  // Core's problems for the policy: here the registry still expects inbound 'owner' links.
  assert.deepEqual(
    { ...declared.deprecated, problems: declared.deprecated.problems.map((p: { code: string; field: string }) => [p.code, p.field]) },
    { fields: ["owner"], values: {}, links: ["owner"], problems: [["KIND_DEPRECATION_INVALID", "deprecated.links.owner"]] },
  );
  const plain = kinds.find((kind) => kind.governs === "Person")!;
  for (const key of ["order", "undeclaredFields", "deprecated"]) assert.equal(Object.hasOwn(plain, key), false, key);
});

test("the same bundle answers the same version; a changed Kind answers another", async () => {
  const first = await runOperation(bundlesModel, {}, { store: await bundle() }, context());
  const again = await runOperation(bundlesModel, {}, { store: await bundle() }, context());
  assert.equal(JSON.stringify(first), JSON.stringify(again));
  const changed = await runOperation(
    bundlesModel,
    {},
    { store: await bundle(ROOT, { task: { ...TASK, title: "Work item" }, person: PERSON }) },
    context(),
  );
  assert.notEqual((changed as { data: { modelVersion: string } }).data.modelVersion, (first as any).data.modelVersion);
});

test("an edition the model does not read is validation_failed", async () => {
  assert.deepEqual(
    await runOperation(bundlesModel, {}, { store: await bundle('---\nokf_version: "9.9"\n---\n') }, context()),
    INVALID_DATA,
  );
  // A root that names no edition is OKF 0.1, as the write operations read it.
  const legacy = await runOperation(bundlesModel, {}, { store: await bundle("---\ntitle: Old\n---\n# Old\n") }, context());
  assert.equal((legacy as { data: { okfVersion: string } }).data.okfVersion, "0.1");
});

test("a bundle with no root index.md is OKF 0.1 with a null root version, as the writes read it", async () => {
  const answer = await runOperation(bundlesModel, {}, { store: await bundle(null) }, context());
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const data = (answer as { data: Record<string, any> }).data;
  assert.equal(data.okfVersion, "0.1");
  assert.equal(data.rootVersion, null);
  assert.deepEqual(data.model.kinds.map((kind: { governs: string }) => kind.governs).sort(), ["Person", "Task"]);
  const { modelVersion, ...rest } = data;
  assert.equal(modelVersion, versionOfBytes(canonicalJson(rest)));
  // A root added later is another model version.
  const rooted = await runOperation(bundlesModel, {}, { store: await bundle("---\ntitle: Old\n---\n# Old\n") }, context());
  assert.notEqual((rooted as { data: { modelVersion: string } }).data.modelVersion, modelVersion);
});

test("a broken Kind declaration is answered as a registry warning beside the Kinds that read", async () => {
  const warned = { ...TASK, fields: { ...TASK.fields, required: "stage" } };
  const answer = await runOperation(bundlesModel, {}, { store: await bundle(ROOT, { task: warned, person: PERSON }) }, context());
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const data = (answer as { data: Record<string, any> }).data;
  assert.ok(data.model.kinds.some((kind: { governs: string }) => kind.governs === "Person"));
  assert.ok(data.model.registryWarnings.length > 0);
  for (const warning of data.model.registryWarnings) {
    assert.equal(typeof warning.code, "string");
    assert.equal(typeof warning.message, "string");
    assert.deepEqual(
      Object.keys(warning).filter((key) => !["code", "message", "field", "severity"].includes(key)),
      [],
    );
  }
  // An unbroken bundle answers none, so its model and version are what they were.
  const clean = (await runOperation(bundlesModel, {}, { store: await bundle() }, context())) as { data: Record<string, any> };
  assert.deepEqual(clean.data.model.registryWarnings, []);
});

/** The store with one method replaced. */
function patched(store: MemoryBackend, name: string, replacement: (target: MemoryBackend) => unknown): StorageBackend {
  return new Proxy(store, {
    get(target, property) {
      if (property === name) return replacement(target);
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as StorageBackend;
}

test("a store that answers another document, or a document outside the conventions, is unavailable", async () => {
  const store = await bundle();
  const otherId = patched(store, "read", (target) => async (id: string) => {
    const result = await target.read(id);
    return { ...result, doc: { ...result.doc, id: "conventions/other" } };
  });
  assert.deepEqual(await runOperation(bundlesModel, {}, { store: otherId }, context()), UNAVAILABLE);
  const outside = patched(store, "list", (target) => async (prefix?: string) => [...(await target.list(prefix)), "tasks/a"]);
  assert.deepEqual(await runOperation(bundlesModel, {}, { store: outside }, context()), UNAVAILABLE);
  const twice = patched(store, "list", (target) => async (prefix?: string) => {
    const ids = await target.list(prefix);
    return [...ids, ids[0]!];
  });
  assert.deepEqual(await runOperation(bundlesModel, {}, { store: twice }, context()), UNAVAILABLE);
});

test("more than 256 Kind definitions is result_too_large", async () => {
  const conventions = Object.fromEntries(
    Array.from({ length: 257 }, (_, i) => [`k${i}`, { ...PERSON, title: `K${i}`, governs: `K${i}` }]),
  );
  assert.deepEqual(
    await runOperation(bundlesModel, {}, { store: await bundle(ROOT, conventions) }, context()),
    refusal("result_too_large", "The operation result exceeds its safe size limit."),
  );
});

test("256 registry warnings are answered; one more is result_too_large", async () => {
  const broken = (count: number) => {
    const types = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, "not-a-type"]));
    return { ...PERSON, fields: { required: [], optional: Object.keys(types), types } };
  };
  const answered = (await runOperation(bundlesModel, {}, { store: await bundle(ROOT, { person: broken(256) }) }, context())) as {
    data: Record<string, any>;
  };
  assert.equal(answered.data.model.registryWarnings.length, 256);
  assert.deepEqual(
    await runOperation(bundlesModel, {}, { store: await bundle(ROOT, { person: broken(257) }) }, context()),
    refusal("result_too_large", "The operation result exceeds its safe size limit."),
  );
});

test("the model takes no input keys", async () => {
  for (const input of [{ bundleId: "a.b" }, { extra: true }, null, []])
    assert.deepEqual(
      await runOperation(bundlesModel, input, { store: new MemoryBackend() }, context()),
      refusal("invalid_input", "The operation input is invalid."),
    );
});

test("a cancelled request answers cancelled", async () => {
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(
    await runOperation(bundlesModel, {}, { store: await bundle() }, context({ signal: aborted.signal })),
    refusal("cancelled", "The operation was cancelled."),
  );
});

test("the contract's field types are Core's", () => {
  assert.deepEqual([...KIND_FIELD_TYPES].sort(), [...CORE_FIELD_TYPES].sort());
  assert.deepEqual([...KIND_UNDECLARED_FIELDS], [...UNDECLARED_FIELDS_POLICIES]);
});

test("the definition names its id, bounds and every refusal it can give, in wire order", () => {
  assert.equal(bundlesModel.id, "bundles.model.v1");
  assert.equal(bundlesModel.maximumInputBytes, 64 * 1024);
  assert.equal(bundlesModel.maximumOutputBytes, 256 * 1024);
  assert.deepEqual(bundlesModel.refusals, [
    "invalid_input",
    "backend_unavailable",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ]);
});
