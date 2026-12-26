import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RuntimeConfigGetResponse } from '../../src/contracts/ipc.js';
import { BRAND_LOGO_DATA_URL, V4_ICONS } from '../../src/renderer/brand-logo.js';
import { Conversation } from '../../src/renderer/components/Conversation.js';
import { DataPage } from '../../src/renderer/components/DataPage.js';
import { Dock } from '../../src/renderer/components/Dock.js';
import { HomePage } from '../../src/renderer/components/HomePage.js';
import { ModelPage } from '../../src/renderer/components/ModelPage.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import {
  APP_PAGES,
  DEFAULT_PAGE,
  readSavedPage,
  writeSavedPage,
} from '../../src/renderer/state/pages.js';
import { configuredModelFacts } from '../../src/renderer/state/runtime-config.js';
import { deriveRunCard, initialRunView } from '../../src/renderer/state/stores.js';

test('底部悬浮坞四页 + 设置入口齐全，当前页有 aria-current', () => {
  const html = renderToStaticMarkup(
    createElement(Dock, {
      page: 'home',
      onPage: () => undefined,
      onSettings: () => undefined,
      pendingAuthCount: 0,
      running: false,
    }),
  );
  for (const page of APP_PAGES) {
    assert.match(html, new RegExp(`data-page="${page}"`));
  }
  assert.match(html, /data-page="settings"/);
  for (const icon of ['home', 'talk', 'light', 'tasks', 'settings'] as const) {
    assert.ok(html.includes(V4_ICONS[icon]), `missing dock icon: ${icon}`);
  }
  assert.match(html, /data-page="home"[^>]*aria-current="page"/);
  assert.match(html, new RegExp(T.dock.label));
});

test('页面偏好默认落在聊天页，未知值与存储异常回退默认', () => {
  window.localStorage.clear();
  assert.equal(DEFAULT_PAGE, 'chat');
  assert.equal(readSavedPage(), 'chat');
  writeSavedPage('data');
  assert.equal(readSavedPage(), 'data');
  window.localStorage.setItem('capyagent.page', 'nope');
  assert.equal(readSavedPage(), 'chat');
  window.localStorage.clear();
});

test('首页未绑定窗口时给出「一句话绑窗口」路径与去聊天入口', () => {
  const html = renderToStaticMarkup(
    createElement(HomePage, {
      mode: 'explore',
      workspacePath: undefined,
      capability: undefined,
      run: undefined,
      stepLabel: undefined,
      pendingAuthCount: 0,
      pendingSideEffectCount: 0,
      view: 'live',
      onView: () => undefined,
      onOpenWindowInfo: () => undefined,
      onOpenLogs: () => undefined,
      onOpenAssets: () => undefined,
      onGoChat: () => undefined,
      onJumpToCard: () => undefined,
      rail: null,
      logs: null,
    }),
  );
  assert.match(html, new RegExp(T.home.unboundTitle));
  assert.match(html, new RegExp(T.home.unboundBody));
  assert.match(html, new RegExp(T.home.goChat));
  assert.match(html, /data-page="home"/);
});

test('数据页保留全部资料入口，没有运行时不伪造零用量', () => {
  const html = renderToStaticMarkup(
    createElement(DataPage, {
      onOpenEntry: () => undefined,
      onRefresh: () => undefined,
      refreshing: false,
      budget: undefined,
      rail: null,
    }),
  );
  for (const id of ['assets', 'versions', 'logs', 'memory', 'settings']) {
    assert.match(html, new RegExp(`data-entry="${id}"`));
  }
  assert.match(html, /暂无运行用量/);
  assert.doesNotMatch(html, /\$0\.00|>0</);
});

test('数据页按当前运行展示步数、时长和 Token，区分零费用和未知费用', () => {
  const render = (costUsed: number | null) =>
    renderToStaticMarkup(
      createElement(DataPage, {
        onOpenEntry: () => undefined,
        onRefresh: () => undefined,
        refreshing: false,
        budget: { stepsUsed: 18, durationMs: 134000, tokensUsed: 24600, costUsed },
        rail: null,
      }),
    );
  const unknown = render(null);
  assert.match(unknown, />18</);
  assert.match(unknown, />2:14</);
  assert.match(unknown, />24600</);
  assert.match(unknown, />—</);
  assert.doesNotMatch(unknown, /\$|¥/);
  assert.match(render(0), /\$0\.00/);
  assert.match(render(0.32), /\$0\.32/);
});

test('模型页未配置时给出四步向导入口，已配置时显示服务地址与模型', () => {
  const empty = renderToStaticMarkup(
    createElement(ModelPage, {
      runtimeConfig: {
        path: 'settings.json',
        exists: true,
        config: null,
        error: null,
        credential: { envDetected: false, envNames: [], secretsDetected: false },
      } satisfies RuntimeConfigGetResponse,
      loadError: undefined,
      modelFacts: undefined,
      selectedModelId: undefined,
      modelReasons: undefined,
      onOpenSetup: () => undefined,
      onOpenSettings: () => undefined,
    }),
  );
  assert.match(empty, new RegExp(T.modelPage.noModel));

  const configured = renderToStaticMarkup(
    createElement(ModelPage, {
      runtimeConfig: {
        path: 'settings.json',
        exists: true,
        config: null,
        error: null,
        credential: { envDetected: false, envNames: [], secretsDetected: false, hasKey: true },
        modelSettings: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          modelId: 'local-model',
          selection: 'pinned',
        },
        modelRevision: 2,
      } satisfies RuntimeConfigGetResponse,
      loadError: undefined,
      modelFacts: [
        configuredModelFacts({ id: 'local-model', contextWindowTokens: 8192, imageInput: true }),
      ],
      selectedModelId: 'local-model',
      modelReasons: undefined,
      onOpenSetup: () => undefined,
      onOpenSettings: () => undefined,
    }),
  );
  assert.match(configured, /http:\/\/127\.0\.0\.1:3425\/v1/);
  assert.match(configured, /local-model/);
  assert.match(configured, new RegExp(T.modelPage.credentialSaved));
  assert.match(configured, /上下文窗口 8192 tokens/);
  assert.match(configured, /支持图像输入/);
  assert.doesNotMatch(configured, /最大输出|工具调用|推理强度/);
});

for (const [modelId, source, selected, ready, credentialLabel] of [
  ['auto', 'none', undefined, false, T.modelPage.credentialMissing],
  ['pinned', 'none', 'pinned', false, T.modelPage.credentialMissing],
  ['auto', 'session-env', undefined, false, T.modelPage.credentialEnv],
  ['auto', 'session-env', 'recommended', true, T.modelPage.credentialEnv],
  ['pinned', 'vault', 'pinned', true, T.modelPage.credentialSaved],
] as const) {
  test(`模型页区分可用模型与凭据来源：${modelId}/${source}/${selected ?? '未选定'}`, () => {
    const html = renderToStaticMarkup(
      createElement(ModelPage, {
        runtimeConfig: {
          path: 'settings.json',
          exists: source === 'vault',
          config: null,
          error: null,
          credential: {
            credentialSource: source,
            envDetected: source === 'session-env',
            envNames: [],
            secretsDetected: source === 'vault',
            hasKey: source !== 'none',
          },
          modelSettings: { baseUrl: 'https://example.invalid', modelId },
        },
        loadError: undefined,
        modelFacts: undefined,
        selectedModelId: selected,
        modelReasons: undefined,
        onOpenSetup: () => assert.fail('unexpected setup'),
        onOpenSettings: () => assert.fail('unexpected settings'),
      }),
    );
    assert.equal(html.includes(T.modelPage.configured), ready);
    if (!ready) assert.ok(html.includes(T.modelPage.unconfigured));
    assert.ok(html.includes(credentialLabel));
    if (source === 'session-env') assert.ok(!html.includes(T.modelPage.credentialSaved));
  });
}

test('首页大画面与状态条可切换，带画面框定位与日志区，无帧不伪装画面', () => {
  const run = deriveRunCard({
    ...initialRunView('run-1'),
    phase: 'Acting',
    barIndex: 4,
    currentStep: {
      stepId: 'S01',
      actionKind: 'osClick',
      attempt: 1,
      sideEffect: 'reversible',
      dispatched: false,
    },
    lastFrameSha256: 'a'.repeat(64),
    budget: { stepsUsed: 3, durationMs: 45_000, tokensUsed: 1200, costUsed: 0.2 },
  });
  const live = renderToStaticMarkup(
    createElement(HomePage, {
      mode: 'explore',
      workspacePath: undefined,
      capability: undefined,
      run,
      stepLabel: '点击每日任务',
      pendingAuthCount: 0,
      pendingSideEffectCount: 0,
      view: 'live',
      onView: () => undefined,
      onOpenWindowInfo: () => undefined,
      onOpenLogs: () => undefined,
      onOpenAssets: () => undefined,
      onGoChat: () => undefined,
      onJumpToCard: () => undefined,
      rail: null,
      logs: createElement('div', { 'data-test-logs': 'true' }, 'log-body'),
    }),
  );
  assert.match(live, new RegExp(T.home.live));
  assert.match(live, new RegExp(T.home.status));
  assert.match(live, new RegExp(T.home.framePosition));
  assert.match(live, new RegExp(T.home.liveBadge));
  assert.match(live, /capyagent-frame:\/\/sha256\/aaaaaaaa/);
  assert.match(live, /data-test-logs="true"/);
  assert.match(live, new RegExp(T.home.logsTitle));
  assert.match(live, /data-view="live"[^>]*aria-pressed="true"/);

  const status = renderToStaticMarkup(
    createElement(HomePage, {
      mode: 'explore',
      workspacePath: undefined,
      capability: undefined,
      run,
      stepLabel: '点击每日任务',
      pendingAuthCount: 0,
      pendingSideEffectCount: 0,
      view: 'status',
      onView: () => undefined,
      onOpenWindowInfo: () => undefined,
      onOpenLogs: () => undefined,
      onOpenAssets: () => undefined,
      onGoChat: () => undefined,
      onJumpToCard: () => undefined,
      rail: null,
      logs: null,
    }),
  );
  assert.match(status, /data-view="status"[^>]*aria-pressed="true"/);
  assert.match(status, /data-home-status="true"/);
  assert.match(status, new RegExp(T.home.phasesLabel));
  assert.match(status, /点击每日任务/);

  const noFrame = renderToStaticMarkup(
    createElement(HomePage, {
      mode: 'explore',
      workspacePath: undefined,
      capability: undefined,
      run: undefined,
      stepLabel: undefined,
      pendingAuthCount: 0,
      pendingSideEffectCount: 0,
      view: 'live',
      onView: () => undefined,
      onOpenWindowInfo: () => undefined,
      onOpenLogs: () => undefined,
      onOpenAssets: () => undefined,
      onGoChat: () => undefined,
      onJumpToCard: () => undefined,
      rail: null,
      logs: null,
    }),
  );
  assert.match(noFrame, new RegExp(T.home.noFrameTitle));
  assert.match(noFrame, new RegExp(T.home.noFrameBody));
  assert.doesNotMatch(noFrame, /capyagent-frame:\/\/sha256/);
});

test('聊天空状态给示例句与模型接入引导，不先弹配置表单', () => {
  const html = renderToStaticMarkup(
    createElement(Conversation, {
      items: [],
      runs: {},
      candidates: {},
      candidateViews: {},
      actions: {} as never,
      expandedCards: {},
      empty: true,
      unbound: false,
      mode: 'work',
      streamNotice: undefined,
      runtimeConfigMissing: false,
      onOpenRuntimeConfig: () => undefined,
      onOpenOnboarding: () => undefined,
      onUseExample: () => undefined,
      modelMissing: true,
    }),
  );
  assert.match(html, new RegExp(T.empty.examplesTitle));
  assert.match(html, new RegExp(T.empty.exampleHello));
  assert.match(html, new RegExp(T.empty.exampleBind));
  assert.ok(html.includes(V4_ICONS.capybara));
  assert.ok(!html.includes(BRAND_LOGO_DATA_URL), '空态使用正脸吉祥物，不用侧脸标志');
  assert.match(html, new RegExp(T.empty.modelMissing));
  assert.match(html, new RegExp(T.empty.goModel));
});
