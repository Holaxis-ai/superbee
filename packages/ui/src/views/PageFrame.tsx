/**
 * PageFrame: render one bundle page in a sandboxed frame and broker its
 * bridge. The View runs in a `sandbox="allow-scripts"` frame with NO `allow-same-origin`, so it
 * runs at an opaque origin — it cannot fetch the data API even if a token leaked, and its scripts
 * talk to the shell ONLY via postMessage. This component:
 *   1. Asks the server to resolve the registry doc and exact HTML into one immutable launch.
 *      Active data-bearing Views mount only after the trusted shell confirms that exact launch
 *      (unchanged approvals are remembered locally by the CLI host).
 *   2. Fetches that launch's bytes ONCE itself (same origin, session-authorized), verifies them
 *      against the launch's content version, and hands them to the View host frame, which mounts
 *      them as a self-contained execution document. The View frame never requests its own HTML, so browsers that refuse
 *      network requests from opaque-origin frames still load it (see view-runtime's view-host).
 *   3. Listens for host-enveloped View messages, VALIDATING `event.source` is this host frame, and
 *      forwards opaque requests to the server-owned bridge; `bundle-propose` may additionally
 *      prepare one v1 action for explicit confirmation in trusted shell chrome.
 *   4. Fans SSE doc changes into the subscribed page as bridge `change` events, and HOT-RELOADS the
 *      frame (fresh launch) when the page's own HTML blob changes.
 */
import { createViewLaunchFence, type ViewLaunchAttempt } from "@superbee/core/view-launch-contract";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  authorizeViewLaunch,
  cancelTrustedAction,
  commitTrustedAction,
  fetchViewBytes,
  mintPageNonce,
  prepareTrustedAction,
  sendViewBridge,
  verifyViewDelivery,
  verifyViewLaunch,
  ViewBytesMismatchError,
  type ActionConfirmation,
  type MintedView,
} from "../api/pages.js";
import { subscribeToChanges, subscribeToResync } from "../pages/pageEvents.js";
import { navigate } from "../routing.js";
import { actionError, actionReply, parseActionBridgeMessage } from "@superbee/view-runtime/action-bridge";
import { VIEW_HOST_PATH, parseViewHostEvent, viewHostDeliver, viewHostLoad } from "@superbee/view-runtime/view-host";
import { VIEW_DELIVERY_RETRY_MS, VIEW_LOAD_DEADLINE_MS } from "./viewReadiness.js";

const ACTION_CONFIRMATION_ARM_MS = 500;
const VIEW_AUTHORIZATION_ARM_MS = 500;

function changeMessage(
  changes: { id: string; version: string }[],
  removed: string[],
): Record<string, unknown> {
  return { bridge: "v0", type: "change", event: { changes, removed } };
}

interface PendingAction {
  attempt: ViewLaunchAttempt;
  requestId: string;
  approvalToken?: string;
  confirmation?: ActionConfirmation;
  inFlight: boolean;
}

/** Verified bytes waiting for (or already handed to) the current host frame generation. */
interface FrameDelivery {
  attempt: ViewLaunchAttempt;
  launchId: string;
  deliveryId: string;
  bytes: ArrayBuffer;
  contentType: string;
  title: string;
  sent: boolean;
}

interface FrameDeliveryProbe {
  frame: HTMLIFrameElement;
  launchId: string;
  attempt: ViewLaunchAttempt;
}

function scalarLabel(value: string | number | boolean | null): string {
  return value === null ? "(not set)" : JSON.stringify(value);
}

const REGULAR_BROWSER_HINT =
  "If it keeps failing, this browser may block sandboxed frames (some embedded and strict-privacy browsers do): open the URL that `superbee ui` printed in a regular browser.";

const VIEW_LOAD_FAILURE =
  `The shell could not confirm that this View finished loading in its sandboxed frame. Reopen the View. ${REGULAR_BROWSER_HINT}`;

function viewDeliveryFailure(error: unknown): string {
  if (error instanceof ViewBytesMismatchError) return `The View's HTML did not match the version that was approved. Reopen the View from the launcher.`;
  const detail = error instanceof Error ? error.message : String(error);
  return `The shell could not fetch this View's HTML (${detail}). Reopen the View. ${REGULAR_BROWSER_HINT}`;
}

function newDeliveryId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Every message to the View goes through its host frame, which forwards it to the child. */
function postToView(frame: HTMLIFrameElement | null | undefined, message: Record<string, unknown>): void {
  frame?.contentWindow?.postMessage(viewHostDeliver(message), "*");
}

export function PageFrame({ pageId }: { pageId: string }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameLoadTimerRef = useRef<number | null>(null);
  const frameDeliveryRetryTimerRef = useRef<number | null>(null);
  const frameDeliveryProbeRef = useRef<FrameDeliveryProbe | null>(null);
  const frameReadyAttemptRef = useRef<ViewLaunchAttempt | null>(null);
  const subscribedRef = useRef(false);
  // A shell navigation consumes the currently framed document's right to navigate. Unlike the
  // async load attempt below, this remains locked while that old iframe can still post messages.
  const navigationConsumedRef = useRef(false);
  // The generation owned by the currently keyed iframe DOM node. Ref assignment happens before
  // child scripts execute, so startup bridge requests are accepted; beginning a new attempt invalidates
  // the still-mounted old document immediately.
  const activeFrameAttemptRef = useRef<ViewLaunchAttempt | null>(null);
  const [launchFence] = useState(createViewLaunchFence);
  const retireCurrent = useCallback(() => {
    const current = launchFence.current();
    if (current) launchFence.retire(current);
  }, [launchFence]);
  const mintRef = useRef<Promise<MintedView> | null>(null);
  const launchIdRef = useRef<string | null>(null);
  const pendingActionRef = useRef<PendingAction | null>(null);
  const deliveryRef = useRef<FrameDelivery | null>(null);
  // The current host frame's React key (generation + launch id); null while nothing is mounted.
  const [frameKey, setFrameKey] = useState<string | null>(null);
  const [frameAttempt, setFrameAttempt] = useState<ViewLaunchAttempt | null>(null);
  const [entryKey, setEntryKey] = useState<string | null>(null);
  const [title, setTitle] = useState<string>(pageId);
  const [error, setError] = useState<string | null>(null);
  const [pendingLaunch, setPendingLaunch] = useState<(MintedView & { attempt: ViewLaunchAttempt }) | null>(null);
  const [authorizationBusy, setAuthorizationBusy] = useState(false);
  const [authorizationArmed, setAuthorizationArmed] = useState(false);
  const [confirmation, setConfirmation] = useState<ActionConfirmation | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionArmed, setActionArmed] = useState(false);

  const discardPendingAction = useCallback(() => {
    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    setConfirmation(null);
    setActionBusy(false);
    setActionArmed(false);
    if (pending?.approvalToken) void cancelTrustedAction(pending.approvalToken).catch(() => {});
  }, []);

  const clearFrameLoadTimer = useCallback(() => {
    if (frameLoadTimerRef.current === null) return;
    window.clearTimeout(frameLoadTimerRef.current);
    frameLoadTimerRef.current = null;
  }, []);

  const clearFrameDeliveryProbe = useCallback(() => {
    if (frameDeliveryRetryTimerRef.current !== null) {
      window.clearTimeout(frameDeliveryRetryTimerRef.current);
      frameDeliveryRetryTimerRef.current = null;
    }
    frameDeliveryProbeRef.current = null;
  }, []);

  const clearFrameReadiness = useCallback(() => {
    clearFrameLoadTimer();
    clearFrameDeliveryProbe();
  }, [clearFrameDeliveryProbe, clearFrameLoadTimer]);

  // A hostile View controls when this dialog appears. Keep both predictable button targets inert
  // long enough that the click which triggered the proposal (or its immediate follow-up) cannot
  // become accidental confirmation in trusted shell chrome.
  useEffect(() => {
    if (!confirmation) {
      setActionArmed(false);
      return;
    }
    const pending = pendingActionRef.current;
    const timer = window.setTimeout(() => {
      if (pending && pendingActionRef.current === pending && launchFence.isCurrent(pending.attempt)) setActionArmed(true);
    }, ACTION_CONFIRMATION_ARM_MS);
    return () => window.clearTimeout(timer);
  }, [confirmation, launchFence]);

  useEffect(() => {
    if (!pendingLaunch) {
      setAuthorizationArmed(false);
      return;
    }
    const timer = window.setTimeout(
      () => { if (launchFence.isCurrent(pendingLaunch.attempt)) setAuthorizationArmed(true); },
      VIEW_AUTHORIZATION_ARM_MS,
    );
    return () => window.clearTimeout(timer);
  }, [pendingLaunch, launchFence]);

  const ownFrame = useCallback((node: HTMLIFrameElement | null) => {
    iframeRef.current = node;
    if (!node) return;
    if (frameAttempt !== null && launchFence.isCurrent(frameAttempt)) {
      activeFrameAttemptRef.current = frameAttempt;
      navigationConsumedRef.current = false;
    }
  }, [frameAttempt, launchFence]);

  // P1 (doc-lifecycle revocation): tear the frame down to an explicit terminal state — the
  // sandboxed iframe unmounts, so its bridge access ends WITH its registry doc, not after it.
  const revoke = useCallback((reason: string) => {
    discardPendingAction();
    clearFrameReadiness();
    retireCurrent();
    frameReadyAttemptRef.current = null;
    subscribedRef.current = false;
    launchIdRef.current = null;
    deliveryRef.current = null;
    setPendingLaunch(null);
    setAuthorizationBusy(false);
    setFrameKey(null);
    setFrameAttempt(null);
    setEntryKey(null);
    setError(reason);
  }, [clearFrameReadiness, discardPendingAction, retireCurrent]);

  const markFrameReady = useCallback((attempt: ViewLaunchAttempt) => {
    if (!launchFence.isCurrent(attempt)) return;
    frameReadyAttemptRef.current = attempt;
    clearFrameReadiness();
  }, [clearFrameReadiness, launchFence]);

  const probeFrameDelivery = useCallback((frame: HTMLIFrameElement, attempt: ViewLaunchAttempt, launchId: string) => {
    const existing = frameDeliveryProbeRef.current;
    if (
      existing?.frame === frame &&
      existing.attempt === attempt &&
      existing.launchId === launchId
    ) return;

    clearFrameDeliveryProbe();
    const probe: FrameDeliveryProbe = { frame, launchId, attempt };
    frameDeliveryProbeRef.current = probe;

    function isCurrent(): boolean {
      return (
        frameDeliveryProbeRef.current === probe &&
        launchFence.isCurrent(probe.attempt) &&
        activeFrameAttemptRef.current === probe.attempt &&
        launchIdRef.current === probe.launchId &&
        iframeRef.current === probe.frame &&
        probe.frame.contentWindow !== null
      );
    }

    function scheduleRetry(): void {
      if (!isCurrent()) return;
      frameDeliveryRetryTimerRef.current = window.setTimeout(() => {
        frameDeliveryRetryTimerRef.current = null;
        if (isCurrent()) checkDelivery(true);
      }, VIEW_DELIVERY_RETRY_MS);
    }

    function checkDelivery(isRetry: boolean): void {
      if (!isCurrent()) return;
      void verifyViewDelivery(probe.launchId).then(
        ({ delivered }) => {
          if (!isCurrent()) return;
          if (delivered) {
            markFrameReady(probe.attempt);
          } else if (!isRetry) {
            scheduleRetry();
          }
        },
        () => {
          if (!isRetry && isCurrent()) scheduleRetry();
        },
      );
    }

    checkDelivery(false);
  }, [clearFrameDeliveryProbe, markFrameReady, launchFence]);

  const failFrameLoad = useCallback((attempt: ViewLaunchAttempt, explicitFailure = false) => {
    if (!launchFence.isCurrent(attempt) || (!explicitFailure && frameReadyAttemptRef.current === attempt)) return;
    revoke(VIEW_LOAD_FAILURE);
  }, [revoke, launchFence]);

  useEffect(() => {
    clearFrameLoadTimer();
    if (frameKey === null || frameAttempt === null || frameReadyAttemptRef.current === frameAttempt) return;
    frameLoadTimerRef.current = window.setTimeout(
      () => failFrameLoad(frameAttempt),
      VIEW_LOAD_DEADLINE_MS,
    );
    return clearFrameLoadTimer;
  }, [clearFrameLoadTimer, failFrameLoad, frameAttempt, frameKey]);

  /**
   * Fetch the launch's bytes once, prove them against its content version, and only then mount a
   * host frame for them. Any failure is terminal for this generation and names its cause.
   */
  const mountLaunch = useCallback(async (minted: MintedView, attempt: ViewLaunchAttempt) => {
    let view: Awaited<ReturnType<typeof fetchViewBytes>>;
    try {
      view = await fetchViewBytes(minted.url, minted.authorization.contentVersion);
    } catch (e) {
      if (launchFence.isCurrent(attempt)) revoke(viewDeliveryFailure(e));
      return;
    }
    if (!launchFence.isCurrent(attempt) || launchIdRef.current !== minted.launchId) return;
    deliveryRef.current = {
      attempt,
      launchId: minted.launchId,
      deliveryId: newDeliveryId(),
      bytes: view.bytes,
      contentType: view.contentType,
      title: minted.title,
      sent: false,
    };
    setFrameAttempt(attempt);
    // One host document per generation: a fresh element always asks for its bytes again.
    setFrameKey(`${attempt.generation}:${minted.launchId}`);
  }, [revoke, launchFence]);

  /**
   * Resolve registry doc -> entry key -> nonce URL and (re)load the frame. The ONE path for
   * initial mount, registry-doc change (which may RETARGET `entry`), and blob hot-reload — so a
   * reload always re-reads what the doc currently declares and re-mints against the live registry.
   */
  const loadPage = useCallback(async () => {
    const attempt = launchFence.begin(pageId);
    discardPendingAction();
    clearFrameReadiness();
    frameReadyAttemptRef.current = null;
    // Pre-revoke IMMEDIATELY, synchronously, before the async server mint below. This
    // is the ONE entry point every re-resolution path shares (mount, page switch, a live
    // registry-doc change, blob hot-reload, resync), so the OLD capability/subscription can never
    // survive past this line: a bridge request arriving during the async gap below is answered
    // fail-closed (denied), never under a grant this reload is already in the middle of revoking
    // — closes the window where a live `bundle-read` -> `none` edit left the stale launch standing
    // through the mint round-trip (P1).
    subscribedRef.current = false;
    launchIdRef.current = null;
    deliveryRef.current = null;
    setPendingLaunch(null);
    setAuthorizationBusy(false);

    try {
      mintRef.current = mintPageNonce(pageId);
      const minted = await mintRef.current;
      if (!launchFence.isCurrent(attempt)) return;
      subscribedRef.current = false;
      launchIdRef.current = minted.launchId;
      setEntryKey(minted.entry);
      setTitle(minted.title);
      setError(null);
      if (minted.authorization.required && !minted.authorization.authorized) {
        setPendingLaunch({ ...minted, attempt });
        setFrameAttempt(null);
        setFrameKey(null);
      } else {
        await mountLaunch(minted, attempt);
      }
    } catch (e) {
      if (!launchFence.isCurrent(attempt)) return;
      subscribedRef.current = false;
      launchIdRef.current = null;
      setPendingLaunch(null);
      setFrameKey(null);
      setFrameAttempt(null);
      setEntryKey(null);
      // A mint 403 is not necessarily a dead session: `/__page/mint` also rejects malformed
      // (code FORBIDDEN) when this doc's `entry` is a confinement violation — outside `pages/`,
      // or not any Page doc's registered entry (server.ts's `handleMint`) — a malformed-DOC
      // problem, not a dead session. The launcher doesn't filter entries by prefix, so such a
      // doc is clickable; tripping the terminal recovery screen for it would brick the whole tab
      // with the WRONG advice over what's really just a dismissable per-view error.
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [clearFrameReadiness, discardPendingAction, mountLaunch, pageId, launchFence]);

  // Resolve registry doc -> entry key -> nonce URL on mount / page switch. Launch revocation
  // happens unconditionally at the TOP of loadPage itself (every re-resolution path
  // shares it), so this effect only owns the page-SWITCH UX: blank the frame immediately so a
  // newly-selected page never shows the outgoing page's stale content while it resolves.
  useEffect(() => {
    subscribedRef.current = false;
    setFrameKey(null);
    setFrameAttempt(null);
    setError(null);
    void loadPage();
    return () => {
      discardPendingAction();
      clearFrameReadiness();
      retireCurrent();
    };
  }, [clearFrameReadiness, discardPendingAction, loadPage, retireCurrent]);

  // Broker page->shell bridge requests. v0 remains read-only; v1 may only prepare a trusted,
  // human-confirmed action and never receives the launch id or approval token.
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || ev.source !== frame.contentWindow) return;
      if (!activeFrameAttemptRef.current || !launchFence.isCurrent(activeFrameAttemptRef.current)) return;
      // The host is opaque by its response policy. A host that arrives with a real origin lost
      // that policy (a stripped header, a proxy) and must never receive View bytes or broker.
      if (ev.origin !== "null") return;
      const hostEvent = parseViewHostEvent(ev.data);
      if (hostEvent === null) return;
      // Capture the shell epoch at receipt. The server independently resolves the launch,
      // authorization, and current bytes before AND after the request; this browser fence ensures
      // a slow reply is not delivered into a later iframe generation. The SAME
      // framed document can be replaced by reload/hot-reload/page-switch while that work is in
      // flight, so without this check a reply computed for the OLD page could cross the revoke
      // boundary (P1).
      const attempt = launchFence.current();
        if (!attempt) return;
      if (hostEvent.type === "ready") {
        // The host generation asks for its bytes exactly once; they were verified before mount.
        const delivery = deliveryRef.current;
        if (!delivery || delivery.attempt !== attempt || delivery.sent || !frame.contentWindow) return;
        delivery.sent = true;
        const bytes = delivery.bytes;
        delivery.bytes = new ArrayBuffer(0);
        frame.contentWindow.postMessage(
          viewHostLoad(delivery.deliveryId, bytes, delivery.contentType, delivery.title),
          "*",
          [bytes],
        );
        return;
      }
      if (hostEvent.type === "failed") {
        const delivery = deliveryRef.current;
        if (!delivery || delivery.attempt !== attempt || hostEvent.deliveryId !== delivery.deliveryId) return;
        revoke(`This browser refused to show the View (${hostEvent.reason}). ${REGULAR_BROWSER_HINT}`);
        return;
      }
      if (hostEvent.type === "loaded") {
        // The child frame loaded this generation's execution document. Scriptless access:none Views prove
        // readiness only this way, confirmed by the host's receipt of the shell's byte fetch.
        const delivery = deliveryRef.current;
        if (!delivery || delivery.attempt !== attempt || hostEvent.deliveryId !== delivery.deliveryId) return;
        if (frameReadyAttemptRef.current === attempt) return;
        probeFrameDelivery(frame, attempt, delivery.launchId);
        return;
      }
      const data = hostEvent.message;
      // Any View message relayed by the exact current host proves the View's own script loaded.
      markFrameReady(attempt);

      const actionMessage = parseActionBridgeMessage(data);
      if (actionMessage !== null) {
        const post = (reply: Record<string, unknown>): void => {
          if (launchFence.isCurrent(attempt)) postToView(frame, reply);
        };
        const raw = data as { id?: unknown; requestId?: unknown };
        if (!actionMessage.ok) {
          if (typeof raw.requestId === "string") {
            post(actionReply(raw.requestId, { status: "rejected", action: "document.set-field", message: actionMessage.message }));
          } else {
            post(actionError(typeof raw.id === "string" ? raw.id : undefined, actionMessage.message));
          }
          return;
        }
        if (actionMessage.message.type === "read-versioned") {
          const readMessage = actionMessage.message;
          const launchId = launchIdRef.current;
          if (!launchId) {
            post(actionError(readMessage.id, "the frame launch is no longer current"));
            return;
          }
          void sendViewBridge(launchId, readMessage).then(
            (outcome) => {
              if (outcome.reply) post(outcome.reply);
            },
            (error) => post(actionError(readMessage.id, error instanceof Error ? error.message : String(error))),
          );
          return;
        }

        const requestId = actionMessage.message.requestId;
        if (pendingActionRef.current) {
          post(actionReply(requestId, { status: "rejected", action: "document.set-field", message: "this frame already has a pending proposal" }));
          return;
        }
        const launchId = launchIdRef.current;
        if (!launchId) {
          post(actionReply(requestId, { status: "revoked", action: "document.set-field", message: "the frame launch is no longer current" }));
          return;
        }
        const pending: PendingAction = { attempt, requestId, inFlight: true };
        pendingActionRef.current = pending;
        void prepareTrustedAction(launchId, actionMessage.message.action).then(
          (result) => {
            if (!launchFence.isCurrent(attempt) || pendingActionRef.current !== pending) {
              if (result.status === "prepared") void cancelTrustedAction(result.approvalToken).catch(() => {});
              return;
            }
            if (result.status === "prepared") {
              pending.approvalToken = result.approvalToken;
              pending.confirmation = result.confirmation;
              pending.inFlight = false;
              setActionBusy(false);
              setActionArmed(false);
              setConfirmation(result.confirmation);
              return;
            }
            pendingActionRef.current = null;
            post(actionReply(requestId, result));
          },
          (error) => {
            if (!launchFence.isCurrent(attempt) || pendingActionRef.current !== pending) return;
            pendingActionRef.current = null;
            post(actionReply(requestId, { status: "failed", action: "document.set-field", message: error instanceof Error ? error.message : String(error) }));
          },
        );
        return;
      }

      const launchId = launchIdRef.current;
      if (!launchId) return;
      void sendViewBridge(launchId, data).then(
        (outcome) => {
          if (!launchFence.isCurrent(attempt)) return; // frame reloaded/revoked since receipt — drop it
          if (outcome.openPageId) {
            if (outcome.openPageId === pageId) return;
            if (navigationConsumedRef.current) return;
            // End this source generation before changing history. Concurrent outcomes captured
            // under it then fail the fence above and cannot navigate a second time.
            navigationConsumedRef.current = true;
            clearFrameReadiness();
            retireCurrent();
            discardPendingAction();
            subscribedRef.current = false;
            launchIdRef.current = null;
            navigate({ view: "page", id: outcome.openPageId });
            return;
          }
          if (outcome.subscribed) subscribedRef.current = true;
          if (outcome.reply) postToView(frame, outcome.reply);
        },
        (error) => {
          const raw = data as { id?: unknown } | null;
          if (launchFence.isCurrent(attempt) && typeof raw?.id === "string") {
            postToView(frame, actionError(raw.id, error instanceof Error ? error.message : String(error)));
          }
        },
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [clearFrameReadiness, discardPendingAction, markFrameReady, pageId, probeFrameDelivery, revoke, launchFence, retireCurrent]);

  // Live: push doc changes to the subscribed page; REVOKE when this page's registry doc is
  // removed (P1 — an open frame must not keep reading through the bridge after its page is
  // deleted); re-resolve on a registry-doc change (which may retarget `entry`); hot-reload on
  // this page's own blob change.
  useEffect(() => {
    return subscribeToChanges((e) => {
      if (e.docs.removed.includes(pageId)) {
        revoke("This page's registry doc was removed from the bundle — the page has been closed.");
        return;
      }
      const entryChanged = entryKey !== null &&
        (e.blobs.removed.includes(entryKey) || e.blobs.changed.some((b) => b.key === entryKey));
      if (entryChanged || e.docs.changed.some((c) => c.id === pageId)) {
        void loadPage();
        return;
      }

      // An edit folded into the first snapshot produces no delta. Recheck the
      // exact launch at handoff, even for a View that never subscribes.
      const forward = subscribedRef.current && (e.docs.changed.length > 0 || e.docs.removed.length > 0);
      const attempt = launchFence.current();
      if (!attempt || (!forward && !e.readerReset)) return;
      const check = async () => {
        // The stream can overtake the mint response. Join that request instead
        // of minting twice. loadPage owns failures and publishes the launch id.
        if (!launchIdRef.current) {
          try { await mintRef.current; } catch { return; }
          if (!launchFence.isCurrent(attempt)) return;
        }
        if (launchIdRef.current) return verifyViewLaunch(launchIdRef.current);
      };
      const wasMounted = activeFrameAttemptRef.current === attempt;
      void check().then(
        (status) => {
          if (!status || !launchFence.isCurrent(attempt)) return;
          if (!status.authorized) {
            // A prompt may have been approved while this check was in flight.
            if (wasMounted) void loadPage();
          } else if (forward && subscribedRef.current && iframeRef.current?.contentWindow) {
            postToView(iframeRef.current, changeMessage(e.docs.changed, e.docs.removed));
          }
        },
        () => {
          if (!launchFence.isCurrent(attempt)) return;
          if (e.readerReset) void loadPage();
          else revoke("This View changed or its local authorization is no longer current.");
        },
      );
    });
  }, [entryKey, pageId, loadPage, revoke, launchFence]);

  // P1 (connection resilience): the SSE stream carries NO replay — anything that changed during a
  // gap never arrives as a delta. On reconnect, re-resolve and RELOAD the frame outright: the page
  // re-queries on boot (full catch-up), a registry doc deleted during the gap makes the server
  // mint fail, and a changed blob comes back as fresh bytes.
  useEffect(() => {
    return subscribeToResync(() => {
      void loadPage();
    });
  }, [loadPage]);

  const settleConfirmation = useCallback(async (decision: "commit" | "cancel") => {
    const pending = pendingActionRef.current;
    if (!actionArmed || !pending?.approvalToken || pending.inFlight) return;
    pending.inFlight = true;
    setActionBusy(true);
    const attempt = pending.attempt;
    try {
      const result = decision === "commit"
        ? await commitTrustedAction(pending.approvalToken)
        : await cancelTrustedAction(pending.approvalToken);
      if (!launchFence.isCurrent(attempt) || pendingActionRef.current !== pending) return;
      pendingActionRef.current = null;
      setConfirmation(null);
      setActionBusy(false);
      postToView(iframeRef.current, actionReply(pending.requestId, result));
    } catch (error) {
      if (!launchFence.isCurrent(attempt) || pendingActionRef.current !== pending) return;
      pendingActionRef.current = null;
      setConfirmation(null);
      setActionBusy(false);
      postToView(
        iframeRef.current,
        actionReply(pending.requestId, { status: "failed", action: "document.set-field", message: error instanceof Error ? error.message : String(error) }),
      );
    }
  }, [actionArmed, launchFence]);

  const settleAuthorization = useCallback(async (approve: boolean) => {
    const pending = pendingLaunch;
    if (!pending || !authorizationArmed || authorizationBusy) return;
    if (!launchFence.isCurrent(pending.attempt)) return;
    if (!approve) {
      launchFence.retire(pending.attempt);
      setPendingLaunch(null);
      navigate({ view: "launcher" });
      return;
    }
    const attempt = pending.attempt;
    setAuthorizationBusy(true);
    try {
      const status = await authorizeViewLaunch(pending.launchId);
      if (!launchFence.isCurrent(attempt)) return;
      if (!status.authorized) throw new Error("the View was not authorized");
      setPendingLaunch(null);
      setAuthorizationBusy(false);
    } catch (error) {
      if (!launchFence.isCurrent(attempt)) return;
      setPendingLaunch(null);
      setAuthorizationBusy(false);
      launchFence.retire(attempt);
      launchIdRef.current = null;
      setError(error instanceof Error ? error.message : String(error));
      return;
    }
    await mountLaunch(pending, attempt);
  }, [authorizationArmed, authorizationBusy, mountLaunch, pendingLaunch, launchFence]);

  return (
    <div className="page-frame">
      <div className="page-frame-bar">
        <button
          type="button"
          className="page-back"
          onClick={() => navigate({ view: "launcher" })}
        >
          ← Home
        </button>
        <span className="page-frame-title">{title}</span>
      </div>
      {error ? (
        <p className="view-status view-status-error">Could not open page: {error}</p>
      ) : pendingLaunch ? (
        <p className="view-status">Waiting for local View approval…</p>
      ) : frameKey ? (
        // The View host. It has no sandbox ATTRIBUTE on purpose: some browsers refuse every
        // request from an attribute-sandboxed frame, including its own navigation. Its response
        // policy (`sandbox allow-scripts`, no allow-same-origin) makes it an opaque origin, and
        // the View itself runs in the host's attribute-sandboxed self-contained child. NO referrer: the
        // shell's URL (which carried ?token= before the scrub) must never reach the host or View.
        <iframe
          key={frameKey}
          ref={ownFrame}
          className="page-frame-iframe"
          referrerPolicy="no-referrer"
          src={VIEW_HOST_PATH}
          title={title}
          onError={() => {
            if (frameAttempt !== null) failFrameLoad(frameAttempt, true);
          }}
        />
      ) : (
        <p className="view-status">Opening page…</p>
      )}
      {pendingLaunch && (
        <div className="action-confirmation-backdrop" role="presentation">
          <section className="action-confirmation" role="dialog" aria-modal="true" aria-labelledby="view-authorization-title">
            <p className="action-confirmation-eyebrow">Local View approval</p>
            <h2 id="view-authorization-title">Allow this View to read bundle data?</h2>
            <p>
              <strong>{pendingLaunch.title}</strong> contains active HTML and requests{" "}
              <code>{pendingLaunch.capability}</code> access.
            </p>
            <dl>
              <div><dt>View</dt><dd><code>{pageId}</code></dd></div>
              <div><dt>HTML</dt><dd><code>{pendingLaunch.authorization.contentVersion}</code></dd></div>
            </dl>
            <p className="action-confirmation-note">
              Approval trusts these executable bytes with the declared bundle access. Approve only Views whose
              source or author you trust.{" "}
              Approval is stored only on this computer for these exact View bytes and declared access.
              Changed HTML or access asks again.
            </p>
            <div className="action-confirmation-buttons">
              <button
                type="button"
                disabled={authorizationBusy || !authorizationArmed}
                onClick={() => void settleAuthorization(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="action-apply"
                disabled={authorizationBusy || !authorizationArmed}
                onClick={() => void settleAuthorization(true)}
              >
                {authorizationBusy ? "Allowing…" : "Allow this View"}
              </button>
            </div>
          </section>
        </div>
      )}
      {confirmation && (
        <div className="action-confirmation-backdrop" role="presentation">
          <section className="action-confirmation" role="dialog" aria-modal="true" aria-labelledby="action-confirmation-title">
            <p className="action-confirmation-eyebrow">Superbee confirmation</p>
            <h2 id="action-confirmation-title">Apply this bundle change?</h2>
            <p>
              View <code>{confirmation.source.id}</code> proposes changing <strong>{confirmation.target.title}</strong>.
            </p>
            <dl>
              <div><dt>Document</dt><dd><code>{confirmation.target.docId}</code></dd></div>
              <div><dt>Kind</dt><dd>{confirmation.target.kind}</dd></div>
              <div><dt>Field</dt><dd><code>{confirmation.field}</code></dd></div>
              <div><dt>Before</dt><dd>{["body", "document"].includes(confirmation.field) ? <pre className="action-body-preview">{String(confirmation.before ?? "")}</pre> : <code>{scalarLabel(confirmation.before)}</code>}</dd></div>
              <div><dt>After</dt><dd>{["body", "document"].includes(confirmation.field) ? <pre className="action-body-preview">{String(confirmation.after)}</pre> : <code>{scalarLabel(confirmation.after)}</code>}</dd></div>
              <div><dt>Actor</dt><dd><code>{confirmation.actor}</code></dd></div>
              <div><dt>Timestamp</dt><dd><code>{confirmation.timestamp}</code></dd></div>
            </dl>
            <p className="action-confirmation-note">The write is conditional on the exact document, View, HTML, and Kind versions shown to the shell.</p>
            <div className="action-confirmation-buttons">
              <button type="button" disabled={actionBusy || !actionArmed} onClick={() => void settleConfirmation("cancel")}>Cancel</button>
              <button type="button" className="action-apply" disabled={actionBusy || !actionArmed} onClick={() => void settleConfirmation("commit")}>
                {actionBusy ? "Applying…" : "Apply change"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
