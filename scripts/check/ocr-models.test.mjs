import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ocr-models.mjs');
const roots = [];

function fixture(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'capyagent-ocr-'));
  roots.push(root);
  const dir = path.join(root, 'resources', 'maa', 'ocr');
  mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 7));
  }
  return root;
}

function run(root) {
  return spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('passes when all three OCR models are present and non-empty', () => {
  const result = run(fixture({ 'det.onnx': 32, 'rec.onnx': 64, 'keys.txt': 8 }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /3\/3 models/);
});

test('fails and names the missing model', () => {
  const result = run(fixture({ 'det.onnx': 32, 'rec.onnx': 64 }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing keys\.txt/);
  assert.match(result.stderr, /node scripts\/dev\/fetch-ocr-models\.mjs/);
});

test('fails and names the empty model', () => {
  const result = run(fixture({ 'det.onnx': 32, 'rec.onnx': 0, 'keys.txt': 8 }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /empty rec\.onnx/);
});
