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
import { classifyChangedPath, listBlobs, readBlob, queryHeads, toPosix, type HeadResult, type SkippedDoc, type Bundle } from "@superbee/core";
import { PAGE_BLOB_PREFIXES } from "./pages.js";

/** A point-in-time map of every doc id -> version and every page-blob key -> version. */
export interface Snapshot {
  docs: Map<string, string>;
  blobs: Map<string, string>;
}

/** The delta between two snapshots: what changed/appeared, and what was removed, on each side. */
export interface ChangeEvent {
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
    e.docs.changed.length === 0 && e.docs.removed.length === 0 && e.blobs.changed.length === 0 && e.blobs.removed.length === 0
  );
}

/** Snapshot a local bundle: doc heads via `queryHeads` (no bodies), page-blob versions via `listBlobs` over each accepted page prefix (`views/` + the legacy `pages/` location) + `readBlob` (pages are small; only the hot-reloadable prefixes are scanned). Routes through core's engine wrappers, so the pluggable storage seam is honored. */
export interface HeadSnapshot {
  readonly revision: string;
  readonly heads: readonly HeadResult[];
  readonly skipped: readonly SkippedDoc[];
}

export async function snapshotBundle(bundle: Bundle): Promise<Snapshot & HeadSnapshot> {
  // A malformed document is absent from the snapshot (it has no head to watch) rather than failing
  // every poll; it reappears as a change once it parses again.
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
  return { docs, blobs, heads, skipped, revision: randomUUID() };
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

export type WatcherOptions = CommonWatcherOptions & { mode: "dir"; bundle: Bundle; debounceMs?: number; watch?: WatchDirectory };


/**
 * Start watching for changes, emitting a {@link ChangeEvent} to `opts.onChange` whenever a doc or
 * page blob's version token moves. `--dir` uses `fs.watch` recursively (debounced) plus periodic
 * reconciliation, resting at least 2s or ten times the last scan's duration after each scan. Awaits
 * a baseline snapshot before resolving, so the first change is diffed against real state.
 *
 * A `--dir` hint the snapshot can see scans at once unless the last hint-answering scan is still
 * resting, so a lone edit stays prompt while a sustained stream scans once per rest, or once per
 * {@link HELD_HINT_MAX_WAIT_MS} when the rest is longer. A hint held by a rest or an active scan is
 * answered when that ends, never dropped. A hint may scan straight after a periodic scan, so one
 * scan per rest can follow another without a pause. The cap bounds hints only: a change no hint
 * names, such as deleting a file created by link and unlink on macOS, waits for the periodic rest,
 * which is uncapped so that a costly scan keeps its CPU bound.
 *
 * Snapshot runs are SERIALIZED: two overlapping
 * runs could complete out of order — the LATER-started (fresher) one lands first, then the
 * earlier (staler) one both emits a regression delta AND poisons `last` with the older state, so
 * the next tick re-emits the same change (the observed C -> B -> C). A tick that fires while a
 * run is in flight marks a rerun instead of overlapping; `stop()` suppresses every later emission.
 */
export async function startWatcher(opts: WatcherOptions): Promise<WatcherHandle> {
  let lastScanMs = 0;
  let available = true;
  const timedSnapshot = async () => {
    const started = performance.now();
    try {
      return await snapshotBundle(opts.bundle);
    } finally {
      lastScanMs = performance.now() - started;
    }
  };
  let last = await timedSnapshot();
  let stopped = false;
  let running = false;
  let rerun = false;
  let onSettled = (): void => {};

  const emitDiff = async (): Promise<void> => {
    if (stopped) return;
    if (running) {
      rerun = true; // never overlap — the active run re-runs once it finishes
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        const next = await timedSnapshot();
        if (stopped) return;
        const change = diffSnapshots(last, next);
        // A reconciliation with unchanged document versions must not force a new browser walk.
        const unchanged = !change.docs.changed.length && !change.docs.removed.length &&
          isDeepStrictEqual(last.skipped, next.skipped);
        last = unchanged ? { ...next, revision: last.revision } : next;
        available = true;
        if (!isEmptyChange(change)) opts.onChange(change);
      } while (rerun && !stopped);
    } catch (err) {
      available = false;
      if (!stopped) opts.onError?.(err);
    } finally {
      running = false;
      onSettled();
    }
  };

  const debounceMs = opts.debounceMs ?? 150;
  const bundle = opts.bundle;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A relevant hint no started scan has covered yet.
  let hintPending = false;
  let scanAnswersHint = false;
  // Running from a hint-answering scan's settlement; later hints wait for it.
  let hintRest: ReturnType<typeof setTimeout> | undefined;
  const startScan = (): void => {
    if (hintRest) clearTimeout(hintRest);
    hintRest = undefined;
    scanAnswersHint = hintPending;
    hintPending = false;
    void emitDiff();
  };
  const armDebounce = (): void => {
    if (stopped) return;
    // An armed timer stays armed: restarting it would let a stream of close hints starve the scan.
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      hintPending = true;
      if (!running && !hintRest) startScan();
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
  // A successful native watch is not a delivery guarantee. Keep the same serialized snapshot
  // path running even without hints, including after a transient scan error or attachment gap.
  let reconciliation: ReturnType<typeof setTimeout> | undefined;
  const restMs = (): number => Math.max(2000, 10 * lastScanMs);
  const scheduleReconciliation = (): void => {
    if (stopped) return;
    if (reconciliation) clearTimeout(reconciliation);
    reconciliation = setTimeout(() => {
      reconciliation = undefined;
      // Periodic ticks must not keep a large, unchanged bundle scanning without a pause.
      if (running) return; // the active scan rearms on settlement
      startScan();
    }, restMs());
    reconciliation.unref?.();
  };
  // Every scan, failed or not, pushes the next periodic scan a full rest away. Scaling with
  // measured cost keeps large bundles from spending most of their time taking snapshots. Only a
  // hint-answering scan makes later hints wait, and for at most the cap; a periodic scan does not,
  // or a lone edit would wait for up to a whole rest on a watcher that had seen no other change.
  // Each wait is a timer armed at settlement, so a stall or a machine sleep before that point
  // cannot use it up, and nothing compares timestamps taken on either side of one.
  onSettled = (): void => {
    if (stopped) return;
    if (scanAnswersHint) {
      hintRest = setTimeout(() => {
        hintRest = undefined;
        if (hintPending && !running) startScan();
      }, Math.min(restMs(), HELD_HINT_MAX_WAIT_MS));
      hintRest.unref?.();
    }
    scheduleReconciliation();
    if (hintPending && !hintRest) startScan();
  };
  scheduleReconciliation();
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
