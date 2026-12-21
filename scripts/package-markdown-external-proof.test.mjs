import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);

test('packed Markdown renderer and static publisher work without the CLI', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'superbee-markdown-consumer-'));
  const npm = (args, cwd = root) => {
    assert.ok(process.env.npm_execpath, 'run through npm run test:scripts');
    return exec(process.execPath, [process.env.npm_execpath, ...args], { cwd, maxBuffer: 10 * 1024 * 1024 });
  };
  try {
    const artifacts = path.join(scratch, 'artifacts');
    await mkdir(artifacts);
    const tarballs = [];
    for (const name of ['core', 'markdown-renderer', 'operations', 'publisher']) {
      const result = await npm(['pack', '-w', `@superbee/${name}`, '--json', '--pack-destination', artifacts]);
      const [receipt] = JSON.parse(result.stdout);
      assert.ok(receipt.files.some(f => f.path === (name === 'publisher' ? 'index.d.mts' : 'dist/index.d.ts')));
      tarballs.push(path.join(artifacts, receipt.filename));
    }
    await writeFile(path.join(scratch, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    await npm(['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs,
      'react@19', 'react-dom@19', '@types/react@19', '@types/react-dom@19', 'typescript@5.9.2'], scratch);
    const manifest = JSON.parse(await readFile(path.join(scratch, 'node_modules/@superbee/markdown-renderer/package.json'), 'utf8'));
    assert.equal(manifest.private, undefined);
    assert.equal(manifest.publishConfig.access, 'public');
    const source = JSON.parse(await readFile(path.join(root, 'packages/markdown-renderer/package.json'), 'utf8'));
    assert.deepEqual(manifest.peerDependencies, source.peerDependencies);
    const lock = JSON.parse(await readFile(path.join(scratch, 'package-lock.json'), 'utf8'));
    for (const pkg of Object.keys(lock.packages))
      assert.ok(!/(?:^|\/)node_modules\/(?:superbee|@superbee\/(?:server|ui-server|publication))$/.test(pkg), `unexpected dependency ${pkg}`);

    const entry = path.join(scratch, 'consumer.ts');
    await writeFile(entry, `import { renderMarkdown, type RenderOptions } from '@superbee/markdown-renderer';
import type { StaticRenderOptions } from '@superbee/markdown-renderer/static';
import type { Publication } from '@superbee/publisher';
export type { writeSite } from '@superbee/publisher/node';
export { resolveWebMcpHost } from '@superbee/publisher/webmcp';
export const guide: Publication = { edition: '0.3', title: 'Guide', pages: [{ id: 'start', title: 'Start', body: 'Here' }] };
const staticOptions: StaticRenderOptions = { fromId: 'slides/a', imageAssets: ['/assets/screens/example.png'] };
void staticOptions;
const options: RenderOptions = { fromId: 'tasks/a', onNavigateDoc: () => {},
  hrefForDoc: id => '/bundles/one/documents/' + encodeURIComponent(id) };
export const rendered = renderMarkdown('See [target](../docs/b.md).', options);
`);
    const result = await build({ absWorkingDir: scratch, entryPoints: [entry], bundle: true,
      platform: 'browser', format: 'esm', write: false, metafile: true });
    assert.ok(result.outputFiles[0].text.length > 0);
    for (const input of Object.keys(result.metafile.inputs)) {
      assert.ok(!input.includes(root), `workspace source leaked: ${input}`);
      assert.ok(!input.startsWith('node:'), `Node builtin leaked: ${input}`);
    }
    await exec(process.execPath, [path.join(scratch, 'node_modules/typescript/bin/tsc'), '--noEmit',
      '--strict', '--skipLibCheck', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', entry],
    { cwd: scratch });
    const probe = path.join(scratch, 'static.mjs');
    await writeFile(probe, `import assert from 'node:assert/strict';
import { renderMarkdownToStaticHtml } from '@superbee/markdown-renderer/static';
import { build, fingerprint } from '@superbee/publisher';
const guide = { edition: '0.3', title: 'Guide', audience: 'public', capabilities: ['webmcp'],
  pages: [{ id: 'start', title: 'Start', body: 'Here' }] };
import { previewSite, writeSite } from '@superbee/publisher/node';
import { readFile } from 'node:fs/promises';
const files = build(guide, fingerprint(guide));
const preview = await previewSite(guide, 'preview');
await writeSite(guide, 'dist', preview.digest);
assert.equal(await readFile('dist/_agents/NOTICE.txt', 'utf8'), files.get('_agents/NOTICE.txt'));
assert.ok(files.get('pages/start/index.html').includes('Here'));
assert.ok(files.get('_agents/NOTICE.txt').includes('Superbee'));
const result = renderMarkdownToStaticHtml('# Hello\\n\\n<script>alert(1)</script>', { fromId: 'docs/a' });
assert.match(result.html, /<h1>Hello<\\/h1>/);
assert.ok(!result.html.includes('<script>'));
assert.equal(result.bounded, false);
const image = renderMarkdownToStaticHtml('![Example](/assets/screens/example.png)', {
  fromId: 'slides/a', imageAssets: ['/assets/screens/example.png'],
});
assert.ok(image.html.includes('src="/assets/screens/example.png"'));
assert.ok(image.html.includes('alt="Example"'));
`);
    await exec(process.execPath, [probe], { cwd: scratch });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
