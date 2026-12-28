import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AssetSummary, AssetVersionSummary } from '../../src/contracts/ipc.js';
import { WorkflowPicker } from '../../src/renderer/components/WorkflowPicker.js';
import {
  buildGoalSubmitRequest,
  selectPublishedWorkflows,
  type WorkflowChoice,
} from '../../src/renderer/state/rerun-workflows.js';

/**
 * 复跑选择器：只列「当前版本且已发布」的 Workflow；哈希取 `asset:versions` 的权威行；
 * 提交载荷必须带 workflowRef，不能带 explore 的模型预算。
 */

function version(
  version: string,
  contentHash: string,
  status: AssetVersionSummary['status'],
): AssetVersionSummary {
  return { version, contentHash, status, createdAt: '2026-12-10T00:00:00.000Z' };
}

function asset(overrides: Partial<AssetSummary> = {}): AssetSummary {
  return {
    assetId: 'daily-reward',
    kind: 'workflow',
    currentVersion: '1.2.0',
    currentStatus: 'published',
    versions: [version('1.2.0', `sha256:${'a'.repeat(64)}`, 'published')],
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

test('只保留当前版本已发布的 Workflow', () => {
  const published = asset();
  const stale = asset({
    assetId: 'stale-one',
    currentStatus: 'stale',
    versions: [version('1.0.0', HASH_B, 'stale')],
  });
  const candidate = asset({
    assetId: 'candidate-one',
    currentStatus: 'candidate',
    versions: [version('0.3.0', HASH_B, 'candidate')],
  });
  const noPointer = asset({ assetId: 'no-pointer', currentVersion: undefined });
  const notWorkflow = asset({ assetId: 'a-skill', kind: 'skill' });

  const choices = selectPublishedWorkflows([published, stale, candidate, noPointer, notWorkflow], {
    'daily-reward': [version('1.2.0', HASH_A, 'published')],
    'stale-one': [version('1.0.0', HASH_B, 'stale')],
    'candidate-one': [version('0.3.0', HASH_B, 'candidate')],
  });
  assert.deepEqual(choices, [
    {
      assetId: 'daily-reward',
      version: '1.2.0',
      contentHash: HASH_A,
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
  ]);
});

test('摘要说 published 但没有版本行时不列出，绝不回退摘要旧状态', () => {
  const choices = selectPublishedWorkflows([asset()], {});
  assert.deepEqual(choices, []);
});

test('当前指针指向的版本不是 published 时不列入', () => {
  const choices = selectPublishedWorkflows(
    [
      asset({
        versions: [version('1.2.0', HASH_A, 'published'), version('1.3.0', HASH_B, 'candidate')],
        currentVersion: '1.3.0',
      }),
    ],
    { 'daily-reward': [version('1.3.0', HASH_B, 'candidate')] },
  );
  assert.deepEqual(choices, []);
});

test('哈希与状态以 asset:versions 的权威行为准，不用摘要里的旧行', () => {
  const choices = selectPublishedWorkflows(
    [asset({ versions: [version('1.2.0', HASH_A, 'candidate')] })],
    { 'daily-reward': [version('1.2.0', HASH_B, 'published')] },
  );
  assert.deepEqual(choices, [
    {
      assetId: 'daily-reward',
      version: '1.2.0',
      contentHash: HASH_B,
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
  ]);

  const stillCandidate = selectPublishedWorkflows([asset()], {
    'daily-reward': [version('1.2.0', HASH_A, 'candidate')],
  });
  assert.deepEqual(stillCandidate, []);
});

test('列表按更新时间倒序，固定顺序便于选中', () => {
  const choices = selectPublishedWorkflows(
    [
      asset({ assetId: 'older', updatedAt: '2026-12-01T00:00:00.000Z' }),
      asset({ assetId: 'newer', updatedAt: '2026-12-09T00:00:00.000Z' }),
    ],
    {
      older: [version('1.2.0', HASH_A, 'published')],
      newer: [version('1.2.0', HASH_B, 'published')],
    },
  );
  assert.deepEqual(
    choices.map((choice) => choice.assetId),
    ['newer', 'older'],
  );
});

test('rerun 提交载荷带 workflowRef，explore 直接提交目标', () => {
  const choice: WorkflowChoice = {
    assetId: 'daily-reward',
    version: '1.2.0',
    contentHash: HASH_A,
    updatedAt: '2026-12-10T00:00:00.000Z',
  };
  const payload = buildGoalSubmitRequest({
    text: '复跑 每日奖励',
    mode: 'rerun',
    workflowRef: choice,
  });

  assert.deepEqual(payload, {
    text: '复跑 每日奖励',
    mode: 'rerun',
    workflowRef: { id: 'daily-reward', version: '1.2.0', contentHash: HASH_A },
  });

  const explore = buildGoalSubmitRequest({
    text: '打一局',
    mode: 'explore',
  });
  assert.deepEqual(explore, { text: '打一局', mode: 'explore' });
});

test('work 提交带工作区路径与会话 id，不带窗口字段或模型预算', () => {
  const payload = buildGoalSubmitRequest({
    text: '第二轮：跑 npm test',
    mode: 'work',
    workspaceRoot: 'C:/projects/capyagent',
    sessionId: 'ses-work',
  });

  assert.deepEqual(payload, {
    text: '第二轮：跑 npm test',
    mode: 'work',
    workspaceRoot: 'C:/projects/capyagent',
    sessionId: 'ses-work',
  });
  assert.equal('gameProfileRef' in payload, false);
  assert.equal('windowBindingId' in payload, false);
  assert.equal('budget' in payload, false);
});

test('选择器渲染：加载、空态、错误与服务错误码', () => {
  const loading = renderToStaticMarkup(
    WorkflowPicker({
      status: 'loading',
      choices: [],
      unknownCount: 0,
      selected: undefined,
      error: undefined,
      onSelect: () => undefined,
      onRefresh: () => undefined,
    }),
  );
  assert.match(loading, /正在读取 Workflow/);

  const empty = renderToStaticMarkup(
    WorkflowPicker({
      status: 'ready',
      choices: [],
      unknownCount: 0,
      selected: undefined,
      error: undefined,
      onSelect: () => undefined,
      onRefresh: () => undefined,
    }),
  );
  assert.match(empty, /没有可用 Workflow/);

  const unknown = renderToStaticMarkup(
    WorkflowPicker({
      status: 'ready',
      choices: [],
      unknownCount: 2,
      selected: undefined,
      error: undefined,
      onSelect: () => undefined,
      onRefresh: () => undefined,
    }),
  );
  assert.match(unknown, /2 个 Workflow 的版本状态未知/);
  assert.doesNotMatch(unknown, /没有可用 Workflow/);

  const failed = renderToStaticMarkup(
    WorkflowPicker({
      status: 'error',
      choices: [],
      unknownCount: 0,
      selected: undefined,
      error: { code: 'STORE_VERSION_NOT_FOUND', message: 'Workflow 版本不存在' },
      onSelect: () => undefined,
      onRefresh: () => undefined,
    }),
  );
  assert.match(failed, /STORE_VERSION_NOT_FOUND/);
  assert.match(failed, /Workflow 版本不存在/);
});

test('选择器渲染：每个选项显示 id、版本与短哈希，选中项带 aria-selected', () => {
  const choices: WorkflowChoice[] = [
    { assetId: 'daily-reward', version: '1.2.0', contentHash: HASH_A, updatedAt: 'T' },
    { assetId: 'weekly-boss', version: '0.9.1', contentHash: HASH_B, updatedAt: 'T' },
  ];
  const html = renderToStaticMarkup(
    WorkflowPicker({
      status: 'ready',
      choices,
      unknownCount: 0,
      selected: choices[1],
      error: undefined,
      onSelect: () => undefined,
      onRefresh: () => undefined,
    }),
  );
  assert.match(html, /daily-reward/);
  assert.match(html, /weekly-boss/);
  assert.match(html, /1\.2\.0/);
  assert.match(html, /0\.9\.1/);
  assert.match(html, /aa{8}/);
  assert.equal((html.match(/aria-selected="true"/g) ?? []).length, 1);
});
