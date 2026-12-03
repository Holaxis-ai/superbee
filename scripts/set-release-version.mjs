// `npm run release:version -- <version>`: the whole version PR. Writes the one release version into
// every released package, every exact internal pin and the matching lockfile records.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main-module.mjs';
import { isReleasePin, pinnedFields, releasePackages, versionPattern } from './package-version-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function setReleaseVersion(version, directory = root) {
  if (!versionPattern.test(version ?? '')) throw new Error('usage: npm run release:version -- <major.minor.patch[-pre.N]>');
  const read = file => JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
  const write = (file, value) => writeFileSync(path.join(directory, file), `${JSON.stringify(value, null, 2)}\n`);
  const lock = read('package-lock.json');
  for (const [folder] of releasePackages) {
    const file = `packages/${folder}/package.json`;
    const manifest = read(file);
    for (const record of [manifest, lock.packages[`packages/${folder}`]]) {
      record.version = version;
      for (const field of pinnedFields)
        for (const dependency of Object.keys(record[field] ?? {}))
          if (isReleasePin(dependency)) record[field][dependency] = version;
    }
    write(file, manifest);
  }
  write('package-lock.json', lock);
}

if (isMainModule(import.meta.url)) {
  try { setReleaseVersion(process.argv[2]); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
