import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import type {
  GoalSubmitRequest,
  InvokeChannelName,
  ModelDiscoverResponse,
  RuntimeConfigGetResponse,
  SessionView,
} from '../../src/contracts/ipc.js';
import { App } from '../../src/renderer/App.js';
import type { CapyAgentBridge } from '../../src/renderer/env.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { initialAppState } from '../../src/renderer/state/gui-reducer.js';
import { useGuiStore } from '../../src/renderer/state/gui-store.js';
import { initialRunView } from '../../src/renderer/state/stores.js';
import { clickElement, renderUi, typeInto } from './dom.js';

const ADDRESS = 'http://127.0.0.1:11434/v1';
const WORKSPACE = '/projects/capyagent';
const EXAMPLE_KEY = 'test-placeholder-key';
const AT = '2026-12-01T00:00:00.000Z';
type Requests = (channel: InvokeChannelName) => unknown[];
const MODEL = {
  id: 'listed-model',
  name: 'Listed model',
  contextWindow: { source: 'reported', value: 8192 },
  maxOutputTokens: { source: 'reported', value: 2048 },
  imageInput: { source: 'reported', value: false },
  tools: { source: 'reported', value: true },
  pricing: { source: 'unknown', value: null },
  cache: { source: 'unknown', value: null },
  status: 'candidate',
} satisfies ModelDiscoverResponse['models'][number];

function input(label: string): HTMLInputElement {
  const element = [...document.querySelectorAll('label')].find(
    (node) => node.textContent?.trim() === label,
  )?.control;
  assert.ok(element instanceof window.HTMLInputElement, `missing input: ${label}`);
  return element;
}

function button(label: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('button')].find(
    (node) => node.textContent?.trim() === label,
  );
  assert.ok(element, `missing button: ${label}`);
  return element;
}

function sessionView(goal: GoalSubmitRequest): SessionView {
  return {
    session: {
      sessionId: 'chat-1',
      mode: 'work',
      title: goal.text,
      updatedAt: AT,
    },
    items: [
      {
        itemId: 'item-1',
        at: AT,
        kind: 'user_goal',
        text: goal.text,
        mode: goal.mode,
      },
    ],
    runs: [],
    candidates: [],
  };
}

/** The bridge is the external boundary: keep authority state across renderer mounts. */
function providerBridge(
  saved?: { modelId: string; selection: 'auto' | 'pinned'; contextWindowTokens?: number },
  probePasses = true,
  firstEmpty = false,
) {
  let settings: RuntimeConfigGetResponse['modelSettings'] = saved
    ? { baseUrl: ADDRESS, ...saved }
    : null;
  let revision = saved ? 7 : 0;
  let hasKey = saved !== undefined;
  let verified: string | undefined;
  let goal: GoalSubmitRequest | undefined;
  const calls: { channel: InvokeChannelName; payload: unknown }[] = [];
  const credential = () => ({ envDetected: false, envNames: [], secretsDetected: hasKey, hasKey });
  const bridge: CapyAgentBridge = {
    async invoke(channel, payload) {
      calls.push({ channel, payload });
      const ok = (data: unknown) => ({ ok: true as const, data });
      switch (channel) {
        case 'capyagent:runtime-config:get':
          return ok({
            path: '/profile/gui-runtime.json',
            exists: false,
            config: null,
            error: null,
            modelSettings: settings,
            modelRevision: revision,
            credential: credential(),
          } satisfies RuntimeConfigGetResponse);
        case 'capyagent:model:stage': {
          const { baseUrl } = payload as { baseUrl: string };
          assert.deepEqual(payload, { apiKey: EXAMPLE_KEY, baseUrl, revision });
          settings = { ...(settings ?? { modelId: 'auto', selection: 'auto' }), baseUrl };
          verified = undefined;
          hasKey = true;
          revision += 1;
          return ok({ credentialId: 'staged', revision });
        }
        case 'capyagent:model:discover': {
          assert.ok(hasKey, 'list requests must use a current credential');
          const request = payload as {
            probe?: boolean;
            probeModelId?: string;
            baseUrl: string;
            revision: number;
          };
          assert.equal(request.baseUrl, settings?.baseUrl);
          assert.equal(request.revision, revision);
          if (firstEmpty) {
            firstEmpty = false;
            return ok({ revision, status: 'empty', models: [], errorCode: 'empty_list' });
          }
          const catalog: ModelDiscoverResponse =
            saved?.selection === 'pinned'
              ? {
                  revision,
                  status: 'failed',
                  models: [],
                  errorCode: 'models_not_supported',
                  catalogReadable: false,
                }
              : {
                  revision,
                  status: 'ok',
                  models: [MODEL],
                  recommendedId: MODEL.id,
                  catalogReadable: true,
                };
          if (request.probeModelId === 'manual-model') {
            if (probePasses) verified = request.probeModelId;
            return ok({
              ...catalog,
              probe: {
                ok: probePasses,
                modelId: request.probeModelId,
                requestId: 'probe-1',
                at: AT,
                ...(!probePasses
                  ? { errorCode: 'probe_rejected', message: 'provider response body' }
                  : {}),
                latencyMs: 1,
                reasoning: { source: 'measured', value: true },
                tools: MODEL.tools,
                imageInput: MODEL.imageInput,
                costEstimate: { costUsd: null, inputTokens: 1, outputTokens: 1 },
              },
            });
          }
          return ok(catalog);
        }
        case 'capyagent:model:save': {
          const selected = payload as { modelId: string; selection: 'auto' | 'pinned' };
          if (selected.selection === 'pinned') {
            assert.equal(selected.modelId, verified);
          }
          settings = {
            baseUrl: settings?.baseUrl ?? ADDRESS,
            modelId: selected.modelId,
            selection: selected.selection,
          };
          revision += 1;
          return ok({ revision, settings, credential: credential(), savedAt: AT });
        }
        case 'capyagent:workspace:choose':
          return ok({ path: WORKSPACE });
        case 'capyagent:workspace:check':
          assert.deepEqual(payload, { path: WORKSPACE });
          return ok({ ok: true, path: WORKSPACE });
        case 'capyagent:goal:submit':
          assert.ok(settings && settings.modelId !== 'auto' && hasKey);
          goal = payload as GoalSubmitRequest;
          return ok({ accepted: true, sessionId: 'chat-1', messageId: 'item-1' });
        case 'capyagent:session:list':
          return ok([]);
        case 'capyagent:session:open':
          assert.ok(goal);
          return ok(sessionView(goal));
        default:
          return {
            ok: false,
            code: 'ENVIRONMENT_UNSUPPORTED',
            message: 'Unavailable in this test',
          };
      }
    },
    on: () => () => undefined,
    channels: { invoke: [], event: [] },
  };
  return {
    bridge,
    requests: (channel: InvokeChannelName) =>
      calls.filter((call) => call.channel === channel).map((call) => call.payload),
  };
}

async function withApp(bridge: CapyAgentBridge) {
  useGuiStore.setState({ app: initialAppState() });
  Object.defineProperty(window, 'capyagent', { configurable: true, value: bridge });
  const mounted = await renderUi(createElement(App));
  return async () => {
    await mounted.unmount();
    Reflect.deleteProperty(window, 'capyagent');
  };
}

async function openProviderSetup() {
  const dock = document.querySelector<HTMLButtonElement>('.dock-button[data-page="model"]');
  assert.ok(dock, 'missing model dock button');
  await clickElement(dock);
  const open = button(T.modelPage.openSetup);
  await clickElement(open);
}

test('聊天提交被拒、纠正收尾或回执迟到时保留草稿', async () => {
  window.localStorage.clear();
  const { bridge } = providerBridge({ modelId: MODEL.id, selection: 'pinned' });
  let reply: (accepted: boolean) => void = () => assert.fail('未发起纠正');
  const close = await withApp({
    ...bridge,
    async invoke(channel, payload) {
      if (channel === 'capyagent:goal:submit') return { ok: true, data: { accepted: false } };
      if (channel === 'capyagent:run:correct') {
        const pending = Promise.withResolvers<boolean>();
        reply = pending.resolve;
        return {
          ok: true,
          data: { accepted: await pending.promise, boundary: 'waiting', effectAt: 'next_decision' },
        };
      }
      return bridge.invoke(channel, payload);
    },
  });
  try {
    const input = document.querySelector<HTMLTextAreaElement>('form.composer textarea');
    const send = document.querySelector<HTMLButtonElement>('form.composer button[type=submit]');
    assert.ok(input && send);
    await typeInto(input, '保留我的下一句');
    await clickElement(send);
    assert.equal(input.value, '保留我的下一句');
    const setPhase = (phase: 'Deciding' | 'Done') =>
      act(() => {
        const { app } = useGuiStore.getState();
        const run = { ...initialRunView('chat-run'), mode: 'work' as const, phase };
        useGuiStore.setState({
          app: { ...app, gui: { ...app.gui, run: { ...app.gui.run, runs: { 'chat-run': run } } } },
        });
      });
    await setPhase('Deciding');
    await clickElement(send);
    assert.equal(input.value, '保留我的下一句');
    await act(async () => reply(false));
    assert.equal(input.value, '保留我的下一句');
    await clickElement(send);
    await typeInto(input, '又编辑过');
    await act(async () => reply(true));
    assert.equal(input.value, '又编辑过');
    await clickElement(send);
    await act(async () => reply(true));
    assert.equal(input.value, '');
    await setPhase('Done');
    await typeInto(input, '等本轮落盘再发');
    assert.equal(send.disabled, true);
    assert.equal(input.value, '等本轮落盘再发');
  } finally {
    await close();
    window.localStorage.clear();
  }
});

test('模型接入向导只有四步，供应商卡片与手动参数折叠可见', async () => {
  window.localStorage.clear();
  const { bridge } = providerBridge();
  const stop = await withApp(bridge);
  try {
    await openProviderSetup();
    assert.equal(document.querySelectorAll('[data-wizard-step]').length, 4);
    assert.ok(document.querySelector('[data-wizard-step="address"][aria-current="step"]'));
    assert.ok(document.querySelector('[data-provider-id="deepseek"]'));
    assert.ok(document.querySelector('[data-provider-id="local"]'));
    await clickElement(button(T.onboarding.dismiss));
    const local = document.querySelector<HTMLButtonElement>('[data-provider-id="local"]');
    assert.ok(local);
    await clickElement(local);
    assert.equal(input(T.onboarding.key.baseUrlLabel).value, 'http://127.0.0.1:3425/v1');
    assert.doesNotMatch(
      document.querySelector('[data-dialog="provider-setup"]')?.textContent ?? '',
      /回环开关|任务意图|探索模式/,
    );
  } finally {
    await stop();
    window.localStorage.clear();
  }
});

async function sendChat(text: string, requests: Requests, workspaceRoot?: string) {
  const composer = document.querySelector('form.composer');
  const draft = composer?.querySelector('textarea');
  const send = composer?.querySelector<HTMLButtonElement>('button[type=submit]');
  assert.ok(draft && send);
  const before = requests('capyagent:goal:submit').length;
  const discoverBefore = requests('capyagent:model:discover').length;
  await typeInto(draft, text);
  assert.equal(requests('capyagent:goal:submit').length, before, 'typing does not submit a task');
  assert.equal(
    requests('capyagent:model:discover').length,
    discoverBefore,
    'typing does not discover models',
  );
  assert.equal(send.disabled, false);
  await clickElement(send);
  assert.deepEqual(requests('capyagent:goal:submit').at(-1), {
    mode: 'work',
    text,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
  });
  assert.equal(document.querySelector('[data-item=user_goal]')?.textContent, text);
}

test('connects a local provider, automatically discovers its model, and sends through chat after saving and restarting', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge();
  const stop = await withApp(bridge);
  try {
    await openProviderSetup();
    await typeInto(input(T.onboarding.key.baseUrlLabel), 'http://example.test/v1');
    await clickElement(button('下一步'));
    assert.equal(
      document.querySelector('input[type=password]'),
      null,
      'remote HTTP stays rejected',
    );
    await typeInto(input(T.onboarding.key.baseUrlLabel), ' 127.0.0.1:11434/v1///models/ ');
    await clickElement(button('下一步'));
    assert.ok(document.querySelector('[data-wizard-step="key"][aria-current="step"]'));
    await typeInto(input(T.onboarding.key.keyLabel), EXAMPLE_KEY);
    assert.deepEqual(requests('capyagent:model:stage'), []);
    assert.deepEqual(requests('capyagent:model:discover'), []);
    await clickElement(button(T.onboarding.key.connect));
    assert.deepEqual(requests('capyagent:model:discover'), [
      {
        baseUrl: ADDRESS,
        revision: 1,
        credentialId: 'staged',
      },
    ]);
    assert.ok(document.querySelector('[data-wizard-step="model"][aria-current="step"]'));
    assert.equal(
      document.querySelector('details[data-manual-params]')?.hasAttribute('open'),
      false,
    );
    assert.equal(document.querySelector('input[type=password]'), null);
    assert.ok(!document.body.textContent?.includes(EXAMPLE_KEY));
    assert.ok(!JSON.stringify(window.localStorage).includes(EXAMPLE_KEY));
    assert.match(document.querySelector('[data-model-id]')?.textContent ?? '', /不支持图像输入/);
    await clickElement(button('下一步'));
    assert.ok(document.querySelector('[data-wizard-step="done"][aria-current="step"]'));
    assert.deepEqual(requests('capyagent:model:save'), []);
    await clickElement(button(T.onboarding.finish));
    assert.deepEqual(requests('capyagent:model:save'), [
      {
        baseUrl: ADDRESS,
        modelId: MODEL.id,
        selection: 'auto',
        revision: 1,
        contextWindowTokens: 8192,
        maxOutputTokens: 2048,
      },
    ]);
    assert.deepEqual(requests('capyagent:goal:submit'), []);
    assert.equal(
      requests('capyagent:model:discover').length,
      1,
      'saving does not repeat discovery',
    );
    await sendChat('你好', requests);
    assert.equal(requests('capyagent:workspace:check').length, 0);
    await clickElement(button(T.workspace.choose));
  } finally {
    await stop();
  }
  const reopen = await withApp(bridge);
  try {
    assert.equal(
      requests('capyagent:model:discover').length,
      2,
      'restart lists once with the saved credential',
    );
    assert.deepEqual(requests('capyagent:model:discover').at(-1), {
      baseUrl: ADDRESS,
      revision: 2,
    });
    assert.ok(!document.querySelector('input[type=password]'));
    await sendChat('重启后的对话', requests, WORKSPACE);
    assert.equal(requests('capyagent:model:stage').length, 1);
  } finally {
    await reopen();
    window.localStorage.clear();
  }
});

test('tries the catalog with saved credentials and explicitly verifies a new pin even without a catalog', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge({ modelId: 'prior-model', selection: 'pinned' });
  const stop = await withApp(bridge);
  try {
    await openProviderSetup();
    const browse = { baseUrl: ADDRESS, revision: 7 };
    assert.deepEqual(requests('capyagent:model:discover'), [browse]);
    await clickElement(button('下一步'));
    assert.equal(input(T.onboarding.key.keyLabel).value, '');
    await clickElement(button(T.onboarding.key.connect));
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    assert.deepEqual(requests('capyagent:model:discover'), [browse, browse]);
    const finish = button('下一步');
    assert.equal(finish.disabled, true, 'a new pin must be verified before saving');
    await clickElement(button(T.onboarding.discover.verifyModel));
    assert.deepEqual(requests('capyagent:model:discover'), [
      browse,
      browse,
      {
        ...browse,
        probe: true,
        probeModelId: 'manual-model',
      },
    ]);
    assert.match(document.querySelector('[data-probe-status=verified]')?.textContent ?? '', /未知/);
    assert.match(document.querySelector('[data-model-facts]')?.textContent ?? '', /支持推理/);
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'another-model');
    assert.doesNotMatch(document.querySelector('[data-model-id]')?.textContent ?? '', /支持推理/);
    assert.equal(finish.disabled, true, 'verification applies only to the exact model ID');
    assert.ok(!document.querySelector('[data-probe-status=verified]'));
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    await clickElement(finish);
    await clickElement(button(T.onboarding.finish));
    assert.deepEqual(requests('capyagent:model:save'), [
      {
        ...browse,
        modelId: 'manual-model',
        selection: 'pinned',
      },
    ]);
    assert.deepEqual(requests('capyagent:model:stage'), []);
    const modelPage = document.querySelector<HTMLButtonElement>('.dock-button[data-page="model"]');
    assert.ok(modelPage);
    await clickElement(modelPage);
    assert.match(
      document.querySelector('[data-model-page-current]')?.textContent ?? '',
      /支持推理/,
    );
  } finally {
    await stop();
    window.localStorage.clear();
  }
});

test('changing provider and closing before save cannot reactivate a prior pin on restart', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge({
    modelId: 'manual-model',
    selection: 'pinned',
    contextWindowTokens: 16384,
  });
  const stop = await withApp(bridge);
  const newAddress = 'http://127.0.0.1:3434/v1';
  try {
    await openProviderSetup();
    await typeInto(input(T.onboarding.key.baseUrlLabel), newAddress);
    await clickElement(button(T.onboarding.next));
    await typeInto(input(T.onboarding.key.keyLabel), EXAMPLE_KEY);
    await clickElement(button(T.onboarding.key.connect));
    await clickElement(button(T.onboarding.dismiss));
    assert.doesNotMatch(
      document.querySelector('[data-model-page-current]')?.textContent ?? '',
      /manual-model|16384/,
    );
  } finally {
    await stop();
  }
  const close = await withApp(bridge);
  try {
    await openProviderSetup();
    assert.equal(input(T.onboarding.key.baseUrlLabel).value, newAddress);
    await clickElement(button(T.onboarding.next));
    await clickElement(button(T.onboarding.key.connect));
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    assert.equal(button(T.onboarding.next).disabled, true);
    await clickElement(button(T.onboarding.discover.verifyModel));
    await clickElement(button(T.onboarding.next));
    await clickElement(button(T.onboarding.finish));
    assert.deepEqual(requests('capyagent:model:save'), [
      {
        baseUrl: newAddress,
        revision: 8,
        selection: 'pinned',
        modelId: 'manual-model',
        contextWindowTokens: null,
        maxOutputTokens: null,
      },
    ]);
  } finally {
    await close();
    window.localStorage.clear();
  }
});

test('retrying an empty catalog uses the saved Key and does not refetch a successful catalog', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge({ modelId: 'auto', selection: 'auto' }, true, true);
  const stop = await withApp(bridge);
  try {
    await openProviderSetup();
    await clickElement(button(T.onboarding.next));
    await clickElement(button(T.onboarding.key.connect));
    assert.ok(document.querySelector('[data-model-id="listed-model"]'));
    await clickElement(button(T.onboarding.back));
    await clickElement(button(T.onboarding.key.connect));
    assert.equal(requests('capyagent:model:discover').length, 2);
    assert.deepEqual(requests('capyagent:model:stage'), []);
  } finally {
    await stop();
    window.localStorage.clear();
  }
});

test('manual typing stays open across a matching prefix and going back preserves the staged pin', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge();
  const stop = await withApp(bridge);
  try {
    await openProviderSetup();
    await typeInto(input(T.onboarding.key.baseUrlLabel), ADDRESS);
    await clickElement(button(T.onboarding.next));
    await typeInto(input(T.onboarding.key.keyLabel), EXAMPLE_KEY);
    await clickElement(button(T.onboarding.key.connect));
    const summary = document.querySelector<HTMLElement>('details[data-manual-params] summary');
    assert.ok(summary);
    await clickElement(summary);
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'listed');
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'listed-model');
    assert.ok(summary.parentElement?.hasAttribute('open'));
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'listed-model-mini');
    await clickElement(button(T.onboarding.back));
    await clickElement(button(T.onboarding.key.connect));
    assert.equal(input(T.onboarding.discover.manualModelLabel).value, 'listed-model-mini');
    assert.equal(button(T.onboarding.next).disabled, true);
    assert.equal(requests('capyagent:model:stage').length, 1);
  } finally {
    await stop();
    window.localStorage.clear();
  }
});

test('a rejected probe does not verify a pin or show the provider response body', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge(
    { modelId: 'prior-model', selection: 'pinned' },
    false,
  );
  const stop = await withApp(bridge);
  try {
    await openProviderSetup();
    await clickElement(button('下一步'));
    await clickElement(button(T.onboarding.key.connect));
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    await clickElement(button(T.onboarding.discover.verifyModel));
    assert.ok(document.querySelector('[data-probe-status=failed]'));
    assert.ok(!document.querySelector('[data-probe-status=verified]'));
    assert.ok(!document.body.textContent?.includes('provider response body'));
    assert.equal(button('下一步').disabled, true);
    assert.deepEqual(requests('capyagent:model:save'), []);
  } finally {
    await stop();
    window.localStorage.clear();
  }
});
