import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assetSummarySchema,
  assetViewSchema,
  IPC_INVOKE_CHANNELS,
  parseInvokeRequest,
  settingsUpdateSchema,
  settingsViewSchema,
} from '../../src/contracts/ipc.js';

/**
 * TRD §3.12 的 asset 只读通道与 settings 读写通道。
 *
 * 契约层断言：通道在白名单内、请求严格、AssetView 只含元数据/文件清单且拒绝
 * 文件内容字段、settings 写请求不接受密钥类字段。
 */

const HASH = 'a'.repeat(64);
const AT = '2026-12-10T10:00:00.000Z';

test('asset 与 settings 通道都在 invoke 白名单内', () => {
  for (const channel of [
    'capyagent:asset:list',
    'capyagent:asset:get',
    'capyagent:asset:versions',
    'capyagent:settings:get',
    'capyagent:settings:set',
  ]) {
    assert.ok(Object.hasOwn(IPC_INVOKE_CHANNELS, channel), `missing channel: ${channel}`);
  }
});

test('asset:list 只接受 workflow|skill 过滤与可选 query', () => {
  const ok = parseInvokeRequest('capyagent:asset:list', { kind: 'workflow', query: 'quest' });
  assert.equal(ok.ok, true);
  assert.equal(parseInvokeRequest('capyagent:asset:list', {}).ok, true);
  // profile 不在通道过滤范围内（TRD §3.12）。
  assert.equal(parseInvokeRequest('capyagent:asset:list', { kind: 'profile' }).ok, false);
  assert.equal(parseInvokeRequest('capyagent:asset:list', { kind: 'skill', extra: 1 }).ok, false);
  assert.equal(parseInvokeRequest('capyagent:asset:list', { query: '' }).ok, false);
});

test('asset:get 必须带 assetId，version 可选', () => {
  assert.equal(parseInvokeRequest('capyagent:asset:get', { assetId: 'skill.a' }).ok, true);
  assert.equal(
    parseInvokeRequest('capyagent:asset:get', { assetId: 'skill.a', version: '1.0.0' }).ok,
    true,
  );
  assert.equal(parseInvokeRequest('capyagent:asset:get', { version: '1.0.0' }).ok, false);
  assert.equal(
    parseInvokeRequest('capyagent:asset:get', { assetId: 'skill.a', data: 'x' }).ok,
    false,
  );
});

test('asset:versions 必须带 assetId', () => {
  assert.equal(parseInvokeRequest('capyagent:asset:versions', { assetId: 'skill.a' }).ok, true);
  assert.equal(parseInvokeRequest('capyagent:asset:versions', {}).ok, false);
});

test('AssetView 只含元数据与文件清单，拒绝文件内容字段', () => {
  const view = {
    assetId: 'skill.a',
    kind: 'skill',
    version: '1.0.0',
    contentHash: HASH,
    createdAt: AT,
    status: 'published',
    currentVersion: '1.0.0',
    files: [{ path: 'SKILL.md', sha256: HASH, bytes: 12 }],
    publishBlockers: [],
  };
  assert.equal(assetViewSchema.safeParse(view).success, true);
  assert.equal(
    assetViewSchema.safeParse({
      ...view,
      files: [{ path: 'SKILL.md', sha256: HASH, bytes: 12, data: '# secret body' }],
    }).success,
    false,
  );
  assert.equal(assetViewSchema.safeParse({ ...view, body: 'not allowed' }).success, false);
});

test('AssetSummary 版本项带 status 与可选 publishedAt', () => {
  const summary = {
    assetId: 'skill.a',
    kind: 'skill',
    currentVersion: '1.0.0',
    currentStatus: 'published',
    versions: [
      { version: '1.0.0', contentHash: HASH, createdAt: AT, status: 'published', publishedAt: AT },
      { version: '1.1.0', contentHash: HASH, createdAt: AT, status: 'candidate' },
    ],
    updatedAt: AT,
  };
  assert.equal(assetSummarySchema.safeParse(summary).success, true);
  assert.equal(
    assetSummarySchema.safeParse({
      ...summary,
      versions: [{ version: '1.0.0', contentHash: HASH, createdAt: AT, status: 'bogus' }],
    }).success,
    false,
  );
});

test('settings:get 只接受空载荷', () => {
  assert.equal(parseInvokeRequest('capyagent:settings:get', {}).ok, true);
  assert.equal(parseInvokeRequest('capyagent:settings:get', { path: '/etc/passwd' }).ok, false);
});

test('settings:set 只接受非敏感字段，拒绝密钥类字段与空更新', () => {
  assert.equal(
    settingsUpdateSchema.safeParse({ modelProfileName: '本地模型', language: 'zh-CN' }).success,
    true,
  );
  assert.equal(settingsUpdateSchema.safeParse({}).success, false);
  assert.equal(settingsUpdateSchema.safeParse({ apiKey: 'sk-SECRET' }).success, false);
  assert.equal(settingsUpdateSchema.safeParse({ defaultBudget: { maxSteps: 1 } }).success, false);
  assert.equal(settingsUpdateSchema.safeParse({ language: 'en-US' }).success, false);
  assert.equal(
    parseInvokeRequest('capyagent:settings:set', { dataRoot: 'C:/tmp', language: 'zh-CN' }).ok,
    false,
  );
});

test('SettingsView 形状：模型档案名称可选，语言必填', () => {
  assert.equal(settingsViewSchema.safeParse({ language: 'zh-CN' }).success, true);
  assert.equal(
    settingsViewSchema.safeParse({
      modelProfileName: '本地模型',
      language: 'zh-CN',
    }).success,
    true,
  );
  assert.equal(settingsViewSchema.safeParse({}).success, false);
  assert.equal(settingsViewSchema.safeParse({ language: 'zh-CN', apiKey: 'sk' }).success, false);
});
