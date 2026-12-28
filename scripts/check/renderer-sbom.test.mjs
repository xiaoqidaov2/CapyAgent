import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareRendererBundle } from './renderer-sbom.mjs';

const SHA = 'a'.repeat(64);

function manifest(packages = ['react@19.3.1', 'zustand@5.1.0']) {
  return {
    bundle: { path: 'dist/renderer/app.js', sha256: SHA, bytes: 100 },
    packages: packages.map((key) => {
      const split = key.lastIndexOf('@');
      return {
        name: key.slice(0, split),
        version: key.slice(split + 1),
        path: key,
        moduleCount: 1,
      };
    }),
  };
}

function component(key, { sha = SHA, bundledInto = 'dist/renderer/app.js' } = {}) {
  const split = key.lastIndexOf('@');
  const name = key.slice(0, split);
  const version = key.slice(split + 1);
  return {
    type: 'library',
    name,
    version,
    licenses: [{ license: { id: 'MIT' } }],
    properties: [
      { name: 'capyagent:bundledInto', value: bundledInto },
      { name: 'capyagent:bundleSha256', value: sha },
    ],
  };
}

function sbom(components) {
  return { components };
}

test('passes when SBOM matches every inlined package and the bundle hash', () => {
  const problems = compareRendererBundle(
    manifest(),
    sbom([component('react@19.3.1'), component('zustand@5.1.0')]),
  );
  assert.deepEqual(problems, []);
});

test('fails and names a package missing from the SBOM', () => {
  const problems = compareRendererBundle(manifest(), sbom([component('react@19.3.1')]));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /missing bundled package zustand@5\.1\.0/);
});

test('fails when the SBOM lists a package the bundle does not contain', () => {
  const problems = compareRendererBundle(
    manifest(['react@19.3.1']),
    sbom([component('react@19.3.1'), component('clsx@2.1.1')]),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not contain it/);
  assert.match(problems[0], /clsx@2\.1\.1/);
});

test('fails when an entry was recorded for a different app.js', () => {
  const problems = compareRendererBundle(
    manifest(['react@19.3.1']),
    sbom([component('react@19.3.1', { sha: 'b'.repeat(64) })]),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /records bundle/);
});

test('fails when the entry has no bundle hash or license', () => {
  const broken = component('react@19.3.1');
  broken.properties = [{ name: 'capyagent:bundledInto', value: 'dist/renderer/app.js' }];
  broken.licenses = [];
  const problems = compareRendererBundle(manifest(['react@19.3.1']), sbom([broken]));
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /no capyagent:bundleSha256/);
  assert.match(problems.join('\n'), /no SPDX license id/);
});
