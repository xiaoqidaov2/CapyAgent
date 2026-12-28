import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RuntimeConfigGetResponse } from '../../src/contracts/ipc.js';
import { RightRail } from '../../src/renderer/components/RightRail.js';
import { RunCard, type RunCardModelContext } from '../../src/renderer/components/RunCard.js';
import {
  SettingsPanel,
  type SettingsPanelProps,
} from '../../src/renderer/components/SettingsPanel.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { initialRunView } from '../../src/renderer/state/stores.js';
import { clickElement, renderUi } from './dom.js';

const MODEL_CONTEXT: RunCardModelContext = {
  modelId: 'fast-1',
  contextWindowTokens: 8192,
  maxOutputTokens: 1024,
  contextSource: 'conservative',
  outputSource: 'conservative',
  limitNotice: T.context.conservativeNotice,
  actualInputTokens: 1300,
  compressionEvents: 2,
};

function runView(
  overrides: Parameters<typeof initialRunView>[0] extends never
    ? never
    : Record<string, unknown> = {},
) {
  const base = initialRunView('run-t09');
  return {
    ...base,
    phase: 'Acting' as const,
    barIndex: 4,
    context: {
      totalTokens: 1200,
      contextWindowTokens: 8192,
      compressed: true,
      degraded: false,
    },
    budget: { stepsUsed: 2, durationMs: 1000, tokensUsed: 1200, costUsed: null },
    ...overrides,
  };
}

test('运行卡显示模型上下文/最大输出/来源、估算与剩余、压缩事件和账单未知', () => {
  const view = runView();
  const html = renderToStaticMarkup(
    RunCard({
      view: {
        runId: view.runId,
        status: 'running',
        phase: view.phase,
        barIndex: view.barIndex,
        mode: view.mode,
        workspaceRoot: view.workspaceRoot,
        workflowLabel: undefined,
        stream: view.stream,
        startedAt: view.startedAt,
        currentStep: view.currentStep,
        budget: view.budget,
        context: view.context,
        terminal: undefined,
        pendingSideEffects: [],
        pendingAuthIds: [],
        correction: undefined,
        noProgress: undefined,
        lastFrameSha256: undefined,
        resumedFrom: undefined,
        recovery: undefined,
        evidence: undefined,
        evidenceLoading: false,
        evidenceError: undefined,
        workers: [],
        canStop: true,
        canPause: true,
        canInterruptStep: true,
        canResume: false,
        canRebuild: false,
        canConfirmSideEffect: false,
        canRerun: false,
        canGenerateRepair: false,
        canExportDiagnostics: false,
      },
      stepLabel: undefined,
      expanded: true,
      modelContext: MODEL_CONTEXT,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild: () => undefined,
      onInterrupt: () => undefined,
    }),
  );

  assert.match(html, /data-context-estimate="1200"/);
  assert.match(html, /data-context-remaining="6992"/);
  assert.match(html, /data-context-actual="1300"/);
  assert.match(html, /data-context-output="1024"/);
  assert.match(html, /data-context-source="conservative"/);
  assert.match(html, /data-compression-events="2"/);
  assert.match(html, /本地上限，非服务承诺/);
  assert.match(html, /data-billing-unknown="true"/);
  assert.match(html, /账单未知/);
});

test('未知限额在运行卡和右栏显示上下文未知，不虚构 1M/64k 或图片能力', () => {
  const view = runView({
    context: {
      totalTokens: 50,
      contextWindowTokens: undefined,
      compressed: false,
      degraded: false,
    },
  });
  const unknownModel: RunCardModelContext = {
    contextSource: 'unknown',
    outputSource: 'unknown',
  };
  const html = renderToStaticMarkup(
    RunCard({
      view: {
        ...view,
        status: 'running' as const,
        workflowLabel: undefined,
        currentStep: undefined,
        terminal: undefined,
        pendingSideEffects: [],
        pendingAuthIds: [],
        correction: undefined,
        noProgress: undefined,
        lastFrameSha256: undefined,
        resumedFrom: undefined,
        recovery: undefined,
        evidence: undefined,
        evidenceLoading: false,
        evidenceError: undefined,
        workers: [],
        canStop: true,
        canPause: true,
        canInterruptStep: true,
        canResume: false,
        canRebuild: false,
        canConfirmSideEffect: false,
        canRerun: false,
        canGenerateRepair: false,
        canExportDiagnostics: false,
      },
      stepLabel: undefined,
      expanded: false,
      modelContext: unknownModel,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild: () => undefined,
      onInterrupt: () => undefined,
    }),
  );
  assert.match(html, /data-context-window="unknown"/);
  assert.match(html, /上下文未知/);
  assert.match(html, /最大输出未知/);
  assert.doesNotMatch(html, /1,000,000|1M|65,536|64k/i);

  const railView = runView();
  const railHtml = renderToStaticMarkup(
    RightRail({
      collapsed: false,
      sectionsCollapsed: {
        connection: true,
        currentRun: false,
        schedules: true,
        activity: true,
      },
      mode: 'explore',
      workspacePath: undefined,
      capability: undefined,
      run: {
        ...railView,
        status: 'running',
        workflowLabel: undefined,
        currentStep: undefined,
        terminal: undefined,
        pendingSideEffects: [],
        pendingAuthIds: [],
        correction: undefined,
        noProgress: undefined,
        lastFrameSha256: undefined,
        resumedFrom: undefined,
        recovery: undefined,
        evidence: undefined,
        evidenceLoading: false,
        evidenceError: undefined,
        workers: [],
        canStop: true,
        canPause: true,
        canInterruptStep: true,
        canResume: false,
        canRebuild: false,
        canConfirmSideEffect: false,
        canRerun: false,
        canGenerateRepair: false,
        canExportDiagnostics: false,
      },
      modelContext: MODEL_CONTEXT,
      schedules: [],
      activity: undefined,
      probing: false,
      pendingAuthCount: 0,
      pendingSideEffectCount: 0,
      onExpand: () => undefined,
      onCollapse: () => undefined,
      onToggleSection: () => undefined,
      onOpenWindowInfo: () => undefined,
      onReprobe: () => undefined,
      onMarkAnomaly: () => undefined,
      onJumpToCard: () => undefined,
      onManageSchedules: () => undefined,
      runtimeConfigMissing: false,
      onOpenRuntimeConfig: () => undefined,
    }),
  );
  assert.match(railHtml, /data-context-summary="true"/);
  assert.match(railHtml, /剩余 6992/);
  assert.match(railHtml, /实际输入 1300/);
  assert.match(railHtml, /最大输出 1024 tokens/);
  assert.match(railHtml, /压缩 2 次/);
  assert.match(railHtml, /本地上限，非服务承诺/);
});

const RUNTIME: RuntimeConfigGetResponse = {
  path: 'C:/CapyAgent/data/gui-runtime.json',
  exists: true,
  config: {
    executable: 'C:/Games/Game.exe',
    gameProfilePath: 'C:/CapyAgent/profile.json',
    hostIntegrity: 'high',
    recognizer: 'maa',
    taskGoalType: 'custom',
    goalAssertions: [],
    model: { modelId: 'fast-1' },
    modelTimeoutMs: 120_000,
    settleMs: 0,
    foreground: false,
  },
  error: null,
  credential: {
    envDetected: false,
    envNames: [],
    secretsDetected: false,
    secretsPath: 'C:/CapyAgent/.secrets',
    keyFile: 'C:/CapyAgent/model-key.txt',
  },
  modelSettings: { modelId: 'fast-1' },
};

function settingsProps(overrides: Partial<SettingsPanelProps> = {}): SettingsPanelProps {
  return {
    initialPane: 'model',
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
    schedules: [],
    scheduleBusy: false,
    scheduleError: undefined,
    onCreateSchedule: () => undefined,
    onCancelSchedule: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

test('设置只显示已选模型的上下文、最大输出和来源，不重复列出自动发现的其他模型', async () => {
  const mounted = await renderUi(
    createElement(
      SettingsPanel,
      settingsProps({
        modelFacts: [
          {
            id: 'fast-1',
            name: 'fast-1',
            contextWindow: { value: 8192, source: 'reported' },
            maxOutputTokens: { value: 1024, source: 'reported' },
            imageInput: { value: true, source: 'reported' },
            tools: { value: true, source: 'reported' },
            pricing: { value: null, source: 'unknown' },
            cache: { value: null, source: 'unknown' },
            status: 'candidate',
          },
          {
            id: 'unknown-1',
            name: 'unknown-1',
            contextWindow: { value: null, source: 'unknown' },
            maxOutputTokens: { value: null, source: 'unknown' },
            imageInput: { value: null, source: 'unknown' },
            tools: { value: null, source: 'unknown' },
            pricing: { value: null, source: 'unknown' },
            cache: { value: null, source: 'unknown' },
            status: 'candidate',
          },
        ],
      }),
    ),
  );
  try {
    const context = document.querySelector('[data-model-context="true"]');
    assert.notEqual(context, null);
    assert.match(context?.textContent ?? '', /上下文窗口 8192 tokens（端点报告）/);
    assert.match(context?.textContent ?? '', /最大输出 1024 tokens（端点报告）/);
    assert.match(context?.textContent ?? '', /来源：端点报告/);
    assert.match(context?.textContent ?? '', /fast-1/);
    assert.doesNotMatch(document.body.textContent ?? '', /unknown-1/);

    const runtimePane = await renderUi(
      createElement(SettingsPanel, settingsProps({ initialPane: 'runtime' })),
    );
    try {
      const toggle = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
        button.textContent?.includes('展开高级运行设置'),
      );
      assert.notEqual(toggle, undefined);
      await clickElement(toggle as HTMLButtonElement);
      assert.match(document.body.textContent ?? '', /账单未知/);
    } finally {
      await runtimePane.unmount();
    }
  } finally {
    await mounted.unmount();
  }
});
