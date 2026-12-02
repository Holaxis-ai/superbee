// Writes a door that sets nothing may send, each on a fresh store: the inputs the door settings added
// after them (`managed`, `bodyOmitted`, `bundleRules`, a refusal's cause) must leave answering as
// they did. `door-defaults.test.ts` checks each answer and the stored version against the literal
// answers the package gave before those settings existed.
import { MemoryBackend } from "@superbee/core/memory-backend";
import type { OkfDocument } from "@superbee/core/storage";
import { documentsCreate, documentsReplace, documentsUpdate, runOperation, type OperationContext } from "../../dist/index.js";

const context = (): OperationContext => ({
  requestId: "request-1",
  now: new Date("2026-11-30T12:00:00.000Z"),
  deadline: new Date(Date.now() + 60_000),
  signal: new AbortController().signal,
});

const stamp = (edition: string): Record<string, unknown> =>
  edition === "0.1" ? { timestamp: "2026-11-01T00:00:00.000Z" } : { generated: { by: "process:superbee", at: "2026-11-01T00:00:00.000Z" } };

/** A bundle on `edition` with a Kind, a note, a verified note, a note with an actor, the bundle's
 * id and its dependencies; each stored version by id. */
export async function store(edition: "0.1" | "0.2" | "0.3") {
  const backend = new MemoryBackend();
  await backend.writeReserved("", "index.md", `---\nokf_version: "${edition}"\n---\n`);
  const versions: Record<string, string> = {};
  const put = async (id: string, frontmatter: OkfDocument["frontmatter"], body = "") => {
    versions[id] = await backend.write(id, { id, frontmatter: { ...frontmatter, ...stamp(edition) }, body });
  };
  await put("conventions/note", { type: "Convention", title: "Note", governs: "Note", fields: { required: [], optional: ["owner"] } }, "# Note\n");
  await put("notes/one", { type: "Note", title: "One" }, "One.\n\nSee [two](two.md).\n");
  await put("notes/verified", { type: "Note", title: "Verified", verified: true }, "Verified.\n");
  await put("notes/acted", { type: "Note", title: "Acted", actor: "human:bo" }, "Acted.\n");
  await put("docs/bundle", { type: "Bundle Name", title: "Here", bundle_id: "here-bundle" });
  await put("docs/dependencies", {
    type: "Bundle Dependencies",
    title: "Dependencies",
    dependencies: { other: { bundle_id: "other-bundle", path: "../other" } },
  });
  return { backend, versions };
}

type Run = (backend: MemoryBackend, versions: Record<string, string>) => Promise<unknown>;

const create = (documentId: string, frontmatter: Record<string, unknown> = { type: "Note" }, body = "x"): Run => (backend) =>
  runOperation(documentsCreate, { documentId, expectAbsent: true, frontmatter, body }, { store: backend }, context());
const replace = (documentId: string, frontmatter: Record<string, unknown>, body: string): Run => (backend, versions) =>
  runOperation(documentsReplace, { documentId, expectedVersion: versions[documentId], frontmatter, body }, { store: backend }, context());
const update = (documentId: string, change: Record<string, unknown>): Run => (backend, versions) =>
  runOperation(documentsUpdate, { documentId, expectedVersion: versions[documentId], ...change }, { store: backend }, context());

/** Each case: its edition, the write, and the document whose stored version it may change. */
export const CASES: Record<string, { edition: "0.1" | "0.2" | "0.3"; run: Run; id: string }> = {};
for (const edition of ["0.1", "0.2", "0.3"] as const) {
  const add = (name: string, id: string, run: Run) => void (CASES[`${edition} ${name}`] = { edition, run, id });
  add("create reserved index", "index", create("index"));
  add("create reserved Index", "Index", create("Index"));
  add("create reserved log", "log", create("log"));
  add("create non-canonical id", "notes/résumé", create("notes/résumé"));
  add("create case collision", "notes/One", create("notes/One"));
  add("create case collision folder", "Notes/new", create("Notes/new"));
  add("create new", "notes/new", create("notes/new", { type: "Note", title: "New" }));
  add("create dependencies elsewhere", "misc/deps", create("misc/deps", { type: "Bundle Dependencies", dependencies: { "BAD!": { bundle_id: "x" } } }));
  add("replace convention whole", "conventions/note", replace("conventions/note", { type: "Convention", title: "Note" }, "# Note\n"));
  add("replace convention keeping schema", "conventions/note", replace("conventions/note", { type: "Convention", title: "Note 2", governs: "Note", fields: { required: [], optional: ["owner"] } }, "# Note\n"));
  add("replace blanking a body", "notes/verified", replace("notes/verified", { type: "Note", title: "Verified" }, ""));
  add("replace keeping managed fields", "notes/verified", replace("notes/verified", { type: "Note", title: "Verified again" }, "Verified.\n"));
  add("replace unchanged", "notes/acted", replace("notes/acted", { type: "Note", title: "Acted" }, "Acted.\n"));
  add("replace with a managed field", "notes/acted", replace("notes/acted", { type: "Note", title: "Acted", actor: "human:cy" }, "Acted.\n"));
  add("replace bundle id", "docs/bundle", replace("docs/bundle", { type: "Bundle Name", title: "Here", bundle_id: "elsewhere" }, ""));
  add("replace dropping bundle id", "docs/bundle", replace("docs/bundle", { type: "Bundle Name", title: "Here" }, ""));
  add("update bundle id", "docs/bundle", update("docs/bundle", { setFields: { bundle_id: "elsewhere" } }));
  add("replace dependencies with a bad alias", "docs/dependencies", replace("docs/dependencies", { type: "Bundle Dependencies", title: "Dependencies", dependencies: { "BAD!": { bundle_id: "x" } } }, ""));
  add("update dependencies with a bad alias", "docs/dependencies", update("docs/dependencies", { setFields: { dependencies: { "BAD!": { bundle_id: "x" } } } }));
  add("update convention fields", "conventions/note", update("conventions/note", { setFields: { fields: { required: ["owner"], optional: [] } } }));
}

/** Runs each case on a fresh store: its answer and the version stored after it, as one string. */
export async function answers(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, { edition, run, id }] of Object.entries(CASES)) {
    const { backend, versions } = await store(edition);
    const answer = await run(backend, versions);
    let after: string | null;
    try {
      after = (await backend.read(id)).version;
    } catch {
      after = null;
    }
    out[name] = JSON.stringify({ answer, after });
  }
  return out;
}
