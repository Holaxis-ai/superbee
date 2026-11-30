/** `bundles.folder.v1`: one page of a folder's direct children, from the door's folder listing. */
import type { BundleSection } from "@superbee/core/system-documents";
import { bundlesFolderContract } from "./bundles-folder-contract.js";
import { defineOperation } from "./operation.js";
import { checkActive } from "./run.js";

/** One page of a folder's direct children, in id order, after `after` (`""`: from the start).
 * Folder entries end in `/`. With `section`, only what Core puts in that section (`sectionOf`), and
 * a folder only when it holds such a document. At most `FOLDER_PAGE_SIZE` entries, with `next`
 * when more follow. Core's `StorageBackend` has no folder listing, so a door provides it from an
 * index of its own. */
export type FolderLister = (
  folder: string,
  after: string,
  options: { readonly section?: BundleSection },
) => Promise<{ readonly entries: readonly string[]; readonly next?: string }>;

export interface FolderPorts {
  readonly listFolder: FolderLister;
}

export const bundlesFolder = defineOperation(
  bundlesFolderContract,
  async ({ listFolder }: FolderPorts, { folder, after, section }, context) => {
    const page = await listFolder(folder, after, section === undefined ? {} : { section });
    checkActive(context);
    // The listing's page as it is: a page the schema does not admit fails the seal.
    return page as { entries: string[]; next?: string };
  },
);
