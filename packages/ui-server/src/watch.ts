// Change detection for the loopback UI server's live-update surface: take a
// SNAPSHOT of every doc's + page-blob's version token, and on each filesystem event diff a fresh
// snapshot against the last to derive a minimal change delta,
// which `server.ts` broadcasts to the shell over SSE. Version tokens are content-addressed, so a
// changed token means changed bytes — no timestamps, no content compare.
//
// Native filesystem notifications accelerate updates; periodic reconciliation also catches changes
// when a successfully attached watcher silently misses a notification. Snapshots ride
// the same head projection `list` uses (`queryHeads`), with all storage reads owned by the engine.
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { okfVersionOfStoredRoot } from "@superbee/core/engine";
import { backendFor } from "@superbee/core/bundle-ops";
import { classifyChangedPath, listBlobs, readBlob, queryHeads, toPosix, type HeadResult, type SkippedDoc, type Bundle } from "@superbee/core";
import { PAGE_BLOB_PREFIXES } from "./pages.js";

/** A point-in-time map of every doc id -> version and every page-blob key -> version. */
export interface Snapshot {
  docs: Map<string, string>;
  blobs: Map<string, string>;
}

/** The delta between two snapshots: what changed/appeared, and what was removed, on each side. */
export interface ChangeEvent {
  reset?: true;
  docs: { changed: { id: string; version: string }[]; removed: string[] };
  blobs: { changed: { key: string; version: string }[]; removed: string[] };
}

/** Diff two snapshots into a {@link ChangeEvent}. A key present in `next` with a different (or new) version is `changed`; a key only in `prev` is `removed`. Pure — the unit-tested core of the watcher. */
export function diffSnapshots(prev: Snapshot, next: Snapshot): ChangeEvent {
  const docsChanged: { id: string; version: string }[] = [];
  for (const [id, version] of next.docs) {
    if (prev.docs.get(id) !== version) docsChanged.push({ id, version });
  }
  const docsRemoved: string[] = [];
  for (const id of prev.docs.keys()) {
    if (!next.docs.has(id)) docsRemoved.push(id);
  }
  const blobsChanged: { key: string; version: string }[] = [];
  for (const [key, version] of next.blobs) {
    if (prev.blobs.get(key) !== version) blobsChanged.push({ key, version });
  }
  const blobsRemoved: string[] = [];
  for (const key of prev.blobs.keys()) {
    if (!next.blobs.has(key)) blobsRemoved.push(key);
  }
  return {
    docs: { changed: docsChanged, removed: docsRemoved },
    blobs: { changed: blobsChanged, removed: blobsRemoved },
  };
}

/** True when a diff carries nothing on either side — the watcher suppresses these (no empty SSE frames). */
export function isEmptyChange(e: ChangeEvent): boolean {
  return (
    !e.reset && e.docs.changed.length === 0 && e.docs.removed.length === 0 && e.blobs.changed.length === 0 && e.blobs.removed.length === 0
  );
}

/** Snapshot a local bundle: doc heads via `queryHeads` (no bodies), page-blob versions via `listBlobs` over each accepted page prefix (`views/` + the legacy `pages/` location) + `readBlob` (pages are small; only the hot-reloadable prefixes are scanned). Routes through core's engine wrappers, so the pluggable storage seam is honored. */
export interface HeadSnapshot {
  readonly revision: string;
  readonly okfVersion?: string;
  readonly heads: readonly HeadResult[];
  readonly skipped: readonly SkippedDoc[];
}

export async function snapshotBundle(bundle: Bundle): Promise<Snapshot & HeadSnapshot & { rootVersion?: string }> {
  // A malformed document is absent from the snapshot (it has no head to watch) rather than failing
  // every poll; it reappears as a change once it parses again.
  // Root bytes determine how even an unchanged document is decoded.
  const store = backendFor(bundle);
  const root = await store.readReserved("", "index.md");
  const rootVersion = root?.version;
  const skipped: SkippedDoc[] = [];
  const heads = await queryHeads(bundle, {}, { onSkip: (row) => skipped.push(row) });
  const docs = new Map<string, string>(heads.map((h) => [h.id, h.version]));
  const blobs = new Map<string, string>();
  const keys: string[] = [];
  for (const prefix of PAGE_BLOB_PREFIXES) {
    try {
      keys.push(...(await listBlobs(bundle, prefix)));
    } catch {
      // an unreadable prefix contributes nothing to this snapshot
    }
  }
  for (const key of keys) {
    try {
      const r = await readBlob(bundle, key);
      if (r) blobs.set(key, r.version);
    } catch {
      // a blob that vanished mid-scan is simply absent from this snapshot
    }
  }
  if ((await store.readReserved("", "index.md"))?.version !== rootVersion) {
    throw new Error("Bundle root changed during scan");
  }
  return { docs, blobs, heads, skipped, revision: randomUUID(), okfVersion: okfVersionOfStoredRoot(root), rootVersion };
}

export interface WatcherHandle {
  /** Last complete local inventory, published before the corresponding change event. */
  current: () => HeadSnapshot | undefined;
  stop: () => Promise<void>;
}

/** Native notifications are injectable independently of the bundle's storage backend. */
export type WatchDirectory = (root: string, onChange: (filename?: string | null) => void) => Pick<FSWatcher, "on" | "close">;

export const watchDirectory: WatchDirectory = (root, onChange) =>
  fsWatch(root, { recursive: true }, (_event, filename) => onChange(filename));

/**
 * Longest a held hint waits once the scan before it settles. The rest scales with measured scan
 * cost, so without this bound one stalled scan would hold every later update for ten times the
 * stall. Periodic reconciliation keeps the uncapped rest.
 */
export const HELD_HINT_MAX_WAIT_MS = 20_000;

function hasEntriesBeneath(snapshot: Snapshot, relPath: string): boolean {
  const prefix = `${relPath}/`;
  for (const id of snapshot.docs.keys()) if (id.startsWith(prefix)) return true;
  for (const key of snapshot.blobs.keys()) if (key.startsWith(prefix)) return true;
  return false;
}

/**
 * Whether a native notification can change what {@link snapshotBundle} reads. The backend owns what
 * its walk sees; this adds only the snapshot's own blob scope. Anything it cannot rule out counts,
 * including a platform that names no path. A false positive costs one rested scan. A false negative
 * delays the change until periodic reconciliation, which remains the delivery guarantee.
 */
function hintCanChangeSnapshot(
  bundle: Bundle,
  filename: string | null | undefined,
  lastSnapshot: () => Snapshot,
): boolean | Promise<boolean> {
  if (filename === null || filename === undefined) return true;
  const relPath = toPosix(filename);
  const walkClass = classifyChangedPath(bundle, relPath);
  if (walkClass === "hidden") return false;
  if (walkClass !== "other" || PAGE_BLOB_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return true;
  // A plain file here is outside the snapshot. A directory is not, whatever its name: renaming or
  // removing one moves every document beneath it, and the platform may report only the directory.
  // A path already gone cannot say which it was, and a plain file may have just replaced a
  // directory the last snapshot read.
  return lstat(path.join(bundle.root, relPath)).then(
    (entry) => !entry.isFile() || hasEntriesBeneath(lastSnapshot(), relPath),
    () => true,
  );
}

interface CommonWatcherOptions {
  onChange: (e: ChangeEvent) => void;
  onError?: (err: unknown) => void;
}

export type WatcherOptions = CommonWatcherOptions & {
  mode: "dir";
  bundle: Bundle;
  debounceMs?: number;
  watch?: WatchDirectory;
};

/**
 * A native hint and a periodic reconciliation run the same read. Core decides which
 * files need opening. Never publish a partial listing or overlap refreshes.
 */
export async function startWatcher(opts: WatcherOptions): Promise<WatcherHandle> {
  const bundle = { ...opts.bundle, backend: backendFor(opts.bundle) };
  let scanRest = 0;
  const scan = async () => {
    const started = performance.now();
    try {
      return await snapshotBundle(bundle);
    } finally {
      scanRest = Math.max(2000, 10 * (performance.now() - started));
    }
  };
  let last = await scan();
  // The first pass may have built the catalog. Its cost does not predict a warm refresh.
  if (bundle.backend.queryHeads) scanRest = 2000;
  let available = true;
  let stopped = false;
  let running = false;
  const debounceMs = opts.debounceMs ?? 150;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A relevant hint no started scan has covered yet.
  let hintPending = false;
  let hintRest: ReturnType<typeof setTimeout> | undefined;
  let reconciliation: ReturnType<typeof setTimeout> | undefined;

  async function startScan() {
    if (running || stopped) return;
    running = true;
    clearTimeout(reconciliation);
    clearTimeout(hintRest);
    hintRest = undefined;
    const answeringHint = hintPending;
    hintPending = false;
    try {
      const next = await scan();
      if (stopped) return;
      const change = diffSnapshots(last, next);
      // Versions identify stored bytes. An edition change observed only
      // during decoding can still give those bytes a different meaning.
      if (last.rootVersion !== next.rootVersion || !isDeepStrictEqual(last.skipped, next.skipped) ||
          (last.heads.length === next.heads.length && next.heads.some((head, i) => {
            const prior = last.heads[i]!;
            return head.id === prior.id && head.version === prior.version &&
              !isDeepStrictEqual(head.frontmatter, prior.frontmatter);
          }))) change.reset = true;
      const { changed, removed } = change.docs;
      const moved = change.reset || changed.length || removed.length;
      last = { ...next, revision: moved ? next.revision : last.revision };
      available = true;
      if (!isEmptyChange(change)) opts.onChange(change);
    } catch (err) {
      available = false;
      if (!stopped) opts.onError?.(err);
    } finally {
      running = false;
      if (!stopped) schedule(answeringHint);
    }
  }

  function hint() {
    if (stopped) return;
    hintPending = true;
    if (!running && !hintRest) void startScan();
  }

  const armDebounce = (): void => {
    if (stopped) return;
    // An armed timer stays armed: restarting it would let a stream of close hints starve the scan.
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      hint();
    }, debounceMs);
    timer.unref?.();
  };
  const trigger = (filename?: string | null): void => {
    if (stopped) return;
    const relevant = hintCanChangeSnapshot(bundle, filename, () => last);
    if (relevant === true) armDebounce();
    else if (relevant !== false) void relevant.then((answer) => { if (answer) armDebounce(); });
  };

  let watcher: ReturnType<WatchDirectory> | undefined;
  // Coalesce hints without postponing reconciliation indefinitely.
  function schedule(answeringHint: boolean) {
    if (answeringHint) {
      hintRest = setTimeout(() => {
        hintRest = undefined;
        if (hintPending) void startScan();
      }, Math.min(scanRest, HELD_HINT_MAX_WAIT_MS));
      hintRest.unref?.();
    }
    if (hintPending && !hintRest) return void startScan();
    reconciliation = setTimeout(startScan, scanRest);
    reconciliation.unref?.();
  }
  schedule(false);
  try {
    watcher = (opts.watch ?? watchDirectory)(opts.bundle.root, trigger);
    watcher.on("error", () => {
      watcher?.close();
      watcher = undefined;
    });
  } catch {
    // Periodic reconciliation remains active if native watching is unavailable.
  }

  return {
    current: () => (available && !stopped ? last : undefined),
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (hintRest) clearTimeout(hintRest);
      watcher?.close();
      watcher = undefined;
      if (reconciliation) clearTimeout(reconciliation);
    },
  };
}
