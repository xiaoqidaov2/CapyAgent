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
  type SettingsPane,
  SettingsPanel,
  type SettingsPanelProps,
} from '../../src/renderer/components/SettingsPanel.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { clickElement, renderUi, settle } from './dom.js';

/** 设置面板：四分区、首屏预算、密钥状态、保存与未保存拦截。 */

const CONFIG: Record<string, unknown> = {
  executable: 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe',
  gameProfilePath: 'C:/LingYi/game-profile.json',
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
  model: {
    baseUrl: 'https://api.deepseek.com',
    apiKeyFile: 'C:/LingYi/model-key.txt',
  },
  budget: { maxSteps: 9, maxDurationMs: 120_000, maxTokens: 9_000 },
  modelTimeoutMs: 120_000,
  settleMs: 0,
  foreground: false,
};

const RUNTIME: RuntimeConfigGetResponse = {
  path: 'C:/LingYi/data/gui-runtime.json',
  exists: true,
  config: CONFIG,
  error: null,
  credential: {
    envDetected: true,
    envNames: ['DEEPSEEK_API_KEY'],
    secretsDetected: true,
    secretsPath: 'C:/LingYi/.secrets',
    keyFile: 'C:/LingYi/model-key.txt',
  },
};

const SAVED: RuntimeConfigSaveResponse = {
  path: 'C:/LingYi/data/gui-runtime.json',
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
  if (found === undefined) throw new Error(`找不到按钮「${label}」`);
  return found;
}

function paneButton(pane: SettingsPane): HTMLButtonElement {
  return buttonByText(T.settingsSheet.nav[pane]);
}

function sheetCloseButton(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>('.sheet-close');
  if (found === null) throw new Error('找不到 Sheet 关闭按钮');
  return found;
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(0);
}

test('四分区导航：运行配置首屏有预算与必填标记，通用页没有预算输入', async () => {
  const mounted = await renderUi(element({ initialPane: 'runtime' }));
  try {
    for (const pane of ['general', 'runtime', 'model', 'schedule'] as const) {
      assert.match(document.body.innerHTML, new RegExp(T.settingsSheet.nav[pane]));
    }
    assert.match(document.body.innerHTML, /最大步数/);
    assert.equal(document.querySelectorAll('.required-mark').length >= 3, true);
    assert.match(document.body.innerHTML, /id="runtime-executable"/);
    assert.match(document.body.innerHTML, /id="runtime-game-profile"/);

    await clickElement(paneButton('general'));
    const general = document.body.innerHTML;
    assert.doesNotMatch(general, /最大步数/);
    assert.doesNotMatch(general, /type="password"/);
    assert.doesNotMatch(general, /gui-runtime\.json/);
    assert.doesNotMatch(general, new RegExp(T.settingsSheet.general.audit));
    assert.match(general, new RegExp(T.settingsSheet.general.openConfig));
  } finally {
    await mounted.unmount();
  }
});

test('模型分区：密钥输入与来源状态都在，不显示掩码或明文', async () => {
  const mounted = await renderUi(element({ initialPane: 'model' }));
  try {
    assert.equal(document.querySelectorAll('.provider-card').length, 2);
    assert.match(document.body.innerHTML, new RegExp(T.runtimeConfig.model.providerHints.custom));
    assert.match(document.body.innerHTML, /type="password"/);
    assert.match(document.body.innerHTML, /DEEPSEEK_API_KEY/);
    assert.match(document.body.innerHTML, /C:\/LingYi\/\.secrets/);
    assert.match(document.body.innerHTML, /C:\/LingYi\/model-key\.txt/);
    assert.doesNotMatch(document.body.innerHTML, /sk-[A-Za-z0-9]/);
    assert.doesNotMatch(document.body.innerHTML, /最大步数/);
  } finally {
    await mounted.unmount();
  }
});

test('运行页默认只展示最小配置，Token/费用/识别器与断言编辑在高级区', async () => {
  const mounted = await renderUi(element({ initialPane: 'runtime' }));
  try {
    assert.notEqual(document.querySelector('#runtime-executable'), null);
    assert.notEqual(document.querySelector('#runtime-game-profile'), null);
    assert.notEqual(document.querySelector('#runtime-max-steps'), null);
    assert.notEqual(document.querySelector('#runtime-max-duration'), null);
    assert.match(document.body.textContent ?? '', /识别断言：1 条/);
    assert.match(document.body.textContent ?? '', /像素颜色/);
    assert.equal(document.querySelector('#runtime-max-tokens'), null);
    assert.equal(document.querySelector('#runtime-max-cost'), null);
    assert.equal(document.querySelector('#runtime-recognizer'), null);
    assert.equal(document.querySelector('.assertion-editor'), null);

    await clickElement(buttonByText(T.runtimeConfig.advanced.expandRuntime));
    assert.notEqual(document.querySelector('#runtime-max-tokens'), null);
    assert.notEqual(document.querySelector('#runtime-max-cost'), null);
    assert.notEqual(document.querySelector('#runtime-recognizer'), null);
    assert.notEqual(document.querySelector('.assertion-editor'), null);
  } finally {
    await mounted.unmount();
  }
});

test('模型页默认折叠 Base URL/Endpoint/Model ID，展开才出现', async () => {
  const mounted = await renderUi(element({ initialPane: 'model' }));
  try {
    assert.notEqual(document.querySelector('#runtime-api-key'), null);
    assert.equal(document.querySelector('#runtime-base-url'), null);
    assert.equal(document.querySelector('#runtime-endpoint-id'), null);
    assert.equal(document.querySelector('#runtime-model-id'), null);

    await clickElement(buttonByText(T.runtimeConfig.advanced.expandModel));
    assert.notEqual(document.querySelector('#runtime-base-url'), null);
    assert.notEqual(document.querySelector('#runtime-endpoint-id'), null);
    assert.notEqual(document.querySelector('#runtime-model-id'), null);
  } finally {
    await mounted.unmount();
  }
});

test('Footer 使用关闭/重新加载/保存设置，不再使用取消', async () => {
  const mounted = await renderUi(element({ initialPane: 'runtime' }));
  try {
    assert.match(document.body.textContent ?? '', new RegExp(T.settingsSheet.close));
    assert.notEqual(
      [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent?.trim() === T.settingsSheet.close,
      ),
      undefined,
    );
    assert.notEqual(buttonByText(T.runtimeConfig.reload), null);
    assert.notEqual(buttonByText(T.runtimeConfig.save), null);
    assert.equal(
      [...document.querySelectorAll<HTMLButtonElement>('button')].some(
        (button) => button.textContent?.trim() === '取消',
      ),
      false,
    );
    assert.equal(T.runtimeConfig.save, '保存设置');
    assert.equal(T.runtimeConfig.reload, '重新加载');
  } finally {
    await mounted.unmount();
  }
});

test('未保存改动时重新加载先确认，确认后才回调', async () => {
  let reloads = 0;
  const mounted = await renderUi(
    element({
      initialPane: 'runtime',
      onReloadRuntime: () => {
        reloads += 1;
      },
    }),
  );
  try {
    const executable = document.querySelector<HTMLInputElement>('#runtime-executable');
    assert.ok(executable !== null);
    await typeInto(executable, 'D:/Games/other.exe');

    await clickElement(buttonByText(T.runtimeConfig.reload));
    assert.equal(reloads, 0);
    assert.match(document.body.textContent ?? '', new RegExp(T.settingsSheet.reloadTitle));

    const confirm = [...document.querySelectorAll<HTMLButtonElement>('.banner button')].find(
      (button) => button.textContent?.trim() === T.settingsSheet.reloadConfirm,
    );
    assert.notEqual(confirm, undefined);
    await clickElement(confirm as HTMLButtonElement);
    assert.equal(reloads, 1);
  } finally {
    await mounted.unmount();
  }
});

test('开发者视图：默认隐藏配置路径、审计说明与宿主完整性', async () => {
  const hidden = await renderUi(element({ initialPane: 'general' }));
  try {
    assert.doesNotMatch(document.body.innerHTML, /gui-runtime\.json/);
    assert.doesNotMatch(document.body.innerHTML, new RegExp(T.settingsSheet.general.audit));
  } finally {
    await hidden.unmount();
  }

  const shown = await renderUi(element({ initialPane: 'runtime', developerMode: true }));
  try {
    await clickElement(buttonByText(T.runtimeConfig.advanced.expandRuntime));
    assert.match(document.body.innerHTML, /id="runtime-host-integrity"/);
  } finally {
    await shown.unmount();
  }
});

test('保存：合法草稿交给主进程，告警字段自动展开并聚焦第一个错误', async () => {
  const calls: Array<{ config: Record<string, unknown>; apiKey: string | undefined }> = [];
  const mounted = await renderUi(
    element({
      initialPane: 'model',
      runtime: {
        ...RUNTIME,
        config: { ...CONFIG, model: { apiKeyFile: 'C:/LingYi/model-key.txt' } },
      },
      onSaveRuntime: (config, apiKey) => calls.push({ config, apiKey }),
    }),
  );
  try {
    const provider = document.querySelector<HTMLInputElement>(
      'input[name="runtime-model-provider"][value="custom"]',
    );
    assert.ok(provider !== null);
    await clickElement(provider);
    await clickElement(buttonByText(T.runtimeConfig.save));
    await settle(10);

    assert.equal(calls.length, 0);
    assert.match(document.body.innerHTML, new RegExp(T.runtimeConfig.errors.customBaseUrl));
    assert.equal(document.activeElement?.id, 'runtime-base-url');
  } finally {
    await mounted.unmount();
  }
});

test('保存：粘贴密钥随请求发送一次，草稿不落其它字段', async () => {
  const calls: Array<{ config: Record<string, unknown>; apiKey: string | undefined }> = [];
  const mounted = await renderUi(
    element({
      initialPane: 'model',
      onSaveRuntime: (config, apiKey) => calls.push({ config, apiKey }),
    }),
  );
  try {
    const keyInput = document.querySelector<HTMLInputElement>('#runtime-api-key');
    assert.ok(keyInput !== null);
    await typeInto(keyInput, 'sk-test-only');
    await clickElement(buttonByText(T.runtimeConfig.save));

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.apiKey, 'sk-test-only');
    assert.equal('apiKey' in (calls[0]?.config ?? {}), false);
    assert.deepEqual(calls[0]?.config.budget, {
      maxSteps: 9,
      maxDurationMs: 120_000,
      maxTokens: 9_000,
    });
  } finally {
    await mounted.unmount();
  }
});

test('未保存改动：关闭先确认，保留继续编辑，丢弃后才关闭', async () => {
  let closed = 0;
  const mounted = await renderUi(element({ initialPane: 'general', onClose: () => (closed += 1) }));
  try {
    await clickElement(paneButton('runtime'));
    const executable = document.querySelector<HTMLInputElement>('#runtime-executable');
    assert.ok(executable !== null);
    await typeInto(executable, 'D:/Games/other.exe');

    await clickElement(sheetCloseButton());
    assert.equal(closed, 0);
    assert.match(document.body.innerHTML, new RegExp(T.settingsSheet.unsavedTitle));

    await clickElement(buttonByText(T.settingsSheet.unsavedKeep));
    assert.equal(closed, 0);

    await clickElement(sheetCloseButton());
    await clickElement(buttonByText(T.settingsSheet.unsavedDiscard));
    assert.equal(closed, 1);
  } finally {
    await mounted.unmount();
  }
});

test('读取失败与保存回执都按服务返回展示', async () => {
  const failed = await renderUi(
    element({
      initialPane: 'runtime',
      runtime: undefined,
      runtimeLoadError: '运行配置读取失败（IPC_INTERNAL_ERROR）：主进程不可用',
    }),
  );
  try {
    assert.match(document.body.innerHTML, /主进程不可用/);
    const save = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === T.runtimeConfig.save,
    );
    assert.equal(save?.disabled, true);
  } finally {
    await failed.unmount();
  }

  const saved = await renderUi(element({ initialPane: 'runtime', runtimeSaved: SAVED }));
  try {
    assert.match(document.body.innerHTML, /C:\/LingYi\/data\/gui-runtime\.json/);
    assert.match(document.body.innerHTML, new RegExp(T.runtimeConfig.saved.split('{')[0] ?? ''));
  } finally {
    await saved.unmount();
  }
});

test('打开配置文件与开发者视图开关都走回调', async () => {
  let opened = 0;
  let developer = false;
  const mounted = await renderUi(
    element({
      initialPane: 'general',
      onOpenConfigFile: () => (opened += 1),
      onDeveloperModeChange: (enabled) => (developer = enabled),
    }),
  );
  try {
    await clickElement(buttonByText(T.settingsSheet.general.openConfig));
    assert.equal(opened, 1);

    const checkbox = document.querySelector<HTMLInputElement>('.field-check input');
    assert.ok(checkbox !== null);
    await clickElement(checkbox);
    assert.equal(developer, true);
  } finally {
    await mounted.unmount();
  }
});

test('通用页提供重新运行初始向导入口', async () => {
  let reruns = 0;
  const mounted = await renderUi(
    element({
      initialPane: 'general',
      onRerunOnboarding: () => {
        reruns += 1;
      },
    }),
  );
  try {
    await clickElement(buttonByText(T.onboarding.rerun));
    assert.equal(reruns, 1);
  } finally {
    await mounted.unmount();
  }
});
