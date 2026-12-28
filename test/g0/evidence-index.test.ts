import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * G0 证据索引（Issue #9、TRD §6.9、§8.9）。
 *
 * 索引脚本是 `.mjs`，因此这里用子进程调用而不是 import：既验证真实退出码，
 * 也避免为脚本引入 `allowJs` 或类型声明。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'g0', 'evidence-index.mjs');

type EvidenceOverrides = Record<string, unknown>;

function evidence(item: string, overrides: EvidenceOverrides = {}): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      issue: 9,
      item,
      title: `evidence for ${item}`,
      status: 'passed',
      mode: 'real-device',
      recordedAt: '2026-12-08T08:00:00.000Z',
      window: null,
      maaVersion: null,
      checks: {},
      conclusion: 'ok',
      ...overrides,
    },
    null,
    2,
  )}\n`;
}

function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'capyagent-g0-index-'));
}

function write(root: string, name: string, content: string | Buffer): string {
  const filePath = path.join(root, name);
  writeFileSync(filePath, content);
  return filePath;
}

function run(args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  assert.equal(result.error, undefined);
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function errorCodes(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || !('errors' in parsed)) {
    assert.fail(`expected an errors array in: ${text}`);
  }
  const { errors } = parsed;
  assert.ok(Array.isArray(errors), 'expected an errors array');
  return errors.map((entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || !('code' in entry)) return 'malformed';
    return String(entry.code);
  });
}

test('generates an index whose sha256 matches the evidence files', () => {
  const root = makeRoot();
  try {
    const first = write(root, 'G0-1.json', evidence('G0-1'));
    write(root, 'G0-2.json', evidence('G0-2', { status: 'blocked', blockedReason: 'no_game' }));

    const generated = run(['--root', root]);
    assert.equal(generated.code, 0, generated.stderr);

    const index: unknown = JSON.parse(readFileSync(path.join(root, 'index.json'), 'utf8'));
    assert.ok(index !== null && typeof index === 'object');
    assert.equal('schemaVersion' in index ? index.schemaVersion : null, 1);
    assert.equal('issue' in index ? index.issue : null, 9);
    assert.equal('complete' in index ? index.complete : null, false);
    assert.ok('missingItems' in index);
    assert.deepEqual(index.missingItems, [
      'G0-0',
      'G0-3',
      'G0-4',
      'G0-5',
      'G0-6',
      'G0-7',
      'G0-8',
      'G0-9',
    ]);
    assert.ok('summary' in index);
    assert.deepEqual(index.summary, { total: 2, passed: 1, blocked: 1, failed: 0 });

    assert.ok('items' in index && Array.isArray(index.items));
    const items = index.items;
    assert.equal(items.length, 2);
    assert.deepEqual(items[0], {
      item: 'G0-1',
      path: 'G0-1.json',
      sha256: createHash('sha256').update(readFileSync(first)).digest('hex'),
      bytes: readFileSync(first).byteLength,
      conclusion: 'passed',
      recordedAt: '2026-12-08T08:00:00.000Z',
      mode: 'real-device',
    });
    assert.equal(items[1]?.conclusion, 'blocked');

    const checked = run(['--root', root, '--check']);
    assert.equal(checked.code, 0, checked.stderr);
    const checkedJson: unknown = JSON.parse(checked.stdout);
    assert.ok(checkedJson !== null && typeof checkedJson === 'object' && 'ok' in checkedJson);
    assert.equal(checkedJson.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('check fails when an evidence file is tampered with after indexing', () => {
  const root = makeRoot();
  try {
    write(root, 'G0-1.json', evidence('G0-1'));
    assert.equal(run(['--root', root]).code, 0);
    write(root, 'G0-1.json', evidence('G0-1', { conclusion: 'tampered' }));

    const checked = run(['--root', root, '--check']);
    assert.notEqual(checked.code, 0);
    const codes = errorCodes(checked.stderr);
    assert.ok(codes.includes('sha256_mismatch'), codes.join(','));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('check fails when the index references a deleted evidence file', () => {
  const root = makeRoot();
  try {
    const filePath = write(root, 'G0-1.json', evidence('G0-1'));
    assert.equal(run(['--root', root]).code, 0);
    rmSync(filePath);

    const checked = run(['--root', root, '--check']);
    assert.notEqual(checked.code, 0);
    const codes = errorCodes(checked.stderr);
    assert.ok(codes.includes('missing_file'), codes.join(','));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('check fails when an unindexed evidence file appears', () => {
  const root = makeRoot();
  try {
    write(root, 'G0-1.json', evidence('G0-1'));
    assert.equal(run(['--root', root]).code, 0);
    write(root, 'G0-3.json', evidence('G0-3'));

    const checked = run(['--root', root, '--check']);
    assert.notEqual(checked.code, 0);
    const codes = errorCodes(checked.stderr);
    assert.ok(codes.includes('extra_file'), codes.join(','));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses media evidence and embedded image data', () => {
  const root = makeRoot();
  try {
    write(root, 'G0-1.json', evidence('G0-1'));
    write(root, 'frame.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const generated = run(['--root', root]);
    assert.notEqual(generated.code, 0);
    assert.ok(errorCodes(generated.stderr).includes('forbidden_media'));

    rmSync(path.join(root, 'frame.png'));
    write(
      root,
      'G0-2.json',
      evidence('G0-2', { checks: { preview: 'data:image/png;base64,iVBORw0KGgo=' } }),
    );
    const embedded = run(['--root', root]);
    assert.notEqual(embedded.code, 0);
    assert.ok(errorCodes(embedded.stderr).includes('embedded_media'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects evidence whose item does not match its file name', () => {
  const root = makeRoot();
  try {
    write(root, 'G0-1.json', evidence('G0-2'));
    const generated = run(['--root', root]);
    assert.notEqual(generated.code, 0);
    assert.deepEqual(errorCodes(generated.stderr), ['item_mismatch']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('blocked evidence must state a reason and failed evidence an error', () => {
  const root = makeRoot();
  try {
    write(root, 'G0-1.json', evidence('G0-1', { status: 'blocked' }));
    const blocked = run(['--root', root]);
    assert.notEqual(blocked.code, 0);
    assert.ok(errorCodes(blocked.stderr).includes('invalid_evidence'));

    write(root, 'G0-1.json', evidence('G0-1', { status: 'failed' }));
    const failed = run(['--root', root]);
    assert.notEqual(failed.code, 0);
    assert.ok(errorCodes(failed.stderr).includes('invalid_evidence'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('require-complete fails until all ten G0 items have evidence', () => {
  const root = makeRoot();
  try {
    for (let number = 0; number <= 8; number += 1) {
      write(root, `G0-${number}.json`, evidence(`G0-${number}`));
    }
    assert.equal(run(['--root', root]).code, 0);

    const incomplete = run(['--root', root, '--check', '--require-complete']);
    assert.notEqual(incomplete.code, 0);
    assert.deepEqual(errorCodes(incomplete.stderr), ['incomplete_evidence']);

    write(root, 'G0-9.json', evidence('G0-9'));
    assert.equal(run(['--root', root]).code, 0);
    const complete = run(['--root', root, '--check', '--require-complete']);
    assert.equal(complete.code, 0, complete.stderr);
    const completeJson: unknown = JSON.parse(complete.stdout);
    assert.ok(
      completeJson !== null && typeof completeJson === 'object' && 'complete' in completeJson,
    );
    assert.equal(completeJson.complete, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing index and unknown files are reported instead of silently accepted', () => {
  const root = makeRoot();
  try {
    write(root, 'G0-1.json', evidence('G0-1'));
    const noIndex = run(['--root', root, '--check']);
    assert.notEqual(noIndex.code, 0);
    assert.deepEqual(errorCodes(noIndex.stderr), ['index_missing']);

    write(root, 'notes.txt', 'scratch');
    const generated = run(['--root', root]);
    assert.notEqual(generated.code, 0);
    assert.ok(errorCodes(generated.stderr).includes('unexpected_file'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
