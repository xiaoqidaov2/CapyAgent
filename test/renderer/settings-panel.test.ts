import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement, type ReactElement } from 'react';
import type {
  RuntimeConfigGetResponse,
  RuntimeConfigSaveResponse,
  ScheduleSummary,
} from '../../src/contracts/ipc.js';
import {
  SettingsPanel,
  type SettingsPanelProps,
} from '../../src/renderer/components/SettingsPanel.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { clickElement, renderUi, settle } from './dom.js';

const CONFIG: Record<string, unknown> = {
  executable: 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe',
  gameProfilePath: 'C:/CapyAgent/game-profile.json',
  hostIntegrity: 'high',
  recognizer: 'maa',
  taskGoalType: 'custom',
  goalAssertions: [
    {
      kind: 'pixel',
      mode: 'point',
      color: '#7b1b15',
      region: { x: 0, y: 0, width: 1, height: 1 },
      point: { x: 0.05, y: 0.2 },
    },
  ],
  model: { baseUrl: 'https://api.deepseek.com' },
  modelTimeoutMs: 120_000,
  settleMs: 0,
  foreground: false,
};

const RUNTIME: RuntimeConfigGetResponse = {
  path: 'C:/CapyAgent/data/gui-runtime.json',
  exists: true,
  config: CONFIG,
  error: null,
  credential: {
    envDetected: false,
    envNames: [],
    secretsDetected: true,
    hasKey: true,
    credentialSource: 'vault',
  },
  modelSettings: {
    baseUrl: 'https://api.deepseek.com',
    modelId: 'model-a',
    selection: 'pinned',
    contextWindowTokens: 8192,
    maxOutputTokens: 1024,
  },
};

const SAVED: RuntimeConfigSaveResponse = {
  path: 'C:/CapyAgent/data/gui-runtime.json',
  savedAt: '2026-12-10T09:30:00.000Z',
  credential: RUNTIME.credential,
};

const SCHEDULES: readonly ScheduleSummary[] = [];

function props(overrides: Partial<SettingsPanelProps> = {}): SettingsPanelProps {
  return {
    initialPane: 'runtime',
    runtime: RUNTIME,
    runtimeLoadError: undefined,
    runtimeBusy: false,
    runtimeSaveError: undefined,
    runtimeSaved: undefined,
    openConfigError: undefined,
    developerMode: false,
    onDeveloperModeChange: () => undefined,
    onReloadRuntime: () => undefined,
    onSaveRuntime: () => undefined,
    onOpenConfigFile: () => undefined,
    onChoosePath: async () => undefined,
    onRerunOnboarding: () => undefined,
    modelFacts: [
      {
        id: 'model-a',
        name: 'Model A',
        contextWindow: { value: 8192, source: 'reported' },
        maxOutputTokens: { value: 1024, source: 'reported' },
        imageInput: { value: true, source: 'reported' },
        tools: { value: true, source: 'reported' },
        pricing: { value: null, source: 'unknown' },
        cache: { value: null, source: 'unknown' },
        status: 'candidate',
      },
    ],
    selectedModelId: 'model-a',
    schedules: SCHEDULES,
    scheduleBusy: false,
    scheduleError: undefined,
    onCreateSchedule: () => undefined,
    onCancelSchedule: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

function element(overrides: Partial<SettingsPanelProps> = {}): ReactElement {
  return createElement(SettingsPanel, props(overrides));
}

function buttonByText(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === label,
  );
  if (found === undefined) throw new Error(`button not found: ${label}`);
  return found;
}

test('本地插件的程序路径与各参数保留空格，不交给 shell 拆词', async () => {
  const calls: string[][] = [];
  const ui = await renderUi(
    element({
      initialPane: 'plugins',
      onRegisterPlugin: (spec) => {
        if (spec.exeAndArgs) calls.push(spec.exeAndArgs);
      },
    }),
  );
  try {
    const executable = 'C:\\Program Files\\nodejs\\node.exe';
    const script = 'D:\\我的插件\\server one.mjs';
    const labels = T.settingsSheet.plugins.register;
    for (const [label, value] of [
      [labels.id, 'local'],
      [labels.command, executable],
      [labels.args, `${script}\n--label\nspaces & punctuation\n`],
      [labels.manifestHash, 'a'.repeat(64)],
    ] as const) {
      const field = [
        ...document.querySelectorAll<HTMLLabelElement>('[data-plugin-register] label'),
      ].find((el) => el.textContent?.trim() === label)?.control;
      assert.ok(field, label);
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(
          field,
          value,
        );
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await clickElement(buttonByText(labels.submit));
    assert.deepEqual(calls, [[executable, script, '--label', 'spaces & punctuation']]);
  } finally {
    await ui.unmount();
  }
});

test('插件页只给已经核实隔离的本地进程显示沙箱标记', async () => {
  const server = {
    version: '1',
    transport: 'stdio' as const,
    enabled: true,
    state: 'connected' as const,
    manifestHash: 'a'.repeat(64),
    credentialConfigured: false,
    toolCount: 0,
    tools: [],
    effects: [],
  };
  const ui = await renderUi(
    element({
      initialPane: 'plugins',
      plugins: [
        { view: { ...server, id: 'local', sandbox: 'linux_landlock_seccomp' }, tools: [] },
        { view: { ...server, id: 'unverified' }, tools: [] },
        { view: { ...server, id: 'remote', transport: 'https' }, tools: [] },
      ],
    }),
  );
  try {
    const text = (id: string) =>
      document.querySelector(`[data-plugin-id="${id}"]`)?.textContent ?? '';
    assert.match(text('local'), /Landlock.*seccomp/u);
    assert.match(text('unverified'), /未核实/u);
    assert.match(text('remote'), /远程/u);
    assert.doesNotMatch(text('remote') + text('unverified'), /Landlock/u);
  } finally {
    await ui.unmount();
  }
});

test('关于页可从通用设置到达，展示本地品牌说明，返回后仍可编辑设置', async () => {
  const view = await renderUi(element({ initialPane: 'general' }));
  try {
    await clickElement(buttonByText(T.settingsSheet.nav.about));
    assert.ok(
      document.querySelector('.settings-content')?.textContent?.includes(T.settingsSheet.about),
    );
    assert.equal(document.querySelector('.settings-content input'), null);
    await clickElement(buttonByText(T.settingsSheet.nav.general));
    assert.ok(document.querySelector('.settings-content input[type="checkbox"]'));
  } finally {
    await view.unmount();
  }
});

test('general pane: language, developer toggle, config open and onboarding rerun', async () => {
  let opened = 0;
  let reruns = 0;
  let developer = false;
  const mounted = await renderUi(
    element({
      initialPane: 'general',
      onOpenConfigFile: () => {
        opened += 1;
      },
      onRerunOnboarding: () => {
        reruns += 1;
      },
      onDeveloperModeChange: (enabled) => {
        developer = enabled;
      },
    }),
  );
  try {
    for (const pane of ['general', 'runtime', 'model', 'schedule'] as const) {
      assert.match(document.body.innerHTML, new RegExp(T.settingsSheet.nav[pane]));
    }
    assert.doesNotMatch(document.body.innerHTML, /gui-runtime\.json/);
    assert.doesNotMatch(document.body.textContent ?? '', /运行上限|默认预算/);
    assert.doesNotMatch(document.body.innerHTML, new RegExp(T.settingsSheet.general.audit));
    await clickElement(buttonByText(T.settingsSheet.general.openConfig));
    assert.equal(opened, 1);
    await clickElement(buttonByText(T.onboarding.rerun));
    assert.equal(reruns, 1);
    const checkbox = document.querySelector<HTMLInputElement>('.field-check input');
    assert.ok(checkbox !== null);
    await clickElement(checkbox);
    assert.equal(developer, true);
  } finally {
    await mounted.unmount();
  }
});

test('runtime pane keeps recognition and model timeout, without task limits or environment inputs', async () => {
  const mounted = await renderUi(element({ initialPane: 'runtime' }));
  try {
    assert.equal(document.querySelector('#runtime-executable'), null);
    assert.equal(document.querySelector('#runtime-game-profile'), null);
    assert.equal(document.querySelector('#runtime-allow-roots'), null);
    assert.equal(
      [...document.querySelectorAll('input,textarea')].some((input) =>
        /executable|game-profile|profile|process|env|apiKey/i.test(
          `${input.id} ${input.getAttribute('name') ?? ''}`,
        ),
      ),
      false,
    );
    assert.match(document.body.textContent ?? '', /识别断言：1 条/);

    await clickElement(buttonByText(T.runtimeConfig.advanced.expandRuntime));
    assert.ok(document.querySelector('#runtime-model-timeout'));
    assert.ok(document.querySelector('.assertion-editor'));
    assert.equal(
      document.querySelector(
        '#runtime-max-steps, #runtime-max-duration, #runtime-max-tokens, #runtime-max-cost, #runtime-task-goal-type',
      ),
      null,
    );
  } finally {
    await mounted.unmount();
  }
});

test('model pane shows current facts and opens setup, without a second catalog or credential form', async () => {
  let reruns = 0;
  const mounted = await renderUi(
    element({
      initialPane: 'model',
      onRerunOnboarding: () => {
        reruns += 1;
      },
    }),
  );
  try {
    const context = document.querySelector('[data-model-context="true"]');
    assert.notEqual(context, null);
    assert.match(context?.textContent ?? '', /上下文窗口 8192 tokens（端点报告）/);
    assert.match(context?.textContent ?? '', /最大输出 1024 tokens（端点报告）/);
    assert.match(context?.textContent ?? '', /来源：端点报告/);
    assert.match(context?.textContent ?? '', /账单未知/);
    assert.match(context?.textContent ?? '', /model-a/);
    assert.doesNotMatch(
      document.body.textContent ?? '',
      /已发现可用模型|更新发现|任务意图|模型列表/,
    );
    assert.match(
      document.body.textContent ?? '',
      new RegExp(T.runtimeConfig.model.selectionPinned),
    );

    assert.equal(document.querySelector('#runtime-api-key'), null);
    assert.equal(document.querySelector('#runtime-base-url'), null);
    assert.equal(document.querySelector('#runtime-endpoint-id'), null);
    assert.equal(document.querySelector('#runtime-model-id'), null);
    assert.equal(document.body.innerHTML.includes('type="password"'), false);
    assert.match(
      document.body.textContent ?? '',
      new RegExp(T.runtimeConfig.model.credentialManaged),
    );
    await clickElement(buttonByText(T.onboarding.rerun));
    assert.equal(reruns, 1);
  } finally {
    await mounted.unmount();
  }
});

test('model pane: an unresolved Auto selection shows not-selected, never invents model limits', async () => {
  const emptyRuntime: RuntimeConfigGetResponse = {
    ...RUNTIME,
    modelSettings: { modelId: 'auto', selection: 'auto' },
  };
  const mounted = await renderUi(
    element({
      initialPane: 'model',
      runtime: emptyRuntime,
      modelFacts: undefined,
      selectedModelId: undefined,
    }),
  );
  try {
    assert.equal(document.querySelector('[data-model-context="true"]'), null);
    assert.notEqual(document.querySelector('[data-model-not-selected="true"]'), null);
    assert.doesNotMatch(document.body.textContent ?? '', /1,000,000|65,536|64k/);
  } finally {
    await mounted.unmount();
  }
});

test('runtime save sends the model timeout without a task limit or an API key, and supports unsaved confirmation', async () => {
  const calls: Record<string, unknown>[] = [];
  const mounted = await renderUi(
    element({
      initialPane: 'runtime',
      onSaveRuntime: (config) => calls.push(config),
    }),
  );
  try {
    await clickElement(buttonByText(T.runtimeConfig.advanced.expandRuntime));
    const timeout = document.querySelector<HTMLInputElement>('#runtime-model-timeout');
    assert.ok(timeout !== null);
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(timeout), 'value')?.set as
      | ((value: string) => void)
      | undefined;
    await act(async () => {
      setter?.call(timeout, '140');
      timeout.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(0);
    await clickElement(buttonByText(T.runtimeConfig.save));
    await settle(10);
    assert.equal(calls.length, 1);
    const config = calls[0];
    assert.ok(config !== undefined);
    assert.equal(config.modelTimeoutMs, 140_000);
    assert.equal('budget' in config, false);
    assert.equal('apiKey' in config, false);
  } finally {
    await mounted.unmount();
  }

  let closed = 0;
  const dirty = await renderUi(element({ initialPane: 'runtime', onClose: () => (closed += 1) }));
  try {
    await clickElement(buttonByText(T.runtimeConfig.advanced.expandRuntime));
    const timeout = document.querySelector<HTMLInputElement>('#runtime-model-timeout');
    assert.ok(timeout !== null);
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(timeout), 'value')?.set as
      | ((value: string) => void)
      | undefined;
    await act(async () => {
      setter?.call(timeout, '150');
      timeout.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(0);
    const close = document.querySelector<HTMLButtonElement>('.sheet-close');
    assert.ok(close !== null);
    await clickElement(close);
    assert.equal(closed, 0);
    assert.match(document.body.textContent ?? '', new RegExp(T.settingsSheet.unsavedTitle));
    await clickElement(buttonByText(T.settingsSheet.unsavedDiscard));
    assert.equal(closed, 1);
  } finally {
    await dirty.unmount();
  }
});

test('loading failure and saved receipt render service facts', async () => {
  const failed = await renderUi(
    element({
      initialPane: 'runtime',
      runtime: undefined,
      runtimeLoadError: '运行配置读取失败：主进程不可用',
    }),
  );
  try {
    assert.match(document.body.textContent ?? '', /主进程不可用/);
    assert.equal(buttonByText(T.runtimeConfig.save).disabled, true);
  } finally {
    await failed.unmount();
  }

  const saved = await renderUi(element({ initialPane: 'runtime', runtimeSaved: SAVED }));
  try {
    assert.match(document.body.textContent ?? '', /gui-runtime\.json/);
  } finally {
    await saved.unmount();
  }
});
