import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createFilesystemRuntime } from "@superbee/core/filesystem";
import { build, fingerprint } from "@superbee/publisher";
import { select } from "./select.mjs";

const config = JSON.parse(await readFile("site.json", "utf8"));
const site = await select(createFilesystemRuntime().backend(resolve("bundle")), config);
const review = process.argv[2] === "--review";
const digest = review ? fingerprint(site) : (await readFile("reviewed.sha256", "utf8")).trim();
const files = build(site, digest);
const out = review ? "preview" : "dist";
// Refuse an existing destination. An old page must never survive a smaller selection.
await mkdir(out).catch(error => {
  if (error.code === "EEXIST") throw Error("Move the previous " + out + " folder aside before rebuilding.");
  throw error;
});
for (const [name, contents] of files) {
  const path = resolve(out, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, { flag: "wx" });
}
// Cloudflare Pages otherwise falls back to the home page on unknown paths.
await writeFile(resolve(out, "404.html"),
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Page not found</title><h1>Page not found</h1><a href="/">Home</a></html>\n',
  { flag: "wx" });
console.log(out, files.size + 1, "files", digest);
