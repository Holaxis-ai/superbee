/** Bind only the synthetic bundle operations exercised by the Node and Chromium drivers.
 * The fixture always supplies the same router, outcome store and document shapes. */
import type { HeadResult, OkfDocument, QueryFilter, WriteOptions } from "@superbee/core";
import { parseMarkdown } from "@superbee/core/document-codec";
import { parseHeadsAnswer, readSnapshotStream, RemoteError } from "@superbee/core/remote";
import type { OperationTransport } from "@superbee/core/uncertain-write";
import { VersionConflict } from "@superbee/core/versioning";
import type { RequestDrivenAuthority } from "../../src/platform/index.ts";

const root = "/v0/bundles/default";
const unused = async (): Promise<never> => { throw new Error("Unexpected fixture operation"); };

export function fixturePorts(origin: string, send: (request: Request) => Promise<Response> = fetch) {
  const request = async (path: string, init?: RequestInit, id?: string) => {
    const response = await send(new Request(origin + root + path, init));
    if (response.ok || response.status === 304) return response;
    if (response.status === 404) throw Object.assign(new Error(path), { code: "ENOENT" });
    const { error } = await response.json();
    if (response.status === 412 && id) throw new VersionConflict(id, error.details.expected, error.details.actual);
    throw new RemoteError(error.message, error.code, response.status);
  };
  const rows = async (filter: QueryFilter = {}) => {
    const query = new URLSearchParams({ fields: "frontmatter" });
    if (filter.type) query.set("type", filter.type);
    if (filter.prefix) query.set("prefix", filter.prefix);
    for (const tag of filter.tags ?? []) query.append("tag", tag);
    const heads: HeadResult[] = [];
    for (;;) {
      const page = await (await request("/docs?" + query)).json();
      heads.push(...page.docs);
      if (!page.next_cursor) return heads;
      query.set("cursor", page.next_cursor);
    }
  };
  const pathOf = (id: string) => "/docs/" + id.split("/").map(encodeURIComponent).join("/");
  const write = async (id: string, doc: Pick<OkfDocument, "frontmatter" | "body">, options: WriteOptions = {}) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (options.requestId) headers.set("Idempotency-Key", options.requestId);
    if (options.actor) headers.set("X-Actor", options.actor);
    if (options.expectedVersion === null) headers.set("If-None-Match", "*");
    else if (options.expectedVersion) headers.set("If-Match", options.expectedVersion);
    const body = JSON.stringify({ frontmatter: doc.frontmatter, body: doc.body, bodyReplace: options.bodyReplace });
    return (await (await request(pathOf(id), { method: "PUT", headers, body }, id)).json()).version;
  };
  const remote: RequestDrivenAuthority = {
    origin, write, queryHeads: rows,
    async list(prefix = "") { return (await rows({ prefix })).map(row => row.id); },
    async read(id) {
      const response = await request(pathOf(id));
      return { doc: await response.json(), version: response.headers.get("X-Version")! };
    },
    async readMany(ids) {
      const response = await request("/docs:read-many", { method: "POST", body: JSON.stringify({ ids }) });
      return (await response.json()).results.map(({ version, ...doc }: OkfDocument & { version: string }) => ({ doc, version }));
    },
    async readReserved(dir, name) {
      if (dir || name !== "index.md") return unused();
      const response = await request("/reserved/index.md");
      return { content: (await response.json()).content, version: response.headers.get("X-Version")! };
    },
    exists: unused, versions: unused, writeReserved: unused, delete: unused,
    readBlob: unused, writeBlob: unused, existsBlob: unused, listBlobs: unused, deleteBlob: unused,
    async wireCapabilities() { return (await send(new Request(origin + "/v0/capabilities"))).json(); },
    async heads({ ifNoneMatch } = {}) {
      const response = await request("/heads", { headers: ifNoneMatch ? { "If-None-Match": '"' + ifNoneMatch + '"' } : {} });
      return response.status === 304 ? null : parseHeadsAnswer(await response.json());
    },
    async snapshot() { return readSnapshotStream((await request("/snapshot")).body!); },
  };
  const transport: OperationTransport = {
    async submit({ requestId, target, base, content, kind, bodyReplace }) {
      if (kind !== "document.write") throw new Error("Unexpected fixture intent");
      try {
        const version = await write(target, parseMarkdown(content), { requestId, expectedVersion: base, bodyReplace });
        return { kind: "committed", version };
      } catch (error) {
        if (error instanceof VersionConflict) return { kind: "conflict", actual: error.actual };
        if (!(error instanceof RemoteError) || error.status >= 500) throw error;
        return { kind: "refused", code: error.code, message: error.message, ...(error.status === 401 ? { executed: false } : {}) };
      }
    },
    async lookup(requestId) {
      const response = await send(new Request(origin + root + "/operations/" + encodeURIComponent(requestId)));
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Fixture lookup failed");
      return response.json();
    },
  };
  return { remote, transport };
}
