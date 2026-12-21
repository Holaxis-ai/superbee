import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { build, fingerprint } from "./index.mjs";

export async function previewSite(site, directory, figures, layout) {
  return writeSite(site, directory, fingerprint(site), figures, layout);
}

export async function writeSite(site, directory, reviewed, figures, layout) {
  const files = build(site, reviewed, figures, layout);
  const root = resolve(directory);
  // Claim the destination once. Reusing a tree could keep withdrawn pages public.
  try {
    await mkdir(root);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Move the previous ${directory} folder aside before rebuilding.`, { cause: error });
  }
  for (const [name, contents] of files) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents, { flag: "wx" });
  }
  return { directory, fileCount: files.size, digest: reviewed };
}
