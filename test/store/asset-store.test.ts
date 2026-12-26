import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { AssetStore } from '../../src/core/store/asset-store.js';

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-store-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function files(body: string) {
  return [
    { path: 'SKILL.md', data: `${body}\n` },
    { path: 'assets/icon.txt', data: 'icon' },
  ];
}

function sha(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

test('publish makes the version current and keeps content-addressed files intact', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  const saved = await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
  });
  assert.equal(saved.status, 'candidate');

  const ref = await store.publish('skill.quest', '1.0.0');
  assert.equal(ref.version, '1.0.0');
  assert.equal(ref.contentHash, saved.contentHash);

  const current = await store.get('skill.quest');
  assert.equal(current.version, '1.0.0');
  assert.equal(current.status, 'published');
  assert.equal(current.files.length, 2);
  const icon = current.files.find((file) => file.path === 'assets/icon.txt');
  assert.ok(icon !== undefined);
  assert.equal(Buffer.from(icon.data).toString('utf8'), 'icon');

  const pointer = JSON.parse(
    await readFile(path.join(root, 'assets', 'skill.quest', 'CURRENT'), 'utf8'),
  );
  assert.equal(pointer.currentVersion, '1.0.0');
  assert.equal(pointer.reason, 'publish');

  const blob = await readFile(
    path.join(
      root,
      'assets',
      'skill.quest',
      '1.0.0',
      icon.sha256.slice(0, 2),
      'assets',
      'icon.txt',
    ),
  );
  assert.equal(Buffer.from(blob).toString('utf8'), 'icon');

  const entries = await readdir(path.join(root, 'assets', 'skill.quest'), { recursive: true });
  assert.equal(
    entries.some((entry) => entry.includes('.tmp-')),
    false,
    `a successful save must leave no temp files: ${entries.join(', ')}`,
  );
});

test('same version with the same content is idempotent; different content conflicts (F-10)', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  const first = await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
  });
  const again = await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
  });
  assert.equal(again.contentHash, first.contentHash);

  await assert.rejects(
    store.save({
      id: 'skill.quest',
      version: '1.0.0',
      kind: 'skill',
      files: files('# Different'),
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.SKILL_VERSION_CONFLICT,
  );
});

test('publishing a new version and rolling back switches only the pointer', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  await store.save({ id: 'wf.quest', version: '1.0.0', kind: 'workflow', files: files('# one') });
  await store.publish('wf.quest', '1.0.0');
  const firstVersion = await store.get('wf.quest', '1.0.0');
  const firstSkill = firstVersion.files.find((file) => file.path === 'SKILL.md');
  assert.ok(firstSkill !== undefined);
  const firstBytes = await readFile(
    path.join(root, 'assets', 'wf.quest', '1.0.0', firstSkill.sha256.slice(0, 2), 'SKILL.md'),
  );
  const firstHash = sha(firstBytes);

  await store.save({ id: 'wf.quest', version: '1.1.0', kind: 'workflow', files: files('# two') });
  const second = await store.publish('wf.quest', '1.1.0');
  assert.equal(second.previousVersion, '1.0.0');

  const rolled = await store.rollback('wf.quest', '1.0.0');
  assert.equal(rolled.version, '1.0.0');
  assert.equal(rolled.previousVersion, '1.1.0');

  const current = await store.get('wf.quest');
  assert.equal(current.version, '1.0.0');
  const currentBytes = await readFile(
    path.join(root, 'assets', 'wf.quest', '1.0.0', firstSkill.sha256.slice(0, 2), 'SKILL.md'),
  );
  assert.equal(sha(currentBytes), firstHash, 'the old version file must not change');

  const newer = await store.get('wf.quest', '1.1.0');
  assert.equal(newer.contentHash, second.contentHash);

  await assert.rejects(
    store.rollback('wf.quest', '9.9.9'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
  );

  await store.save({ id: 'wf.quest', version: '2.0.0', kind: 'workflow', files: files('# three') });
  await assert.rejects(
    store.rollback('wf.quest', '2.0.0'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});

test('stale marks the version, keeps it readable, and blocks publishing it', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
  });
  await store.publish('skill.quest', '1.0.0');
  const stale = await store.markStale('skill.quest', '1.0.0', 'assertion failed');
  assert.equal(stale.status, 'stale');

  const [summary] = await store.list();
  assert.equal(summary?.currentStatus, 'stale');
  assert.equal((await store.get('skill.quest')).status, 'stale');

  await assert.rejects(
    store.publish('skill.quest', '1.0.0'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CANDIDATE_INVALID,
  );
  await assert.rejects(
    store.markStale('skill.quest', '9.9.9'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
  );
});

test('a version with publish blockers cannot be published', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
    publishBlockers: [
      {
        code: ERROR.CANDIDATE_INVALID,
        detail: 'progress_fields_missing',
        message: 'progressFields are missing',
      },
    ],
  });
  await assert.rejects(
    store.publish('skill.quest', '1.0.0'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CANDIDATE_INVALID,
  );

  await store.save({
    id: 'skill.quest',
    version: '1.0.1',
    kind: 'skill',
    files: files('# Quest fixed'),
  });
  const ref = await store.publish('skill.quest', '1.0.1');
  assert.equal(ref.version, '1.0.1');
});

test('a failed commit leaves no half-written version and no temp directory', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);
  const assetDir = path.join(root, 'assets', 'skill.quest');
  const occupied = path.join(assetDir, '1.0.0');
  await mkdir(occupied, { recursive: true });
  // A non-empty directory where the version must go forces the final rename to fail.
  await writeFile(path.join(occupied, 'half-written'), 'x');

  await assert.rejects(
    store.save({
      id: 'skill.quest',
      version: '1.0.0',
      kind: 'skill',
      files: files('# Quest'),
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_ATOMIC_WRITE_FAILED,
  );

  const entries = await readdir(assetDir);
  assert.equal(
    entries.some((entry) => entry.startsWith('.tmp-')),
    false,
    `leftover temp entries: ${entries.join(', ')}`,
  );
  await assert.rejects(
    store.get('skill.quest', '1.0.0'),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
  );
  assert.deepEqual(await store.list(), [], 'a half-built version must not be listed');
});

test('leftover temp directories never appear as versions', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
  });
  const temp = path.join(root, 'assets', 'skill.quest', '.tmp-1.1.0-crashed');
  await mkdir(path.join(temp, 'aa'), { recursive: true });
  await writeFile(path.join(temp, 'aa', 'SKILL.md'), 'half written');

  const [summary] = await store.list();
  assert.deepEqual(
    summary?.versions.map((version) => version.version),
    ['1.0.0'],
  );
  const entries = await readdir(path.join(root, 'assets', 'skill.quest'));
  assert.equal(
    entries.some((entry) => entry.startsWith('.tmp-')),
    true,
  );
});

test('list filters by kind and status', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);

  await store.save({ id: 'skill.quest', version: '1.0.0', kind: 'skill', files: files('# S') });
  await store.save({ id: 'wf.quest', version: '1.0.0', kind: 'workflow', files: files('# W') });
  await store.publish('wf.quest', '1.0.0');

  assert.deepEqual(
    (await store.list({ kind: 'skill' })).map((asset) => asset.id),
    ['skill.quest'],
  );
  assert.deepEqual(
    (await store.list({ status: 'published' })).map((asset) => asset.id),
    ['wf.quest'],
  );
  assert.deepEqual(
    (await store.list({ status: 'candidate' })).map((asset) => asset.id),
    ['skill.quest'],
  );
});

test('a malformed CURRENT pointer fails list instead of being treated as missing', async (t) => {
  const root = await tempRoot(t);
  const store = new AssetStore(root);
  await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: files('# Quest'),
  });
  await writeFile(path.join(root, 'assets', 'skill.quest', 'CURRENT'), '{ not json', 'utf8');

  await assert.rejects(
    store.list(),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_ATOMIC_WRITE_FAILED,
  );
});
