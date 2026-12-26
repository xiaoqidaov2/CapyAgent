import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import {
  MemoryCredentialVault,
  UnavailableCredentialVault,
} from '../../src/app/credential-vault.js';
import {
  convertLegacyRendererKeys,
  inventoryDataRoot,
  legacyDataRootCandidates,
  legacyProfileRootCandidates,
  legacyRendererStorageScript,
  migrateData,
  migrateLegacyRendererStorage,
  resolveDefaultDataRoot,
} from '../../src/app/migrate-data.js';
import { parseFrameUrl } from '../../src/main/frame-protocol.js';
import { frameUrl } from '../../src/renderer/frame.js';
import {
  readOnboardingComplete,
  writeOnboardingComplete,
} from '../../src/renderer/state/onboarding.js';

/**
 * T04: 0.1.2 -> CapyAgent 0.2.0 identity, installer config and data
 * migration. Uses real temporary trees and real T03 ConfigAuthority/vault.
 * The external Windows VM install and v0.1.2 release gate are recorded in
 * docs/MIGRATION-0.2.md and artifacts; assertions here cover deterministic
 * code paths only.
 */

const OLD_GUID = 'd3f15ac5-3b69-557a-8e92-5c75885cbbe1';
const SECRET = 'sk-LEGACY-TEST-SECRET-9001';

async function tempRoot(prefix = 'capyagent-upgrade-'): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

/** Remove a migrated tree, restoring write bits on the read-only backup first. */
async function cleanupTree(root: string): Promise<void> {
  async function chmodTree(directory: string): Promise<void> {
    await chmod(directory, 0o755).catch(() => undefined);
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await chmodTree(full);
      else if (entry.isFile()) await chmod(full, 0o644).catch(() => undefined);
    }
  }
  await chmodTree(root);
  await rm(root, { recursive: true, force: true });
}

async function writeFixture(
  root: string,
  rel: string,
  content: string | Uint8Array,
): Promise<void> {
  const target = path.join(root, ...rel.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

function settingsV1(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      modelProfileName: '旧模型档案',
      defaultBudget: { maxSteps: 7, maxDurationMs: 60_000, maxTokens: 10_000 },
      language: 'zh-CN',
      updatedAt: '2026-12-01T00:00:00.000Z',
      ...overrides,
    },
    null,
    2,
  )}\n`;
}

/** Representative 0.1.2 data root with every migrated category. */
async function createLegacyRoot(root: string, options: { secret?: boolean } = {}): Promise<void> {
  await writeFixture(root, 'settings.json', settingsV1());
  await writeFixture(
    root,
    'model-config.json',
    `${JSON.stringify(
      {
        schemaVersion: 1,
        baseUrl: 'https://legacy.example.test/v1',
        endpointId: 'legacy-endpoint',
        modelId: 'legacy-model',
        apiKeyFile: path.join(root, '.secrets', 'model-key'),
      },
      null,
      2,
    )}\n`,
  );
  await writeFixture(
    root,
    'gui-runtime.json',
    `${JSON.stringify(
      {
        executable: 'C:/Program Files/游戏/灵弈.exe',
        model: {
          baseUrl: 'https://legacy.example.test/v1',
          endpointId: 'legacy-endpoint',
          modelId: 'legacy-model',
          apiKeyFile: path.join(root, '.secrets', 'model-key'),
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFixture(
    root,
    'gui/sessions.json',
    `${JSON.stringify({ schemaVersion: 1, sessions: [{ sessionId: 's1', title: '旧会话' }] })}\n`,
  );
  await writeFixture(
    root,
    'work/sessions.json',
    `${JSON.stringify({ schemaVersion: 1, sessions: [] })}\n`,
  );
  await writeFixture(root, 'traces/run-1/trace.jsonl', '{"seq":1,"type":"run.started"}\n');
  await writeFixture(
    root,
    'frames/blobs/sha256/aa/evidence.png',
    Uint8Array.from([0x89, 0x50, 0, 1]),
  );
  await writeFixture(root, 'tool-results/run-1/step-1/out.txt', 'tool output\n');
  await writeFixture(root, 'checkpoints/run-1/1.json', '{"runId":"run-1","seq":1}\n');
  await writeFixture(
    root,
    'assets/game-menu/0.1.0/meta.json',
    '{"schemaVersion":1,"assetId":"game-menu"}\n',
  );
  await writeFixture(
    root,
    'assets/game-menu/CURRENT',
    '{"schemaVersion":1,"assetId":"game-menu","currentVersion":"0.1.0"}\n',
  );
  await writeFixture(
    root,
    'candidates/c1/candidate.json',
    '{"schemaVersion":1,"candidateId":"c1"}\n',
  );
  await writeFixture(root, 'workspaces.json', '{"workspaces":[{"path":"D:/工作区"}]}\n');
  await writeFixture(
    root,
    'schedules.json',
    `${JSON.stringify(
      {
        schemaVersion: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        schedules: [
          {
            scheduleId: 'sch-1',
            name: '旧日程',
            cron: '0 9 * * *',
            timeZone: 'Asia/Shanghai',
            goalText: '开始任务',
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  await writeFixture(
    root,
    'schedule-history.jsonl',
    '{"scheduleId":"sch-1","outcome":"succeeded"}\n',
  );
  await writeFixture(root, 'settings-audit.jsonl', '{"schemaVersion":1,"changed":["language"]}\n');
  await writeFixture(root, 'skill-selection.jsonl', '{"skillId":"s1"}\n');
  await writeFixture(
    root,
    'onboarding.json',
    `${JSON.stringify(
      {
        'lingyi.onboarding.complete': true,
        'lingyi.workspace': 'D:/工作区',
        note: 'lingyi-frame://sha256/abc lingyi:run:event LINGYI_API_KEY',
      },
      null,
      2,
    )}\n`,
  );
  if (options.secret === true) {
    await writeFixture(root, '.secrets/model-key', `${SECRET}\n`);
  }
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

test('upgradeTwice: 中文路径迁移二次启动非敏感哈希不变且不重复', async () => {
  const base = await tempRoot('capyagent-升级-');
  const oldRoot = path.join(base, '旧数据', 'data');
  const newRoot = path.join(base, '新数据', 'CapyAgent', 'data');
  try {
    await createLegacyRoot(oldRoot);
    const first = await migrateData(oldRoot, newRoot, { legacySecret: { mode: 'delete' } });
    assert.equal(first.state, 'committed');
    assert.equal(first.reentry, 'none');
    assert.equal(first.permissionsInherited, false);
    assert.equal(first.pendingActionsInherited, false);
    assert.equal(first.schedules.migrated, 1);
    assert.equal(first.schedules.active, false);
    assert.equal(first.schedules.pendingReviewPath, 'schedules.pending-review.json');

    const migratedSettings = await readJson<Record<string, unknown>>(
      path.join(newRoot, 'settings.json'),
    );
    assert.equal(migratedSettings.schemaVersion, 2);
    assert.deepEqual(migratedSettings.rules, []);
    assert.equal(migratedSettings.permissionMode, 'ask');
    assert.deepEqual(migratedSettings.endpoint, {
      id: 'legacy-endpoint',
      baseUrl: 'https://legacy.example.test/v1',
    });
    assert.equal(migratedSettings.modelId, 'legacy-model');

    const runtime = await readJson<Record<string, unknown>>(path.join(newRoot, 'gui-runtime.json'));
    assert.equal(JSON.stringify(runtime).includes('apiKeyFile'), false);
    assert.equal(JSON.stringify(runtime).includes('lingyi'), false);

    await assert.rejects(() => stat(path.join(newRoot, 'schedules.json')), { code: 'ENOENT' });
    const pending = await readJson<{ schedules: unknown[] }>(
      path.join(newRoot, 'schedules.pending-review.json'),
    );
    assert.equal(pending.schedules.length, 1);

    const onboarding = await readJson<Record<string, unknown>>(
      path.join(newRoot, 'onboarding.json'),
    );
    assert.equal(onboarding['lingyi.onboarding.complete'], undefined);
    assert.equal(onboarding['capyagent.onboarding.complete'], true);
    assert.equal(onboarding['lingyi.workspace'], undefined);
    assert.equal(onboarding['capyagent.workspace'], 'D:/工作区');
    assert.equal(
      onboarding.note,
      'capyagent-frame://sha256/abc capyagent:run:event CAPYAGENT_API_KEY',
    );

    const before = (await inventoryDataRoot(newRoot)).nonSecretHashes;
    const reportBefore = await readFile(path.join(newRoot, 'migration-v2.json'), 'utf8');
    const second = await migrateData(oldRoot, newRoot, { legacySecret: { mode: 'delete' } });
    assert.equal(second.state, 'committed');
    assert.equal(second.migrationId, first.migrationId);
    const after = (await inventoryDataRoot(newRoot)).nonSecretHashes;
    assert.deepEqual(after, before);
    assert.equal(await readFile(path.join(newRoot, 'migration-v2.json'), 'utf8'), reportBefore);
    assert.deepEqual(second.nonSecretHashes, first.nonSecretHashes);

    // Old root is not rewritten by a successful migration.
    assert.match(await readFile(path.join(oldRoot, 'gui-runtime.json'), 'utf8'), /apiKeyFile/);
  } finally {
    await cleanupTree(base);
  }
});

test('legacy secret: old .secrets/model-key 只在确认后导入已匹配端点并清旧明文', async () => {
  const base = await tempRoot();
  const oldRoot = path.join(base, 'old');
  const newRoot = path.join(base, 'new');
  try {
    await createLegacyRoot(oldRoot, { secret: true });
    const vault = new MemoryCredentialVault();
    let seenRequest: unknown;
    const report = await migrateData(oldRoot, newRoot, {
      legacySecret: {
        mode: 'confirm',
        vault,
        confirm: (request) => {
          seenRequest = request;
          return 'import';
        },
      },
    });
    assert.equal(report.state, 'committed');
    assert.equal(report.legacySecret.present, true);
    assert.equal(report.legacySecret.imported, true);
    assert.equal(report.legacySecret.deleted, true);
    assert.equal(report.legacySecret.blocked, false);
    assert.deepEqual(seenRequest, {
      keyFile: '.secrets/model-key',
      endpoint: { id: 'legacy-endpoint', baseUrl: 'https://legacy.example.test/v1' },
      modelId: 'legacy-model',
    });
    await assert.rejects(() => stat(path.join(oldRoot, '.secrets', 'model-key')), {
      code: 'ENOENT',
    });

    const authority = new ConfigAuthority(newRoot, { vault });
    const view = await authority.read();
    assert.equal(view.hasKey, true);
    assert.deepEqual(view.endpoint, {
      id: 'legacy-endpoint',
      baseUrl: 'https://legacy.example.test/v1',
    });
    const snapshot = await authority.snapshot(view.rev);
    assert.equal(await snapshot.resolveApiKey(), SECRET);

    // No plaintext in migration metadata, new root data, or the read-only backup.
    const newInventory = await readFile(path.join(newRoot, 'migration-v2.json'), 'utf8');
    assert.equal(newInventory.includes(SECRET), false);
    assert.equal(report.backup.path !== null, true);
    const backupRoot = path.join(newRoot, report.backup.path as string);
    const backupFiles = await listFiles(backupRoot);
    for (const file of backupFiles) {
      const bytes = await readFile(file);
      assert.equal(bytes.toString('utf8').includes(SECRET), false, file);
    }
    const backupStat = await stat(path.join(backupRoot, 'settings.json'));
    assert.equal(backupStat.mode & 0o222, 0);

    // Read-only backup and report survive a second launch unchanged.
    const before = (await inventoryDataRoot(newRoot)).nonSecretHashes;
    const second = await migrateData(oldRoot, newRoot);
    assert.equal(second.state, 'committed');
    assert.deepEqual((await inventoryDataRoot(newRoot)).nonSecretHashes, before);
  } finally {
    await cleanupTree(base);
  }
});

test('legacy secret: 拒绝导入可删除旧密钥并保持未配置；失败保留原件且阻断成功', async () => {
  const base = await tempRoot();
  try {
    const rootA = path.join(base, 'a');
    const oldA = path.join(rootA, 'old');
    const newA = path.join(rootA, 'new');
    await createLegacyRoot(oldA, { secret: true });
    const deleted = await migrateData(oldA, newA, {
      legacySecret: {
        mode: 'confirm',
        confirm: () => 'delete',
      },
    });
    assert.equal(deleted.state, 'committed');
    assert.equal(deleted.legacySecret.deleted, true);
    assert.equal(deleted.legacySecret.imported, false);
    await assert.rejects(() => stat(path.join(oldA, '.secrets', 'model-key')), { code: 'ENOENT' });
    const viewA = await new ConfigAuthority(newA).read();
    assert.equal(viewA.hasKey, false);

    // Deferred confirmation leaves the old plaintext restricted and blocks success.
    const rootB = path.join(base, 'b');
    const oldB = path.join(rootB, 'old');
    const newB = path.join(rootB, 'new');
    await createLegacyRoot(oldB, { secret: true });
    const deferred = await migrateData(oldB, newB);
    assert.equal(deferred.state, 'conflict');
    assert.equal(deferred.reentry, 'legacy-secret');
    assert.equal(deferred.legacySecret.present, true);
    assert.equal(deferred.legacySecret.blocked, true);
    assert.equal(deferred.legacySecret.reason, 'confirmation_required');
    assert.equal(await readFile(path.join(oldB, '.secrets', 'model-key'), 'utf8'), `${SECRET}\n`);
    assert.equal(
      (await readFile(path.join(newB, 'migration-v2.json'), 'utf8')).includes(SECRET),
      false,
    );

    // Vault failure keeps the original plaintext and still reports conflict.
    const rootC = path.join(base, 'c');
    const oldC = path.join(rootC, 'old');
    const newC = path.join(rootC, 'new');
    await createLegacyRoot(oldC, { secret: true });
    const failed = await migrateData(oldC, newC, {
      legacySecret: {
        mode: 'confirm',
        vault: new UnavailableCredentialVault('keyring_unavailable'),
        confirm: () => 'import',
      },
    });
    assert.equal(failed.state, 'conflict');
    assert.equal(failed.reentry, 'legacy-secret');
    assert.equal(failed.legacySecret.blocked, true);
    assert.equal(failed.legacySecret.imported, false);
    assert.equal(await readFile(path.join(oldC, '.secrets', 'model-key'), 'utf8'), `${SECRET}\n`);
  } finally {
    await cleanupTree(base);
  }
});

test('two data roots conflict: 保留新数据并把旧数据隔离到恢复入口', async () => {
  const base = await tempRoot();
  const oldRoot = path.join(base, 'old');
  const newRoot = path.join(base, 'new');
  try {
    await createLegacyRoot(oldRoot);
    await writeFixture(
      newRoot,
      'gui/sessions.json',
      '{"schemaVersion":1,"sessions":[{"sessionId":"new"}]}\n',
    );
    const report = await migrateData(oldRoot, newRoot, { legacySecret: { mode: 'delete' } });
    assert.equal(report.state, 'conflict');
    assert.equal(report.reentry, 'resolve-conflicts');
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]?.path, 'gui/sessions.json');
    assert.equal(report.conflicts[0]?.reason, 'target_exists');
    assert.match(
      await readFile(path.join(newRoot, 'gui/sessions.json'), 'utf8'),
      /"sessionId":"new"/,
    );
    const recoveryPath = report.conflicts[0]?.recoveryPath ?? '';
    assert.equal(recoveryPath.startsWith(report.recoveryDir), true);
    assert.match(await readFile(recoveryPath, 'utf8'), /"sessionId":"s1"/);
    // Other non-conflicting files still migrated.
    assert.equal((await stat(path.join(newRoot, 'traces/run-1/trace.jsonl'))).isFile(), true);
  } finally {
    await cleanupTree(base);
  }
});

test('interrupted migration resumes from verified state without duplicating or losing hashes', async () => {
  const base = await tempRoot();
  const oldRoot = path.join(base, 'old');
  const newRoot = path.join(base, 'new');
  try {
    await createLegacyRoot(oldRoot);
    await assert.rejects(
      () =>
        migrateData(oldRoot, newRoot, {
          hooks: {
            onState: (state) => {
              if (state === 'verified') throw new Error('simulated crash after verify');
            },
          },
        }),
      /simulated crash/,
    );
    const record = await readJson<{ state: string; reentry: string }>(
      path.join(newRoot, 'migration-v2.json'),
    );
    assert.equal(record.state, 'verified');
    assert.equal(record.reentry, 'commit');
    await assert.rejects(() => stat(path.join(newRoot, 'gui/sessions.json')), { code: 'ENOENT' });

    const resumed = await migrateData(oldRoot, newRoot);
    assert.equal(resumed.state, 'recovered');
    assert.equal(resumed.reentry, 'none');
    assert.equal(resumed.conflicts.length, 0);
    assert.equal((await stat(path.join(newRoot, 'gui/sessions.json'))).isFile(), true);
    const hashes = (await inventoryDataRoot(newRoot)).nonSecretHashes;
    const third = await migrateData(oldRoot, newRoot);
    assert.equal(third.state, 'recovered');
    assert.deepEqual((await inventoryDataRoot(newRoot)).nonSecretHashes, hashes);
  } finally {
    await cleanupTree(base);
  }
});

test('mid-commit interruption resumes atomically; write failure leaves old root intact', async () => {
  const base = await tempRoot();
  const oldRoot = path.join(base, 'old');
  const newRoot = path.join(base, 'new');
  try {
    await createLegacyRoot(oldRoot);
    const beforeOld = (await inventoryDataRoot(oldRoot)).manifestHash;
    let committed = 0;
    await assert.rejects(
      () =>
        migrateData(oldRoot, newRoot, {
          hooks: {
            onCommit: () => {
              committed += 1;
              if (committed === 2) throw new Error('simulated mid-commit crash');
            },
          },
        }),
      /simulated mid-commit crash/,
    );
    const record = await readJson<{ state: string; reentry: string }>(
      path.join(newRoot, 'migration-v2.json'),
    );
    assert.equal(record.state, 'verified');
    assert.equal(record.reentry, 'commit');
    const resumed = await migrateData(oldRoot, newRoot);
    assert.equal(resumed.state, 'recovered');
    assert.equal((await inventoryDataRoot(oldRoot)).manifestHash, beforeOld);
  } finally {
    await cleanupTree(base);
  }
});

test('disk write failure: 不可写新根时拒绝且不触碰旧根，恢复权限后重试成功', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores directory permission bits');
    return;
  }
  const base = await tempRoot();
  const oldRoot = path.join(base, 'old');
  const newRoot = path.join(base, 'new');
  try {
    await createLegacyRoot(oldRoot);
    const oldHash = (await inventoryDataRoot(oldRoot)).manifestHash;
    if (process.platform === 'win32') {
      // Windows directory read-only bits do not block creating files inside,
      // so chmod cannot inject a write failure there. A regular file where
      // the new root directory must go fails the same way on every platform.
      await writeFile(newRoot, 'not a directory', 'utf8');
      await assert.rejects(() => migrateData(oldRoot, newRoot));
      await rm(newRoot, { force: true });
    } else {
      await mkdir(newRoot, { recursive: true });
      await chmod(newRoot, 0o555);
      await assert.rejects(() => migrateData(oldRoot, newRoot));
      await chmod(newRoot, 0o755);
    }
    assert.equal((await inventoryDataRoot(oldRoot)).manifestHash, oldHash);
    const report = await migrateData(oldRoot, newRoot);
    assert.equal(report.state, 'committed');
    assert.equal((await stat(path.join(newRoot, 'settings.json'))).isFile(), true);
  } finally {
    await chmod(newRoot, 0o755).catch(() => undefined);
    await cleanupTree(base);
  }
});

test('legacy renderer storage: 只导入 Local Storage 并一次性转换旧键', async () => {
  const base = await tempRoot();
  const oldProfile = path.join(base, '灵弈');
  const newProfile = path.join(base, 'CapyAgent');
  try {
    await writeFixture(oldProfile, 'Local Storage/leveldb/000001.log', 'fake leveldb');
    await writeFixture(oldProfile, 'Local Storage/leveldb/LOCK', 'lock');
    await writeFixture(oldProfile, 'Cookies', 'must not copy');
    const result = await migrateLegacyRendererStorage({
      oldProfileRoot: oldProfile,
      newProfileRoot: newProfile,
    });
    assert.equal(result.copied, true);
    assert.equal(result.conflict, false);
    assert.equal(
      (await stat(path.join(newProfile, 'Local Storage/leveldb/000001.log'))).isFile(),
      true,
    );
    await assert.rejects(() => stat(path.join(newProfile, 'Cookies')), { code: 'ENOENT' });
    await assert.rejects(() => stat(path.join(newProfile, 'Local Storage/leveldb/LOCK')), {
      code: 'ENOENT',
    });
    assert.equal((await stat(result.marker)).isFile(), true);

    assert.deepEqual(
      convertLegacyRendererKeys({
        'lingyi.onboarding.complete': '1',
        'lingyi.workspace': 'D:/工作区',
        other: 'lingyi-frame://sha256/x',
      }),
      {
        'capyagent.onboarding.complete': '1',
        'capyagent.workspace': 'D:/工作区',
        other: 'capyagent-frame://sha256/x',
      },
    );
    const script = legacyRendererStorageScript();
    assert.match(script, /lingyi\.onboarding\.complete/);
    assert.match(script, /capyagent\.onboarding\.complete/);
  } finally {
    await cleanupTree(base);
  }
});

test('renderer new calls only use capyagent keys/frame protocol', () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const storage = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
  };
  try {
    assert.equal(readOnboardingComplete(), false);
    storage.set('lingyi.onboarding.complete', '1');
    assert.equal(readOnboardingComplete(), false);
    writeOnboardingComplete(true);
    assert.equal(storage.get('capyagent.onboarding.complete'), '1');
    assert.equal(storage.get('lingyi.onboarding.complete'), '1');
    assert.equal(readOnboardingComplete(), true);
    writeOnboardingComplete(false);
    assert.equal(storage.has('capyagent.onboarding.complete'), false);
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }

  assert.equal(frameUrl('a'.repeat(64)), `capyagent-frame://sha256/${'a'.repeat(64)}`);
  assert.equal(frameUrl('not-a-hash'), undefined);
  assert.equal(parseFrameUrl(`lingyi-frame://sha256/${'a'.repeat(64)}`).ok, false);
});

test('default data root 两宿主一致且旧根不靠新名推算', () => {
  const env = { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming', HOME: 'C:\\Users\\tester' };
  assert.equal(
    resolveDefaultDataRoot({ env, platform: 'win32' }),
    path.join(path.resolve('C:\\Users\\tester\\AppData\\Roaming'), 'CapyAgent', 'data'),
  );
  assert.equal(
    resolveDefaultDataRoot({
      explicitRoot: 'D:\\授权数据',
      env,
      platform: 'win32',
    }),
    path.resolve('D:\\授权数据'),
  );
  assert.deepEqual(legacyDataRootCandidates(env, 'win32'), [
    path.join(path.resolve('C:\\Users\\tester\\AppData\\Roaming'), '灵弈', 'data'),
  ]);
  assert.deepEqual(
    legacyDataRootCandidates({ ...env, CAPYAGENT_LEGACY_DATA_ROOT: 'E:\\旧数据' }, 'win32'),
    [
      path.resolve('E:\\旧数据'),
      path.join(path.resolve('C:\\Users\\tester\\AppData\\Roaming'), '灵弈', 'data'),
    ],
  );
  assert.deepEqual(legacyProfileRootCandidates(env, 'win32'), [
    path.join(path.resolve('C:\\Users\\tester\\AppData\\Roaming'), '灵弈'),
  ]);
});

test('identity, installer and CLI version match CapyAgent 0.2.0', async () => {
  const pkg = await readJson<Record<string, unknown>>('package.json');
  assert.equal(pkg.name, 'capyagent');
  assert.equal(pkg.version, '0.2.0');
  assert.equal(pkg.private, true);
  assert.match(String(pkg.description), /^CapyAgent/);
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'https://github.com/xiaoqidaov2/CapyAgent.git',
  });
  assert.deepEqual(pkg.bin, { capyagent: 'dist/src/cli/index.js' });

  const lock = await readJson<{
    name: string;
    version: string;
    packages: Record<string, { name?: string; version?: string }>;
  }>('package-lock.json');
  assert.equal(lock.name, 'capyagent');
  assert.equal(lock.version, '0.2.0');
  assert.equal(lock.packages['']?.name, 'capyagent');
  assert.equal(lock.packages['']?.version, '0.2.0');

  const builder = await readFile('electron-builder.yml', 'utf8');
  assert.match(builder, /^appId: com\.capyagent\.gui$/m);
  assert.match(builder, /^productName: CapyAgent$/m);
  assert.match(builder, new RegExp(`^  guid: ${OLD_GUID}$`, 'm'));
  assert.match(builder, /^ {2}artifactName: CapyAgent-\$\{version\}-setup\.\$\{ext\}$/m);
  assert.match(builder, /^ {2}deleteAppDataOnUninstall: false$/m);
  assert.match(builder, /^ {2}perMachine: false$/m);
  assert.match(builder, /^ {2}allowToChangeInstallationDirectory: true$/m);
  assert.match(builder, /^ {2}include: build\/installer\.nsh$/m);

  const nsh = await readFile('build/installer.nsh', 'utf8');
  assert.match(nsh, new RegExp(OLD_GUID));
  assert.match(nsh, /IfFileExists "\$INSTDIR\\灵弈\.exe"/);
  assert.match(nsh, /Delete "\$DESKTOP\\灵弈\.lnk"/);
  assert.match(nsh, /Delete "\$SMPROGRAMS\\灵弈\.lnk"/);

  const migrationDoc = await readFile('docs/MIGRATION-0.2.md', 'utf8');
  assert.equal(migrationDoc.includes('旧目录不自动迁移'), false);
  assert.equal(migrationDoc.includes('自动 301'), false);
  assert.match(migrationDoc, /xiaoqidaov2\/lingyi/);
  assert.match(migrationDoc, /5d28a1eb5f754d1484886f08e437436b249d0e8987e1749bcd5c661f2b23e53a/);
  assert.match(migrationDoc, /uninstallEntries === 1/);
  assert.match(migrationDoc, /exit 0|实际 HTTP 跳转状态码|T29\/T30/);

  const cli = spawnSync(process.execPath, [path.resolve('dist/src/cli/index.js'), '--version'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), '0.2.0');
});

async function listFiles(directory: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  await walk(directory);
  return out;
}
