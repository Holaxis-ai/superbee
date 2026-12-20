import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Every public package ships at one version from one `v<version>` tag, published in this order.
export const releasePackages = Object.freeze([
  ['core', '@superbee/core'], ['operations', '@superbee/operations'],
  ['view-host', '@superbee/view-host'], ['markdown-renderer', '@superbee/markdown-renderer'],
  ['publisher', '@superbee/publisher'], ['browser-local', '@superbee/browser-local'], ['cli', '@superbee/cli'], ['superbee', 'superbee'],
]);
export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$(?![\s\S])/;
const released = new Set(releasePackages.map(([, name]) => name));
// Fields whose internal entries a consumer installs; each must pin the release version exactly.
export const pinnedFields = ['dependencies', 'peerDependencies'];
export const isReleasePin = name => released.has(name);

export function checkPackageVersions(directory = root) {
  const errors = [];
  const read = file => {
    try {
      const value = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('expected object');
      return value;
    }
    catch (error) { errors.push(`${file}: expected readable JSON source (${error.code ?? error.name})`); return {}; }
  };
  const equal = (file, field, actual, expected, source) => {
    if (!isDeepStrictEqual(actual, expected)) errors.push(`${file} ${field}: found ${JSON.stringify(actual) ?? 'missing'}; expected ${JSON.stringify(expected)} from ${source}`);
  };
  const lock = read('package-lock.json');
  equal('package-lock.json', 'lockfileVersion', lock.lockfileVersion, 3, 'repository npm lockfile format');
  const version = read('packages/superbee/package.json').version;
  if (typeof version !== 'string' || !versionPattern.test(version)) errors.push('packages/superbee/package.json version: expected major.minor.patch or prerelease release version');
  const source = 'the release version (packages/superbee/package.json; set it with npm run release:version)';
  for (const [folder, name] of releasePackages) {
    const file = `packages/${folder}/package.json`;
    const manifest = read(file);
    equal(file, 'name', manifest.name, name, 'the release package list');
    equal(file, 'version', manifest.version, version, source);
    if (manifest.private === true) errors.push(`${file} private: expected a publishable package`);
    equal(file, 'publishConfig.access', manifest.publishConfig?.access, 'public', 'one public release');
    for (const field of pinnedFields)
      for (const [dependency, range] of Object.entries(manifest[field] ?? {}))
        if (isReleasePin(dependency)) equal(file, `${field}.${dependency}`, range, version, source);
    const locked = lock.packages?.[`packages/${folder}`];
    if (!locked) errors.push(`package-lock.json packages/${folder}: missing workspace record; expected metadata from ${file}`);
    // npm omits a workspace record's name when it equals the folder name (the executable).
    equal('package-lock.json', `packages/${folder}.name`, locked?.name ?? folder, manifest.name, file);
    for (const field of ['version', 'dependencies', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta', 'optionalDependencies'])
      equal('package-lock.json', `packages/${folder}.${field}`, locked?.[field], manifest[field], file);
    const link = lock.packages?.[`node_modules/${name}`];
    equal('package-lock.json', `node_modules/${name}.link`, link?.link, true, file);
    equal('package-lock.json', `node_modules/${name}.resolved`, link?.resolved, `packages/${folder}`, file);
  }
  return errors;
}
