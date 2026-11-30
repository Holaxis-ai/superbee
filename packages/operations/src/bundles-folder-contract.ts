/** `bundles.folder.v1`'s contract: one page of a folder's direct children, folders ending in `/`. */
import { z } from "zod";
import { assertSafeConceptId } from "@superbee/core/storage";
import { defineContract, RUN_REFUSALS } from "./operation.js";
import { READ_INPUT_BYTES, boundedString, optionalSection } from "./read-schemas.js";

/** The most entries one page holds. */
export const FOLDER_PAGE_SIZE = 25;

function safeConceptPath(value: string): boolean {
  try {
    assertSafeConceptId(value);
    return true;
  } catch {
    return false;
  }
}
// An entry is one segment of a full id. Existing segments that would not be valid as an id on
// their own, such as a nested drive-like name or legacy spaces, stay listable.
export const folderEntrySchema = boundedString(513).refine((value) => {
  const folder = value.endsWith("/");
  const name = folder ? value.slice(0, -1) : value;
  return !name.includes("/") && safeConceptPath(folder ? `parent/${name}/child` : `parent/${name}`);
});
const folderPath = boundedString(512, true).refine((value) => value === "" || safeConceptPath(`${value}/child`));

export const bundlesFolderContract = defineContract({
  id: "bundles.folder.v1",
  input: z
    .object({
      folder: folderPath.default(""),
      after: z.union([z.literal(""), folderEntrySchema]).default(""),
      /** Only the entries in this section, and no folder that holds none. Absent: every entry. */
      section: optionalSection,
    })
    .strict(),
  data: z
    .object({ entries: z.array(folderEntrySchema).max(FOLDER_PAGE_SIZE), next: folderEntrySchema.optional() })
    .strict(),
  refusals: RUN_REFUSALS,
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: 32 * 1024,
});
