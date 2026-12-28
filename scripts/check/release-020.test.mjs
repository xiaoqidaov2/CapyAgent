#!/usr/bin/env node
/**
 * Tests for scripts/check/release-020.mjs (rejectMixedBundle).
 * Every case starts from a complete valid candidate bundle, mutates one
 * property, and asserts the gate exits 1 with a specific problem.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'release-020.mjs');
const SHA = 'a'.repeat(40);
const VERSION = '0.2.0';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function manifestFiles(dir) {
  const skip = new Set(['manifest.json', 'SHA256SUMS']);
  return readdirSync(dir)
    .filter((name) => !skip.has(name))
    .sort()
    .map((name) => {
      const bytes = readFileSync(path.join(dir, name));
      return { name, bytes: bytes.length, sha256: sha256(bytes) };
    });
}

function seal(dir, manifest) {
  for (const entry of manifestFiles(dir)) {
    if (!manifest.files.some((item) => item.name === entry.name)) manifest.files.push(entry);
    else
      Object.assign(
        manifest.files.find((item) => item.name === entry.name),
        entry,
      );
  }
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const names = [...Object.keys(Object.fromEntries(manifestFiles(dir).map((f) => [f.name, 1])))]
    .concat('manifest.json')
    .sort();
  const lines = names.map((name) => {
    const bytes = readFileSync(path.join(dir, name));
    return `${sha256(bytes)}  ${name}`;
  });
  writeFileSync(path.join(dir, 'SHA256SUMS'), `${lines.join('\n')}\n`);
  return manifest;
}

function baseManifest() {
  const signatures = ['app', 'uninstaller', 'installer'].map((target) => ({
    target,
    status: 'Valid',
    subject: 'CN=CapyAgent Release, O=CapyAgent',
    certificateThumbprint: 'b'.repeat(40),
    timestamped: true,
  }));
  return {
    schemaVersion: 1,
    product: 'CapyAgent',
    version: VERSION,
    sha: SHA,
    repositoryId: 123456,
    workflowRunId: 42,
    workflowAttempt: 1,
    signerSubject: 'CN=CapyAgent Release, O=CapyAgent',
    files: [],
    signatures,
  };
}

function acceptance() {
  const cells = [
    ['win10-x64', 'Clean'],
    ['win10-x64', 'Upgrade'],
    ['win11-x64', 'Clean'],
    ['win11-x64', 'Upgrade'],
  ].map(([os, mode]) => ({
    os,
    mode,
    status: 'passed',
    reportSha256: 'c'.repeat(64),
    evidenceIds: [`E/T29/${os}/${mode}/result.json`],
    skips: [],
  }));
  return {
    schemaVersion: 1,
    version: VERSION,
    sha: SHA,
    status: 'passed',
    checklist: {
      identity: 'pass',
      sha: 'pass',
      signatures: 'pass',
      sbom: 'pass',
      compliance: 'pass',
      'windows-matrix': 'pass',
      checksums: 'pass',
      cleanup: 'pass',
    },
    matrix: cells,
    skipMatrix: [],
  };
}

function makeBundle() {
  const dir = mkdtempSync(path.join(tmpdir(), 'capyagent-release-020-'));
  writeFileSync(path.join(dir, 'CapyAgent-0.2.0-setup.exe'), 'installer-bytes\n');
  writeFileSync(path.join(dir, 'CapyAgent-0.2.0-source.zip'), 'source-bytes\n');
  writeFileSync(path.join(dir, 'compliance.zip'), 'compliance-bytes\n');
  writeFileSync(path.join(dir, 'release-notes.md'), '# CapyAgent 0.2.0\n');
  writeFileSync(path.join(dir, 'THIRD_PARTY_NOTICES.md'), '# notices\n');
  writeFileSync(path.join(dir, 'NOTICE'), 'CapyAgent\n');
  writeFileSync(
    path.join(dir, 'BUILD-INFO.json'),
    `${JSON.stringify({ schemaVersion: 1, product: 'CapyAgent', version: VERSION, commit: SHA }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(dir, 'SBOM.json'),
    `${JSON.stringify(
      {
        bomFormat: 'CycloneDX',
        specVersion: '1.5',
        metadata: {
          component: {
            name: 'capyagent',
            version: VERSION,
            properties: [{ name: 'capyagent:commit', value: SHA }],
          },
        },
        components: [
          { name: 'electron', version: '31.0.0' },
          { name: '@maaxyz/maa-node', version: '5.14.2' },
          { name: '@earendil-works/pi-ai', version: '1.8.0' },
        ],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(path.join(dir, 'acceptance.json'), `${JSON.stringify(acceptance(), null, 2)}\n`);
  const manifest = seal(dir, baseManifest());
  return { dir, manifest };
}

function rewriteJson(dir, name, value) {
  writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
}

function runGate(dir, extra = []) {
  return spawnSync(
    process.execPath,
    [
      SCRIPT,
      '--dir',
      dir,
      '--sha',
      extra.slice(0, 1)[0] ?? SHA,
      '--phase',
      extra.slice(1)[0] ?? 'candidate',
    ],
    {
      encoding: 'utf8',
    },
  );
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test('a complete, sealed candidate bundle passes; promotion additionally requires approval', () => {
  const { dir, manifest } = makeBundle();
  try {
    const ok = runGate(dir);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /OK/);

    const promotedWithoutApproval = runGate(dir, [SHA, 'promotion']);
    assert.equal(promotedWithoutApproval.status, 1);
    assert.match(promotedWithoutApproval.stderr, /tag v0\.2\.0|approval/);

    rewriteJson(dir, 'manifest.json', {
      ...manifest,
      tag: 'v0.2.0',
      approval: { ticket: 'release-2026-12-23', approvedSha: SHA },
    });
    seal(dir, JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
    const promoted = runGate(dir, [SHA, 'promotion']);
    assert.equal(promoted.status, 0, promoted.stderr);
  } finally {
    cleanup(dir);
  }
});

test('wrong SHA is rejected', () => {
  const { dir } = makeBundle();
  try {
    const wrong = runGate(dir, ['d'.repeat(40)]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /sha/i);
  } finally {
    cleanup(dir);
  }
});

test('missing any OS/upgrade report cell is rejected', () => {
  for (const [os, mode] of [
    ['win10-x64', 'Clean'],
    ['win10-x64', 'Upgrade'],
    ['win11-x64', 'Clean'],
    ['win11-x64', 'Upgrade'],
  ]) {
    const { dir } = makeBundle();
    try {
      const report = acceptance();
      report.matrix = report.matrix.filter((cell) => !(cell.os === os && cell.mode === mode));
      rewriteJson(dir, 'acceptance.json', report);
      seal(dir, JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
      const result = runGate(dir);
      assert.equal(result.status, 1, `${os}/${mode} should be required`);
      assert.match(result.stderr, /missing win1[01]-x64\/(Clean|Upgrade)/);
    } finally {
      cleanup(dir);
    }
  }
});

test('old SBOM version is rejected even with matching checksums', () => {
  const { dir } = makeBundle();
  try {
    const sbom = JSON.parse(readFileSync(path.join(dir, 'SBOM.json'), 'utf8'));
    sbom.metadata.component.version = '0.1.2';
    rewriteJson(dir, 'SBOM.json', sbom);
    seal(dir, JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
    const result = runGate(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SBOM version/);
  } finally {
    cleanup(dir);
  }
});

test('missing or invalid signatures are rejected', () => {
  for (const mutate of [
    (manifest) => {
      manifest.signatures = manifest.signatures.filter((entry) => entry.target !== 'installer');
    },
    (manifest) => {
      manifest.signatures[0].status = 'NotSigned';
    },
    (manifest) => {
      manifest.signatures[1].timestamped = false;
    },
  ]) {
    const { dir, manifest } = makeBundle();
    try {
      mutate(manifest);
      seal(dir, manifest);
      const result = runGate(dir);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /signature/i);
    } finally {
      cleanup(dir);
    }
  }
});

test('critical skips are rejected while non-critical skips need a reason', () => {
  for (const skipMatrix of [
    [{ scenario: 'W01', status: 'skipped', critical: true, reason: 'runner unavailable' }],
    [{ scenario: 'W11', status: 'skip', reason: 'not run' }],
    [{ scenario: 'W09', status: 'skipped', critical: false }],
  ]) {
    const { dir } = makeBundle();
    try {
      const report = acceptance();
      report.skipMatrix = skipMatrix;
      rewriteJson(dir, 'acceptance.json', report);
      seal(dir, JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
      const result = runGate(dir);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /skip/i);
    } finally {
      cleanup(dir);
    }
  }
});

test('missing checklist entries are rejected', () => {
  const { dir } = makeBundle();
  try {
    const report = acceptance();
    delete report.checklist.signatures;
    report.checklist.sha = 'fail';
    rewriteJson(dir, 'acceptance.json', report);
    seal(dir, JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
    const result = runGate(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /checklist/);
    assert.match(result.stderr, /signatures/);
  } finally {
    cleanup(dir);
  }
});

test('checksum mismatch, missing checksum coverage, mixed files and missing files are rejected', () => {
  {
    const { dir } = makeBundle();
    try {
      writeFileSync(path.join(dir, 'CapyAgent-0.2.0-setup.exe'), 'tampered\n');
      const result = runGate(dir);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /mismatch|hash/i);
    } finally {
      cleanup(dir);
    }
  }
  {
    const { dir } = makeBundle();
    try {
      mkdirSync(path.join(dir, 'extra'));
      writeFileSync(path.join(dir, 'extra', 'stale.exe'), 'x');
      writeFileSync(path.join(dir, 'CapyAgent-0.1.2-setup.exe'), 'old');
      const result = runGate(dir);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /unexpected file|mixed/i);
    } finally {
      cleanup(dir);
    }
  }
  {
    const { dir } = makeBundle();
    try {
      rmSync(path.join(dir, 'release-notes.md'));
      const result = runGate(dir);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /required candidate file|does not cover|missing/i);
    } finally {
      cleanup(dir);
    }
  }
  {
    const { dir } = makeBundle();
    try {
      const lines = readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8')
        .trim()
        .split(/\r?\n/)
        .filter((line) => !line.endsWith('manifest.json'));
      writeFileSync(path.join(dir, 'SHA256SUMS'), `${lines.join('\n')}\n`);
      const result = runGate(dir);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /does not cover manifest\.json/);
    } finally {
      cleanup(dir);
    }
  }
});

test('usage errors exit 2', () => {
  const missing = spawnSync(process.execPath, [SCRIPT, '--dir', tmpdir()], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  const unknown = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
});
