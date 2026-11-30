/**
 * The storage adapter contract, published as `@superbee/core/storage-harness`. Base persistence
 * guarantees are mandatory; stronger guarantees are registered explicitly so a backend cannot pass
 * through hidden capability skips. Engine validation, wire mechanics, and adapter internals stay in
 * their dedicated suites. Core's own remote registration is an end-to-end composition (client,
 * reference router and server backend), not adapter-only evidence.
 *
 * One row is deliberately an ENGINE-over-adapter row rather than a seam row:
 * {@link registerClaimPreconditionContract} drives `mutateDocument`'s field precondition, whose
 * field predicate needs no backend participation. Stating it once per adapter is what
 * proves the guard behaves identically across adapters with conforming CAS; a seam-only row
 * could not observe it at all. The server must enforce CAS for remote contenders.
 *
 * Rows register through `node:test` unless the caller passes its own `test` (same call shape:
 * `test(name, fn)`, and `test(name, { skip }, fn)` for a declared-out capability).
 */
import nodeTest from "node:test";
import assert from "node:assert/strict";

import type {
  Bundle,
  HeadResult,
  OkfDocument,
  QueryFilter,
  ReservedFilename,
  StorageBackend,
  Version,
} from "../types.js";
import { blobVersion, contentVersion, VersionConflict, versionOfBytes } from "../versioning.js";
import { normalizeDocumentBodyForStorage } from "../frontmatter.js";
import { FilesystemIdentityAliasError, FrontmatterRefusedError, InvalidInputError } from "../errors.js";
import { FRONTMATTER_LIMITS } from "../bounded-yaml.js";
import { mutateDocument } from "../document-mutation.js";
import { PreconditionFailed } from "../document-precondition.js";
import { parseMarkdown, stringifyDoc } from "../frontmatter.js";
import type { DocumentMutationResult } from "../document-mutation.js";
import type { KindRegistry } from "../kinds.js";

/** Registers one row. `node:test`'s `test` has this shape; pass a wrapper to mark rows `todo`. */
export interface ContractTest {
  (name: string, fn: () => Promise<void>): unknown;
  (name: string, options: { skip?: string; todo?: string }, fn: () => Promise<void>): unknown;
}

/** The kinds of spelling pair an identity row can write: does the host equate each kind? */
export interface HostAliasing {
  /** Aggregate class: "aliasing" when the host aliases ANY probed pair kind. */
  hostClass: "aliasing" | "exact" | "normalizing";
  /** A differently cased spelling reaches the entry that was written. */
  case: boolean;
  /** A differently normalized (NFC/NFD) spelling reaches the entry that was written. */
  normalization: boolean;
}

export interface BackendFixture {
  backend: StorageBackend;
  cleanup(): Promise<void>;
}

export interface BackendContractOptions {
  name: string;
  test?: ContractTest;
  create(): Promise<BackendFixture> | BackendFixture;
}

export interface IdentityBackendContractOptions {
  name: string;
  test?: ContractTest;
  /** The fixture reports the host class its storage actually sits on ("exact" for non-filesystem adapters). */
  create(): Promise<BackendFixture & { host: HostAliasing }> | (BackendFixture & { host: HostAliasing });
}

export interface AtomicBackendContractOptions {
  name: string;
  test?: ContractTest;
  createPeers(): Promise<BackendFixture & { peers: StorageBackend[] }> | BackendFixture & {
    peers: StorageBackend[];
  };
}

const TIMESTAMP = "2026-07-01T00:00:00.000Z";
const enc = (value: string) => new TextEncoder().encode(value);
const EMPTY_REGISTRY: KindRegistry = { kinds: new Map(), warnings: [] };

// One table owns storage-key grammar across adapters, including runtime (untyped) callers.
export const INVALID_STORAGE_PATHS = [
  "/absolute", "../outside", "a/../b", "./a", "a/./b", "a//b", "a\\b", "a/",
  "C:/x", "C:\\x", "c:relative",
  ...Array.from({ length: 32 }, (_, code) => `a${String.fromCharCode(code)}b`),
  "a\u007fb",
];
export const INVALID_RESERVED_NAMES: unknown[] = ["other.md", "INDEX.md", "nested/index.md", "", null, 42];

/** Reused by real adapter fixtures and no-I/O fixtures to prove refusal precedes storage. */
export async function assertStorageInputRefusals(backend: StorageBackend): Promise<void> {
  for (const value of INVALID_STORAGE_PATHS) {
    const operations = [
      () => backend.read(value),
      () => backend.readMany(["valid", value]),
      () => backend.write(value, doc(value, "unchanged")),
      () => backend.delete(value),
      () => backend.exists(value),
      () => backend.versions(value),
      () => backend.readBlob(value),
      () => backend.writeBlob(value, enc("unchanged")),
      () => backend.deleteBlob(value),
      () => backend.existsBlob(value),
      () => backend.readReserved(value, "index.md"),
      () => backend.writeReserved(value, "index.md", "unchanged"),
    ];
    for (const operation of operations) await assert.rejects(operation, InvalidInputError, JSON.stringify(value));
  }
  for (const name of INVALID_RESERVED_NAMES) {
    await assert.rejects(() => backend.readReserved("", name as ReservedFilename), InvalidInputError);
    await assert.rejects(() => backend.writeReserved("", name as ReservedFilename, "unchanged"), InvalidInputError);
  }
}

async function withFixture(
  create: BackendContractOptions["create"],
  run: (backend: StorageBackend) => Promise<void>,
): Promise<void> {
  const fixture = await create();
  try {
    await run(fixture.backend);
  } finally {
    await fixture.cleanup();
  }
}

function doc(id: string, body: string): OkfDocument {
  return { id, frontmatter: { type: "ContractFixture", timestamp: TIMESTAMP }, body };
}

function assertConflict(
  error: unknown,
  expected: Version | null,
  actual: Version | null,
): boolean {
  assert.ok(error instanceof VersionConflict);
  assert.equal(error.expected, expected);
  assert.equal(error.actual, actual);
  return true;
}

/** YAML adapters share richer input shapes; the remote wire deliberately admits JSON only. */
export function registerFrontmatterReadContract(
  options: BackendContractOptions & { localYamlValues: boolean },
): void {
  const { name, create, localYamlValues } = options;
  const test = options.test ?? nodeTest;
  const instant = "2026-01-02T03:04:05.000Z";
  const expectedDates = { when: instant, nested: { when: instant }, dates: [instant] };

  for (const dates of [false, true]) {
    test(`${name} frontmatter read contract: ${dates ? "Date" : "JSON"} extensions and read-built mutation agree`, async () => {
      await withFixture(create, async (backend) => {
        await backend.writeReserved("", "index.md", "---\nokf_version: '0.1'\n---\n");
        const value: OkfDocument = {
          id: "metadata/dates",
          frontmatter: {
            type: "ContractFixture",
            ...(dates ? { when: new Date(instant), nested: { when: new Date(instant) }, dates: [new Date(instant)] } : expectedDates),
            timestamp: TIMESTAMP,
          },
          body: "original\n",
        };
        const version = await backend.write(value.id, value);
        const expected = { type: "ContractFixture", ...expectedDates, timestamp: TIMESTAMP };
        // JSON transport serializes Date before storage; local YAML writes keep their original bytes.
        assert.equal(version, contentVersion({ ...value, frontmatter: localYamlValues ? value.frontmatter : expected }));
        if (dates && localYamlValues) assert.notEqual(version, contentVersion({ ...value, frontmatter: expected }));
        for (const read of [await backend.read(value.id), ...(await backend.readMany([value.id, value.id]))]) {
          assert.equal(read.version, version);
          assert.deepEqual(read.doc.frontmatter, expected);
        }
        const result = await mutateDocument({
          bundle: { root: "unused://metadata", backend }, id: value.id, mode: "patch",
          registry: EMPTY_REGISTRY, strict: false, now: () => TIMESTAMP,
          buildCandidate: existing => ({ frontmatter: existing!.frontmatter, body: "changed\n" }),
        });
        assert.equal(result.changed, true);
        assert.equal(result.version, contentVersion({ id: value.id, frontmatter: expected, body: "changed\n" }));
        assert.deepEqual((await backend.read(value.id)).doc.frontmatter, expected);
      });
    });
  }

  if (!localYamlValues) return;

  // The wire refuses typeless documents before storage, so only local adapters reach this row.
  test(`${name} frontmatter read contract: an empty-metadata body the reader would misread is fenced and survives intact`, async () => {
    await withFixture(create, async (backend) => {
      const bodies = ["---\nvalue: body text\n---\nbody", "\uFEFF---\nvalue: body text\n---\nbody", "---", "---\r", "\uFEFFbody", "---\r\nx: 1\r\n---\r\nrest"];
      for (const [index, body] of bodies.entries()) {
        const value: OkfDocument = { id: `metadata/delimiter-body-${index}`, frontmatter: {} as OkfDocument["frontmatter"], body };
        const version = await backend.write(value.id, value);
        // An empty block keeps the body (and any leading BOM) out of the delimiter and BOM rules.
        assert.equal(version, versionOfBytes(`---\n---\n${normalizeDocumentBodyForStorage(body)}`));
        assert.equal(version, contentVersion(value));
        for (const read of [await backend.read(value.id), ...(await backend.readMany([value.id]))]) {
          assert.equal(read.version, version);
          assert.deepEqual(read.doc.frontmatter, {});
          assert.equal(read.doc.body, normalizeDocumentBodyForStorage(body));
        }
      }
    });
  });

  test(`${name} frontmatter read contract: current edition governs decoding without changing stored version`, async () => {
    await withFixture(create, async (backend) => {
      const value: OkfDocument = { id: "metadata/edition", frontmatter: { type: "ContractFixture", timestamp: 0 as unknown as string }, body: "body\n" };
      const version = await backend.write(value.id, value);
      const rows = [
        { marker: undefined, timestamp: "1970-01-01T00:00:00.000Z" },
        { marker: "---\nokf_version: '0.2'\n---\n", timestamp: 0 },
        { marker: "---\nokf_version: '0.1'\n---\n", timestamp: "1970-01-01T00:00:00.000Z" },
        { marker: "---\nokf_version: [\n---\n", timestamp: "1970-01-01T00:00:00.000Z" },
      ];
      for (const row of rows) {
        if (row.marker !== undefined) await backend.writeReserved("", "index.md", row.marker);
        for (const read of [await backend.read(value.id), ...(await backend.readMany([value.id]))]) {
          assert.equal(read.version, version);
          assert.equal(read.doc.frontmatter.timestamp, row.timestamp);
        }
      }
    });
  });

  test(`${name} frontmatter read contract: YAML value graph round-trips with caller isolation`, async () => {
    await withFixture(create, async (backend) => {
      await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n");
      const shared = { value: "original" };
      const value: OkfDocument = {
        id: "metadata/yaml",
        frontmatter: {
          type: "ContractFixture", timestamp: TIMESTAMP,
          nan: NaN, positive: Infinity, negative: -Infinity, binary: Buffer.from([0, 127, 255]),
          first: shared, second: shared,
        },
        body: "body\n",
      };
      const expected = parseMarkdown(stringifyDoc(value.frontmatter, value.body), value.id, { okfVersion: "0.2" });
      const version = await backend.write(value.id, value);
      assert.equal(version, contentVersion(value));
      shared.value = "caller changed input";
      for (const read of [await backend.read(value.id), ...(await backend.readMany([value.id, value.id]))]) {
        assert.equal(read.version, version);
        assert.deepEqual(read.doc.frontmatter, expected.frontmatter);
        assert.equal(read.doc.frontmatter.first, read.doc.frontmatter.second);
        (read.doc.frontmatter.first as Record<string, unknown>).value = "caller changed read";
        (read.doc.frontmatter.binary as Uint8Array)[0] = 100;
      }
      assert.deepEqual((await backend.read(value.id)).doc.frontmatter, expected.frontmatter);
    });
  });

  test(`${name} frontmatter write contract: frontmatter the reader would refuse is refused and nothing is stored`, async () => {
    await withFixture(create, async (backend) => {
      await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n");
      const id = "metadata/oversized";
      const oversized: OkfDocument = { id, frontmatter: { type: "ContractFixture", description: "v".repeat(FRONTMATTER_LIMITS.sourceChars) }, body: "" };
      await assert.rejects(
        backend.write(id, oversized),
        (error: unknown) => error instanceof FrontmatterRefusedError && error.code === "FRONTMATTER_TOO_LARGE",
      );
      await assert.rejects(backend.read(id));
    });
  });

  test(`${name} reserved write contract: refused frontmatter in a reserved markdown file is refused and nothing is stored`, async () => {
    await withFixture(create, async (backend) => {
      const cases: Array<[string, string]> = [
        ["FRONTMATTER_CYCLE", "---\nloop: &l [*l]\n---\n# Notes\n"],
        ["FRONTMATTER_TOO_LARGE", `---\ndescription: ${"v".repeat(FRONTMATTER_LIMITS.sourceChars)}\n---\n`],
      ];
      for (const [code, content] of cases) {
        await assert.rejects(
          backend.writeReserved("notes", "index.md", content),
          (error: unknown) => error instanceof FrontmatterRefusedError && error.code === code,
          code,
        );
        assert.equal(await backend.readReserved("notes", "index.md"), null, code);
      }
      await backend.writeReserved("notes", "index.md", "---\ntitle: Notes\n---\n# Notes\n");
      assert.equal((await backend.readReserved("notes", "index.md"))?.content, "---\ntitle: Notes\n---\n# Notes\n");
    });
  });
}

/** Shared by conforming fixtures and deliberately nonconforming remote-server controls. */
export async function assertSerializedBodyContract(backend: StorageBackend): Promise<void> {
  const submissions = [
    "no trailing newline",
    "already normalized\n",
    "blank tail preserved\n\n\n",
    "",
    "carriage-return ending\r\n",
    "lone carriage return\r",
  ];
  for (const [index, submitted] of submissions.entries()) {
    const id = `concepts/body-shape-${index}`;
    const written = await backend.write(id, doc(id, submitted), { expectedVersion: null });
    const read = await backend.read(id);
    const serializedBody = normalizeDocumentBodyForStorage(submitted);
    assert.equal(read.doc.body, serializedBody, "read must expose the serialized body");
    assert.equal(read.version, written);
    const many = await backend.readMany([id]);
    assert.equal(many[0]!.doc.body, serializedBody, "readMany must expose the serialized body");
    assert.equal(many[0]!.version, written);

    const bundle: Bundle = { root: "mem://body-shape", backend };
    const appended = `${serializedBody}appended`;
    const mutated = await mutateDocument({
      bundle,
      id,
      mode: "patch",
      registry: EMPTY_REGISTRY,
      strict: false,
      buildCandidate: (existing) => ({
        frontmatter: { ...existing!.frontmatter, touched: true },
        body: `${existing!.body}appended`,
      }),
    });
    assert.equal(mutated.changed, true);

    const reread = await backend.read(id);
    assert.equal(reread.doc.body, normalizeDocumentBodyForStorage(appended));
    assert.equal(reread.version, mutated.version);
    assert.equal(
      mutated.version,
      contentVersion({ id, frontmatter: reread.doc.frontmatter, body: reread.doc.body }),
    );
  }
}

export function registerStorageBackendBaseContract(options: BackendContractOptions): void {
  const { name, create } = options;
  const test = options.test ?? nodeTest;

  test(`${name} contract: shared invalid input rows refuse without changing stored content`, async () => {
    await withFixture(create, async (backend) => {
      await backend.write("valid", doc("valid", "original"));
      await backend.writeBlob("valid.bin", enc("original"));
      await backend.writeReserved("", "index.md", "original");
      const original = await backend.read("valid");
      await assertStorageInputRefusals(backend);
      assert.deepEqual(await backend.read("valid"), original);
      assert.deepEqual(await backend.list(), ["valid"]);
      assert.deepEqual(await backend.listBlobs(), ["valid.bin"]);
      assert.equal((await backend.readReserved("", "index.md"))?.content, "original");
    });
  });

  test(`${name} contract: document reads expose stable content versions`, async () => {
    await withFixture(create, async (backend) => {
      const value = doc("concepts/versioned", "one");
      const written = await backend.write(value.id, value);
      const first = await backend.read(value.id);
      const second = await backend.read(value.id);

      assert.match(written, /^sha256:[0-9a-f]{64}$/);
      assert.equal(written, contentVersion(value));
      assert.equal(first.version, written);
      assert.deepEqual(first, second);
      assert.equal(first.doc.id, value.id);
      assert.deepEqual(first.doc.frontmatter, value.frontmatter);
      assert.equal(first.doc.body.trimEnd(), value.body);
    });
  });

  // A read exposes the CANONICAL body — the exact shape the serializer emits — not the
  // caller's submitted string. Byte-storing adapters get this free by re-parsing what they
  // wrote; the object-storing in-memory adapter must normalize at write or it leaks the
  // submission verbatim. The mutation leg is why the parity matters: `mutateDocument`
  // builds its candidate from the read body, so a one-byte read divergence becomes a
  // one-byte serialized divergence and a different version token on the next write.
  test(`${name} contract: reads return the serialized body and read-built mutations keep one token`, async () => {
    await withFixture(create, async (backend) => {
      await assertSerializedBodyContract(backend);
    });
  });

  test(`${name} contract: concept ids are canonical, exact, and invertible`, async () => {
    await withFixture(create, async (backend) => {
      for (const alias of ["./a/b", "a//b", "a\\b", "a/./b", "a/b/", "a.md/b"]) {
        await assert.rejects(
          () => backend.write(alias, doc(alias, alias)),
          (error: unknown) => error instanceof InvalidInputError,
        );
      }

      const plain = "concepts/x";
      const markdownSuffixed = "concepts/x.md";
      const plainVersion = await backend.write(plain, doc(plain, "physical x.md"), { expectedVersion: null });
      const suffixedVersion = await backend.write(
        markdownSuffixed,
        doc(markdownSuffixed, "physical x.md.md"),
        { expectedVersion: null },
      );

      assert.notEqual(plainVersion, suffixedVersion);
      assert.deepEqual(await backend.list("concepts/"), [plain, markdownSuffixed]);
      assert.equal((await backend.read(plain)).doc.body.trimEnd(), "physical x.md");
      assert.equal((await backend.read(markdownSuffixed)).doc.body.trimEnd(), "physical x.md.md");
      await assert.rejects(
        () => backend.write(markdownSuffixed, doc(markdownSuffixed, "duplicate"), { expectedVersion: null }),
        (error) => assertConflict(error, null, suffixedVersion),
      );
      assert.equal((await backend.read(plain)).version, plainVersion);
      assert.equal((await backend.read(markdownSuffixed)).version, suffixedVersion);
    });
  });

  test(`${name} contract: the write key owns the returned document identity`, async () => {
    await withFixture(create, async (backend) => {
      const id = "concepts/route-id";
      await backend.write(id, doc("concepts/mismatched-body-id", "body"));
      assert.equal((await backend.read(id)).doc.id, id);
    });
  });

  test(`${name} contract: document CAS and expect-absent are fail-closed`, async () => {
    await withFixture(create, async (backend) => {
      const id = "concepts/cas";
      const first = await backend.write(id, doc(id, "one"), { expectedVersion: null });
      await assert.rejects(
        () => backend.write(id, doc(id, "duplicate-create"), { expectedVersion: null }),
        (error) => assertConflict(error, null, first),
      );
      assert.equal((await backend.read(id)).version, first);

      const second = await backend.write(id, doc(id, "two"));
      assert.notEqual(second, first);
      await assert.rejects(
        () => backend.write(id, doc(id, "stale"), { expectedVersion: first }),
        (error) => assertConflict(error, first, second),
      );
      assert.equal((await backend.read(id)).version, second);

      const third = await backend.write(id, doc(id, "three"), { expectedVersion: second });
      assert.notEqual(third, second);
      assert.equal((await backend.read(id)).version, third);
      await assert.rejects(
        () => backend.write("concepts/missing", doc("concepts/missing", "x"), { expectedVersion: first }),
        (error) => assertConflict(error, first, null),
      );
    });
  });

  test(`${name} contract: readMany preserves order and reports a missing member`, async () => {
    await withFixture(create, async (backend) => {
      const versions = new Map<string, Version>();
      for (const id of ["z/last", "a/first", "m/mid"]) {
        versions.set(id, await backend.write(id, doc(id, id)));
      }

      const ids = ["m/mid", "a/first", "z/last"];
      const results = await backend.readMany(ids);
      assert.deepEqual(results.map((result) => result.doc.id), ids);
      for (const result of results) {
        assert.match(result.version, /^sha256:[0-9a-f]{64}$/);
        assert.equal(result.version, versions.get(result.doc.id));
      }
      assert.deepEqual(await backend.readMany([]), []);
      await assert.rejects(
        () => backend.readMany(["a/first", "does/not-exist"]),
        (error: unknown) =>
          Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT"),
      );
    });
  });

  test(`${name} contract: list, prefix, and exists describe the same sorted namespace`, async () => {
    await withFixture(create, async (backend) => {
      for (const id of ["tasks/z", "notes/a", "tasks/a"]) {
        await backend.write(id, doc(id, id));
      }

      assert.deepEqual(await backend.list(), ["notes/a", "tasks/a", "tasks/z"]);
      assert.deepEqual(await backend.list("tasks/"), ["tasks/a", "tasks/z"]);
      assert.equal(await backend.exists("tasks/a"), true);
      assert.equal(await backend.exists("tasks/missing"), false);
    });
  });

  test(`${name} contract: delete is idempotent, CAS-guarded, and purges history`, async () => {
    await withFixture(create, async (backend) => {
      const id = "concepts/delete";
      const first = await backend.write(id, doc(id, "one"));
      const second = await backend.write(id, doc(id, "two"));

      await assert.rejects(
        () => backend.delete(id, { expectedVersion: first }),
        (error) => assertConflict(error, first, second),
      );
      assert.equal(await backend.exists(id), true);
      assert.equal((await backend.read(id)).version, second);
      assert.equal(await backend.delete(id, { expectedVersion: second }), true);
      await assert.rejects(
        () => backend.read(id),
        (error: unknown) =>
          Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT"),
      );
      assert.equal(await backend.exists(id), false);
      assert.equal((await backend.list()).includes(id), false);
      assert.deepEqual(await backend.versions(id), []);
      assert.equal(await backend.delete(id, { expectedVersion: first }), false);
      assert.equal(await backend.delete(id, { expectedVersion: second }), false);
      assert.equal(await backend.delete("concepts/never-written"), false);
    });
  });

  test(`${name} contract: reserved reads and writes obey the same version discipline`, async () => {
    await withFixture(create, async (backend) => {
      assert.equal(await backend.readReserved("missing", "index.md"), null);
      const first = await backend.writeReserved("nested", "index.md", "# One\n", {
        expectedVersion: null,
      });
      assert.equal((await backend.readReserved("nested", "index.md"))?.version, first);

      await assert.rejects(
        () => backend.writeReserved("nested", "index.md", "# Duplicate\n", { expectedVersion: null }),
        (error) => assertConflict(error, null, first),
      );
      assert.equal((await backend.readReserved("nested", "index.md"))?.version, first);
      await assert.rejects(
        () =>
          backend.writeReserved("nested", "index.md", "# Stale\n", {
            expectedVersion: `sha256:${"0".repeat(64)}`,
          }),
        (error) => assertConflict(error, `sha256:${"0".repeat(64)}`, first),
      );
      assert.equal((await backend.readReserved("nested", "index.md"))?.version, first);
      await assert.rejects(
        () =>
          backend.writeReserved("missing", "index.md", "# Missing\n", {
            expectedVersion: first,
          }),
        (error) => assertConflict(error, first, null),
      );

      const second = await backend.writeReserved("nested", "index.md", "# Two\n", {
        expectedVersion: first,
      });
      assert.notEqual(second, first);
      assert.equal((await backend.readReserved("nested", "index.md"))?.content, "# Two\n");
    });
  });
}

export function registerStorageBackendBlobContract(options: BackendContractOptions): void {
  const { name, create } = options;
  const test = options.test ?? nodeTest;

  test(`${name} blob contract: unsafe keys fail at the storage boundary`, async () => {
    await withFixture(create, async (backend) => {
      for (const key of ["../escape.bin", "/absolute.bin", "artifacts/report.MD", ".hidden/blob.bin"]) {
        await assert.rejects(() => backend.readBlob(key), InvalidInputError);
        await assert.rejects(() => backend.writeBlob(key, enc("x")), InvalidInputError);
        await assert.rejects(() => backend.existsBlob(key), InvalidInputError);
        await assert.rejects(() => backend.deleteBlob(key), InvalidInputError);
      }
    });
  });

  test(`${name} blob contract: bytes, versions, absence, and sorted listing round-trip`, async () => {
    await withFixture(create, async (backend) => {
      assert.equal(await backend.readBlob("artifacts/missing.bin"), null);
      assert.equal(await backend.existsBlob("artifacts/missing.bin"), false);

      const binary = Uint8Array.from({ length: 256 }, (_, index) => index);
      const version = await backend.writeBlob("artifacts/binary.dat", binary);
      const read = await backend.readBlob("artifacts/binary.dat");
      assert.ok(read);
      assert.deepEqual([...read.bytes], [...binary]);
      assert.equal(read.version, version);
      assert.equal(version, blobVersion(binary));
      assert.equal(read.contentType, "application/octet-stream");

      await backend.writeBlob("other/c.bin", enc("c"));
      await backend.writeBlob("artifacts/a.bin", enc("a"));
      await backend.writeBlob("artifacts/sub/b.bin", enc("b"));
      await backend.writeBlob("artifacts/page.html", enc("<p>page</p>"));
      assert.equal(
        (await backend.readBlob("artifacts/page.html"))?.contentType,
        "text/html; charset=utf-8",
      );
      assert.deepEqual(await backend.listBlobs(), [
        "artifacts/a.bin",
        "artifacts/binary.dat",
        "artifacts/page.html",
        "artifacts/sub/b.bin",
        "other/c.bin",
      ]);
      assert.deepEqual(await backend.listBlobs("artifacts/"), [
        "artifacts/a.bin",
        "artifacts/binary.dat",
        "artifacts/page.html",
        "artifacts/sub/b.bin",
      ]);
      assert.deepEqual(await backend.listBlobs("other/"), ["other/c.bin"]);
    });
  });

  test(`${name} blob contract: CAS, expect-absent, and byte-identical no-op`, async () => {
    await withFixture(create, async (backend) => {
      const key = "artifacts/cas.bin";
      const firstBytes = enc("one");
      const first = await backend.writeBlob(key, firstBytes, undefined, { expectedVersion: null });
      await assert.rejects(
        () => backend.writeBlob(key, enc("duplicate-create"), undefined, { expectedVersion: null }),
        (error) => assertConflict(error, null, first),
      );
      assert.equal((await backend.readBlob(key))?.version, first);

      const noOp = await backend.writeBlob(key, firstBytes, undefined, { expectedVersion: first });
      assert.equal(noOp, first);
      const second = await backend.writeBlob(key, enc("two"));
      assert.notEqual(second, first);
      await assert.rejects(
        () => backend.writeBlob(key, enc("stale"), undefined, { expectedVersion: first }),
        (error) => assertConflict(error, first, second),
      );
      assert.equal((await backend.readBlob(key))?.version, second);

      const third = await backend.writeBlob(key, enc("three"), undefined, { expectedVersion: second });
      assert.notEqual(third, second);
      assert.equal((await backend.readBlob(key))?.version, third);
      await assert.rejects(
        () => backend.writeBlob("artifacts/missing.bin", enc("x"), undefined, { expectedVersion: first }),
        (error) => assertConflict(error, first, null),
      );
    });
  });

  test(`${name} blob contract: delete is idempotent and CAS-guarded`, async () => {
    await withFixture(create, async (backend) => {
      const key = "artifacts/delete.bin";
      const first = await backend.writeBlob(key, enc("one"));
      const second = await backend.writeBlob(key, enc("two"));

      await assert.rejects(
        () => backend.deleteBlob(key, { expectedVersion: first }),
        (error) => assertConflict(error, first, second),
      );
      assert.equal(await backend.existsBlob(key), true);
      assert.equal((await backend.readBlob(key))?.version, second);
      assert.equal(await backend.deleteBlob(key, { expectedVersion: second }), true);
      assert.equal(await backend.readBlob(key), null);
      assert.equal(await backend.existsBlob(key), false);
      assert.deepEqual(await backend.listBlobs("artifacts/"), []);
      assert.equal(await backend.deleteBlob(key, { expectedVersion: first }), false);
      assert.equal(await backend.deleteBlob("artifacts/never-written.bin"), false);
    });
  });


  // A key nested under an existing FILE entry names a shape no backend can hold. Every observation
  // reports absence (never a raw ENOTDIR): the filesystem adapter classifies the shape mismatch as
  // absence, exactly like the adapters that have no notion of a path segment being a file.
  // Contract record: before the identity protocol the filesystem adapter raised a raw ENOTDIR from
  // read/readBlob/readReserved/versions here. Mutations under a file segment are NOT in this parity
  // row: the filesystem adapter raises its typed shape-mismatch error (where it used to raise raw
  // ENOTDIR), while the in-memory and remote adapters report the key as absent.
  test(`${name} blob contract: a key nested under an existing file entry is absent for every observation`, async () => {
    await withFixture(create, async (backend) => {
      await backend.writeBlob("artifacts/parent.bin", enc("a file, not a directory"));
      const nestedId = "artifacts/parent.bin/nested";
      const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
      await assert.rejects(() => backend.read(nestedId), isEnoent);
      await assert.rejects(() => backend.readMany([nestedId]), isEnoent);
      assert.equal(await backend.exists(nestedId), false);
      assert.deepEqual(await backend.versions(nestedId), []);
      assert.equal(await backend.readReserved("artifacts/parent.bin", "index.md"), null);
      assert.equal(await backend.readBlob("artifacts/parent.bin/nested.bin"), null);
      assert.equal(await backend.existsBlob("artifacts/parent.bin/nested.bin"), false);
      assert.deepEqual(await backend.list("artifacts/"), []);
      assert.deepEqual(await backend.listBlobs("artifacts/"), ["artifacts/parent.bin"]);
      assert.equal(new TextDecoder().decode((await backend.readBlob("artifacts/parent.bin"))?.bytes), "a file, not a directory");
    });
  });
}

export function registerStorageBackendHistoryContract(
  options: BackendContractOptions & {
    retention: "current-only" | "retained";
    retainsClientAgent?: boolean;
    /** Where `versions()[].actor` comes from: the write's `WriteOptions.actor` (default), or the
     * signed-in principal the adapter attributes every write to. */
    actor?: "write-options" | { principal: string };
  },
): void {
  const { name, create, retention, retainsClientAgent = false, actor = "write-options" } = options;
  const test = options.test ?? nodeTest;

  test(`${name} history contract: reports ${retention} revisions newest-first`, async () => {
    await withFixture(create, async (backend) => {
      const id = "concepts/history";
      const first = await backend.write(id, doc(id, "one"), { actor: "alpha", agent: "agent-a" });
      const second = await backend.write(id, doc(id, "two"), { actor: "beta", agent: "agent-b" });
      const versions = await backend.versions(id);

      if (retention === "current-only") {
        assert.deepEqual(versions.map((entry) => entry.version), [second]);
      } else {
        assert.deepEqual(versions.map((entry) => entry.version), [second, first]);
        const actors = actor === "write-options" ? ["beta", "alpha"] : [actor.principal, actor.principal];
        assert.deepEqual(versions.map((entry) => entry.actor), actors);
        if (retainsClientAgent) {
          assert.deepEqual(versions.map((entry) => entry.agent), ["agent-b", "agent-a"]);
        }
      }
    });
  });
}

/** The one-winner assertion must also reject a server that accepts every stale write. */
export async function assertAtomicCasContract(createPeers: AtomicBackendContractOptions["createPeers"]): Promise<void> {
  const fixture = await createPeers();
  try {
    assert.ok(fixture.peers.length > 0);
    const id = "concepts/race";
    const initial = await fixture.backend.write(id, doc(id, "initial"));
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        fixture.peers[index % fixture.peers.length]!.write(id, doc(id, `writer-${index}`), {
          expectedVersion: initial,
        }),
      ),
    );
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<Version> => result.status === "fulfilled",
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );

    assert.equal(fulfilled.length, 1, "CAS must admit exactly one concurrent writer");
    assert.equal(rejected.length, results.length - 1);
    for (const result of rejected) {
      assert.ok(result.reason instanceof VersionConflict);
      assert.equal(result.reason.expected, initial);
    }
    assert.equal((await fixture.backend.read(id)).version, fulfilled[0]!.value);
  } finally {
    await fixture.cleanup();
  }
}

export function registerStorageBackendAtomicCasContract(
  options: AtomicBackendContractOptions,
): void {
  const { name, createPeers } = options;
  const test = options.test ?? nodeTest;

  test(`${name} atomic CAS contract: concurrent writers produce one winner`, async () => {
    await assertAtomicCasContract(createPeers);
  });
}

/**
 * One-winner agreement for the claim shape `mutateDocument`'s field precondition exists to serve:
 * N claimants race to set an owner field that each of them asserts is still unset. The precondition
 * is evaluated inside the same decision whose read version the CAS write is conditional on, so the
 * losers are refused terminally rather than retrying into a later win — and because no adapter
 * participates in the check, the row must read the same for every backend registered here.
 */
export function registerClaimPreconditionContract(options: AtomicBackendContractOptions): void {
  const { name, createPeers } = options;
  const test = options.test ?? nodeTest;
  const OWNER = "assignee";

  test(`${name} claim precondition contract: concurrent claimants produce one winner and terminal refusals`, async () => {
    const fixture = await createPeers();
    try {
      assert.ok(fixture.peers.length > 0);
      const id = "tasks/contended";
      await fixture.backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n# Contract\n");
      const unclaimed = await fixture.backend.write(id, doc(id, "claimable"));
      const claimants = Array.from({ length: 8 }, (_, index) => `claimant-${index}`);

      const results = await Promise.allSettled(
        claimants.map((claimant, index) => {
          const bundle: Bundle = { root: "unused://claim", backend: fixture.peers[index % fixture.peers.length]! };
          return mutateDocument({
            bundle,
            id,
            mode: "patch",
            registry: EMPTY_REGISTRY,
            strict: false,
            preconditions: [{ field: OWNER, expect: "absent" }],
            buildCandidate: (existing) => ({
              frontmatter: { ...existing!.frontmatter, [OWNER]: claimant },
              body: existing!.body,
            }),
          });
        }),
      );

      const fulfilled = results.filter(
        (result): result is PromiseFulfilledResult<DocumentMutationResult> => result.status === "fulfilled",
      );
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, results.length - 1);

      const winner = fulfilled[0]!.value;
      const owner = winner.doc.frontmatter[OWNER];
      assert.equal(winner.changed, true);
      assert.equal(claimants.includes(String(owner)), true);
      assert.notEqual(winner.version, unclaimed);

      for (const result of rejected) {
        assert.ok(result.reason instanceof PreconditionFailed, `expected PreconditionFailed, got ${String(result.reason)}`);
        assert.equal(result.reason.id, id);
        assert.equal(result.reason.field, OWNER);
        assert.equal(result.reason.expected, "absent");
        // Every refusal names the ONE winner: a loser is never told about another loser's write,
        // because no losing write ever reaches storage.
        assert.equal(result.reason.actual, owner);
      }

      const final = await fixture.backend.read(id);
      assert.equal(final.doc.frontmatter[OWNER], owner);
      assert.equal(final.version, winner.version);
    } finally {
      await fixture.cleanup();
    }
  });
}

export function registerStorageBackendQueryHeadsContract(options: BackendContractOptions): void {
  const { name, create } = options;
  const test = options.test ?? nodeTest;

  test(`${name} queryHeads contract: an implemented projection does not under-return body-free heads`, async () => {
    await withFixture(create, async (backend) => {
      assert.ok(backend.queryHeads, `${name} must implement queryHeads to register this contract`);
      const fixtures = [
        {
          ...doc("tasks/a", "body-a"),
          frontmatter: { type: "Task", timestamp: TIMESTAMP, status: "done", tags: ["work"] },
        },
        {
          ...doc("tasks/b", "body-b"),
          frontmatter: { type: "Task", timestamp: TIMESTAMP, status: "todo", tags: ["work", "urgent"] },
        },
        doc("notes/c", "body-c"),
      ];
      const versions = new Map<string, Version>();
      for (const value of fixtures) {
        versions.set(value.id, await backend.write(value.id, value));
      }

      const cases: Array<[QueryFilter, string[]]> = [
        [{}, ["notes/c", "tasks/a", "tasks/b"]],
        [{ type: "Task" }, ["tasks/a", "tasks/b"]],
        [{ prefix: "tasks/" }, ["tasks/a", "tasks/b"]],
        [{ tags: ["urgent"] }, ["tasks/b"]],
      ];
      for (const [filter, ids] of cases) {
        const heads = await backend.queryHeads!(filter);
        const returnedIds = heads.map((head: HeadResult) => head.id);
        for (const id of ids) {
          assert.equal(returnedIds.includes(id), true, `queryHeads under-returned ${id}`);
        }
        for (const head of heads) {
          const version = versions.get(head.id);
          assert.ok(version, `queryHeads returned an unknown id: ${head.id}`);
          assert.equal(head.version, version);
          assert.equal("body" in head, false);
        }
      }
    });
  });
}

/**
 * Identity rows (I7): one conditional row per operation for a spelling that aliases an existing
 * entry. Each row branches on whether the host aliases THAT KIND of pair (case, normalization),
 * not on the aggregate host class: a case-sensitive but normalization-insensitive volume aliases
 * one and not the other, and an aggregate branch would score correct behavior as a failure there.
 * On a host that aliases the pair, every operation with the alias is refused with the typed alias
 * verdict and the canonical entry is untouched; otherwise the alias is simply a distinct absent
 * identity. A normalizing host (legacy HFS+) is out of scope: its NFC/NFD behavior is pinned by
 * the native suite's AC-17 row instead. `dev`/`ino` are assumed stable per observation on local
 * APFS/ext4; network filesystems are unsupported. First creation of a document is published with a
 * hard link so the host's own equivalence refuses a second spelling the identity fold did not
 * equate; on a local filesystem without hard links (exFAT, FAT32, some FUSE mounts) first creation
 * falls back to rename, and two CONCURRENT first-creation writers of such a host-equated pair are
 * not excluded there (sequential access is still refused). That residual is confined to those hosts.
 *
 * Two further shapes these rows do not exercise, recorded so the contract states them:
 *
 * - Hard-link publication means a crash between `link` and `unlink(tmp)` leaves the document's
 *   inode carrying a SECOND name, the dot-prefixed temp. Listings skip dot entries, so the
 *   document reads normally, but a later replace or delete of the document leaves the OLD bytes
 *   on disk under that invisible name until the residue is swept.
 * - "This filesystem has no hard links" is classified by errno (EPERM/ENOTSUP/EOPNOTSUPP/EXDEV),
 *   not by a positive capability check, and is remembered per root for the process. A transient
 *   EPERM on a link-capable mount therefore moves that root onto the rename fallback — and onto
 *   the fold-gap residual above — for the rest of the process lifetime.
 */
export function registerStorageBackendIdentityContract(options: IdentityBackendContractOptions): void {
  const { name, create } = options;
  const test = options.test ?? nodeTest;
  const isAlias = (error: unknown): boolean =>
    error instanceof FilesystemIdentityAliasError && error instanceof InvalidInputError;
  const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";

  async function withIdentityFixture(
    run: (backend: StorageBackend, host: HostAliasing) => Promise<void>,
  ): Promise<void> {
    const fixture = await create();
    try {
      await run(fixture.backend, fixture.host);
    } finally {
      await fixture.cleanup();
    }
  }

  test(`${name} contract: locale-equal listing ties have stable code-point order`, async () => {
    await withIdentityFixture(async (backend, host) => {
      // A normalizing filesystem cannot represent both keys; its refusal is covered by
      // the normalization identity row below (and AC-17 for normalizing hosts).
      if (host.normalization) return;
      const ids = ["order/caf\u00e9", "order/cafe\u0301"];
      assert.equal(ids[0]!.localeCompare(ids[1]!), 0);
      for (const id of ids) {
        await backend.write(id, doc(id, id));
        await backend.writeBlob(`${id}.bin`, enc(id));
      }
      const expected = [ids[1]!, ids[0]!];
      assert.deepEqual(await backend.list(), expected);
      assert.deepEqual(await backend.list("order/"), expected);
      assert.deepEqual(await backend.listBlobs(), expected.map((id) => `${id}.bin`));
      assert.deepEqual(await backend.listBlobs("order/"), expected.map((id) => `${id}.bin`));
      for (const id of ids) {
        await backend.delete(id);
        await backend.deleteBlob(`${id}.bin`);
      }
      for (const id of [...ids].reverse()) {
        await backend.write(id, doc(id, id));
        await backend.writeBlob(`${id}.bin`, enc(id));
      }
      assert.deepEqual(await backend.list("order/"), expected);
      assert.deepEqual(await backend.listBlobs("order/"), expected.map((id) => `${id}.bin`));
    });
  });

  // The label is the pair KIND and indexes the host's per-kind verdict, so a row can never be
  // scored against a kind of aliasing its own pair does not exercise.
  const documentPairs: Array<["case" | "normalization", string, string]> = [
    ["case", "concepts/exact-name", "concepts/EXACT-NAME"],
    ["normalization", "concepts/caf\u00e9", "concepts/cafe\u0301"],
  ];

  for (const [label, id, alias] of documentPairs) {
    test(`${name} contract: document ${label} alias is refused where the host aliases that pair and distinct otherwise`, async () => {
      await withIdentityFixture(async (backend, host) => {
        if (label === "normalization" && host.hostClass === "normalizing") return; // pinned by AC-17 instead
        const aliasing = host[label];
        const version = await backend.write(id, doc(id, "canonical"));
        assert.deepEqual(await backend.list("concepts/"), [id]);

        if (aliasing) {
          await assert.rejects(() => backend.read(alias), isAlias);
          await assert.rejects(() => backend.readMany([id, alias]), isAlias);
          await assert.rejects(() => backend.exists(alias), isAlias);
          await assert.rejects(() => backend.versions(alias), isAlias);
          await assert.rejects(() => backend.write(alias, doc(alias, "alias")), isAlias);
          await assert.rejects(() => backend.write(alias, doc(alias, "alias"), { expectedVersion: null }), isAlias);
          await assert.rejects(() => backend.delete(alias), isAlias);
          await assert.rejects(() => backend.delete(alias, { expectedVersion: version }), isAlias);
          assert.deepEqual(await backend.list("concepts/"), [id]);
        } else {
          await assert.rejects(() => backend.read(alias), isEnoent);
          await assert.rejects(() => backend.readMany([id, alias]), isEnoent);
          assert.equal(await backend.exists(alias), false);
          assert.deepEqual(await backend.versions(alias), []);
          assert.equal(await backend.delete(alias), false);
          const aliasVersion = await backend.write(alias, doc(alias, "alias"), { expectedVersion: null });
          assert.notEqual(aliasVersion, version);
          assert.equal((await backend.read(alias)).doc.body.trimEnd(), "alias");
          assert.deepEqual((await backend.list("concepts/")).sort(), [id, alias].sort());
          assert.equal(await backend.delete(alias, { expectedVersion: aliasVersion }), true);
        }
        const canonical = await backend.read(id);
        assert.equal(canonical.version, version);
        assert.equal(canonical.doc.body.trimEnd(), "canonical");
        assert.equal(await backend.exists(id), true);
      });
    });
  }

  test(`${name} contract: reserved-file directory alias is refused where the host aliases case and distinct otherwise`, async () => {
    await withIdentityFixture(async (backend, host) => {
      const aliasing = host.case; // "Docs" vs "docs" is a case pair only
      const version = await backend.writeReserved("Docs", "index.md", "# Docs\n");
      if (aliasing) {
        await assert.rejects(() => backend.readReserved("docs", "index.md"), isAlias);
        await assert.rejects(() => backend.writeReserved("docs", "index.md", "# docs\n"), isAlias);
        await assert.rejects(() => backend.writeReserved("docs", "index.md", "# docs\n", { expectedVersion: null }), isAlias);
      } else {
        assert.equal(await backend.readReserved("docs", "index.md"), null);
        const other = await backend.writeReserved("docs", "index.md", "# docs\n", { expectedVersion: null });
        assert.notEqual(other, version);
        assert.equal((await backend.readReserved("docs", "index.md"))?.content, "# docs\n");
      }
      const canonical = await backend.readReserved("Docs", "index.md");
      assert.equal(canonical?.content, "# Docs\n");
      assert.equal(canonical?.version, version);
    });
  });

  test(`${name} contract: blob key alias is refused where the host aliases case and distinct otherwise`, async () => {
    await withIdentityFixture(async (backend, host) => {
      const aliasing = host.case; // "Exact.bin" vs "exact.bin" is a case pair only
      const key = "artifacts/Exact.bin";
      const alias = "artifacts/exact.bin";
      const version = await backend.writeBlob(key, enc("canonical"));
      if (aliasing) {
        await assert.rejects(() => backend.readBlob(alias), isAlias);
        await assert.rejects(() => backend.existsBlob(alias), isAlias);
        await assert.rejects(() => backend.writeBlob(alias, enc("alias")), isAlias);
        await assert.rejects(() => backend.writeBlob(alias, enc("alias"), undefined, { expectedVersion: null }), isAlias);
        await assert.rejects(() => backend.deleteBlob(alias), isAlias);
        assert.deepEqual(await backend.listBlobs("artifacts/"), [key]);
      } else {
        assert.equal(await backend.readBlob(alias), null);
        assert.equal(await backend.existsBlob(alias), false);
        assert.equal(await backend.deleteBlob(alias), false);
        const other = await backend.writeBlob(alias, enc("alias"), undefined, { expectedVersion: null });
        assert.notEqual(other, version);
        assert.deepEqual((await backend.listBlobs("artifacts/")).sort(), [key, alias].sort());
        assert.equal(await backend.deleteBlob(alias, { expectedVersion: other }), true);
      }
      const canonical = await backend.readBlob(key);
      assert.equal(canonical?.version, version);
      assert.equal(new TextDecoder().decode(canonical?.bytes), "canonical");
      assert.equal(await backend.existsBlob(key), true);
    });
  });
}

/** One authored-OKF decision above every adapter, with raw import compatibility beneath it. */
export function registerOkfAuthoringContract(options: BackendContractOptions): void {
  const test = options.test ?? nodeTest;
  test(`${options.name} contract: authored standard refusals preserve raw imported values and versions`, async () => {
    await withFixture(options.create, async (backend) => {
      await backend.writeReserved("", "index.md", "---\nokf_version: '0.2'\n---\n");
      const bundle = { root: "contract", backend };
      const legacy = { type: "Note", sources: [{ resource: false }], generated: ["legacy"] };
      for (const mode of ["create-only", "overwrite", "patch"] as const) {
        await assert.rejects(mutateDocument({ bundle, id: "authored/refused", mode, onAbsent: "create", registry: EMPTY_REGISTRY, strict: false, buildCandidate: () => ({ frontmatter: { type: "Note", sources: legacy.sources }, body: "x" }) }), /sources\[0\].resource/);
        await assert.rejects(backend.read("authored/refused"));
      }
      await backend.write("authored/legacy", { id: "authored/legacy", frontmatter: legacy, body: "old\n" });
      const edited = await mutateDocument({ bundle, id: "authored/legacy", mode: "patch", registry: EMPTY_REGISTRY, strict: false, buildCandidate: existing => ({ frontmatter: existing!.frontmatter, body: "new\n" }) });
      assert.deepEqual(edited.doc.frontmatter.sources, legacy.sources);
      assert.deepEqual(edited.doc.frontmatter.generated, legacy.generated);
      const before = await backend.read("authored/legacy");
      await assert.rejects(mutateDocument({ bundle, id: "authored/legacy", mode: "overwrite", registry: EMPTY_REGISTRY, strict: false, buildCandidate: existing => ({ frontmatter: { ...existing!.frontmatter, sources: [...legacy.sources, ...legacy.sources] }, body: "newer\n" }) }), /sources\[1\].resource/);
      assert.deepEqual(await backend.read("authored/legacy"), before);
    });
  });
}
