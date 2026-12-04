import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { proveCliTarball } from './cli-library-proof.mjs';

export function verifyReleaseSource(record, { root, githubSha }) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.match(record.source?.commit ?? '', /^[a-f0-9]{40}$/);
  assert.equal(record.source.dirty, false, 'release source must be known clean');
  assert.equal(record.source.commit, githubSha, 'packed source must equal GITHUB_SHA');
  assert.equal(record.source.commit, git(['rev-parse', 'HEAD']), 'packed source must equal checked-out HEAD');
  assert.equal(git(['status', '--porcelain', '--untracked-files=all']), '', 'release checkout must be clean');
}

export async function verifyCliLibrary() {
  const root = path.resolve(import.meta.dirname, '..');
  const tarball = path.join(root, 'out/superbee-cli.tgz');
  return proveCliTarball(tarball, {
    coreTarball: path.join(root, 'out/superbee-core.tgz'),
    checkSource: record => verifyReleaseSource(record, { root, githubSha: process.env.GITHUB_SHA }),
  });
}
