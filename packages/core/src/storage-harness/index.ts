/**
 * `@superbee/core/storage-harness`: the rows every storage adapter passes, for any adapter to run
 * against itself. Core's own adapters run these same rows.
 *
 * {@link registerStorageContract} registers every row for one adapter from a declaration of what
 * it has. A capability the adapter lacks is declared out with a reason, and its rows register as
 * skipped with that reason, so a missing capability shows in the run instead of disappearing.
 * The `register*Contract` functions it composes stay exported for suites that need one group.
 *
 * Node-only: rows register through `node:test` by default and assert with `node:assert`.
 */
import nodeTest from "node:test";

import {
  registerClaimPreconditionContract,
  registerFrontmatterReadContract,
  registerOkfAuthoringContract,
  registerStorageBackendAtomicCasContract,
  registerStorageBackendBaseContract,
  registerStorageBackendBlobContract,
  registerStorageBackendHistoryContract,
  registerStorageBackendIdentityContract,
  registerStorageBackendQueryHeadsContract,
  assertAtomicCasContract,
  assertSerializedBodyContract,
  assertStorageInputRefusals,
  INVALID_RESERVED_NAMES,
  INVALID_STORAGE_PATHS,
  type AtomicBackendContractOptions,
  type BackendContractOptions,
  type BackendFixture,
  type ContractTest,
  type HostAliasing,
  type IdentityBackendContractOptions,
} from "./contract.js";

export {
  assertAtomicCasContract,
  assertSerializedBodyContract,
  assertStorageInputRefusals,
  INVALID_RESERVED_NAMES,
  INVALID_STORAGE_PATHS,
  registerClaimPreconditionContract,
  registerFrontmatterReadContract,
  registerOkfAuthoringContract,
  registerStorageBackendAtomicCasContract,
  registerStorageBackendBaseContract,
  registerStorageBackendBlobContract,
  registerStorageBackendHistoryContract,
  registerStorageBackendIdentityContract,
  registerStorageBackendQueryHeadsContract,
};
export type {
  AtomicBackendContractOptions,
  BackendContractOptions,
  BackendFixture,
  ContractTest,
  HostAliasing,
  IdentityBackendContractOptions,
};

/** The host of any adapter that does not store by filename: no spelling pair aliases. */
export const EXACT_HOST: HostAliasing = Object.freeze({ hostClass: "exact", case: false, normalization: false });

/** A capability the adapter does not have, and why. Its rows register as skipped with the reason. */
export interface DeclaredOut {
  out: string;
}

export interface StorageContractSubject {
  /** Prefix of every row name. */
  name: string;
  /** A fresh, empty store per row. */
  create(): Promise<BackendFixture> | BackendFixture;
  /** Row registrar; defaults to `node:test`. */
  test?: ContractTest;
  /** Frontmatter keeps YAML-only values (Dates); false when the adapter admits JSON values only. */
  localYamlValues: boolean;
  /** What `versions()` reports: only the current revision, or every retained revision, and where
   * each revision's actor comes from (`WriteOptions.actor` unless a signed-in principal is named). */
  history: {
    retention: "current-only" | "retained";
    retainsClientAgent?: boolean;
    actor?: "write-options" | { principal: string };
  };
  /** The host the store sits on, for the identity rows; {@link EXACT_HOST} unless it stores by filename. */
  host: HostAliasing | (() => HostAliasing | Promise<HostAliasing>);
  /** Peers over one store for the one-winner rows (atomic CAS, claim precondition). */
  atomicCas: { createPeers: AtomicBackendContractOptions["createPeers"] } | DeclaredOut;
  /** The optional `queryHeads` projection. */
  queryHeads: true | DeclaredOut;
}

function declaredOut(test: ContractTest, reason: string): ContractTest {
  const skip = `declared out: ${reason}`;
  return ((name: string) => test(name, { skip }, async () => undefined)) as ContractTest;
}

const unreachable = (): never => {
  throw new Error("a declared-out row never creates a fixture");
};

/** Every contract row for one adapter. Blobs and reserved files are part of every adapter. */
export function registerStorageContract(subject: StorageContractSubject): void {
  const { name, create, localYamlValues, history, host, atomicCas, queryHeads } = subject;
  const test = subject.test ?? nodeTest;
  const base = { name, create, test };

  registerStorageBackendBaseContract(base);
  registerFrontmatterReadContract({ ...base, localYamlValues });
  registerOkfAuthoringContract(base);
  registerStorageBackendBlobContract(base);
  registerStorageBackendHistoryContract({ ...base, ...history });
  registerStorageBackendIdentityContract({
    name,
    test,
    create: async () => {
      const fixture = await create();
      try {
        return { ...fixture, host: typeof host === "function" ? await host() : host };
      } catch (error) {
        await fixture.cleanup();
        throw error;
      }
    },
  });

  const peers = "out" in atomicCas
    ? { name, test: declaredOut(test, atomicCas.out), createPeers: unreachable }
    : { name, test, createPeers: atomicCas.createPeers };
  registerStorageBackendAtomicCasContract(peers);
  registerClaimPreconditionContract(peers);

  registerStorageBackendQueryHeadsContract(
    queryHeads === true ? base : { name, create: unreachable, test: declaredOut(test, queryHeads.out) },
  );
}
