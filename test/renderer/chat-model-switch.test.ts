import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import type {
  InvokeChannelName,
  ModelDiscoverResponse,
  RuntimeConfigGetResponse,
} from '../../src/contracts/ipc.js';
import { App } from '../../src/renderer/App.js';
import type { CapyAgentBridge } from '../../src/renderer/env.js';
import { initialAppState } from '../../src/renderer/state/gui-reducer.js';
import { useGuiStore } from '../../src/renderer/state/gui-store.js';
import { initialRunView } from '../../src/renderer/state/stores.js';
import { byText, clickElement, pressKey, renderUi, settle, typeInto } from './dom.js';

const BASE_URL = 'http://127.0.0.1:3425/v1';
const AT = '2026-12-01T00:00:00.000Z';

function model(id: string, recommended: boolean) {
  return {
    id,
    name: id,
    contextWindow: { source: 'reported', value: 8192 },
    maxOutputTokens: { source: 'reported', value: 2048 },
    imageInput: { source: 'reported', value: false },
    tools: { source: 'reported', value: true },
    pricing: { source: 'unknown', value: null },
    cache: { source: 'unknown', value: null },
    status: recommended ? 'verified' : 'candidate',
  } satisfies ModelDiscoverResponse['models'][number];
}

function switchBridge(gates?: { probe: Promise<void>; save: Promise<void> }) {
  let settings: RuntimeConfigGetResponse['modelSettings'] = {
    baseUrl: BASE_URL,
    modelId: 'model-a',
    selection: 'pinned',
    contextWindowTokens: 8192,
    maxOutputTokens: 2048,
  };
  let revision = 3;
  const calls: { channel: InvokeChannelName; payload: unknown }[] = [];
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
            credential: {
              envDetected: false,
              envNames: [],
              secretsDetected: true,
              hasKey: true,
            },
          } satisfies RuntimeConfigGetResponse);
        case 'capyagent:model:discover': {
          const request = payload as { revision: number; probeModelId?: string };
          assert.equal(request.revision, revision);
          if (gates && request.probeModelId === 'model-b') await gates.probe;
          return ok({
            revision,
            status: 'ok',
            models: [model('model-a', true), model('model-b', false)],
            recommendedId: 'model-a',
            catalogReadable: true,
            ...(request.probeModelId === 'model-b'
              ? {
                  probe: {
                    ok: true,
                    modelId: 'model-b',
                    requestId: 'probe-2',
                    at: AT,
                    latencyMs: 1,
                    reasoning: { source: 'unknown', value: null },
                    tools: { source: 'reported', value: true },
                    imageInput: { source: 'unknown', value: null },
                    costEstimate: { costUsd: null, inputTokens: 1, outputTokens: 1 },
                  },
                }
              : {}),
          } satisfies ModelDiscoverResponse);
        }
        case 'capyagent:model:save': {
          const request = payload as {
            baseUrl: string;
            modelId: string;
            selection: 'auto' | 'pinned';
            revision: number;
            contextWindowTokens?: number | null;
            maxOutputTokens?: number | null;
          };
          assert.equal(request.revision, revision);
          assert.equal(request.baseUrl, BASE_URL);
          if (gates) await gates.save;
          revision += 1;
          settings = {
            baseUrl: BASE_URL,
            modelId: request.modelId,
            selection: request.selection,
            ...(typeof request.contextWindowTokens === 'number'
              ? { contextWindowTokens: request.contextWindowTokens }
              : {}),
            ...(typeof request.maxOutputTokens === 'number'
              ? { maxOutputTokens: request.maxOutputTokens }
              : {}),
          };
          return ok({
            savedAt: AT,
            revision,
            settings,
            credential: {
              envDetected: false,
              envNames: [],
              secretsDetected: true,
              hasKey: true,
            },
          });
        }
        case 'capyagent:session:list':
        case 'capyagent:schedule:list':
          return ok([]);
        case 'capyagent:record:status':
          return ok({ active: false });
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
  window.localStorage.clear();
  const mounted = await renderUi(createElement(App));
  return async () => {
    await mounted.unmount();
    Reflect.deleteProperty(window, 'capyagent');
    window.localStorage.clear();
  };
}

async function confirmSwitchToB() {
  const select = document.querySelector<HTMLSelectElement>('select.composer-model-select');
  assert.ok(select, '找不到输入框旁的模型下拉');
  assert.equal(select.value, 'model-a');
  await act(async () => {
    select.value = 'model-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle(0);
  const confirm = document.querySelector<HTMLButtonElement>(
    '[data-dialog="switch-model"] button[data-variant="primary"]',
  );
  assert.ok(confirm && byText('可能产生费用'));
  return confirm;
}

for (const active of [false, true]) {
  test(
    active ? '切换模型不阻断当前运行的纠正与停止' : '验证并保存新模型期间不把草稿发给旧模型',
    async () => {
      const probe = Promise.withResolvers<void>();
      const save = Promise.withResolvers<void>();
      const { bridge, requests } = switchBridge({ probe: probe.promise, save: save.promise });
      const close = await withApp(bridge);
      try {
        if (active) {
          await act(async () => {
            const { app } = useGuiStore.getState();
            const run = {
              ...initialRunView('current'),
              mode: 'work' as const,
              phase: 'Deciding' as const,
            };
            useGuiStore.setState({
              app: { ...app, gui: { ...app.gui, run: { ...app.gui.run, runs: { current: run } } } },
            });
          });
        }
        const draft = document.querySelector<HTMLTextAreaElement>('form.composer textarea');
        const send = document.querySelector<HTMLButtonElement>('form.composer button[type=submit]');
        assert.ok(draft && send);
        await typeInto(draft, '留给新模型的消息');
        await clickElement(await confirmSwitchToB());
        await pressKey(draft, 'Enter');
        assert.deepEqual(requests('capyagent:goal:submit'), []);
        if (active) {
          assert.deepEqual(requests('capyagent:run:correct'), [
            { runId: 'current', text: '留给新模型的消息' },
          ]);
          await clickElement(byText('停止运行'));
          assert.deepEqual(requests('capyagent:run:stop'), [{ runId: 'current' }]);
        } else {
          assert.equal(send.disabled, true);
          await act(async () => probe.resolve());
          assert.equal(send.disabled, true);
          await clickElement(send);
          assert.deepEqual(requests('capyagent:goal:submit'), []);
          assert.equal(draft.value, '留给新模型的消息');
          await act(async () => save.resolve());
          assert.equal(send.disabled, false);
          await clickElement(send);
          assert.equal(requests('capyagent:goal:submit').length, 1);
        }
      } finally {
        await act(async () => {
          probe.resolve();
          save.resolve();
        });
        await close();
      }
    },
  );
}

test('输入框旁换模型走 model:save 并保留新选择，重启后仍是新模型', async () => {
  const { bridge, requests } = switchBridge();
  const stop = await withApp(bridge);
  try {
    const confirm = await confirmSwitchToB();
    assert.deepEqual(requests('capyagent:model:save'), []);
    assert.equal(requests('capyagent:model:discover').length, 1);
    await clickElement(confirm);
    assert.deepEqual(requests('capyagent:model:discover').at(-1), {
      baseUrl: BASE_URL,
      revision: 3,
      probe: true,
      probeModelId: 'model-b',
    });
    assert.deepEqual(requests('capyagent:model:save'), [
      {
        baseUrl: BASE_URL,
        modelId: 'model-b',
        selection: 'pinned',
        revision: 3,
        contextWindowTokens: 8192,
        maxOutputTokens: 2048,
      },
    ]);
    const after = document.querySelector<HTMLSelectElement>('select.composer-model-select');
    assert.equal(after?.value, 'model-b');
  } finally {
    await stop();
  }

  const reopened = await withApp(bridge);
  try {
    const select = document.querySelector<HTMLSelectElement>('select.composer-model-select');
    assert.equal(select?.value, 'model-b');
    assert.deepEqual(requests('capyagent:model:discover').at(-1), {
      baseUrl: BASE_URL,
      revision: 4,
    });
  } finally {
    await reopened();
  }
});
