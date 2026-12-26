import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  parseRendererManifest,
  RENDERER_MANIFEST_FILE,
  rendererBundleManifestPlugin,
} from '../build/renderer-manifest.mjs';

function tempRoot() {
  return mkdtempSync(path.join(tmpdir(), 'capyagent-85-'));
}

function makePackage(dir, name, version) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(path.join(dir, 'index.js'), 'export default 1;\n');
}

function buildManifest({ root, outDir, ids }) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'app.js'), 'console.log(1);\n');
  const plugin = rendererBundleManifestPlugin({ repoRoot: root });
  plugin.configResolved({ build: { outDir } });
  for (const id of ids) plugin.moduleParsed({ id });
  plugin.writeBundle({ dir: outDir });
  return JSON.parse(readFileSync(path.join(outDir, RENDERER_MANIFEST_FILE), 'utf8'));
}

test('records lockfile keys for packages outside repoRoot and rejects relative paths', () => {
  const base = tempRoot();
  try {
    const root = path.join(base, 'repo');
    const outDir = path.join(root, 'dist', 'renderer');
    const outside = path.join(base, 'external', 'node_modules', '@floating-ui', 'core');
    makePackage(outside, '@floating-ui/core', '1.8.0');
    makePackage(path.join(root, 'node_modules', 'react'), 'react', '19.3.1');

    const manifest = buildManifest({
      root,
      outDir,
      ids: [
        path.join(outside, 'dist', 'index.mjs'),
        path.join(root, 'node_modules', 'react', 'index.js'),
      ],
    });

    assert.deepEqual(
      manifest.packages.map((entry) => entry.path),
      ['node_modules/@floating-ui/core', 'node_modules/react'],
    );
    assert.deepEqual(
      manifest.packages.map((entry) => `${entry.name}@${entry.version}`),
      ['@floating-ui/core@1.8.0', 'react@19.3.1'],
    );
    assert.equal(parseRendererManifest(JSON.stringify(manifest)).packages.length, 2);

    assert.throws(
      () =>
        parseRendererManifest(
          JSON.stringify({
            ...manifest,
            packages: [{ ...manifest.packages[0], path: '../node_modules/@floating-ui/core' }],
          }),
        ),
      /has no node_modules path/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('records the lockfile key when node_modules is a junction outside the worktree', () => {
  const base = tempRoot();
  const link = path.join(base, 'worktree', 'node_modules');
  try {
    const mainModules = path.join(base, 'main', 'node_modules');
    makePackage(path.join(mainModules, '@floating-ui', 'core'), '@floating-ui/core', '1.8.0');
    mkdirSync(path.join(base, 'worktree'), { recursive: true });
    symlinkSync(mainModules, link, 'junction');

    const manifest = buildManifest({
      root: path.join(base, 'worktree'),
      outDir: path.join(base, 'worktree', 'dist', 'renderer'),
      ids: [path.join(link, '@floating-ui', 'core', 'index.js')],
    });

    assert.equal(manifest.packages[0].path, 'node_modules/@floating-ui/core');
    assert.doesNotMatch(manifest.packages[0].path, /\.\./);
  } finally {
    try {
      unlinkSync(link);
    } catch {
      // junction 已随目录删除
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test('rejects a manifest entry without a node_modules path', () => {
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    bundle: { path: 'dist/renderer/app.js', sha256: 'a'.repeat(64), bytes: 10 },
    packages: [{ name: 'react', version: '19.3.1', moduleCount: 1 }],
  };
  assert.throws(
    () => parseRendererManifest(JSON.stringify(manifest)),
    /package react has no node_modules path/,
  );
});
