import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPackageVersions, releasePackages } from './package-version-policy.mjs';
import { setReleaseVersion } from './set-release-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [...releasePackages.map(([folder]) => `packages/${folder}/package.json`), 'package-lock.json'];
const pluginAbiFile = 'packages/core/src/source-profiles/index.ts';
function fixture(t, mutate = () => {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'superbee-version-preflight-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const docs = Object.fromEntries(files.map(file => [file, JSON.parse(readFileSync(path.join(root, file), 'utf8'))]));
  mutate(docs);
  for (const [file, value] of Object.entries(docs)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), `${JSON.stringify(value, null, 2)}\n`);
  }
  mkdirSync(path.dirname(path.join(directory, pluginAbiFile)), { recursive: true });
  writeFileSync(path.join(directory, pluginAbiFile), readFileSync(path.join(root, pluginAbiFile)));
  return directory;
}

test('source preflight succeeds without dependencies, build outputs or network', t => {
  assert.deepEqual(checkPackageVersions(fixture(t)), []);
});

test('the version command moves every package, internal pin and lock record, and nothing else', t => {
  const directory = fixture(t);
  const before = Object.fromEntries([...files, pluginAbiFile].map(file => [file, readFileSync(path.join(directory, file), 'utf8')]));
  setReleaseVersion('9.1.0-pre.3', directory);
  assert.deepEqual(checkPackageVersions(directory), []);
  for (const [folder] of releasePackages) {
    const manifest = JSON.parse(readFileSync(path.join(directory, `packages/${folder}/package.json`), 'utf8'));
    assert.equal(manifest.version, '9.1.0-pre.3');
  }
  const renderer = JSON.parse(readFileSync(path.join(directory, 'packages/markdown-renderer/package.json'), 'utf8'));
  assert.equal(renderer.peerDependencies['@superbee/core'], '9.1.0-pre.3', 'the renderer peer is one exact version');
  assert.equal(renderer.devDependencies['@superbee/core'], '*', 'workspace development links stay links');
  assert.equal(readFileSync(path.join(directory, pluginAbiFile), 'utf8'), before[pluginAbiFile], 'the plugin compatibility constant is not the package version');
  setReleaseVersion(JSON.parse(before['packages/superbee/package.json']).version, directory);
  for (const file of files) assert.equal(readFileSync(path.join(directory, file), 'utf8'), before[file], `${file} round-trips byte for byte`);
  assert.throws(() => setReleaseVersion('9.1', directory), /usage: npm run release:version/);
});

for (const [label, mutate, expected] of [
  ['one package on its own version', d => { d['packages/view-host/package.json'].version = '0.1.1-pre.3'; }, /view-host\/package.json version: found "0.1.1-pre.3"; expected .* from the release version/],
  ['a range instead of an exact pin', d => { d['packages/operations/package.json'].peerDependencies['@superbee/core'] = '>=0.2.0-pre.60 <0.3.0-0'; }, /operations\/package.json peerDependencies.@superbee\/core: found ">=0.2.0-pre.60 <0.3.0-0"/],
  ['a stale exact pin', d => { d['packages/browser-local/package.json'].dependencies['@superbee/core'] = '0.2.0-pre.60'; }, /browser-local\/package.json dependencies.@superbee\/core: found "0.2.0-pre.60"/],
  ['a restricted package', d => { d['packages/markdown-renderer/package.json'].publishConfig.access = 'restricted'; }, /markdown-renderer\/package.json publishConfig.access:.*expected "public"/],
  ['a private package', d => { d['packages/core/package.json'].private = true; }, /core\/package.json private: expected a publishable package/],
  ['a renamed package', d => { d['packages/cli/package.json'].name = '@superbee/other'; }, /cli\/package.json name: found "@superbee\/other"; expected "@superbee\/cli"/],
  ['a malformed release version', d => { for (const file of files.slice(0, -1)) d[file].version = '01.2.3'; }, /packages\/superbee\/package.json version: expected/],
  ['stale optional peer metadata', d => { d['packages/markdown-renderer/package.json'].peerDependenciesMeta = { '@superbee/core': { optional: true } }; }, /markdown-renderer.peerDependenciesMeta: found missing/],
  ['missing workspace', d => { delete d['package-lock.json'].packages['packages/operations']; }, /missing workspace record/],
  ['stale lock version', d => { d['package-lock.json'].packages['packages/core'].version = '9.0.0'; }, /packages\/core.version:.*from packages\/core\/package.json/],
  ['stale lock peer', d => { d['package-lock.json'].packages['packages/markdown-renderer'].peerDependencies['@superbee/core'] = '*'; }, /packages\/markdown-renderer.peerDependencies:.*from packages\/markdown-renderer\/package.json/],
  ['stale lock development dependency', d => { d['package-lock.json'].packages['packages/cli'].devDependencies.esbuild = '*'; }, /packages\/cli.devDependencies:.*from packages\/cli\/package.json/],
  ['missing link', d => { delete d['package-lock.json'].packages['node_modules/@superbee/core']; }, /node_modules\/@superbee\/core.link: found missing/],
  ['stale link', d => { d['package-lock.json'].packages['node_modules/superbee'].resolved = 'packages/server'; }, /node_modules\/superbee.resolved:.*from packages\/superbee\/package.json/],
  ['non-link', d => { d['package-lock.json'].packages['node_modules/@superbee/core'].link = false; }, /core.link: found false/],
]) test(label, t => assert.match(checkPackageVersions(fixture(t, mutate)).join('\n'), expected));

test('direct runner refuses unexpected arguments', () => {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/package-version-preflight.mjs'), '--fix'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no arguments/);
});

test('runner always evaluates source policy and reports invalid arguments separately', t => {
  const directory = fixture(t, d => { d['packages/core/package.json'].version = '9.0.0'; });
  mkdirSync(path.join(directory, 'scripts'));
  for (const name of ['package-version-policy.mjs', 'package-version-preflight.mjs'])
    writeFileSync(path.join(directory, 'scripts', name), readFileSync(path.join(root, 'scripts', name)));
  for (const args of [[], ['--fix']]) {
    const result = spawnSync(process.execPath, [path.join(directory, 'scripts/package-version-preflight.mjs'), ...args], { encoding: 'utf8' });
    assert.equal(result.status, args.length ? 2 : 1);
    assert.match(result.stderr, /packages\/core\/package.json version:.*from the release version/);
    assert.equal(result.stderr.includes('no arguments'), args.length > 0);
    assert.equal(result.stdout, '');
  }
});

test('missing and malformed JSON fail with a source file', t => {
  const directory = fixture(t);
  rmSync(path.join(directory, 'packages/core/package.json'));
  writeFileSync(path.join(directory, 'package-lock.json'), '{');
  const errors = checkPackageVersions(directory).join('\n');
  assert.match(errors, /packages\/core\/package.json: expected readable JSON/);
  assert.match(errors, /package-lock.json: expected readable JSON/);
});
