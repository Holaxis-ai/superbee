/**
 * Open the Hosted client's durable journal or download and verify a portable export.
 * Both use Core's Node implementations. Downloading returns verified entries without placing
 * files. The caller decides how to materialize them.
 */
export * from "./download.js";
export { ExportArchiveError, MAX_EXPORT_BYTES, classifyEntryPath, exportProvenance, materializeExport, type VerifiedExport } from "@superbee/core/portable-export";
export {
  HOSTED_CLIENT_JOURNAL_COMPACT_FLOOR_BYTES,
  HOSTED_CLIENT_JOURNAL_SCHEMA_VERSION,
  HostedClientJournalError,
  isHostedClientJournalError,
  openHostedClientJournal,
  type HostedClientJournal,
  type HostedClientJournalOptions,
  type HostedClientJournalProblem,
} from "./journal.js";
// The journal's other typed failures, re-exported (same identities) so a caller can tell them apart.
export { FileJournalCorruptError, FileJournalFormatError, FileJournalUnavailableError } from "@superbee/core/file-journaled-backend";
export { FilesystemMutationLockError } from "@superbee/core";
