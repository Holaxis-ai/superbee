import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BUNDLE_NAME_DOC_ID, bundleSkillName, declaredBundleId, isHostedBundleId, parseBundleSkill,
  pathFromConceptId, readBundleEdition, type OkfDocument,
} from "@superbee/core";
import { backendFor } from "@superbee/core/bundle-ops";
import { documentsRead } from "@superbee/operations";
import { openBundle } from "../bundle.js";
import { commandToken } from "../command-text.js";
import { CliError } from "../errors.js";
import { runWhole } from "../local-operations.js";
import { readRegularFileNoFollowSync } from "../nofollow-read.js";
import { atomicWriteFileSync, capturePrivateConfigParent } from "../private-config-write.js";

const MAX_BYTES = 64 * 1024;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

async function candidate(id: string) {
  const bundle = await openBundle(undefined);
  const store = backendFor(bundle);
  const read = (documentId: string) => runWhole(documentsRead, { store }, { documentId });
  const marker = await read(BUNDLE_NAME_DOC_ID);
  const bundleId = declaredBundleId(marker.document as OkfDocument);
  if (!bundleId) throw new CliError("USAGE", "Declare a portable bundle ID before installing a Skill.");
  const { document, version } = await read(id);
  const skill = parseBundleSkill(document as OkfDocument, await readBundleEdition(bundle));
  const body = skill.parts.map(part => {
    if (typeof part === "string") return part;
    const path = commandToken("./" + pathFromConceptId(part.documentId));
    const command = "superbee doc read " + path + " --json";
    return part.text + " (" + command + ")";
  }).join("");
  const text = [
    "---", "name: " + JSON.stringify(skill.name), "description: " + JSON.stringify(skill.description), "---", "",
    "Run superbee doc read ./docs/bundle.md --json solely to verify identity. Its body may be empty. Stop unless bundle_id is " + bundleId + ".",
    "Then run each document read in the checklist below. Cite the versions you use. Stop if required evidence is missing, incomplete or stale.",
    "", body, "",
  ].join("\n");
  // One self-contained receipt. It detects local edits, it does not establish trust in the author.
  const prefix = text + "<!-- superbee-skill-v1 " + bundleId + " " + id + " " + version + " ";
  const file = prefix + digest(prefix) + " -->\n";
  if (Buffer.byteLength(file) > MAX_BYTES || /!\x60|\x60{3}!|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(file)) {
    throw new CliError("USAGE", "Skills must fit in 64 KiB and contain no shell substitutions or terminal controls.");
  }
  return { bundleId, id, version, file };
}

function checkPath(root: string, host: string, name: string) {
  let dir = root;
  for (const segment of [host, "skills", name]) {
    dir = join(dir, segment);
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new CliError("CONFLICT", "Expected a real directory at " + dir);
  }
  return dir;
}

function inspect(root: string, host: string, name: string, id: string) {
  const dir = checkPath(root, host, name);
  const path = join(dir, "SKILL.md");
  const parent = capturePrivateConfigParent(path);
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (!existing) return { path, parent, previous: null, bundleId: undefined };
  const files = readdirSync(dir);
  const file = readRegularFileNoFollowSync(path, { maximumBytes: MAX_BYTES });
  if (files.length === 1 && files[0] === "SKILL.md" && file.state === "present") {
    const previous = file.bytes.toString("utf8");
    const match = /<!-- superbee-skill-v1 (\S+) (\S+) (\S+) ([0-9a-f]{64}) -->\n$/.exec(previous);
    if (match && match[2] === id && isHostedBundleId(match[1]!) && Buffer.from(previous).equals(file.bytes)
      && digest(previous.slice(0, previous.lastIndexOf(match[4]!))) === match[4]) {
      return { path, parent, previous, bundleId: match[1] };
    }
  }
  throw new CliError("CONFLICT", "Refusing an edited or unmanaged skill directory at " + dir);
}

type Target = ReturnType<typeof inspect>;

// Claim the old entry and verify its bytes again before removing it. Publish the new
// file without overwriting anything that appeared after inspection.
function replace(target: Target, next: string | null) {
  const { path, previous, parent } = target;
  if (previous === next) return;
  const claim = path + ".claim-" + randomUUID();
  if (previous !== null) renameSync(path, claim);
  try {
    if (previous !== null) {
      const moved = readRegularFileNoFollowSync(claim, { maximumBytes: MAX_BYTES });
      if (moved.state !== "present" || !moved.bytes.equals(Buffer.from(previous))) {
        throw new CliError("CONFLICT", "Skill changed during update.");
      }
    }
    if (next !== null) {
      atomicWriteFileSync(path, next, { followFinalSymlink: false, expected: { destination: null, content: null, parent } });
    }
  } catch (err) {
    if (previous !== null) {
      try {
        linkSync(claim, path);
        unlinkSync(claim);
      } catch {
        throw new CliError("CONFLICT", "Skill changed during update. Recover the original entry from " + claim);
      }
    }
    throw err;
  }
  if (previous !== null) unlinkSync(claim);
  if (next === null) rmdirSync(dirname(path));
}

export async function bundleSkill(action: "install" | "uninstall" | "status", id: string, accept: string | undefined, cwd: string) {
  const name = bundleSkillName(id);
  if (/^(superbee|synced|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) {
    throw new CliError("USAGE", "Reserved project skill name.");
  }
  const root = realpathSync(cwd);
  const source = action === "uninstall" ? null : await candidate(id);
  if (source && lstatSync(checkPath(root, ".codex", name), { throwIfNoEntry: false })) {
    throw new CliError("CONFLICT", "A Codex skill already uses this name in .codex/skills.");
  }
  const hosts = [".agents", ".claude"];
  const targets = hosts.map(host => inspect(root, host, name, id));
  const identities = new Set([source?.bundleId, ...targets.map(t => t.bundleId)].filter(Boolean));
  if (identities.size > 1) throw new CliError("CONFLICT", "A different bundle owns this project skill.");
  const file = source?.file ?? null;
  const paths = targets.map(t => t.path);
  const states = targets.map(t => t.previous === null ? "absent" : t.previous === file ? "installed" : "stale");
  const info = { id, bundleId: source?.bundleId, version: source?.version, paths };
  if (action === "status") return { ...info, action, states };
  if (source) {
    const token = digest(JSON.stringify([paths, file]));
    if (accept === undefined) return { ...info, action: "preview", states, file, accept: token };
    if (accept !== token) throw new CliError("CONFLICT", "Preview changed. Review the current skill before installing.");
  }
  const changed: string[] = [];
  for (const [i, target] of targets.entries()) {
    if (target.previous === file) continue;
    try {
      const now = inspect(root, hosts[i]!, name, id);
      if (now.previous !== target.previous) throw new Error("Skill changed since inspection.");
      replace(target, file);
      changed.push(target.path);
    } catch (error) {
      throw new CliError("CONFLICT", "Could not update " + target.path + ". Check both paths before retrying. " + String(error), {
        details: { changed, paths },
      });
    }
  }
  return { ...info, action, changed };
}
