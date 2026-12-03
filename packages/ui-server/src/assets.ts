// Generic embedded-asset serving for the loopback UI server. The runtime owns response behavior;
// its consumer owns the actual asset table so this package never reaches into CLI-generated files.
import { gunzipSync } from "node:zlib";

/**
 * Strict CSP for every shell asset response (rev 3.2: "same-origin XSS here is key-equivalent").
 * No inline script/style, no plugins, and — EXPLICITLY — `frame-src`/`child-src 'self'` so the
 * shell can frame ONLY same-origin page-bytes URLs. This is also the
 * confinement that blocks a sandboxed page from self-navigating its own frame to an external
 * origin: a nested frame's navigation is subject to the embedder's `frame-src`, so `'self'` here
 * refuses any off-origin URL — closing an exfil channel the `connect-src 'none'` page CSP alone
 * did not (navigation is not a fetch). Previously this rested on the ABSENCE of `frame-src`
 * (falling back to `default-src 'self'`); it is now stated outright.
 */
export const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-src 'self'; child-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export interface AssetResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface EmbeddedUiAsset {
  contentType: string;
  gzipBase64: string;
}

export type EmbeddedUiAssets = Readonly<Record<string, EmbeddedUiAsset>>;
export type UiAssetHandler = (pathname: string, acceptEncoding: string | null | undefined) => AssetResponse;

function acceptsGzip(acceptEncoding: string | null | undefined): boolean {
  return !!acceptEncoding && acceptEncoding.split(",").some((part) => part.trim().split(";")[0] === "gzip");
}

/**
 * Resolve `pathname` against the embedded asset map, falling back to `/index.html` for any
 * unknown path (the SPA's `not_found_handling: single-page-application` shape, client-side
 * routing via `routing.ts`'s URL search params rather than history-API sub-paths — but the
 * fallback still matters for a hard-refresh on a future non-root deep link).
 */
export function serveAsset(assets: EmbeddedUiAssets, pathname: string, acceptEncoding: string | null | undefined): AssetResponse {
  const asset = assets[pathname] ?? assets["/index.html"];
  if (!asset) {
    return { status: 500, headers: { "content-type": "text/plain; charset=utf-8" }, body: new TextEncoder().encode("no ui assets embedded") };
  }
  const gzipBytes = Buffer.from(asset.gzipBase64, "base64");
  const headers: Record<string, string> = {
    "content-type": asset.contentType,
    "content-security-policy": CSP_HEADER,
    "x-content-type-options": "nosniff",
    // The shell document's URL may carry `?token=` on first load (before the SPA scrubs it via
    // history.replaceState) — no request initiated by the shell, above all the untrusted page
    // iframe's load, may ever carry that URL as a referrer.
    "referrer-policy": "no-referrer",
  };
  if (acceptsGzip(acceptEncoding)) {
    headers["content-encoding"] = "gzip";
    return { status: 200, headers, body: gzipBytes };
  }
  return { status: 200, headers, body: gunzipSync(gzipBytes) };
}

export function createEmbeddedAssetHandler(assets: EmbeddedUiAssets): UiAssetHandler {
  return (pathname, acceptEncoding) => serveAsset(assets, pathname, acceptEncoding);
}
