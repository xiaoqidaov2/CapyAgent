import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { FileFrameStore } from '../../src/core/trace/frame-store.js';
import { makeFrame, tempRoot } from './fixtures.js';

test('deduplicates by content hash and returns a root-relative frame ref', async (t) => {
  const root = await tempRoot(t);
  const store = new FileFrameStore(root);
  const frame = makeFrame();

  const first = await store.put(frame);
  const second = await store.put(frame);

  assert.deepEqual(second, first);
  assert.equal(first.sha256, frame.contentHash);
  assert.equal(
    first.relPath,
    `blobs/sha256/${frame.contentHash.slice(0, 2)}/${frame.contentHash}.png`,
  );
  assert.equal(first.kind, 'full');
  assert.equal(first.capturedAt, frame.capturedAt);

  const file = path.join(root, ...first.relPath.split('/'));
  assert.deepEqual(new Uint8Array(await readFile(file)), frame.data);

  const shardEntries = await readdir(path.dirname(file));
  assert.deepEqual(shardEntries, [`${frame.contentHash}.png`]);
});

test('different bytes produce distinct refs and files', async (t) => {
  const root = await tempRoot(t);
  const store = new FileFrameStore(root);

  const first = await store.put(makeFrame(new Uint8Array([1, 2, 3])));
  const second = await store.put(makeFrame(new Uint8Array([4, 5, 6])));

  assert.notEqual(first.sha256, second.sha256);
  assert.notEqual(first.relPath, second.relPath);
  assert.deepEqual(
    new Uint8Array(await readFile(path.join(root, ...second.relPath.split('/')))),
    new Uint8Array([4, 5, 6]),
  );
});

test('rejects a frame whose declared hash does not match its bytes', async (t) => {
  const store = new FileFrameStore(await tempRoot(t));
  const frame = makeFrame(undefined, { contentHash: 'c'.repeat(64) });

  await assert.rejects(
    store.put(frame),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
});

test('leaves no temp file behind after a successful write', async (t) => {
  const root = await tempRoot(t);
  const store = new FileFrameStore(root);
  await store.put(makeFrame());

  const entries = await readdir(path.join(root, 'blobs', 'sha256'), { recursive: true });
  assert.equal(
    entries.some((entry) => entry.includes('.tmp-')),
    false,
    `unexpected temp file in ${entries.join(', ')}`,
  );
});
