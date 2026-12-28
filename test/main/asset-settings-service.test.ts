import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { z } from 'zod';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { SETTINGS_AUDIT_FILE } from '../../src/core/store/settings-store.js';
import { createRouter } from '../../src/main/ipc/router.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import { RealGuiService } from '../../src/main/services/real-service.js';

/**
 * asset/settings 通道的主进程落点（TRD §3.12、§9.4）。
 *
 * 真实服务用真实临时数据根与真实资产库；断言 GUI 只拿到元数据/文件清单，
 * 设置写有审计，演示模式明确拒绝写而不伪造。
 */

const SINK: EventSink = { runEvent: () => undefined, capabilityEvent: () => undefined };
const CLOCK = { now: () => 1_767_000_000_000 };

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-asset-settings-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function seededStore(root: string): Promise<AssetStore> {
  const store = new AssetStore(root);
  await store.save({
    id: 'skill.quest',
    version: '1.0.0',
    kind: 'skill',
    files: [{ path: 'SKILL.md', data: '# 领取每日奖励\n' }],
  });
  await store.publish('skill.quest', '1.0.0');
  await store.save({
    id: 'skill.quest',
    version: '1.1.0',
    kind: 'skill',
    files: [{ path: 'SKILL.md', data: '# 第二版\n' }],
  });
  await store.save({
    id: 'workflow.daily',
    version: '0.1.0',
    kind: 'workflow',
    files: [{ path: 'workflow.json', data: '{"id":"workflow.daily"}\n' }],
  });
  return store;
}

function service(root: string): RealGuiService {
  return new RealGuiService({ sink: SINK, dataRoot: root, clock: CLOCK });
}

test('asset:list 只返回元数据，kind/query 过滤生效', async (t) => {
  const root = await tempRoot(t);
  await seededStore(root);
  const gui = service(root);
  try {
    const all = await gui.listAssets({});
    assert.deepEqual(
      all.map((entry) => entry.assetId),
      ['skill.quest', 'workflow.daily'],
    );
    const skills = await gui.listAssets({ kind: 'skill' });
    assert.deepEqual(
      skills.map((entry) => entry.assetId),
      ['skill.quest'],
    );
    const queried = await gui.listAssets({ query: 'daily' });
    assert.deepEqual(
      queried.map((entry) => entry.assetId),
      ['workflow.daily'],
    );
    const skill = skills[0];
    assert.ok(skill !== undefined);
    assert.equal(skill.currentVersion, '1.0.0');
    assert.equal(skill.currentStatus, 'published');
    assert.deepEqual(
      skill.versions.map((entry) => [entry.version, entry.status]),
      [
        ['1.0.0', 'published'],
        ['1.1.0', 'candidate'],
      ],
    );
    assert.equal(skill.versions[0]?.publishedAt !== undefined, true);
    assert.equal(JSON.stringify(all).includes('# 领取每日奖励'), false);
  } finally {
    await gui.dispose();
  }
});

test('asset:get 返回文件清单（path/sha256/bytes），绝不返回内容', async (t) => {
  const root = await tempRoot(t);
  await seededStore(root);
  const gui = service(root);
  try {
    const view = await gui.getAsset({ assetId: 'skill.quest' });
    assert.equal(view.version, '1.0.0');
    assert.equal(view.status, 'published');
    assert.equal(view.currentVersion, '1.0.0');
    assert.deepEqual(
      view.files.map((file) => file.path),
      ['SKILL.md'],
    );
    assert.match(view.files[0]?.sha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(view.files[0]?.bytes, Buffer.byteLength('# 领取每日奖励\n'));
    assert.equal(JSON.stringify(view).includes('领取每日奖励'), false);

    const candidate = await gui.getAsset({ assetId: 'skill.quest', version: '1.1.0' });
    assert.equal(candidate.status, 'candidate');
    assert.equal(candidate.currentVersion, '1.0.0');
  } finally {
    await gui.dispose();
  }
});

test('asset:get / asset:versions 对不存在的资产报 STORE_VERSION_NOT_FOUND', async (t) => {
  const root = await tempRoot(t);
  const gui = service(root);
  try {
    await assert.rejects(
      () => gui.getAsset({ assetId: 'skill.missing' }),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
    );
    await assert.rejects(
      () => gui.assetVersions({ assetId: 'skill.missing' }),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
    );
  } finally {
    await gui.dispose();
  }
});

test('asset:versions 按版本列 status 与 publishedAt', async (t) => {
  const root = await tempRoot(t);
  await seededStore(root);
  const gui = service(root);
  try {
    const versions = await gui.assetVersions({ assetId: 'skill.quest' });
    assert.deepEqual(
      versions.map((entry) => [entry.version, entry.status]),
      [
        ['1.0.0', 'published'],
        ['1.1.0', 'candidate'],
      ],
    );
    assert.ok(versions[0]?.publishedAt !== undefined);
    assert.equal(versions[1]?.publishedAt, undefined);
  } finally {
    await gui.dispose();
  }
});

test('settings get/set：默认值、写入与 gui 审计', async (t) => {
  const root = await tempRoot(t);
  const gui = service(root);
  try {
    const initial = await gui.getSettings({});
    assert.equal(initial.language, 'zh-CN');

    const updated = await gui.setSettings({
      modelProfileName: '本地模型',
    });
    assert.equal(updated.modelProfileName, '本地模型');

    const audit = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
    assert.match(audit, /"who":"gui"/);
    assert.match(audit, /"changed":\["modelProfileName"\]/);
  } finally {
    await gui.dispose();
  }
});

test('路由：非法 kind 在入口被拒，演示服务明确拒绝 settings 写', async () => {
  const demo = new DemoGuiService(SINK);
  const router = createRouter({ service: demo, register: () => undefined, log: () => undefined });

  const envelope = z.object({
    ok: z.boolean(),
    code: z.string().optional(),
    message: z.string().optional(),
    data: z.unknown().optional(),
  });
  const dispatch = async (channel: string, payload: unknown) =>
    envelope.parse(await router.dispatch(channel, { requestId: 'r', payload }));

  const badKind = await dispatch('capyagent:asset:list', { kind: 'profile' });
  assert.equal(badKind.ok, false);
  assert.equal(badKind.code, ERROR.IPC_PAYLOAD_INVALID);

  assert.equal((await dispatch('capyagent:asset:list', {})).ok, true);

  const written = await dispatch('capyagent:settings:set', { language: 'zh-CN' });
  assert.equal(written.ok, false);
  assert.equal(written.code, ERROR.CONTRACT_PARAM_INVALID);
  assert.match(written.message ?? '', /演示模式/);

  assert.equal((await dispatch('capyagent:settings:get', {})).ok, true);
});
