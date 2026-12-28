import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FRAME_CONTENT_TYPE,
  framePathFor,
  parseFrameUrl,
  serveFrame,
} from '../../src/main/frame-protocol.js';

/**
 * `capyagent-frame://`（证据帧）：URL 白名单、哈希格式、root 限定与 content-type。
 * 纯函数 + 临时目录，不需要 Electron。
 */

const HASH = 'a'.repeat(64);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

async function frameRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-frame-'));
  return path.join(root, 'frames', 'blobs', 'sha256');
}

test('parseFrameUrl 只接受 capyagent-frame://sha256/<64 位小写十六进制>', () => {
  assert.deepEqual(parseFrameUrl(`capyagent-frame://sha256/${HASH}`), {
    ok: true,
    sha256: HASH,
  });

  const rejected = [
    `http://sha256/${HASH}`,
    `capyagent-frame://evil/${HASH}`,
    `capyagent-frame://sha256/${'A'.repeat(64)}`,
    `capyagent-frame://sha256/${'a'.repeat(63)}`,
    `capyagent-frame://sha256/${'g'.repeat(64)}`,
    `capyagent-frame://sha256/${HASH}.png`,
    `capyagent-frame://sha256/${HASH}/extra`,
    `capyagent-frame://sha256/${HASH}?x=1`,
    `capyagent-frame://sha256/${HASH}#frag`,
    `capyagent-frame://user:pass@sha256/${HASH}`,
    `capyagent-frame://sha256:8080/${HASH}`,
    'capyagent-frame://sha256/..%2f..%2fsecret',
    'not a url',
  ];
  for (const url of rejected) {
    const parsed = parseFrameUrl(url);
    assert.equal(parsed.ok, false, url);
  }
});

test('framePathFor 把哈希映射到 root 内的分片路径', () => {
  const root = path.resolve('C:/tmp/frames');
  assert.equal(framePathFor(root, HASH), path.join(root, 'aa', `${HASH}.png`));
  assert.throws(() => framePathFor(root, '../../escape'), RangeError);
});

test('serveFrame 返回 PNG 字节与正确 content-type', async () => {
  const root = await frameRoot();
  try {
    const file = framePathFor(root, HASH);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, PNG);

    const response = await serveFrame(root, `capyagent-frame://sha256/${HASH}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], FRAME_CONTENT_TYPE);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['content-length'], String(PNG.byteLength));
    assert.deepEqual([...response.body], [...PNG]);
  } finally {
    await rm(path.dirname(path.dirname(path.dirname(root))), { recursive: true, force: true });
  }
});

test('serveFrame 对缺失与非 PNG 文件返回明确错误，不泄露绝对路径', async () => {
  const root = await frameRoot();
  try {
    const missing = await serveFrame(root, `capyagent-frame://sha256/${HASH}`);
    assert.equal(missing.status, 404);
    assert.match(new TextDecoder().decode(missing.body), /not found/);

    const file = framePathFor(root, HASH);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'not a png');
    const notPng = await serveFrame(root, `capyagent-frame://sha256/${HASH}`);
    assert.equal(notPng.status, 415);
    assert.doesNotMatch(new TextDecoder().decode(notPng.body), /tmp|capyagent-frame-/);

    const invalid = await serveFrame(root, 'capyagent-frame://sha256/../../etc/passwd');
    assert.equal(invalid.status, 400);
  } finally {
    await rm(path.dirname(path.dirname(path.dirname(root))), { recursive: true, force: true });
  }
});
