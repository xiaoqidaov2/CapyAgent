import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { MemoryCredentialVault } from '../../src/app/credential-vault.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  DEFAULT_ENDPOINT_BASE_URL,
  DEFAULT_SETTINGS,
  SETTINGS_AUDIT_FILE,
  SETTINGS_FILE,
  SETTINGS_LOCK_FILE,
  SettingsStore,
} from '../../src/core/store/settings-store.js';

/**
 * settings.json v2 与 settings-audit.jsonl（TRD §3.12、§9.3、§9.4）。
 *
 * 覆盖：默认不落盘、v2 严格形状、rev 递增、字段合并、非法字段与坏文件不覆盖、
 * v1 显式迁移、View 不含 credentialRef、审计不含密钥。
 */

const NOW = 1_767_000_000_000; // 2025-12-27T…Z；只要求固定。
const clock = { now: () => NOW };

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-settings-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
}

function authorityOf(root: string, vault = new MemoryCredentialVault()): ConfigAuthority {
  return new ConfigAuthority(root, { clock, actor: 'cli', vault });
}

test('缺省：不创建文件，返回 v2 默认值与 hasKey=false', async (t) => {
  const root = await tempRoot(t);
  const view = await authorityOf(root).read();
  assert.deepEqual(view, {
    schemaVersion: 2,
    rev: 0,
    language: 'zh-CN',
    endpoint: { id: 'default', baseUrl: DEFAULT_ENDPOINT_BASE_URL },
    modelId: 'auto',
    selection: 'auto',
    limits: { contextWindowTokens: null, maxOutputTokens: null },
    permissionMode: 'ask',
    rules: [],
    updatedAt: new Date(NOW).toISOString(),
    hasKey: false,
    credentialSource: 'none',
  });
  assert.deepEqual(await readdir(root), []);
});

test('写：v2 原子落盘、rev+1、审计含 txnId/who/changed 且无密钥', async (t) => {
  const root = await tempRoot(t);
  const authority = authorityOf(root);
  const view = await authority.save(0, {
    language: 'zh-CN',
    endpoint: { baseUrl: 'https://Example.COM:443/v1/models/' },
    modelId: 'vision-b',
    selection: 'pinned',
    limits: { contextWindowTokens: 128_000, maxOutputTokens: 8_192 },
    permissionMode: 'rules',
    modelProfileName: '本地模型',
  });
  assert.equal(view.rev, 1);
  assert.equal(view.endpoint.baseUrl, 'https://example.com/v1');
  assert.equal(view.modelId, 'vision-b');
  assert.equal(view.selection, 'pinned');
  assert.equal(view.permissionMode, 'rules');
  assert.equal(view.hasKey, false);
  assert.equal(view.credentialSource, 'none');
  assert.equal('credentialRef' in view.endpoint, false);

  const stored = await readJson(path.join(root, SETTINGS_FILE));
  assert.deepEqual(Object.keys(stored).sort(), [
    'endpoint',
    'language',
    'limits',
    'modelId',
    'modelProfileName',
    'permissionMode',
    'rev',
    'rules',
    'schemaVersion',
    'selection',
    'updatedAt',
  ]);
  assert.equal(stored.schemaVersion, 2);
  assert.equal(stored.rev, 1);
  assert.equal(stored.updatedAt, new Date(NOW).toISOString());
  assert.deepEqual(stored.endpoint, { id: 'default', baseUrl: 'https://example.com/v1' });
  assert.equal(JSON.stringify(stored).includes('credentialRef'), false);

  const auditLines = (await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8'))
    .trim()
    .split('\n');
  assert.equal(auditLines.length, 1);
  const audit = JSON.parse(auditLines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(audit.schemaVersion, 2);
  assert.equal(typeof audit.txnId, 'string');
  assert.equal(audit.who, 'cli');
  assert.equal(audit.rev, 1);
  assert.equal(audit.at, new Date(NOW).toISOString());
  assert.ok(Array.isArray(audit.changed) && audit.changed.includes('endpoint'));
  assert.ok(Array.isArray(audit.changed) && audit.changed.includes('modelId'));

  const entries = await readdir(root);
  assert.equal(
    entries.some((entry) => entry.includes('.tmp-') || entry === '.config.lock'),
    false,
    `atomic write must leave no temp/lock files: ${entries.join(', ')}`,
  );
  assert.deepEqual(await authority.read(), view);
});

test('凭据引用：View 只暴露 hasKey 与来源，密钥与引用不进 View/审计', async (t) => {
  const root = await tempRoot(t);
  const secret = 'sk-SECRET-VALUE-MUST-NOT-LEAK';
  const authority = authorityOf(root);
  const view = await authority.save(0, {
    endpoint: { baseUrl: 'https://a.example/v1' },
    apiKey: secret,
  });
  assert.equal(view.hasKey, true);
  assert.equal(view.credentialSource, 'vault');
  assert.equal(JSON.stringify(view).includes(secret), false);
  assert.equal(JSON.stringify(view).includes('credentialRef'), false);

  const stored = await readFile(path.join(root, SETTINGS_FILE), 'utf8');
  assert.equal(stored.includes(secret), false);
  assert.match(stored, /"credentialRef": "capy:v1:/);
  const audit = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
  assert.equal(audit.includes(secret), false);
  assert.equal(audit.includes('capy:v1:'), false);
});

test('v1 显式迁移：忽略旧预算、保留语言和显示名，原子写回 v2', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, SETTINGS_FILE);
  await writeFile(
    file,
    `${JSON.stringify({
      schemaVersion: 1,
      modelProfileName: '本地模型',
      defaultBudget: { maxSteps: 9, maxDurationMs: 60_000, maxTokens: 50_000 },
      language: 'zh-CN',
      updatedAt: '2026-01-02T03:04:05.000Z',
    })}\n`,
    'utf8',
  );
  const view = await authorityOf(root).read();
  assert.equal(view.rev, 1);
  assert.equal(view.modelProfileName, '本地模型');
  assert.equal(view.language, 'zh-CN');
  assert.equal('defaultBudget' in view, false);
  const migrated = await readJson(file);
  assert.equal('defaultBudget' in migrated, false);
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.rev, 1);
  assert.equal(migrated.modelProfileName, '本地模型');
  assert.equal(JSON.stringify(migrated).includes('credentialRef'), false);
});

test('旧 v2 读取忽略失效预算；下次写入只保存现用配置', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, SETTINGS_FILE);
  const legacy = {
    schemaVersion: 2,
    rev: 4,
    language: 'zh-CN',
    endpoint: { id: 'legacy-id', baseUrl: 'https://example.test/custom/v1' },
    modelId: 'vision-local',
    selection: 'pinned',
    limits: { contextWindowTokens: 8192, maxOutputTokens: 1024 },
    defaultBudget: 'not a live setting',
    permissionMode: 'ask',
    rules: [],
    updatedAt: '2026-01-02T03:04:05.000Z',
  };
  const original = JSON.stringify(legacy);
  await writeFile(file, original);
  const authority = authorityOf(root);
  const view = await authority.read();
  assert.equal(view.rev, 4);
  assert.equal('defaultBudget' in view, false);
  assert.deepEqual(view.endpoint, legacy.endpoint);
  assert.deepEqual(view.limits, legacy.limits);
  assert.equal(await readFile(file, 'utf8'), original);

  const updated = await authority.save(4, { modelId: 'text-local' });
  assert.equal(updated.rev, 5);
  const { defaultBudget: _obsolete, ...live } = legacy;
  assert.deepEqual(await readJson(file), {
    ...live,
    rev: 5,
    modelId: 'text-local',
    updatedAt: new Date(NOW).toISOString(),
  });
});

test('未知版本只读隔离：拒绝且不覆盖原文件', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, SETTINGS_FILE);
  const original = '{"schemaVersion":3,"future":true}\n';
  await writeFile(file, original, 'utf8');
  await assert.rejects(
    () => authorityOf(root).read(),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
  );
  assert.equal(await readFile(file, 'utf8'), original);
});

test('坏 settings.json 读取与写入都拒绝，且不覆盖原文件', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, SETTINGS_FILE);
  const broken = '{"schemaVersion":2}\n';
  await writeFile(file, broken, 'utf8');
  const authority = authorityOf(root);
  for (const call of [() => authority.read(), () => authority.save(0, { language: 'zh-CN' })]) {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      return true;
    });
  }
  assert.equal(await readFile(file, 'utf8'), broken);
});

test('非法字段拒绝且不改文件：凭据引用、内部端点 ID、旧预算均不可写', async (t) => {
  const root = await tempRoot(t);
  const authority = authorityOf(root);
  await authority.save(0, { modelProfileName: '本地模型' });
  const before = await readFile(path.join(root, SETTINGS_FILE), 'utf8');
  const auditBefore = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');

  const invalidPatches: unknown[] = [
    { credentialRef: 'capy:v1:deadbeef' },
    { endpoint: { id: 'external-id', baseUrl: 'https://example.test/v1' } },
    { defaultBudget: { maxSteps: 20, maxDurationMs: 900_000, maxTokens: 100_000 } },
    { endpoint: { baseUrl: 'http://192.168.1.1:8080/v1' } },
  ];
  for (const patch of invalidPatches) {
    await assert.rejects(
      () => authority.save(1, patch as Parameters<typeof authority.save>[1]),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
    );
  }
  assert.equal(await readFile(path.join(root, SETTINGS_FILE), 'utf8'), before);
  assert.equal(await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8'), auditBefore);
});

test('旧版 SettingsStore 兼容门面：读写 v2 文件并保留旧字段', async (t) => {
  const root = await tempRoot(t);
  const store = new SettingsStore(root, { clock, actor: 'gui' });
  const initial = await store.get();
  assert.deepEqual(initial, DEFAULT_SETTINGS);

  const view = await store.set({
    modelProfileName: '本地模型',
    language: 'zh-CN',
  });
  assert.deepEqual(view, { modelProfileName: '本地模型', language: 'zh-CN' });

  const stored = await readJson(path.join(root, SETTINGS_FILE));
  assert.equal(stored.schemaVersion, 2);
  assert.equal(stored.rev, 1);
  assert.equal(stored.modelProfileName, '本地模型');

  const audit = JSON.parse(
    (await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8')).trim().split('\n')[0] ?? '{}',
  ) as Record<string, unknown>;
  assert.equal(audit.who, 'gui');
  assert.equal(audit.schemaVersion, 2);
  assert.deepEqual(audit.changed, ['modelProfileName']);

  await assert.rejects(
    () => store.set({}),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});

test('崩溃残留的配置锁（死 pid）立即回收，不等 stale 超时', async (t) => {
  const root = await tempRoot(t);
  const dead = spawnSync(process.execPath, ['-e', '']);
  assert.ok(typeof dead.pid === 'number' && dead.pid > 0);
  await writeFile(
    path.join(root, SETTINGS_LOCK_FILE),
    `${JSON.stringify({ token: 'crashed-owner', pid: dead.pid, at: Date.now() })}\n`,
    'utf8',
  );
  const store = new SettingsStore(root, { clock, actor: 'gui' });
  const startedAt = Date.now();
  const view = await store.set({ language: 'zh-CN' });
  assert.deepEqual(view, { language: 'zh-CN' });
  assert.ok(
    Date.now() - startedAt < 4_000,
    'dead-owner lock must not wait out the acquire timeout',
  );
  const entries = await readdir(root);
  assert.equal(entries.includes(SETTINGS_LOCK_FILE), false);
});
