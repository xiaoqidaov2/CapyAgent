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
import { clickElement, renderUi } from './dom.js';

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

async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value') ?? {};
  assert.ok(set);
  await act(async () => {
    set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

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
  saved?: { modelId: string; selection: 'auto' | 'pinned' },
  probePasses = true,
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
        case 'capyagent:model:stage':
          assert.deepEqual(payload, { apiKey: EXAMPLE_KEY, baseUrl: ADDRESS, revision });
          settings = { baseUrl: ADDRESS, modelId: 'auto', selection: 'auto' };
          hasKey = true;
          revision += 1;
          return ok({ credentialId: 'staged', revision });
        case 'capyagent:model:discover': {
          assert.ok(hasKey, 'list requests must use a current credential');
          const request = payload as { probe?: boolean; probeModelId?: string };
          assert.deepEqual(
            payload,
            request.probe === true
              ? { baseUrl: ADDRESS, revision, probe: true, probeModelId: 'manual-model' }
              : {
                  baseUrl: ADDRESS,
                  revision,
                  ...(revision === 1 ? { credentialId: 'staged' } : {}),
                },
          );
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
                reasoning: { source: 'unknown', value: null },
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
          settings = { baseUrl: ADDRESS, modelId: selected.modelId, selection: selected.selection };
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

async function sendChat(text: string, requests: Requests) {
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
    workspaceRoot: WORKSPACE,
  });
  assert.equal(document.querySelector('[data-item=user_goal]')?.textContent, text);
}

test('connects a local provider, automatically discovers its model, and sends through chat after saving and restarting', async () => {
  window.localStorage.clear();
  const { bridge, requests } = providerBridge();
  const stop = await withApp(bridge);
  try {
    await typeInto(input(T.onboarding.key.baseUrlLabel), 'http://example.test/v1');
    await typeInto(input(T.onboarding.key.keyLabel), EXAMPLE_KEY);
    assert.deepEqual(requests('capyagent:model:stage'), []);
    assert.deepEqual(requests('capyagent:model:discover'), []);
    await clickElement(button(T.onboarding.key.connect));
    assert.deepEqual(requests('capyagent:model:stage'), [], 'plaintext remote HTTP stays rejected');
    await typeInto(input(T.onboarding.key.baseUrlLabel), ' http://127.0.0.1:11434/v1///models/ ');
    await clickElement(button(T.onboarding.key.connect));
    assert.deepEqual(requests('capyagent:model:discover'), [
      {
        baseUrl: ADDRESS,
        revision: 1,
        credentialId: 'staged',
      },
    ]);
    assert.equal(input(T.onboarding.key.keyLabel).value, '');
    assert.ok(!document.body.textContent?.includes(EXAMPLE_KEY));
    assert.ok(!JSON.stringify(window.localStorage).includes(EXAMPLE_KEY));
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
    await clickElement(button(T.workspace.choose));
    await sendChat('第一次对话', requests);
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
    await sendChat('重启后的对话', requests);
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
    const browse = { baseUrl: ADDRESS, revision: 7 };
    assert.deepEqual(requests('capyagent:model:discover'), [browse]);
    assert.equal(input(T.onboarding.key.keyLabel).value, '');
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    assert.deepEqual(requests('capyagent:model:discover'), [browse]);
    const finish = button(T.onboarding.finish);
    assert.equal(finish.disabled, true, 'a new pin must be verified before saving');
    await clickElement(button(T.onboarding.discover.verifyModel));
    assert.deepEqual(requests('capyagent:model:discover'), [
      browse,
      {
        ...browse,
        probe: true,
        probeModelId: 'manual-model',
      },
    ]);
    assert.match(document.querySelector('[data-probe-status=verified]')?.textContent ?? '', /未知/);
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'another-model');
    assert.equal(finish.disabled, true, 'verification applies only to the exact model ID');
    assert.ok(!document.querySelector('[data-probe-status=verified]'));
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    await clickElement(finish);
    assert.deepEqual(requests('capyagent:model:save'), [
      {
        ...browse,
        modelId: 'manual-model',
        selection: 'pinned',
      },
    ]);
    assert.deepEqual(requests('capyagent:model:stage'), []);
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
    await typeInto(input(T.onboarding.discover.manualModelLabel), 'manual-model');
    await clickElement(button(T.onboarding.discover.verifyModel));
    assert.ok(document.querySelector('[data-probe-status=failed]'));
    assert.ok(!document.querySelector('[data-probe-status=verified]'));
    assert.ok(!document.body.textContent?.includes('provider response body'));
    assert.equal(button(T.onboarding.finish).disabled, true);
    assert.deepEqual(requests('capyagent:model:save'), []);
  } finally {
    await stop();
    window.localStorage.clear();
  }
});
