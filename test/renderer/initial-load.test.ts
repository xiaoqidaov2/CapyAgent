import assert from 'node:assert/strict';
import test from 'node:test';
import type { InvokeChannelName, ScheduleSummary } from '../../src/contracts/ipc.js';
import {
  type InitialBridge,
  type InitialEnvelope,
  loadInitialResources,
  loadInitialState,
  startInitialLoad,
} from '../../src/renderer/state/initial-load.js';

/**
 * 首屏加载的回归：没有会话时也必须读取右栏快照（定时任务/能力/活动）。
 * 旧实现先 `if (first === undefined) return`，导致空会话启动后右栏一直空。
 */

const SCHEDULE: ScheduleSummary = {
  scheduleId: 'sch-1',
  name: '每日委托',
  enabled: true,
  nextRunAt: '2026-12-10T01:00:00.000Z',
};

function bridgeRecorder(calls: string[], schedules: readonly ScheduleSummary[]): InitialBridge {
  return {
    async invoke<C extends InvokeChannelName>(
      channel: C,
      _payload: unknown,
    ): Promise<InitialEnvelope> {
      calls.push(channel);
      switch (channel) {
        case 'capyagent:session:list':
          return { ok: true, data: [] };
        case 'capyagent:schedule:list':
          return { ok: true, data: [...schedules] };
        case 'capyagent:activity:today':
          return {
            ok: true,
            data: {
              runs: 0,
              succeeded: 0,
              failed: 0,
              stopped: 0,
              modelCalls: 0,
              tokens: 0,
              costUsd: null,
            },
          };
        case 'capyagent:capability:get':
          return { ok: true, data: {} };
        default:
          return { ok: false, code: 'unexpected', message: channel };
      }
    },
  };
}

test('会话为空时仍加载调度列表与右栏快照', async () => {
  const calls: string[] = [];
  const loaded = await loadInitialState(bridgeRecorder(calls, [SCHEDULE]));
  assert.ok(loaded !== undefined);
  assert.deepEqual(loaded.sessions, []);
  assert.equal(loaded.sessionView, undefined);
  assert.deepEqual(loaded.snapshot.schedules, [SCHEDULE]);
  assert.equal(loaded.scheduleError, undefined);
  assert.ok(calls.includes('capyagent:schedule:list'));
  assert.ok(calls.includes('capyagent:capability:get'));
  assert.ok(calls.includes('capyagent:activity:today'));
  assert.ok(!calls.includes('capyagent:budget:get'), 'no run-scoped usage without a run');
});

test('调度列表失败时保留错误消息，不伪造空成功', async () => {
  const calls: string[] = [];
  const base = bridgeRecorder(calls, []);
  const failing: InitialBridge = {
    invoke<C extends InvokeChannelName>(channel: C, payload: unknown): Promise<InitialEnvelope> {
      if (channel === 'capyagent:schedule:list') {
        return Promise.resolve({ ok: false, code: 'STORE_READ_FAILED', message: '坏文件' });
      }
      return base.invoke(channel, payload);
    },
  };
  const loaded = await loadInitialState(failing);
  assert.ok(loaded !== undefined);
  assert.equal(loaded.scheduleError, '坏文件');
  assert.deepEqual(loaded.snapshot.schedules, []);
});

/* ------------------------------------------------- T07 independent resources */

const SESSION_SUMMARY = {
  sessionId: 'ses-1',
  title: '首个会话',
  mode: 'explore' as const,
  updatedAt: '2026-12-10T00:00:00.000Z',
  lastRun: { runId: 'run-1', at: '2026-12-10T00:00:00.000Z' },
};

const MODEL_CONFIG = {
  path: 'C:/data/gui-runtime.json',
  exists: false,
  config: null,
  error: null,
  credential: { envDetected: false, envNames: [], secretsDetected: false },
};

function fullBridge(overrides: {
  sessions?: InitialEnvelope;
  open?: (call: number) => InitialEnvelope;
  schedules?: InitialEnvelope;
  capability?: InitialEnvelope;
  activity?: InitialEnvelope;
  model?: InitialEnvelope;
}): { bridge: InitialBridge; calls: string[]; openCalls: () => number } {
  let opens = 0;
  const calls: string[] = [];
  const bridge: InitialBridge = {
    async invoke<C extends InvokeChannelName>(
      channel: C,
      _payload: unknown,
    ): Promise<InitialEnvelope> {
      calls.push(channel);
      switch (channel) {
        case 'capyagent:session:list':
          return overrides.sessions ?? { ok: true, data: [SESSION_SUMMARY] };
        case 'capyagent:session:open': {
          opens += 1;
          return (
            overrides.open?.(opens) ?? {
              ok: true,
              data: { session: SESSION_SUMMARY, items: [], runs: [], candidates: [] },
            }
          );
        }
        case 'capyagent:capability:get':
          return overrides.capability ?? { ok: true, data: { status: 'ready' } };
        case 'capyagent:schedule:list':
          return overrides.schedules ?? { ok: true, data: [SCHEDULE] };
        case 'capyagent:activity:today':
          return (
            overrides.activity ?? {
              ok: true,
              data: {
                runs: 0,
                succeeded: 0,
                failed: 0,
                stopped: 0,
                modelCalls: 0,
                tokens: 0,
                costUsd: null,
              },
            }
          );
        case 'capyagent:runtime-config:get':
          return overrides.model ?? { ok: true, data: MODEL_CONFIG };
        default:
          return { ok: false, code: 'unexpected', message: channel };
      }
    },
  };
  return { bridge, calls, openCalls: () => opens };
}

test('initial resources 独立 loading/error/data：session list 失败不挡能力/日程/模型', async () => {
  const { bridge } = fullBridge({
    sessions: { ok: false, code: 'STORE_READ_FAILED', message: '会话文件损坏' },
  });
  const handle = startInitialLoad(bridge);
  assert.equal(handle.resources.sessions.loading, true);
  assert.equal(handle.resources.sessions.data, undefined);
  assert.equal(handle.resources.sessions.error, undefined);
  assert.equal(handle.resources.capability.loading, true);
  assert.equal(handle.resources.schedules.loading, true);
  assert.equal(handle.resources.model.loading, true);

  const resources = await handle.ready;
  assert.equal(resources.sessions.status, 'error');
  assert.equal(resources.sessions.loading, false);
  assert.equal(resources.sessions.data, undefined);
  assert.equal(resources.sessions.error?.code, 'STORE_READ_FAILED');
  assert.equal(resources.capability.status, 'ready');
  assert.deepEqual(resources.capability.data, { status: 'ready' });
  assert.equal(resources.schedules.status, 'ready');
  assert.deepEqual(resources.schedules.data, [SCHEDULE]);
  assert.equal(resources.activity.status, 'ready');
  assert.equal(resources.model.status, 'ready');
  assert.equal(resources.model.data?.path, MODEL_CONFIG.path);
  assert.equal(resources.openSession.status, 'ready');
  assert.equal(resources.openSession.data, undefined);

  const loaded = await loadInitialState(bridge);
  assert.ok(loaded !== undefined);
  assert.deepEqual(loaded.sessions, []);
  assert.deepEqual(loaded.snapshot.schedules, [SCHEDULE]);
  assert.equal(loaded.sessionError, '会话文件损坏');
  assert.equal(loaded.lastRunId, undefined);
});

test('initial resources 单项失败独立成 error，其他资源仍 ready', async () => {
  const { bridge } = fullBridge({
    schedules: { ok: false, code: 'CONTRACT_VALIDATION_FAILED', message: '坏日程行' },
    model: { ok: false, code: 'IPC_INTERNAL_ERROR', message: '模型配置读取失败' },
    capability: { ok: false, code: 'DEVICE_MAA_LOAD_FAILED', message: 'maa 未加载' },
  });
  const resources = await loadInitialResources(bridge);
  assert.equal(resources.schedules.error?.message, '坏日程行');
  assert.equal(resources.schedules.data, undefined);
  assert.equal(resources.model.error?.message, '模型配置读取失败');
  assert.equal(resources.capability.error?.code, 'DEVICE_MAA_LOAD_FAILED');
  assert.equal(resources.sessions.status, 'ready');
  assert.equal(resources.activity.status, 'ready');
  assert.equal(resources.openSession.status, 'ready');
  assert.ok(resources.openSession.data !== undefined);
});

test('session:open 失败单独成 error 并可单独重试，不重取其他资源', async () => {
  const { bridge, calls, openCalls } = fullBridge({
    open: (call) =>
      call === 1
        ? { ok: false, code: 'STORE_READ_FAILED', message: '会话暂时读不到' }
        : {
            ok: true,
            data: { session: SESSION_SUMMARY, items: [], runs: [], candidates: [] },
          },
  });
  const observed: Array<{ key: string; status: string; loading: boolean }> = [];
  const handle = startInitialLoad(bridge, {
    onResource: (key, resource) => {
      observed.push({ key, status: resource.status, loading: resource.loading });
    },
  });
  const first = await handle.ready;
  assert.equal(first.openSession.status, 'error');
  assert.equal(first.openSession.loading, false);
  assert.equal(first.openSession.error?.message, '会话暂时读不到');
  assert.equal(first.sessions.status, 'ready');
  assert.equal(first.schedules.status, 'ready');
  assert.equal(openCalls(), 1);
  const callsAfterFirst = calls.length;

  const retried = await handle.retryOpen();
  assert.equal(retried.status, 'ready');
  assert.equal(retried.error, undefined);
  assert.equal(
    (retried.data as { session: { sessionId: string } } | undefined)?.session.sessionId,
    'ses-1',
  );
  assert.equal(openCalls(), 2);
  assert.equal(calls.length, callsAfterFirst + 1, 'retryOpen only retries session:open');
  assert.ok(
    observed.some((entry) => entry.key === 'openSession' && entry.status === 'loading'),
    'retry returns through loading state',
  );

  const loaded = await loadInitialState(bridge);
  assert.ok(loaded?.sessionView !== undefined);
  assert.equal(loaded.sessionOpenError, undefined);
  assert.equal(loaded.lastRunId, 'run-1');
});

test('单个资源 reload 只重取那一个通道', async () => {
  const { bridge, calls } = fullBridge({});
  const handle = startInitialLoad(bridge);
  await handle.ready;
  const before = calls.length;
  const reloaded = await handle.reload('schedules');
  assert.equal(reloaded.status, 'ready');
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1), 'capyagent:schedule:list');
});
