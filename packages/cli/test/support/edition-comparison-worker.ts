import { pinOperation } from "./edition-pins.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureSourceIdentity, createPosixCliRuntime, staticBuildIdentity } from "@superbee/cli";
import { BUILT_COMMAND, captureCommand } from "./command-batch.js";
import type { EditionRequest, EditionResult, FileChange } from "./edition-comparison.js";

// The same wiring as the command batch worker; edition-pins.js is imported first on purpose.
const root = new URL("../../../superbee/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
configureSourceIdentity({ name: manifest.name, version: manifest.version });
const runtime = createPosixCliRuntime({
  identity: staticBuildIdentity(), executablePath: BUILT_COMMAND, assetRoot: fileURLToPath(root),
  install: { packageName: "superbee", entryRelativePath: "dist/superbee.mjs", bins: ["superbee"] },
  ownedSkillPackages: ["superbee", "aslite", "@holaxis/aslite"], updatesEnabled: true,
});

const sha256 = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function snapshot(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (rel: string): void => {
    for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.set(child, readFileSync(path.join(dir, child)));
      else files.set(child, Buffer.from(`<${entry.isSymbolicLink() ? "symlink" : "special file"}>`));
    }
  };
  if (existsSync(dir)) walk("");
  return files;
}

function changes(before: Map<string, Buffer>, after: Map<string, Buffer>): FileChange[] {
  const out: FileChange[] = [];
  for (const file of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(file);
    const now = after.get(file);
    if (now === undefined) out.push({ path: file, change: "removed" });
    else if (old === undefined || !old.equals(now)) out.push({ path: file, change: old === undefined ? "added" : "modified", sha256: sha256(now), bytes: now.toString("base64") });
  }
  return out;
}

function resolveArgv(argv: readonly string[], request: EditionRequest): string[] {
  return argv.map((arg) => arg
    .replaceAll("{{inputs}}", request.inputs)
    .replaceAll("{{bundle}}", request.bundle)
    .replace(/\{\{version:([^}]+)\}\}/g, (_, file: string) => {
      const target = path.join(request.bundle, file);
      return existsSync(target) ? sha256(readFileSync(target)) : `sha256:${"0".repeat(64)}`;
    }));
}

const input: Buffer[] = [];
for await (const chunk of process.stdin) input.push(Buffer.from(chunk));
const request: EditionRequest = JSON.parse(Buffer.concat(input).toString("utf8"));
const initial = snapshot(request.bundle);
const results: EditionResult[] = [];
let files = initial;
for (const [index, row] of request.operations.entries()) {
  const at = request.clockStart + index * 60_000;
  pinOperation(at);
  const captured = await captureCommand(() => runtime.run([...resolveArgv(row.argv, request), ...(row.ownDir ? [] : ["--dir", request.bundle])]));
  const after = snapshot(request.bundle);
  const changed = changes(files, after);
  // Local history reads a file's modification time; stamp what this operation wrote with its pinned time.
  for (const change of changed) if (change.change !== "removed") utimesSync(path.join(request.bundle, change.path), at / 1000, at / 1000);
  results.push({ id: row.id, ...captured, changes: changed });
  files = after;
}
writeFileSync(3, JSON.stringify({ initial: changes(new Map(), initial), results }));
