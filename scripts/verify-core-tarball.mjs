import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";

const execFileAsync = promisify(execFile);
const coreTarball = path.resolve("out", "superbee-core.tgz");

function npmInvocation(args) {
  const npmCli = process.env.npm_execpath?.trim();
  if (!npmCli) throw new Error("npm_execpath is required; run this verifier through npm");
  return [process.execPath, [npmCli, ...args]];
}

async function runNpm(args, cwd) {
  const [command, commandArgs] = npmInvocation(args);
  return execFileAsync(command, commandArgs, { cwd, maxBuffer: 10 * 1024 * 1024 });
}

async function sha256(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

async function verifyCoreTarball() {
  assert.equal((await lstat(coreTarball)).isSymbolicLink(), false);
  const scratch = await mkdtemp(path.join(tmpdir(), "superbee-core-verifier-"));
  try {
    await writeFile(
      path.join(scratch, "package.json"),
      `${JSON.stringify({
        name: "core-tarball-verifier",
        private: true,
        type: "module",
        dependencies: {
          "@superbee/core": `file:${coreTarball}`,
        },
      }, null, 2)}\n`,
    );
    await runNpm(
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false"],
      scratch,
    );

    const scope = path.join(scratch, "node_modules", "@superbee");
    const coreManifest = JSON.parse(await readFile(path.join(scope, "core", "package.json"), "utf8"));
    assert.equal((await lstat(path.join(scope, "core"))).isSymbolicLink(), false);
    assert.equal(coreManifest.name, "@superbee/core");
    assert.equal(coreManifest.private, undefined);
    assert.deepEqual(coreManifest.repository, {
      type: "git",
      url: "git+https://github.com/Holaxis-ai/superbee.git",
      directory: "packages/core",
    });
    assert.deepEqual(coreManifest.publishConfig, {
      access: "public",
      registry: "https://registry.npmjs.org/",
    });
    assert.match(coreManifest.scripts?.prepublishOnly ?? "", /process\.exit\(1\)/);

    await writeFile(
      path.join(scratch, "worker-entry.js"),
      `import { relationshipSource, writeDocVersioned } from "@superbee/core/engine";
import { VersionConflict } from "@superbee/core/storage";
import { parseMarkdown, stringifyDoc, versionFromBytes, resolveContentType } from "@superbee/core/document-codec";
import { RemoteError } from "@superbee/core/remote";
import { MemoryBackend } from "@superbee/core/memory-backend";
import { mutateDocument } from "@superbee/core/document-mutation";
export const runtime = { relationshipSource, writeDocVersioned, VersionConflict, RemoteError, MemoryBackend, mutateDocument, parseMarkdown, stringifyDoc, versionFromBytes, resolveContentType };
`,
    );
    const result = await build({
      absWorkingDir: scratch,
      entryPoints: ["worker-entry.js"],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    assert.equal(result.errors.length, 0);
    assert.match(result.outputFiles[0].text, /mdast-util-from-markdown@\d+\./);
    assert.match(result.outputFiles[0].text, /Permission is hereby granted, free of charge/);
    assert.ok(Object.keys(result.metafile.inputs).every((name) => !name.includes("gray-matter")));
    await writeFile(path.join(scratch, "worker-bundle.mjs"), result.outputFiles[0].text);
    await execFileAsync(process.execPath, ["--input-type=module", "-e", `
import assert from "node:assert/strict";
globalThis.Buffer = undefined;
const { runtime } = await import("./worker-bundle.mjs");
const doc = runtime.parseMarkdown("\\uFEFF---\\ntype: Note\\ndate: 2026-09-04\\n---\\nbody\\n");
assert.equal(doc.frontmatter.date, "2026-09-04");
assert.equal(doc.body, "body\\n");
const raw = runtime.stringifyDoc(doc.frontmatter, doc.body);
assert.deepEqual(runtime.parseMarkdown(raw), doc);
assert.match(await runtime.versionFromBytes(new TextEncoder().encode(raw)), /^sha256:[a-f0-9]{64}$/);
assert.equal(runtime.resolveContentType("image.svg"), "image/svg+xml");
const reference = runtime.relationshipSource({
  id: "proof/reference", frontmatter: { type: "Note" },
  body: "[Related][ref]\\n\\n[ref]: ./target&period;md\\n",
}, "0.3");
assert.deepEqual(reference.links.map(link => link.to), ["proof/target"]);
const backend = new runtime.MemoryBackend();
await backend.writeReserved("", "index.md", "---\\nokf_version: '0.2'\\n---\\n");
const bundle = { root: "/unused", backend };
const id = "proof/collection";
await runtime.writeDocVersioned(backend, { id, frontmatter: { type: "Note", tags: ["existing"] }, body: "preserved" });
const options = { bundle, id, mode: "patch", registry: { kinds: new Map(), warnings: [] }, strict: false,
  actor: "process:package-proof", input: { kind: "field-action", action: { action: "add", field: "tags", value: "added" } } };
const added = await runtime.mutateDocument(options);
assert.deepEqual(added.doc.frontmatter.tags, ["existing", "added"]);
assert.equal(added.scope.outcome, "added");
const repeated = await runtime.mutateDocument(options);
assert.equal(repeated.changed, false);
assert.equal(repeated.version, added.version);
assert.equal((await backend.read(id)).doc.body.trim(), "preserved");
`], { cwd: scratch });

    return {
      version: coreManifest.version,
      core: { path: coreTarball, sha256: await sha256(coreTarball) },
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

process.stdout.write(`${JSON.stringify(await verifyCoreTarball(), null, 2)}\n`);
