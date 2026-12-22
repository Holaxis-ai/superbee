import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createFilesystemRuntime } from "@superbee/core/filesystem";
import { build } from "@superbee/publisher";
import { verifySite } from "@superbee/publisher/verify";
import { previewSite, writeSite } from "@superbee/publisher/node";
import { select } from "./select.mjs";

// Replace this binding with a trusted layout import to customize all three modes.
const layout = undefined;
const config = JSON.parse(await readFile("site.json", "utf8"));
const site = await select(createFilesystemRuntime().backend(resolve("bundle")), config);
const mode = process.argv[2];
const reviewed = mode === "--review" ? undefined : (await readFile("reviewed.sha256", "utf8")).trim();
if (mode === "--verify") {
  const receipt = await verifySite(process.argv[3], build(site, reviewed, undefined, layout));
  for (const { route, outcome } of receipt.results) console.log(outcome, route);
  if (!receipt.ok) process.exitCode = 1;
} else {
  const { directory, fileCount, digest } = mode === "--review"
    ? await previewSite(site, "preview", undefined, layout)
    : await writeSite(site, "dist", reviewed, undefined, layout);
  // Cloudflare Pages otherwise falls back to the home page on unknown paths.
  await writeFile(resolve(directory, "404.html"),
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Page not found</title><h1>Page not found</h1><a href="/">Home</a></html>\n',
    { flag: "wx" });
  console.log(directory, fileCount + 1, "files", digest);
}
