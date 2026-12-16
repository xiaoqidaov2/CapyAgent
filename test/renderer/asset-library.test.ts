import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import type { AssetSummary } from '../../src/contracts/ipc.js';
import {
  AssetSheet,
  type AssetLibraryKind,
  type AssetSheetProps,
} from '../../src/renderer/components/AssetSheet.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { clickElement, renderUi, settle } from './dom.js';

const AT = '2026-12-16T10:00:00.000Z';
const HASH = 'a'.repeat(64);

function asset(
  assetId: string,
  kind: 'workflow' | 'skill',
  currentStatus: AssetSummary['currentStatus'],
  currentVersion = '1.0.0',
): AssetSummary {
  return {
    assetId,
    kind,
    currentVersion,
    currentStatus,
    versions: [],
    updatedAt: AT,
  };
}

const ASSETS: readonly AssetSummary[] = [
  asset('workflow.daily', 'workflow', 'published', '2.0.0'),
  asset('workflow.old', 'workflow', 'stale', '1.0.0'),
  asset('skill.quest', 'skill', 'candidate', '0.1.0'),
  asset('skill.archived', 'skill', 'archived', '0.9.0'),
  asset('skill.live', 'skill', 'published', '1.0.0'),
  asset('skill.old', 'skill', 'stale', '0.8.0'),
];

function props(overrides: Partial<AssetSheetProps> = {}): AssetSheetProps {
  return {
    status: 'ready',
    kind: 'workflow',
    assets: ASSETS,
    error: undefined,
    selectedAsset: undefined,
    versionsStatus: 'idle',
    versions: [],
    versionsError: undefined,
    focus: 'assets',
    onKindChange: () => undefined,
    onSelectAsset: () => undefined,
    onReload: () => undefined,
    onReloadVersions: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

function buttonByText(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === label,
  );
  if (found === undefined) throw new Error(`找不到按钮「${label}」`);
  return found;
}

async function setInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(0);
}

async function selectValue(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle(0);
}

test('自动化库顶部可切换 Workflow / Skill，列表按分类展示真实资产', async () => {
  const changes: AssetLibraryKind[] = [];
  const workflow = await renderUi(
    createElement(AssetSheet, props({ onKindChange: (kind) => changes.push(kind) })),
  );
  try {
    assert.match(document.body.textContent ?? '', /Workflow/);
    assert.match(document.body.textContent ?? '', /Skill/);
    assert.match(document.body.textContent ?? '', /workflow\.daily/);
    assert.match(document.body.textContent ?? '', /更新/);
    assert.doesNotMatch(document.body.textContent ?? '', /skill\.quest/);

    await clickElement(buttonByText(T.assetSheet.kinds.skill));
    assert.deepEqual(changes, ['skill']);
  } finally {
    await workflow.unmount();
  }

  const skill = await renderUi(createElement(AssetSheet, props({ kind: 'skill' })));
  try {
    assert.match(document.body.textContent ?? '', /skill\.quest/);
    assert.match(document.body.textContent ?? '', /skill\.live/);
    assert.doesNotMatch(document.body.textContent ?? '', /workflow\.daily/);
  } finally {
    await skill.unmount();
  }
});

test('Skill 资产状态使用资产文案，不展示 Candidate 生命周期或伪造证据数量', async () => {
  const mounted = await renderUi(createElement(AssetSheet, props({ kind: 'skill' })));
  try {
    const text = document.body.textContent ?? '';
    assert.match(text, /候选版本/);
    assert.match(text, /已发布/);
    assert.match(text, /已过期/);
    assert.match(text, /已归档/);
    assert.doesNotMatch(text, /排队中|活跃|已搁置/);
    assert.match(text, /不汇总全部候选或证据数量/);
  } finally {
    await mounted.unmount();
  }
});

test('搜索与状态筛选可过滤当前分类，空结果不伪装成空库', async () => {
  const mounted = await renderUi(createElement(AssetSheet, props()));
  try {
    const search = document.querySelector<HTMLInputElement>('.asset-search');
    assert.ok(search !== null);
    await setInput(search, 'daily');
    assert.match(document.body.textContent ?? '', /workflow\.daily/);
    assert.doesNotMatch(document.body.textContent ?? '', /workflow\.old/);

    await setInput(search, '');
    const filter = document.querySelector<HTMLSelectElement>('.asset-status-filter');
    assert.ok(filter !== null);
    await selectValue(filter, 'stale');
    assert.match(document.body.textContent ?? '', /workflow\.old/);
    assert.doesNotMatch(document.body.textContent ?? '', /workflow\.daily/);

    await setInput(search, 'missing');
    assert.match(document.body.textContent ?? '', new RegExp(T.assetSheet.filteredEmpty));
    assert.doesNotMatch(document.body.textContent ?? '', new RegExp(T.assetSheet.empty));
  } finally {
    await mounted.unmount();
  }
});

test('资产详情摘要显示当前资产状态、当前版本与更新时间，版本仍在右侧', async () => {
  const selected = asset('workflow.daily', 'workflow', 'published', '2.0.0');
  const mounted = await renderUi(
    createElement(
      AssetSheet,
      props({
        selectedAsset: selected,
        versionsStatus: 'ready',
        versions: [
          {
            version: '2.0.0',
            contentHash: HASH,
            status: 'published',
            createdAt: AT,
          },
        ],
      }),
    ),
  );
  try {
    const summary = document.querySelector('.asset-detail-summary');
    assert.ok(summary !== null);
    assert.match(summary.textContent ?? '', /当前资产状态/);
    assert.match(summary.textContent ?? '', /已发布/);
    assert.match(summary.textContent ?? '', /当前版本/);
    assert.match(summary.textContent ?? '', /v2\.0\.0/);
    assert.match(summary.textContent ?? '', /更新时间/);
    assert.match(document.body.textContent ?? '', /aaaaaaaaaa/);
  } finally {
    await mounted.unmount();
  }
});
