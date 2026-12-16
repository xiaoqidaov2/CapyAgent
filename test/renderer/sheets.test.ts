import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AssetSummary,
  AssetVersionSummary,
  LogFileSummary,
  LogReadResponse,
} from '../../src/contracts/ipc.js';
import { AssetSheet, type AssetSheetProps } from '../../src/renderer/components/AssetSheet.js';
import { LogsSheet, type LogsSheetProps } from '../../src/renderer/components/LogsSheet.js';
import { Sheet, type SheetProps } from '../../src/renderer/components/Sheet.js';

/**
 * 资产与日志 Sheet（Issue #42、DESIGN.md §4）。
 *
 * 静态渲染覆盖：加载/失败/空/正常四态、错误带重试、日志只读且没有清空按钮、
 * Sheet 具备 dialog 语义。设置面板由 settings-panel.test.ts 覆盖。
 */

function render<P extends object>(component: FunctionComponent<P>, value: P): string {
  return renderToStaticMarkup(createElement(component, value));
}

const AT = '2026-12-10T10:00:00.000Z';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const ASSETS: readonly AssetSummary[] = [
  {
    assetId: 'workflow.daily',
    kind: 'workflow',
    currentVersion: '2.0.0',
    currentStatus: 'published',
    versions: [],
    updatedAt: AT,
  },
  {
    assetId: 'skill.quest',
    kind: 'skill',
    currentVersion: '1.0.0',
    currentStatus: 'published',
    versions: [],
    updatedAt: AT,
  },
];

const VERSIONS: readonly AssetVersionSummary[] = [
  {
    version: '2.0.0',
    contentHash: HASH_A,
    status: 'published',
    createdAt: AT,
    publishedAt: AT,
  },
  { version: '2.1.0', contentHash: HASH_B, status: 'candidate', createdAt: AT },
];

function assetProps(overrides: Partial<AssetSheetProps> = {}): AssetSheetProps {
  return {
    status: 'ready',
    kind: 'workflow',
    assets: ASSETS,
    error: undefined,
    selectedAsset: ASSETS[0],
    versionsStatus: 'ready',
    versions: VERSIONS,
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

test('Sheet 有 dialog 语义、标题与关闭按钮', () => {
  const html = render(Sheet, {
    titleId: 'probe-sheet-title',
    title: '测试抽屉',
    subtitle: '示例说明',
    closeLabel: '关闭',
    onClose: () => undefined,
    children: '内容',
  } satisfies SheetProps);
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /aria-labelledby="probe-sheet-title"/);
  assert.match(html, /aria-label="关闭"/);
  assert.match(html, /测试抽屉/);
});

test('自动化库列出当前分类的资产、当前版本与版本状态', () => {
  const workflow = render(AssetSheet, assetProps());
  assert.match(workflow, /workflow\.daily/);
  assert.doesNotMatch(workflow, /skill\.quest/);
  assert.match(workflow, /v2\.0\.0/);
  assert.match(workflow, /已发布/);
  assert.match(workflow, /候选版本/);
  assert.match(workflow, /当前/);
  assert.match(workflow, /aaaaaaaaaa/);

  const skill = render(AssetSheet, assetProps({ kind: 'skill' }));
  assert.match(skill, /skill\.quest/);
  assert.doesNotMatch(skill, /workflow\.daily/);
  assert.match(skill, /Workflow/);
  assert.match(skill, /Skill/);
});

test('资产读取失败显示错误与重试，不显示空库文案', () => {
  const html = render(
    AssetSheet,
    assetProps({
      status: 'error',
      assets: [],
      selectedAsset: undefined,
      versionsStatus: 'idle',
      versions: [],
      error: { code: 'IPC_INTERNAL_ERROR', message: 'boom' },
    }),
  );
  assert.match(html, /IPC_INTERNAL_ERROR/);
  assert.match(html, /重试/);
  assert.doesNotMatch(html, /资产库为空/);
});

test('资产库真实为空时显示空态，加载中不冒充空态', () => {
  const loading = render(
    AssetSheet,
    assetProps({
      status: 'loading',
      assets: [],
      selectedAsset: undefined,
      versionsStatus: 'idle',
      versions: [],
    }),
  );
  assert.match(loading, /正在读取资产/);
  assert.doesNotMatch(loading, /资产库为空/);

  const empty = render(
    AssetSheet,
    assetProps({
      status: 'ready',
      assets: [],
      selectedAsset: undefined,
      versionsStatus: 'idle',
      versions: [],
    }),
  );
  assert.match(empty, /资产库为空/);
});

test('版本读取失败保留资产列表并给出重试', () => {
  const html = render(
    AssetSheet,
    assetProps({
      versionsStatus: 'error',
      versions: [],
      versionsError: { code: 'STORE_VERSION_NOT_FOUND', message: 'missing' },
    }),
  );
  assert.match(html, /STORE_VERSION_NOT_FOUND/);
  assert.match(html, /重试/);
  assert.match(html, /workflow\.daily/);
});

const LOG_FILES: readonly LogFileSummary[] = [
  { fileId: 'settings-audit.jsonl', area: 'settings', bytes: 10, modifiedAt: AT },
  { fileId: 'traces/run-1/trace.jsonl', area: 'trace', bytes: 9, modifiedAt: AT },
];

const LOG_READ: LogReadResponse = {
  fileId: 'settings-audit.jsonl',
  area: 'settings',
  lines: ['{"who":"gui"}', '{"who":"cli"}'],
  truncated: true,
  bytes: 10,
  modifiedAt: AT,
};

function logsProps(overrides: Partial<LogsSheetProps> = {}): LogsSheetProps {
  return {
    status: 'ready',
    files: LOG_FILES,
    listError: undefined,
    selectedId: 'settings-audit.jsonl',
    readStatus: 'ready',
    read: LOG_READ,
    readError: undefined,
    onReload: () => undefined,
    onSelect: () => undefined,
    onRetryRead: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

test('日志 Sheet 只读：有文件、正文与截断提示，没有清空按钮', () => {
  const html = render(LogsSheet, logsProps());
  assert.match(html, /settings-audit\.jsonl/);
  assert.match(html, /traces\/run-1\/trace\.jsonl/);
  assert.match(html, /who&quot;:&quot;gui/);
  assert.match(html, /只读/);
  assert.match(html, /仅显示末尾/);
  assert.doesNotMatch(html, />清空</);
  assert.doesNotMatch(html, />删除</);
});

test('日志列表失败显示错误与重试，不显示空列表文案', () => {
  const html = render(
    LogsSheet,
    logsProps({
      status: 'error',
      files: [],
      selectedId: undefined,
      readStatus: 'idle',
      read: undefined,
      listError: { code: 'IPC_INTERNAL_ERROR', message: 'boom' },
    }),
  );
  assert.match(html, /IPC_INTERNAL_ERROR/);
  assert.match(html, /重试/);
  assert.doesNotMatch(html, /没有找到日志或审计文件/);
});

test('日志真实为空与读取失败可区分', () => {
  const empty = render(
    LogsSheet,
    logsProps({
      files: [],
      selectedId: undefined,
      readStatus: 'idle',
      read: undefined,
    }),
  );
  assert.match(empty, /没有找到日志或审计文件/);

  const failed = render(
    LogsSheet,
    logsProps({
      readStatus: 'error',
      read: undefined,
      readError: { code: 'LOG_FILE_TOO_LARGE', message: 'too big' },
    }),
  );
  assert.match(failed, /LOG_FILE_TOO_LARGE/);
  assert.match(failed, /重试/);
});
