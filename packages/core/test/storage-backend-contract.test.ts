import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { remoteFixture, remotePeerFixture, REMOTE_CONTRACT_SUBJECT } from "./storage-backend-remote-fixture.js";
import { IDBFactory } from "fake-indexeddb";

import { FilesystemBackend } from "../src/backend.js";
import { IndexedDbBackend, INDEXEDDB_SCHEMA_VERSION } from "../src/indexeddb-backend.js";
import { IntentHoldConflict, IntentStateConflict } from "../src/journaled-backend.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { RemoteBackend } from "../src/remote-backend.js";
import { contentVersion, VersionConflict, versionOfBytes } from "../src/versioning.js";
import { registerJournaledBackendContract } from "./journaled-backend-contract.js";
import {
  assertStorageInputRefusals,
  EXACT_HOST,
  registerStorageContract,
  type BackendFixture,
} from "../src/storage-harness/index.js";
import { assertHostClassExpectation, detectHostAliasingIn } from "./host-class.js";

async function filesystemFixture(): Promise<BackendFixture> {
  const root = await mkdtemp(path.join(tmpdir(), "aslite-storage-contract-"));
  return {
    backend: new FilesystemBackend(root),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function memoryFixture(): BackendFixture {
  return {
    backend: new MemoryBackend(),
    cleanup: async () => undefined,
  };
}

// A fresh in-memory IndexedDB factory per fixture: no global shim, no state shared across rows.
function indexedDbFixture(): BackendFixture {
  const backend = new IndexedDbBackend({ databaseName: "storage-contract", indexedDB: new IDBFactory() });
  return { backend, cleanup: async () => backend.close() };
}

test("MemoryBackend frontmatter read contract: returned metadata and version describe the same getter snapshot", async () => {
  const backend = new MemoryBackend();
  let observed = 0;
  const value = {
    id: "metadata/getter",
    frontmatter: { type: "Note", get value() { return ++observed; } },
    body: "body\n",
  };
  const version = await backend.write(value.id, value);
  const read = await backend.read(value.id);
  assert.equal(typeof read.doc.frontmatter.value, "number");
  assert.equal(version, contentVersion({
    ...value, frontmatter: { type: "Note", value: read.doc.frontmatter.value },
  }));
  assert.equal(read.version, version);
  assert.deepEqual(await backend.read(value.id), read);
});

test("RemoteBackend contract: invalid input rows do not issue requests", async () => {
  let requests = 0;
  const backend = new RemoteBackend({
    baseUrl: "http://wire.local", bundle: "contract", maxRetries: 0,
    fetchImpl: async () => { requests++; throw new Error("Unexpected request"); },
  });
  await assertStorageInputRefusals(backend);
  assert.equal(requests, 0);
});

test("IndexedDbBackend contract: invalid input rows do not open storage", async () => {
  const factory = new IDBFactory();
  let opens = 0;
  factory.open = () => { opens++; throw new Error("Unexpected database open"); };
  const backend = new IndexedDbBackend({ databaseName: "unopened", indexedDB: factory });
  await assertStorageInputRefusals(backend);
  assert.equal(opens, 0);
  backend.close();
});

// Remote ownership, by row: see storage-backend-remote-ownership.md. None of these adapters but
// the filesystem stores by filename, so only it probes its host for aliasing.
const NO_QUERY_HEADS = { out: "does not implement the optional queryHeads projection" };

async function filesystemHost() {
  const probeRoot = await mkdtemp(path.join(tmpdir(), "aslite-storage-identity-probe-"));
  try {
    const host = await detectHostAliasingIn(probeRoot);
    assertHostClassExpectation(host.hostClass);
    return host;
  } finally {
    await rm(probeRoot, { recursive: true, force: true });
  }
}

registerStorageContract({
  name: "FilesystemBackend",
  create: filesystemFixture,
  localYamlValues: true,
  history: { retention: "current-only" },
  host: filesystemHost,
  atomicCas: {
    async createPeers() {
      const root = await mkdtemp(path.join(tmpdir(), "aslite-storage-cas-contract-"));
      const peers = [new FilesystemBackend(root), new FilesystemBackend(root)];
      return {
        backend: peers[0]!,
        peers,
        cleanup: () => rm(root, { recursive: true, force: true }),
      };
    },
  },
  queryHeads: NO_QUERY_HEADS,
});

registerStorageContract({
  name: "MemoryBackend",
  create: memoryFixture,
  localYamlValues: true,
  history: { retention: "retained", retainsClientAgent: true },
  host: EXACT_HOST,
  atomicCas: {
    createPeers() {
      const backend = new MemoryBackend();
      return { backend, peers: [backend], cleanup: async () => undefined };
    },
  },
  queryHeads: NO_QUERY_HEADS,
});

// The authenticated hosted worker, not RemoteBackend clients, manufactures X-Agent.
registerStorageContract({
  name: REMOTE_CONTRACT_SUBJECT,
  create: remoteFixture,
  localYamlValues: false,
  history: { retention: "retained" },
  host: EXACT_HOST,
  atomicCas: { createPeers: remotePeerFixture },
  queryHeads: true,
});

registerStorageContract({
  name: "IndexedDbBackend",
  create: indexedDbFixture,
  localYamlValues: true,
  history: { retention: "current-only" },
  host: EXACT_HOST,
  atomicCas: {
    // Two adapter instances over one database name and one factory: the concurrent-tabs topology.
    createPeers() {
      const factory = new IDBFactory();
      const peers = [
        new IndexedDbBackend({ databaseName: "storage-cas-contract", indexedDB: factory }),
        new IndexedDbBackend({ databaseName: "storage-cas-contract", indexedDB: factory }),
      ];
      return {
        backend: peers[0]!,
        peers,
        cleanup: async () => {
          for (const peer of peers) peer.close();
        },
      };
    },
  },
  queryHeads: NO_QUERY_HEADS,
});

// The journal rows: the seam the browser-local sync runtime programs against. The IndexedDB
// adapter is the shipping implementation; `@superbee/browser-local` runs the same rows over its
// in-memory test adapter to prove the seam is not a description of this one class.
registerJournaledBackendContract({
  name: "IndexedDbBackend",
  create: () => {
    const factory = new IDBFactory();
    const backend = new IndexedDbBackend({ databaseName: "journal-contract", indexedDB: factory });
    // The kit's malformed-record row plants bytes the adapter's own serializer would never
    // write: a record put straight into the documents store, in the adapter's record shape.
    const storeRaw = (id: string, raw: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const request = factory.open("journal-contract", INDEXEDDB_SCHEMA_VERSION);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction("documents", "readwrite");
          tx.objectStore("documents").put({ id, raw, version: versionOfBytes(raw), updatedBy: "process:kit", updatedAt: "2026-09-10T00:00:00.000Z" });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
    return { backend, cleanup: async () => backend.close(), storeRaw };
  },
  seam: { IntentStateConflict, IntentHoldConflict, VersionConflict },
});
