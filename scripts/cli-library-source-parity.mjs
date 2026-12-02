import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { versionPattern } from './package-version-policy.mjs';
import { compareStrictSemver } from './strict-semver.mjs';

// Compare committed package inputs with the protected release tag, exempting only test entry files.
export function verifyTaggedPackageInputs(git, directory, sourceCommit, releaseTag) {
  const tagCommit = git(['rev-parse', '--verify', `refs/tags/${releaseTag}^{commit}`]);
  const packagePath = `packages/${directory}`;
  for (const ref of [sourceCommit, tagCommit]) {
    const spec = `${ref}:${packagePath}`;
    assert.equal(git(['cat-file', '-t', spec]), 'tree', `${spec} must exist as a directory`);
  }
  const changedInputs = git([
    'diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none',
    tagCommit, sourceCommit, '--', packagePath, `:(top,glob,exclude)${packagePath}/test/*.test.ts`,
  ]);
  assert.equal(changedInputs, '', `${packagePath} differs from ${releaseTag} outside test/*.test.ts; release the updated libraries first`);
}

export function verifyCliVersionBump({ root, baseSha }) {
  assert.match(baseSha ?? '', /^[a-f0-9]{40}$/, 'expected the integration base SHA');
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const sourceCommit = git(['rev-parse', 'HEAD']);
  const baseObject = spawnSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { cwd: root, stdio: 'ignore' });
  if (baseObject.status !== 0) git(['fetch', '--no-tags', '--depth=1', 'origin', baseSha]);

  const manifest = (ref, directory) => JSON.parse(git(['show', `${ref}:packages/${directory}/package.json`]));
  if (manifest(baseSha, 'cli').version === manifest(sourceCommit, 'cli').version) return 'unchanged';

  const core = manifest(sourceCommit, 'core').version;
  const server = manifest(sourceCommit, 'server');
  assert.match(core, versionPattern);
  assert.equal(server.version, core, 'Core and Server versions must match');
  assert.equal(server.dependencies?.['@superbee/core'], core, 'Server must pin the matching Core version');

  const releaseTag = `libraries/v${core}`;
  const tagRef = `refs/tags/${releaseTag}`;
  const remoteTag = spawnSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', tagRef], { cwd: root, encoding: 'utf8' });
  if (remoteTag.status === 2) {
    // A combined version PR cannot have its immutable release tag until after it merges.
    for (const directory of ['core', 'server']) {
      const previous = manifest(baseSha, directory).version;
      assert.ok(compareStrictSemver(core, previous) > 0, `${releaseTag} is missing; bump Core and Server together or release them first`);
    }
    return 'coordinated-release';
  }
  assert.equal(remoteTag.status, 0, `cannot resolve ${releaseTag}: ${remoteTag.stderr || remoteTag.error?.message || 'git failed'}`);
  git(['fetch', '--no-tags', '--depth=1', 'origin', `+${tagRef}:${tagRef}`]);
  for (const directory of ['core', 'server']) verifyTaggedPackageInputs(git, directory, sourceCommit, releaseTag);
  return 'tagged-inputs-match';
}

if (import.meta.main) {
  const result = verifyCliVersionBump({ root: process.cwd(), baseSha: process.argv[2] });
  console.log(`CLI library Core/Server parity: ${result}`);
}
