import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createFilesystemRuntime } from "@superbee/core/filesystem";
import { previewSite, writeSite } from "@superbee/publisher/node";
import { select } from "./select.mjs";

const config = JSON.parse(await readFile("site.json", "utf8"));
const site = await select(createFilesystemRuntime().backend(resolve("bundle")), config);
const { directory, fileCount, digest } = process.argv[2] === "--review"
  ? await previewSite(site, "preview")
  : await writeSite(site, "dist", (await readFile("reviewed.sha256", "utf8")).trim());
// Cloudflare Pages otherwise falls back to the home page on unknown paths.
await writeFile(resolve(directory, "404.html"),
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Page not found</title><h1>Page not found</h1><a href="/">Home</a></html>\n',
  { flag: "wx" });
console.log(directory, fileCount + 1, "files", digest);
