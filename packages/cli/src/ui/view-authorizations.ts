import { captureRuntimeCallback } from "../runtime-context.js";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  RegisteredViewAuthorizationSubject,
  ViewAuthorizationStore,
  ViewAuthorizationSubject,
} from "@superbee/ui-server";
import { credentialsDir } from "../credentials.js";
import { readUserStateFile, writeUserStateFileAtomic0600 } from "../user-state.js";

const STORE_DIR = "view-authorizations";

interface StoredAuthorization {
  bundle: string;
  subject: ViewAuthorizationSubject;
}

function stableRecord(bundle: string, subject: RegisteredViewAuthorizationSubject): StoredAuthorization {
  return {
    // A handed-off View is approved for the physical working copy. A path-only
    // record remains byte-identical and cannot authorize a newly reopened View.
    bundle: subject.workingCopy === undefined ? bundle : `working-copy:v1:${subject.workingCopy}`,
    subject: {
      sourceKind: "registered",
      registryId: subject.registryId,
      contentVersion: subject.contentVersion,
      contentType: subject.contentType,
      capability: subject.capability,
      execution: subject.execution,
      policyVersion: subject.policyVersion,
    },
  };
}

function serialized(bundle: string, subject: ViewAuthorizationSubject): string {
  if (subject.sourceKind !== "registered") {
    throw new Error("transient View approvals are process-local and cannot be persisted");
  }
  const record = stableRecord(bundle, subject);
  // Preserve the original on-disk registered-View approval bytes across this source-identity
  // refactor. The discriminator is runtime-only for this established persistent format.
  const { sourceKind: _sourceKind, ...storedSubject } = record.subject;
  return JSON.stringify({ bundle: record.bundle, subject: storedSubject });
}

function fileName(bundle: string, subject: ViewAuthorizationSubject): string {
  return `${createHash("sha256").update(serialized(bundle, subject)).digest("hex")}.json`;
}

/**
 * Exact-byte, local-only approval store. One immutable record per subject avoids a shared JSON
 * read/modify/write race when multiple local Superbee sessions approve Views concurrently.
 */
export class LocalViewAuthorizationStore implements ViewAuthorizationStore {
  private readonly bundleIdentity: string;
  private readonly home: string | undefined;

  constructor(bundleIdentity: string, home?: string) {
    this.bundleIdentity = bundleIdentity;
    this.home = home;
    this.isAuthorized=captureRuntimeCallback(this.isAuthorized.bind(this));
    this.authorize=captureRuntimeCallback(this.authorize.bind(this));
  }

  async isAuthorized(subject: ViewAuthorizationSubject): Promise<boolean> {
    if (subject.sourceKind !== "registered") return false;
    const expected = serialized(this.bundleIdentity, subject);
    try {
      const selectedHome = this.home ?? homedir();
      const raw = await readUserStateFile(
        selectedHome,
        join(credentialsDir(selectedHome), STORE_DIR, fileName(this.bundleIdentity, subject)),
        64 * 1024,
      );
      return raw.trimEnd() === expected;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async authorize(subject: ViewAuthorizationSubject): Promise<void> {
    if (subject.sourceKind !== "registered") {
      throw new Error("transient View approvals are process-local and cannot be persisted");
    }
    await writeUserStateFileAtomic0600(
      this.home ?? homedir(),
      join(credentialsDir(this.home), STORE_DIR),
      fileName(this.bundleIdentity, subject),
      `${serialized(this.bundleIdentity, subject)}\n`,
    );
  }
}
