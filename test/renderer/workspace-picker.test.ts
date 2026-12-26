import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  WorkspacePicker,
  type WorkspacePickerProps,
} from '../../src/renderer/components/WorkspacePicker.js';

/**
 * 工作区选择（PRD §11.1 / Issue #44）：输入或选择目录；未通过校验时明确说明
 * 原因，提交入口因此保持禁用。
 */

function props(overrides: Partial<WorkspacePickerProps> = {}): WorkspacePickerProps {
  return {
    path: '',
    status: 'idle',
    reason: undefined,
    message: undefined,
    onPath: () => undefined,
    onCheck: () => undefined,
    onChoose: () => undefined,
    ...overrides,
  };
}

test('空路径可直接聊天，需要读写项目时再选择目录', () => {
  const html = renderToStaticMarkup(WorkspacePicker(props()));
  assert.match(html, /工作区/);
  assert.match(html, /选择目录/);
  assert.match(html, /直接聊天/);
});

test('四种失败原因各自显示中文说明', () => {
  for (const [reason, text] of [
    ['not_absolute', '请输入绝对路径'],
    ['missing', '目录不存在'],
    ['not_directory', '路径不是文件夹'],
    ['not_writable', '目录不可写'],
  ] as const) {
    const html = renderToStaticMarkup(
      WorkspacePicker(props({ path: 'C:/x', status: 'error', reason })),
    );
    assert.match(html, new RegExp(text));
  }
});

test('校验中与可用状态', () => {
  const checking = renderToStaticMarkup(
    WorkspacePicker(props({ path: 'C:/projects/capyagent', status: 'checking' })),
  );
  assert.match(checking, /正在校验/);

  const ready = renderToStaticMarkup(
    WorkspacePicker(props({ path: 'C:/projects/capyagent', status: 'ready' })),
  );
  assert.match(ready, /可用/);
  assert.match(ready, /data-tone="ready"/);
});
