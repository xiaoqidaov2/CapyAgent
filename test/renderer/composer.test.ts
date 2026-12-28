import './dom-setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement, type ReactElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Composer, type ComposerProps } from '../../src/renderer/components/Composer.js';
import { WorkspacePicker } from '../../src/renderer/components/WorkspacePicker.js';
import { clickElement, renderUi } from './dom.js';

/**
 * 输入区模式切换（设计规范 §3.2）：探索/录制/复跑/工作四种模式都已接线；
 * 运行中 locked 或录制中时全部禁用。
 */

function props(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    mode: 'explore',
    onModeChange: () => undefined,
    locked: false,
    running: false,
    recording: false,
    unbound: false,
    draft: '打一局杀戮尖塔 2',
    onDraft: () => undefined,
    onSubmit: () => undefined,
    onStop: () => undefined,
    rerunSelected: false,
    workReady: true,
    blockedHint: undefined,
    picker: undefined,
    ...overrides,
  };
}

function ComposerModeHarness(input: { changes: string[] }): ReactElement {
  const [mode, setMode] = useState<ComposerProps['mode']>('explore');
  return createElement(
    Composer,
    props({
      mode,
      onModeChange: (next) => {
        input.changes.push(next);
        setMode(next);
      },
    }),
  );
}

function modeButton(html: string, label: string): string {
  const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert.ok(match, `找不到模式按钮 ${label}`);
  return match[0];
}

test('四种模式都可点，且不再标注未接线', () => {
  const html = renderToStaticMarkup(Composer(props()));

  const explore = modeButton(html, '探索');
  assert.doesNotMatch(explore, /disabled=""/);
  assert.match(explore, /模型决策，产出 Trace 与 Candidate/);

  const record = modeButton(html, '录制');
  assert.doesNotMatch(record, /disabled=""/);
  assert.match(record, /你操作，系统记录结构化动作/);

  const rerun = modeButton(html, '复跑');
  assert.doesNotMatch(rerun, /disabled=""/);
  assert.match(rerun, /按已发布 Workflow 执行/);

  const work = modeButton(html, '工作');
  assert.doesNotMatch(work, /disabled=""/);
  assert.match(work, /在本地工作区连续多轮完成任务/);

  assert.doesNotMatch(html, /未接线/);
  assert.doesNotMatch(html, /data-unwired/);
});

test('运行中锁定时四种模式全部禁用', () => {
  const html = renderToStaticMarkup(Composer(props({ locked: true, running: true })));

  for (const label of ['探索', '录制', '复跑', '工作']) {
    assert.match(modeButton(html, label), /disabled=""/);
  }
});

test('录制中锁定模式与发送，避免同时开第二个目标', () => {
  const html = renderToStaticMarkup(Composer(props({ recording: true, mode: 'record' })));

  for (const label of ['探索', '录制', '复跑', '工作']) {
    assert.match(modeButton(html, label), /disabled=""/);
  }
  assert.match(html, /录制中/);
  assert.match(html, /disabled=""/);
});

test('复跑未选 Workflow 时禁用提交并给中文说明；选中后可提交空草稿', () => {
  const blocked = renderToStaticMarkup(
    Composer(
      props({
        mode: 'rerun',
        draft: '',
        rerunSelected: false,
        blockedHint: '先选择一个已发布的 Workflow',
      }),
    ),
  );
  assert.match(blocked, /disabled=""/);
  assert.match(blocked, /先选择一个已发布的 Workflow/);

  const ready = renderToStaticMarkup(
    Composer(props({ mode: 'rerun', draft: '', rerunSelected: true })),
  );
  const submit = ready.match(/<button[^>]*data-variant="primary"[^>]*>([^<]*)<\/button>/);
  assert.ok(submit, '找不到发送按钮');
  assert.doesNotMatch(submit[0], /disabled=""/);
  assert.equal(submit[1], '开始复跑');
});

test('录制模式发送按钮文案是开始录制', () => {
  const html = renderToStaticMarkup(Composer(props({ mode: 'record' })));
  assert.match(html, /开始录制/);
});

test('工作模式：未校验工作区时禁用提交，就绪后按「开始工作」提交', () => {
  const blocked = renderToStaticMarkup(
    Composer(props({ mode: 'work', draft: '修好失败的测试', workReady: false })),
  );
  assert.match(blocked, /描述你想做的事/);
  assert.match(blocked, /开始工作/);
  assert.match(blocked, /<button[^>]*data-variant="primary"[^>]*disabled=""/);
  assert.match(blocked, /无需预先绑定窗口/);

  const ready = renderToStaticMarkup(
    Composer(props({ mode: 'work', draft: '修好失败的测试', workReady: true })),
  );
  const submit = ready.match(/<button[^>]*data-variant="primary"[^>]*>([^<]*)<\/button>/);
  assert.ok(submit, '找不到发送按钮');
  assert.doesNotMatch(submit[0], /disabled=""/);
  assert.equal(submit[1], '开始工作');
});

test('发送按钮是表单提交按钮：点击和 Enter 走同一条提交路径', () => {
  const html = renderToStaticMarkup(Composer(props()));
  const submit = html.match(/<button[^>]*data-variant="primary"[^>]*>/);
  assert.ok(submit, '找不到发送按钮');
  assert.match(submit[0], /type="submit"/);
});

test('模式按窗口任务与本地任务分组，探索/录制/复跑在窗口任务，工作在本地任务', () => {
  const html = renderToStaticMarkup(Composer(props()));
  assert.match(html, /窗口任务/);
  assert.match(html, /本地任务/);
  const windowGroup = html.match(/data-mode-group="window"[\s\S]*?(?=data-mode-group="local")/);
  const localGroup = html.match(/data-mode-group="local"[\s\S]*$/);
  assert.ok(windowGroup, '找不到窗口任务分组');
  assert.ok(localGroup, '找不到本地任务分组');
  assert.match(windowGroup[0], />探索<\/button>/);
  assert.match(windowGroup[0], />录制<\/button>/);
  assert.match(windowGroup[0], />复跑<\/button>/);
  assert.doesNotMatch(windowGroup[0], />工作<\/button>/);
  assert.match(localGroup[0], />工作<\/button>/);
  assert.doesNotMatch(localGroup[0], />探索<\/button>/);
});

test('work 模式隐藏窗口未绑定提示，只展示工作区上下文，并保持工作提交回调', async () => {
  const html = renderToStaticMarkup(
    Composer(
      props({
        mode: 'work',
        unbound: true,
        draft: '修好失败的测试',
        workReady: true,
        picker: createElement(WorkspacePicker, {
          path: 'C:/repo',
          status: 'ready',
          reason: undefined,
          message: undefined,
          onPath: () => undefined,
          onCheck: () => undefined,
          onChoose: () => undefined,
        }),
      }),
    ),
  );
  assert.doesNotMatch(html, /请先在右栏选择游戏窗口/);
  assert.match(html, /workspace-picker/);
  assert.match(html, /C:\/repo/);
  assert.match(html, /工作区/);
  const submit = html.match(/<button[^>]*data-variant="primary"[^>]*>([^<]*)<\/button>/);
  assert.ok(submit, '找不到发送按钮');
  assert.doesNotMatch(submit[0], /disabled=""/);
  assert.equal(submit[1], '开始工作');

  let submitted: string | undefined;
  const mounted = await renderUi(
    createElement(
      Composer,
      props({
        mode: 'work',
        unbound: true,
        draft: '修好失败的测试',
        workReady: true,
        onSubmit: (text) => {
          submitted = text;
        },
      }),
    ),
  );
  try {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (entry) => entry.textContent?.trim() === '开始工作',
    );
    assert.notEqual(button, undefined);
    await clickElement(button as HTMLButtonElement);
    assert.equal(submitted, '修好失败的测试');
  } finally {
    await mounted.unmount();
  }
});

test('运行中把输入与主按钮改为纠正语义，并保留停止运行入口', () => {
  const html = renderToStaticMarkup(
    Composer(props({ mode: 'explore', locked: true, running: true, draft: '' })),
  );
  const textarea = html.match(/<textarea[^>]*>/);
  assert.ok(textarea, '找不到输入框');
  assert.match(textarea[0], /aria-label="输入纠正"/);
  assert.match(textarea[0], /placeholder="输入纠正/);
  assert.match(html, /发送纠正/);
  assert.match(html, /停止运行/);
  assert.doesNotMatch(html, /aria-label="发送纠正"/);
});

test('窗口任务与本地任务两组共享同一个模式回调', async () => {
  const changes: string[] = [];
  const mounted = await renderUi(createElement(ComposerModeHarness, { changes }));
  try {
    const buttonByLabel = (label: string): HTMLButtonElement => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (entry) => entry.textContent?.trim() === label,
      );
      assert.notEqual(found, undefined, `找不到模式按钮 ${label}`);
      return found as HTMLButtonElement;
    };
    await clickElement(buttonByLabel('工作'));
    await clickElement(buttonByLabel('探索'));
    assert.deepEqual(changes, ['work', 'explore']);
  } finally {
    await mounted.unmount();
  }
});

test('输入框旁的模型小下拉显示当前模型并回传切换', async () => {
  const changes: string[] = [];
  const mounted = await renderUi(
    createElement(
      Composer,
      props({
        modelOptions: [{ id: 'model-a' }, { id: 'model-b', recommended: true }],
        selectedModelId: 'model-a',
        onModelChange: (id) => changes.push(id),
      }),
    ),
  );
  try {
    const select = document.querySelector<HTMLSelectElement>('select.composer-model-select');
    assert.ok(select, '找不到模型下拉');
    assert.equal(select.getAttribute('aria-label'), '切换模型');
    assert.equal(select.value, 'model-a');
    assert.equal(select.options.length, 2);
    assert.match(select.options[1]?.textContent ?? '', /model-b（推荐）/);
    await act(async () => {
      select.value = 'model-b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.deepEqual(changes, ['model-b']);
  } finally {
    await mounted.unmount();
  }
});

test('未配置模型时输入框旁给出模型接入入口', async () => {
  let opened = 0;
  const mounted = await renderUi(
    createElement(
      Composer,
      props({
        onOpenModelPage: () => (opened += 1),
      }),
    ),
  );
  try {
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (entry) => entry.textContent?.trim() === '接入模型',
    );
    assert.notEqual(button, undefined);
    await clickElement(button as HTMLButtonElement);
    assert.equal(opened, 1);
  } finally {
    await mounted.unmount();
  }
});
