// What is still unsettled among a Git board's saved conflict copies, derived each time from the
// copies and the document as it stands. A copy whose content the document already carries, apart
// from engine stamps, is settled however it got there. So is a lost claim race: a copy that differs
// from the document only by the one-line owner field its kind declares holds nothing else of the
// person's, and the run reports the value it held. Both are judged on the file's text.
// Everything else stays named until `--resolve` or removing the file: any other difference, a state
// field included, is something the person wrote.
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { assertSafeConceptId, conceptIdFromPath, isReservedFile, parseMarkdown } from "@superbee/core";
import { BOARD_REMOTE, boardBranchOf, isConceptDocPath, readDocBytesAtRef, runGitBytes, type SavedCopy } from "@superbee/board-git";
import { commandFragment, commandToken, type CommandPrefix, type CommandText } from "./command-text.js";
import { ENGINE_STAMPED_FIELDS, loadClaimPolicy, recordedOwner, type ClaimPolicy } from "./commands/sync/claim-conflict.js";
import { defaultSyncStore, readBoardConflictCopies } from "./cursor.js";

/** Different invalid bytes decode to the same text, so only a lossless decode can be compared as text. */
export function decodesLosslessly(bytes: Buffer): boolean {
  return Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);
}

/** A one-line top-level value with nothing beside it: no comment, no collection, no block scalar. */
const ONE_LINE_VALUE = /^(?:"[^"#]*"|'[^'#]*'|[^\s\[\]{}|>&*!#'"-][^#]*)?$/;

/**
 * The document as text with its engine stamps and, when named, its owner field removed, or null when
 * that cannot be done with certainty. Parsed values cannot judge this: YAML drops comments and rounds
 * large numbers, so two versions that read as equal can still hold different words.
 */
function comparableText(relPath: string, bytes: Buffer, ownerField?: string): string | null {
  if (!isConceptDocPath(relPath) || !decodesLosslessly(bytes)) return null;
  const text = bytes.toString("utf8");
  const close = text.indexOf("\n---\n", 3);
  if (!text.startsWith("---\n") || close === -1) return null;
  const lines = text.slice(4, close).split("\n");
  const kept: string[] = [];
  const continues = (line: string | undefined): boolean => line !== undefined && /^(?:\s|-(?:\s|$))/.test(line);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const key = /^([^\s#:'"-][^\s:]*):(?:\s|$)/.exec(line)?.[1];
    if (key !== undefined && key === ownerField) {
      if (continues(lines[index + 1]) || !ONE_LINE_VALUE.test(line.slice(key.length + 1).trim())) return null;
    } else if (key !== undefined && ENGINE_STAMPED_FIELDS.has(key)) {
      if (line.includes("#")) return null;
      while (continues(lines[index + 1])) {
        if (lines[++index]!.includes("#")) return null;
      }
    } else {
      kept.push(line);
    }
  }
  return `${kept.join("\n")}\n---\n${text.slice(close + 5)}`;
}

/** True when the document as it stands holds everything the saved copy would add. */
export function copyIsCarried(relPath: string, copy: Buffer, current: Buffer | null): boolean {
  if (current === null) return false;
  if (copy.equals(current)) return true;
  const saved = comparableText(relPath, copy);
  return saved !== null && saved === comparableText(relPath, current);
}

/** The owner field's two values when the copy differs from the document by that field alone, or null. */
function lostClaim(relPath: string, copy: Buffer, current: Buffer, policy: ClaimPolicy): { owner?: string; yourOwner?: string } | null {
  try {
    const fields = parseMarkdown(current.toString("utf8"), relPath).frontmatter as Record<string, unknown>;
    const ownerField = policy.forType(fields.type)?.ownerField;
    if (ownerField === undefined) return null;
    const saved = comparableText(relPath, copy, ownerField);
    if (saved === null || saved !== comparableText(relPath, current, ownerField)) return null;
    const owner = recordedOwner(fields, ownerField);
    const yourOwner = recordedOwner(parseMarkdown(copy.toString("utf8"), relPath).frontmatter as Record<string, unknown>, ownerField);
    return { ...(owner !== undefined ? { owner } : {}), ...(yourOwner !== undefined ? { yourOwner } : {}) };
  } catch {
    return null;
  }
}

/** A lost claim race that a sync settled: the document, who holds it now, and what the copy said. */
export interface SettledClaim {
  id: string;
  owner?: string;
  your_owner?: string;
}

/** The file's bytes, or null when it is absent. Any other failure is the caller's to report. */
async function readIfThere(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** One file with saved copies still to settle. */
export interface UnsettledConflict {
  relPath: string;
  /** The document id, or null for a file that is not a document (see {@link conflictVerbTarget}). */
  id: string | null;
  /** Oldest first; the verbs settle them in this order, so the newest has the last word. */
  copies: SavedCopy[];
  /** The first copy's {@link copyName}; empty when it could not be read. */
  name: string;
  /**
   * What discards a copy and leaves the document as it is: take when the document equals the
   * upstream version or is absent there too, revise when it holds local edits a take would undo,
   * and removing the file when the person deleted the document, which a take would restore.
   */
  discardWith: "take" | "revise" | "remove";
  /** Set when a copy could not be compared: the verbs may fail on it too, so only removing it is offered. */
  unreadable?: boolean;
}

/**
 * The upstream bytes of many paths from one `git cat-file --batch`, null for a path absent there.
 * A path this cannot answer with certainty (not a blob, an unexpected reply, a name a batch line
 * cannot carry, or a failed read) is left out, and the caller reads it on its own as before.
 */
function upstreamBytes(boardPath: string, ref: string, relPaths: Iterable<string>): Map<string, Buffer | null> {
  const found = new Map<string, Buffer | null>();
  const specs = [...new Set(relPaths)].filter((relPath) => !/[\r\n]/.test(relPath)).map((relPath) => ({ relPath, spec: `${ref}:${relPath}` }));
  if (specs.length === 0) return found;
  let out: Buffer;
  try {
    const read = runGitBytes(boardPath, ["cat-file", "--batch"], { input: `${specs.map((row) => row.spec).join("\n")}\n` });
    if (read.status !== 0) return found;
    out = read.stdout;
  } catch {
    return found;
  }
  let offset = 0;
  for (const { relPath, spec } of specs) {
    const newline = out.indexOf(0x0a, offset);
    if (newline === -1) break;
    const header = out.subarray(offset, newline).toString("utf8");
    if (header === `${spec} missing`) {
      found.set(relPath, null);
      offset = newline + 1;
      continue;
    }
    const parts = /^[0-9a-f]+ (\S+) (\d+)$/.exec(header);
    if (parts === null) break;
    const size = Number(parts[2]);
    if (newline + 1 + size > out.length) break;
    if (parts[1] === "blob") found.set(relPath, Buffer.from(out.subarray(newline + 1, newline + 1 + size)));
    offset = newline + 1 + size + 1;
  }
  return found;
}

async function classify(boardPath: string, key: string, branch?: string): Promise<{ unsettled: UnsettledConflict[]; carried: SavedCopy[]; lostClaims: { copy: SavedCopy; claim: SettledClaim }[] }> {
  const byPath = new Map<string, UnsettledConflict>();
  const carried: SavedCopy[] = [];
  const lostClaims: { copy: SavedCopy; claim: SettledClaim }[] = [];
  // Loaded at most once, and only when a saved copy is not already carried.
  let policy: ClaimPolicy | undefined;
  // The upstream ref and versions are read once, for every copy, when the first copy needs them.
  let upstreamRef: string | undefined;
  let upstreamRead: Map<string, Buffer | null> | undefined;
  const copies = readBoardConflictCopies(defaultSyncStore.exportsDir(key), boardPath);
  for (const copy of copies) {
    let discardWith: UnsettledConflict["discardWith"] = "remove";
    let unreadable = false;
    let name = "";
    // Reporting a copy can never stop a sync: what cannot be read stays listed, as unsettled.
    try {
      const bytes = await readIfThere(copy.file);
      if (bytes === null) continue;
      name = copyName(bytes);
      const current = await readIfThere(path.join(boardPath, copy.relPath));
      if (copyIsCarried(copy.relPath, bytes, current)) {
        carried.push(copy);
        continue;
      }
      if (current !== null && isConceptDocPath(copy.relPath)) {
        policy ??= await loadClaimPolicy(boardPath, branch);
        const lost = lostClaim(copy.relPath, bytes, current, policy);
        if (lost !== null) {
          lostClaims.push({
            copy,
            claim: { id: conceptIdFromPath(copy.relPath), ...(lost.owner !== undefined ? { owner: lost.owner } : {}), ...(lost.yourOwner !== undefined ? { your_owner: lost.yourOwner } : {}) },
          });
          continue;
        }
      }
      upstreamRef ??= `refs/remotes/${BOARD_REMOTE}/${branch ?? boardBranchOf(boardPath)}`;
      upstreamRead ??= upstreamBytes(boardPath, upstreamRef, copies.map((row) => row.relPath));
      const upstream = upstreamRead.has(copy.relPath) ? upstreamRead.get(copy.relPath)! : readDocBytesAtRef(boardPath, upstreamRef, copy.relPath);
      discardWith = current === null ? (upstream === null ? "take" : "remove") : upstream === null || !current.equals(upstream) ? "revise" : "take";
    } catch {
      unreadable = true;
    }
    const entry = byPath.get(copy.relPath) ?? { relPath: copy.relPath, id: isConceptDocPath(copy.relPath) ? conceptIdFromPath(copy.relPath) : null, copies: [], name, discardWith };
    if (unreadable) entry.unreadable = true;
    entry.copies.push(copy);
    byPath.set(copy.relPath, entry);
  }
  return { unsettled: [...byPath.values()], carried, lostClaims };
}

/** The saved conflicts still to settle on this board: local state and the working tree only. */
export async function unsettledConflicts(boardPath: string, key: string, branch?: string): Promise<UnsettledConflict[]> {
  return (await classify(boardPath, key, branch)).unsettled;
}

/**
 * Remove the copies with nothing left to lose, so a later change to the document cannot make one
 * read as unsettled again, and return the lost claims among them for the run to report once. Only a
 * full sync calls this, before it moves anything.
 */
export async function removeCarriedCopies(boardPath: string, key: string, branch?: string): Promise<SettledClaim[]> {
  const { carried, lostClaims } = await classify(boardPath, key, branch);
  const settled = new Map<string, SettledClaim>();
  for (const { copy, claim } of lostClaims) {
    carried.push(copy);
    settled.set(claim.id, claim);
  }
  for (const copy of carried) {
    // A copy that cannot be removed is judged again next time, which costs nothing.
    await rm(copy.file, { force: true }).catch(() => {});
    if (copy.bodyFile !== null) await rm(copy.bodyFile, { force: true }).catch(() => {});
  }
  return [...settled.values()];
}

/** The `--dir` a printed command repeats, so it runs from anywhere. */
export function dirSuffix(dir: string | undefined): CommandText {
  return dir === undefined ? commandFragment`` : commandFragment` --dir ${commandToken(dir)}`;
}

/** The command that shows one unsettled document's first copy. */
export function inspectCommand(inv: CommandPrefix, id: string, dir: string | undefined): CommandText {
  return commandFragment`${inv} sync --inspect --doc ${commandToken(id)}${dirSuffix(dir)}`;
}

/** The first step for one conflicted file: the command that shows it, or a hand merge when no verb takes it. */
export function firstStep(inv: CommandPrefix, conflict: Pick<UnsettledConflict, "id" | "relPath" | "unreadable">, dir: string | undefined): string {
  const target = conflictVerbTarget(conflict);
  return target !== null && !conflict.unreadable
    ? inspectCommand(inv, target, dir)
    : `merge what you need into ${conflict.relPath} by hand, then delete the saved file`;
}

/**
 * What `--inspect` and `--resolve` take for this conflict: the document id, or a file's own path.
 * A reserved file, or a path no document id could spell, has no verbs and is merged by hand.
 */
function conflictVerbTarget(conflict: Pick<UnsettledConflict, "id" | "relPath">): string | null {
  if (conflict.id !== null) return conflict.id;
  if (isReservedFile(conflict.relPath) || conceptIdFromPath(conflict.relPath) !== conflict.relPath) return null;
  try {
    assertSafeConceptId(conflict.relPath);
    return conflict.relPath;
  } catch {
    return null;
  }
}

/** What names one saved copy in a command: a short digest of its bytes. */
export const copyName = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex").slice(0, 12);

/**
 * The command that settles one saved copy. It names the copy, so that running it twice, or after someone
 * else settled that copy, does not settle another one nobody has read.
 */
export function resolveCommand(inv: CommandPrefix, choice: "take" | "revise", target: string, copy: string, dir: string | undefined): CommandText {
  return commandFragment`${inv} sync --resolve ${commandToken(choice)} --doc ${commandToken(target)} --copy ${commandToken(copy)}${dirSuffix(dir)}`;
}

/** The row `sync` reports for one unsettled file. */
export function unsettledRow(conflict: UnsettledConflict, inv: CommandPrefix, dir: string | undefined): Record<string, unknown> {
  // The copy the verbs settle next, which is the one every command and path here is about.
  const oldest = conflict.copies[0]!;
  const target = conflictVerbTarget(conflict);
  return {
    ...(conflict.id !== null ? { id: conflict.id } : { path: conflict.relPath }),
    saved_at: oldest.file,
    copies: conflict.copies.length,
    ...(conflict.unreadable ? { note: "this copy could not be compared with the document or its upstream version, so it stays listed" } : {}),
    next: firstStep(inv, conflict, dir),
    discard:
      target !== null && conflict.discardWith !== "remove" && !conflict.unreadable
        ? String(resolveCommand(inv, conflict.discardWith, target, conflict.name, dir))
        : `rm ${commandToken(oldest.file)}${oldest.bodyFile === null ? "" : ` ${commandToken(oldest.bodyFile)}`}`,
  };
}

/** The one sentence every surface uses for what is still unsettled. */
export function unsettledMessage(unsettled: readonly UnsettledConflict[]): string {
  const names = unsettled.map((conflict) => conflict.id ?? conflict.relPath);
  const shown = names.slice(0, 5).join(", ");
  const more = names.length > 5 ? ` and ${names.length - 5} more` : "";
  return `${names.length} saved conflict${names.length === 1 ? "" : "s"} still need${names.length === 1 ? "s" : ""} a decision: ${shown}${more}`;
}
