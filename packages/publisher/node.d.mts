import type { Digest, Layout, Publication } from "./index.mjs";

interface Output {
  readonly directory: string;
  readonly fileCount: number;
  readonly digest: Digest;
}

/** Write a fresh local preview and return its fingerprint for review. */
export declare function previewSite(
  site: Publication,
  directory: string,
  figures?: ReadonlyMap<Digest, Uint8Array>,
  layout?: Layout,
): Promise<Output>;

/** Verify the reviewed values before creating a fresh output directory. */
export declare function writeSite(
  site: Publication,
  directory: string,
  reviewed: Digest,
  figures?: ReadonlyMap<Digest, Uint8Array>,
  layout?: Layout,
): Promise<Output>;
