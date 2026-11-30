/** `documents.history.v1`: one page of a document's own versions, from the door's history reader. */
import type { VersionInfo } from "@superbee/core/storage";
import { documentsHistoryContract } from "./documents-history-contract.js";
import { defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** One version in a document's own history: Core's `VersionInfo` with its place in the lineage
 * (`seq`, counting from 1) and, on request, the document's content at that version. */
export type HistoryVersion = VersionInfo & { readonly seq: number; readonly content?: string };

/** One page of a document's history, newest first: at most `limit` rows with `seq < before`,
 * content only when asked, and `total` (every version of the lineage) only when `before` is absent.
 * An absent document rejects with an `ENOENT` error, decided from its lineage, not from an empty
 * page. `active` is called before each content read and throws to stop. Core's `StorageBackend`
 * has `versions(id)` but no paged history with `seq`, so a door that keeps history provides this. */
export type HistoryReader = (
  documentId: string,
  page: {
    readonly limit: number;
    readonly before?: number;
    readonly includeContent?: boolean;
    readonly active?: () => void;
  },
) => Promise<{ readonly versions: readonly HistoryVersion[]; readonly more: boolean; readonly total?: number }>;

export interface HistoryPorts {
  readonly history: HistoryReader;
}

export const documentsHistory = defineOperation(
  documentsHistoryContract,
  async ({ history }: HistoryPorts, { documentId, limit, before, includeContent }, context) => {
    const page = await history(documentId, {
      limit,
      ...(before === undefined ? {} : { before }),
      ...(includeContent === true ? { includeContent: true } : {}),
      active: () => checkActive(context),
    });
    checkActive(context);
    return {
      documentId,
      versions: page.versions.map((row) => {
        if (includeContent === true && typeof row.content !== "string") throw new Error("History content missing");
        return {
          seq: row.seq,
          version: row.version,
          actor: row.actor,
          timestamp: row.timestamp,
          ...(row.agent === undefined ? {} : { agent: row.agent }),
          ...(includeContent === true ? { content: row.content! } : {}),
        };
      }),
      more: page.more,
      ...(before === undefined && page.total !== undefined ? { total: page.total } : {}),
    };
  },
);
