import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import type { CapabilitySnapshot, RuntimeConfigGetResponse } from '../../src/contracts/ipc.js';
import type { WindowSummary } from '../../src/contracts/device.js';
import {
  OnboardingWizard,
  type OnboardingWizardProps,
} from '../../src/renderer/components/OnboardingWizard.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import {
  buildOnboardingRuntimeConfig,
  onboardingModelFromRuntime,
  onboardingTargetFromRuntime,
  readOnboardingComplete,
  writeOnboardingComplete,
} from '../../src/renderer/state/onboarding.js';
import { clickElement, renderUi, settle } from './dom.js';

const CONFIG: Record<string, unknown> = {
  executable: 'C:/Games/Test/Test.exe',
  gameProfilePath: 'C:/LingYi/profile.json',
  goalAssertions: [
    {
      kind: 'pixel',
      mode: 'point',
      color: '#7b1b15',
      region: { x: 0, y: 0, width: 1, height: 1 },
      point: { x: 0.05, y: 0.2 },
    },
  ],
  budget: { maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 },
  model: {
    baseUrl: 'https://example.com/v1',
    modelId: 'custom-model',
    endpointId: 'custom-endpoint',
  },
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

const CAPABILITY: CapabilitySnapshot = {
  binding: {
    windowTitle: 'Test Game',
    windowClass: 'TestWindow',
    clientArea: { width: 1280, height: 720 },
    dpi: 96,
    windowMode: 'windowed',
  },
  probe: {
    status: 'verified',
    inputMode: 'anchored_touch',
    keyMode: 'post_message',
    captureMode: 'frame_pool',
    cacheHit: false,
    cacheKeyHash: 'a'.repeat(64),
    anchoredTouch: 'verified',
    attempts: [],
    decidedAt: '2026-12-16T10:00:00.000Z',
  },
};

const WINDOW: WindowSummary = {
  hwndHex: '0x1',
  pid: 123,
  title: 'Test Game',
  className: 'TestWindow',
  processName: 'Test.exe',
  clientArea: { width: 1280, height: 720 },
  dpi: 96,
  minimized: false,
  matchesProfile: true,
};

function props(overrides: Partial<OnboardingWizardProps> = {}): OnboardingWizardProps {
  return {
    runtime: RUNTIME,
    runtimeLoadError: undefined,
    runtimeBusy: false,
    runtimeSaveError: undefined,
    windows: [WINDOW],
    windowsStatus: 'ready',
    windowsError: undefined,
    capability: CAPABILITY,
    probing: false,
    bound: { pid: 123, hwndHex: '0x1' },
    busyHwnd: undefined,
    workspace: {
      path: 'C:/projects/lingyi',
      status: 'ready',
      reason: undefined,
      message: undefined,
    },
    onWorkspacePath: () => undefined,
    onCheckWorkspace: () => undefined,
    onChooseWorkspace: () => undefined,
    onRefreshWindows: () => undefined,
    onBindWindow: () => undefined,
    onReprobe: () => undefined,
    onChoosePath: async () => undefined,
    onSave: async () => ({ ok: true }),
    onComplete: () => undefined,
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

async function clickButton(label: string): Promise<void> {
  await clickElement(buttonByText(label));
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await actType(input, setter, value);
}

async function actType(
  input: HTMLInputElement,
  setter: ((value: string) => void) | undefined,
  value: string,
): Promise<void> {
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(0);
}

test('五步结构：顶部显示进度与步骤名，按顺序完成并进入主界面', async () => {
  let refreshes = 0;
  let savedPath: string | undefined;
  let completedPath: string | undefined;
  const mounted = await renderUi(
    createElement(
      OnboardingWizard,
      props({
        onRefreshWindows: () => {
          refreshes += 1;
        },
        onSave: async (request) => {
          savedPath = request.path;
          return { ok: true };
        },
        onComplete: (path) => {
          completedPath = path;
        },
      }),
    ),
  );
  try {
    assert.match(document.body.textContent ?? '', /1 \/ 5/);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.stepNames.usage));

    await clickButton(T.onboarding.next);
    assert.match(document.body.textContent ?? '', /2 \/ 5/);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.stepNames.model));

    await clickButton(T.onboarding.next);
    assert.match(document.body.textContent ?? '', /3 \/ 5/);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.stepNames.target));

    await clickButton(T.onboarding.next);
    assert.equal(refreshes, 1);
    assert.match(document.body.textContent ?? '', /4 \/ 5/);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.stepNames.window));

    await clickButton(T.onboarding.next);
    assert.match(document.body.textContent ?? '', /5 \/ 5/);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.stepNames.complete));

    await clickButton(T.onboarding.finish);
    await settle(10);
    assert.equal(savedPath, 'window');
    assert.equal(completedPath, 'window');
  } finally {
    await mounted.unmount();
  }
});

test('已有配置预填：模型与运行目标字段读取现有值，密钥输入保持为空', async () => {
  const model = await renderUi(createElement(OnboardingWizard, props({ initialStep: 'model' })));
  try {
    const custom = document.querySelector<HTMLInputElement>(
      'input[name="onboarding-model-provider"][value="custom"]',
    );
    assert.equal(custom?.checked, true);
    assert.equal(
      document.querySelector<HTMLInputElement>('#onboarding-base-url')?.value,
      'https://example.com/v1',
    );
    assert.equal(
      document.querySelector<HTMLInputElement>('#onboarding-model-id')?.value,
      'custom-model',
    );
    assert.equal(
      document.querySelector<HTMLInputElement>('#onboarding-endpoint-id')?.value,
      'custom-endpoint',
    );
    assert.equal(document.querySelector<HTMLInputElement>('#onboarding-api-key')?.value, '');
    assert.match(document.body.textContent ?? '', /C:\/LingYi\/model-key\.txt/);
  } finally {
    await model.unmount();
  }

  const target = await renderUi(createElement(OnboardingWizard, props({ initialStep: 'target' })));
  try {
    assert.equal(
      document.querySelector<HTMLInputElement>('#onboarding-executable')?.value,
      'C:/Games/Test/Test.exe',
    );
    assert.equal(
      document.querySelector<HTMLInputElement>('#onboarding-game-profile')?.value,
      'C:/LingYi/profile.json',
    );
  } finally {
    await target.unmount();
  }
});

test('完成门槛：窗口任务缺少窗口能力时不可完成；工作路径不要求窗口绑定', async () => {
  const blocked = await renderUi(
    createElement(
      OnboardingWizard,
      props({ initialStep: 'complete', capability: undefined }),
    ),
  );
  try {
    const finish = buttonByText(T.onboarding.finish);
    assert.equal(finish.disabled, true);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.complete.notReady));
  } finally {
    await blocked.unmount();
  }

  let completed: string | undefined;
  const work = await renderUi(
    createElement(
      OnboardingWizard,
      props({
        initialPath: 'work',
        initialStep: 'complete',
        capability: undefined,
        onComplete: (path) => {
          completed = path;
        },
      }),
    ),
  );
  try {
    const finish = buttonByText(T.onboarding.finish);
    assert.equal(finish.disabled, false);
    await clickElement(finish);
    await settle(10);
    assert.equal(completed, 'work');
  } finally {
    await work.unmount();
  }
});

test('自定义 Provider 才展开高级模型字段，测试连接给出明确反馈', async () => {
  const runtime: RuntimeConfigGetResponse = {
    ...RUNTIME,
    config: { ...CONFIG, model: {} },
  };
  const mounted = await renderUi(
    createElement(OnboardingWizard, props({ runtime, initialStep: 'model' })),
  );
  try {
    assert.equal(document.querySelector('#onboarding-base-url'), null);
    await clickElement(
      document.querySelector<HTMLInputElement>(
        'input[name="onboarding-model-provider"][value="custom"]',
      ) as HTMLInputElement,
    );
    assert.notEqual(document.querySelector('#onboarding-base-url'), null);
    await clickButton(T.onboarding.model.testConnection);
    await settle(20);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.model.connectionError));

    await typeInto(
      document.querySelector<HTMLInputElement>('#onboarding-base-url') as HTMLInputElement,
      'https://example.com/v1',
    );
    await clickButton(T.onboarding.model.testConnection);
    await settle(20);
    assert.match(document.body.textContent ?? '', new RegExp(T.onboarding.model.connectionReady));
  } finally {
    await mounted.unmount();
  }
});

test('保存失败时留在完成页并显示错误', async () => {
  let completed = 0;
  const mounted = await renderUi(
    createElement(
      OnboardingWizard,
      props({
        initialStep: 'complete',
        onSave: async () => ({ ok: false, message: '保存失败测试' }),
        onComplete: () => {
          completed += 1;
        },
      }),
    ),
  );
  try {
    await clickButton(T.onboarding.finish);
    await settle(10);
    assert.equal(completed, 0);
    assert.match(document.body.textContent ?? '', /保存失败测试/);
  } finally {
    await mounted.unmount();
  }
});

test('完成状态持久化标记可读写', () => {
  writeOnboardingComplete(false);
  assert.equal(readOnboardingComplete(), false);
  writeOnboardingComplete(true);
  assert.equal(readOnboardingComplete(), true);
  writeOnboardingComplete(false);
});

test('向导保存保留未展示的高级字段，重新运行不会清空现有配置', () => {
  const model = onboardingModelFromRuntime(RUNTIME);
  const target = onboardingTargetFromRuntime(RUNTIME);
  const built = buildOnboardingRuntimeConfig(CONFIG, 'window', model, target);
  assert.deepEqual(built.errors, {});
  assert.ok(built.config !== null);
  assert.deepEqual(built.config?.goalAssertions, CONFIG.goalAssertions);
  assert.deepEqual(built.config?.budget, CONFIG.budget);
  assert.deepEqual(built.config?.model, {
    baseUrl: 'https://example.com/v1',
    modelId: 'custom-model',
    endpointId: 'custom-endpoint',
  });
  assert.equal(built.config?.executable, 'C:/Games/Test/Test.exe');
  assert.equal(built.config?.gameProfilePath, 'C:/LingYi/profile.json');
});
