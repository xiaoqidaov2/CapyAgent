import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import type * as LinuxHostModule from '../../src/device/linux/host.js';

const linuxTest = process.platform === 'linux' ? test : test.skip;

linuxTest('the bundled Linux host searches contents from main and its chunks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capy-linux-search-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compiled = join(root, 'dist', 'src');
  const main = join(compiled, 'main', 'main.js');
  const chunk = join(compiled, 'main', 'chunks', 'host.js');
  const workerDir = join(compiled, 'device', 'linux');
  const workspace = join(root, 'workspace');
  await mkdir(workerDir, { recursive: true });
  await mkdir(workspace);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(workspace, 'report.txt'), 'other\n  marker 42\r\nnoise marker 11\n');
  await copyFile(
    new URL('../../src/device/linux/host-search-worker.js', import.meta.url),
    join(workerDir, 'host-search-worker.js'),
  );

  await build({
    root,
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'warn',
    ssr: { external: ['zod'] },
    build: {
      ssr: fileURLToPath(new URL('../../src/device/linux/host.js', import.meta.url)),
      outDir: dirname(main),
      target: 'node22',
      rollupOptions: {
        output: { entryFileNames: 'main.js', paths: { zod: import.meta.resolve('zod') } },
      },
    },
  });
  await mkdir(dirname(chunk));
  await copyFile(main, chunk);

  for (const [name, entry] of [
    ['main.js', main],
    ['main/chunks', chunk],
  ] as const) {
    await t.test(name, async () => {
      // Load the generated artifact from its temporary location in each layout.
      const { createLinuxHost }: typeof LinuxHostModule = await import(pathToFileURL(entry).href);
      const host = createLinuxHost({
        workspaceRoot: workspace,
        allowedRoots: [workspace],
        allowedExecutables: [],
      });
      const result = await host.searchFiles({ path: '.', pattern: '^\\s*marker \\d+$' });
      assert.deepEqual(result.matches, [{ path: 'report.txt', line: 2, text: 'marker 42' }]);
    });
  }
});
