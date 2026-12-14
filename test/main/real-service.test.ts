import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PolicyAuthorizationGate } from '../../src/app/authorization.js';
import type {
  CliPorts,
  CompositionResult,
  CreatedRecognizer,
  RecognitionSummary,
} from '../../src/cli/composition.js';
import { workflowCandidateSchema } from '../../src/contracts/candidate.js';
import { candidateRecordSchema } from '../../src/contracts/candidate-record.js';
import type {
  DeviceCapabilities,
  ProbeVerifier,
  WindowBinding,
  WindowFilter,
  WindowSummary,
} from '../../src/contracts/device.js';
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { HostPort } from '../../src/contracts/host.js';
import type { CapabilityEvent, RunEventBatch } from '../../src/contracts/ipc.js';
import type { ModelPort } from '../../src/contracts/model.js';
import type { RecognitionRequest, RecognitionResult } from '../../src/contracts/recognition.js';
import type {
  PendingSideEffect,
  RunEvent,
  RunProgress,
  RunState,
} from '../../src/contracts/run.js';
import type { Workflow, WorkflowRef } from '../../src/contracts/workflow.js';
import { ledgerDigest } from '../../src/core/loop/integrity.js';
import type {
  AssertionEvaluator,
  Clock,
  EventSink as LoopEventSink,
  ProbeOutcome,
} from '../../src/core/loop/ports.js';
import { MemoryProbeCacheStore } from '../../src/core/probe/cache.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { CandidateStore } from '../../src/core/store/candidate-store.js';
import { FileCheckpointStore } from '../../src/core/trace/checkpoint.js';
import { DEFAULT_MOCK_WINDOW, MockDevice } from '../../src/device/mock/mock-device.js';
import type { RecordingOptions, RecordingResult } from '../../src/device/windows/input-recorder.js';
import type { WindowQueryBackend } from '../../src/device/windows/win32-query.js';
import { createRouter } from '../../src/main/ipc/router.js';
import { createGuiService } from '../../src/main/services/create-service.js';
import { demoCandidateView } from '../../src/main/services/demo-fixtures.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  createGuiRunExecutor,
  type GuiDeviceSeams,
  type GuiRunExecutor,
  type GuiRunExecutorArgs,
  type GuiRunExecutorResult,
  type GuiRuntimeConfig,
  loadGuiRuntimeConfig,
  loadGuiWorkConfig,
  RealGuiService,
} from '../../src/main/services/real-service.js';
import { RunEventBroker } from '../../src/main/services/run-broker.js';
import { clickStep, labelAssertion, makeWorkflow } from '../workflow/support.js';

/**
 * 真实 GUI 服务（Issue #27）：服务选择、事件合批/重放、会话持久化、停止边界、
 * 未接线显式报错。运行执行器用替身，避免测试依赖真实设备与模型；真实
 * `runComposition` 路径由 `test/cli/composition.test.ts` 覆盖。
 */

const GAME_PROFILE = path.resolve('docs/g0-evidence/game-profile.json');
const BUDGET = { maxSteps: 3, maxDurationMs: 60_000, maxTokens: 50_000 };

type Captured = { batches: RunEventBatch[]; capability: unknown[] };

function sinkOf(captured: Captured): EventSink {
  return {
    runEvent(batch) {
      captured.batches.push(batch);
    },
    capabilityEvent(event) {
      captured.capability.push(event);
    },
  };
}

function runStateEvent(
  runId: string,
  from: 'Observing' | 'Deciding',
  to: 'Deciding' | 'Guarding',
): RunEvent {
  return {
    runId,
    stepId: '',
    state: to,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    type: 'run.state',
    from,
    to,
    reason: 'test transition',
  };
}

/** 让出一轮事件循环（不等待墙钟时间）：给测试线程机会设置暂停/纠正请求。 */
async function nextTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

async function envFingerprint() {
  const raw = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  return envFingerprintSchema.parse(JSON.parse(raw));
}

/** 测试替身的最小进度投影：与服务层消费的 `RunProgress` 契约一致。 */
function liveProgress(
  args: GuiRunExecutorArgs,
  state: RunState,
  fingerprint: RunProgress['envFingerprint'],
  pendingSideEffects: PendingSideEffect[] = [],
): RunProgress {
  if (!('gameProfileRef' in args.config)) throw new Error('explore needs a window config');
  return {
    schemaVersion: 1,
    runId: args.runId,
    sessionId: args.sessionId,
    mode: 'explore',
    gameProfileRef: args.config.gameProfileRef,
    startedAt: new Date(args.clock.now()).toISOString(),
    state,
    stepId: 'S07',
    modelCalls: 0,
    steps: { total: 0, succeeded: 0, failed: 0, interrupted: 0, skipped: 0 },
    budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
    envFingerprint: fingerprint,
    pendingSideEffects,
  };
}

async function tempDataRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'lingyi-gui-'));
}

function runtimeFile(dataRoot: string, extra: Record<string, unknown> = {}): Promise<void> {
  return writeFile(
    path.join(dataRoot, 'gui-runtime.json'),
    JSON.stringify(
      {
        executable: 'C:/mock/mock-game.exe',
        gameProfilePath: GAME_PROFILE,
        goalAssertions: [
          {
            kind: 'pixel',
            mode: 'point',
            color: '#ffffff',
            region: { x: 0, y: 0, width: 1, height: 1 },
            point: { x: 0.5, y: 0.5 },
          },
        ],
        budget: BUDGET,
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
}

async function loadedConfig(
  dataRoot: string,
  extra: Record<string, unknown> = {},
): Promise<GuiRuntimeConfig> {
  await runtimeFile(dataRoot, extra);
  return loadGuiRuntimeConfig(dataRoot);
}

const READY_MAA: RecognitionSummary = {
  choice: 'maa',
  templatesDir: 'C:/tpl',
  templateIds: [],
  ocrModelDir: 'C:/models/ocr',
  ocrReady: true,
};

/** 假端口：只满足执行器用到的部分（device 取消、模型档案、识别摘要、close）。 */
function fakeCliPorts(recognition: RecognitionSummary): {
  readonly ports: CliPorts;
  readonly closeCount: () => number;
} {
  let closed = 0;
  const ports = {
    ports: {
      device: { cancel: () => undefined, dispose: async () => undefined },
      model: { profile: { id: 'fake-model' } },
    },
    model: {
      endpointId: '(fake)',
      modelId: '(fake)',
      imageInput: false,
      contextWindowTokens: 1,
      offered: [],
    },
    recognizer: recognition.choice,
    recognition,
    close: async () => {
      closed += 1;
    },
  } as unknown as CliPorts;
  return { ports, closeCount: () => closed };
}

function doneOutcome(runId: string): CompositionResult {
  return {
    result: {
      runId,
      terminal: 'Done',
      modelCalls: 1,
      steps: 1,
      budget: { stepsUsed: 1, durationMs: 20, tokensUsed: 7, costUsed: null },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      pendingSideEffects: [],
    },
    tracePath: `traces/${runId}/trace.jsonl`,
  } as unknown as CompositionResult;
}

test('broker: 编号连续、合批推送，并按 fromSeq 重放', () => {
  const captured: Captured = { batches: [], capability: [] };
  const broker = new RunEventBroker({
    sink: sinkOf(captured),
    now: () => 1_700_000_000_000,
    maxBatch: 2,
    batchMs: 1_000,
  });
  broker.createRun('run-1');

  assert.equal(broker.emit(runStateEvent('run-1', 'Observing', 'Deciding')), true);
  assert.equal(broker.emit(runStateEvent('run-1', 'Deciding', 'Guarding')), true);
  assert.equal(broker.emit(runStateEvent('run-1', 'Observing', 'Deciding')), true);
  assert.equal(broker.lastSeq('run-1'), 3);

  // 未订阅时不推送；订阅后从 0 重放三批（maxBatch=2）。
  assert.equal(captured.batches.length, 0);
  broker.subscribe('run-1', 0);
  assert.equal(captured.batches.length, 2);
  assert.deepEqual(
    captured.batches.flatMap((batch) => batch.events.map((entry) => entry.seq)),
    [1, 2, 3],
  );

  // 已消费到 3：再次订阅不重放。
  const before = captured.batches.length;
  broker.subscribe('run-1', 3);
  assert.equal(captured.batches.length, before);
  broker.dispose();
});

test('broker: 不合规事件被丢弃且不占 seq', () => {
  const captured: Captured = { batches: [], capability: [] };
  const broker = new RunEventBroker({
    sink: sinkOf(captured),
    now: () => 0,
    log: () => undefined,
  });
  broker.createRun('run-1');
  const invalid = { runId: 'run-1', type: 'run.state' } as unknown as RunEvent;
  assert.equal(broker.emit(invalid), false);
  assert.equal(broker.lastSeq('run-1'), 0);
  broker.dispose();
});

test('服务选择：--demo 走 DemoGuiService，默认走 RealGuiService', () => {
  const captured: Captured = { batches: [], capability: [] };
  const sink = sinkOf(captured);
  assert.ok(
    createGuiService({ demo: true, sink, dataRoot: 'C:/tmp/demo' }) instanceof DemoGuiService,
  );
  assert.ok(
    createGuiService({ demo: false, sink, dataRoot: 'C:/tmp/real' }) instanceof RealGuiService,
  );
});

test('真实服务：提交目标 → 运行 → 会话/报告落盘，事件可重放', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const captured: Captured = { batches: [], capability: [] };
    const fingerprint = await envFingerprint();
    const done = Promise.withResolvers<void>();

    const executor: GuiRunExecutor = async (args) => {
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: new Date(1_700_000_000_000).toISOString(),
        type: 'run.started',
        mode: 'explore',
        budgetPolicy: args.budget,
        envFingerprint: fingerprint,
      });
      args.events.emit(runStateEvent(args.runId, 'Observing', 'Deciding'));
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Done',
        timestamp: new Date(1_700_000_001_000).toISOString(),
        type: 'run.ended',
        terminal: 'Done',
      });
      done.resolve();
      return {
        result: {
          runId: args.runId,
          terminal: 'Done',
          modelCalls: 1,
          steps: 2,
          budget: { stepsUsed: 2, durationMs: 1000, tokensUsed: 42, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };

    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    assert.deepEqual(await service.listSessions(), []);
    const acceptance = await service.submitGoal({
      text: '打开设置',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.equal(acceptance.accepted, true);
    assert.ok(acceptance.runId);

    await done.promise;
    await service.waitForIdle();

    const sessions = await service.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, '打开设置');

    const view = await service.openSession({ sessionId: acceptance.sessionId });
    const kinds = view.items.map((item) => item.kind);
    assert.deepEqual(kinds, ['user_goal', 'card', 'agent_conclusion']);
    assert.equal(view.runs[0]?.terminal, 'Done');
    assert.equal(view.session.lastRun?.terminal, 'Done');

    // 运行期间没有订阅者：订阅时从 0 重放；再次订阅同样从 0 重放。
    const subscription = await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    assert.equal(subscription.lastSeq, 3);
    assert.deepEqual(
      captured.batches.flatMap((batch) => batch.events.map((entry) => entry.seq)),
      [1, 2, 3],
    );
    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    assert.deepEqual(
      captured.batches.flatMap((batch) => batch.events.map((entry) => entry.seq)),
      [1, 2, 3, 1, 2, 3],
    );

    const snapshot = await service.runSnapshot({ runId: acceptance.runId });
    assert.equal(snapshot.report.terminal, 'Done');
    assert.equal(snapshot.report.modelCalls, 1);
    assert.equal(snapshot.report.traceRef.path, `traces/${acceptance.runId}/trace.jsonl`);

    const activity = await service.todayActivity();
    assert.equal(activity.runs, 1);
    assert.equal(activity.succeeded, 1);
    assert.equal(activity.tokens, 42);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('真实服务：危险动作的授权事件在决定前送达，决定后的重发被丢弃', {
  timeout: 10_000,
}, async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const captured: Captured = { batches: [], capability: [] };
    const seenAuth: Array<{
      seq: number;
      event: Extract<RunEvent, { type: 'authorization.required' }>;
    }> = [];
    const firstAuth =
      Promise.withResolvers<Extract<RunEvent, { type: 'authorization.required' }>>();
    let enteredRequest = false;
    let requestReturned = false;
    let requestReturnedWhenFirstSeen: boolean | undefined;
    const sink: EventSink = {
      runEvent(batch) {
        captured.batches.push(batch);
        for (const entry of batch.events) {
          if (entry.event.type !== 'authorization.required') continue;
          seenAuth.push({ seq: entry.seq, event: entry.event });
          if (requestReturnedWhenFirstSeen === undefined) {
            requestReturnedWhenFirstSeen = requestReturned;
            firstAuth.resolve(entry.event);
          }
        }
      },
      capabilityEvent(event) {
        captured.capability.push(event);
      },
    };

    const executor: GuiRunExecutor = async (args) => {
      const request = {
        runId: args.runId,
        stepId: 'S07',
        actionDigest: 'digest-apply-patch',
        sideEffect: 'dangerous' as const,
      };
      enteredRequest = true;
      const decision = await args.authorization.request(request);
      requestReturned = true;
      assert.equal(decision.granted, true);
      // 复刻 loop.ts:2111 的行为：拿到决定后重发同 authId 的事件。
      args.events.emit({
        runId: args.runId,
        stepId: request.stepId,
        state: 'Guarding',
        timestamp: new Date(1_700_000_001_000).toISOString(),
        type: 'authorization.required',
        authId: decision.authId,
        actionDigest: request.actionDigest,
        sideEffect: request.sideEffect,
      });
      return doneOutcome(args.runId);
    };

    const service = new RealGuiService({ sink, dataRoot, runtimeConfig: config, executor });
    const acceptance = await service.submitGoal({
      text: '打危险补丁',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.ok(acceptance.runId);
    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });

    const auth = await firstAuth.promise;
    assert.equal(enteredRequest, true);
    assert.equal(requestReturnedWhenFirstSeen, false, '授权事件必须早于 request() 返回');
    assert.equal(auth.state, 'AwaitingAuthorization');
    assert.equal(auth.sideEffect, 'dangerous');

    const receipt = await service.respondAuthorization({
      authId: auth.authId,
      scope: { runId: auth.runId, stepId: auth.stepId },
      decision: 'approve_once',
    });
    assert.equal(receipt.authId, auth.authId);
    assert.equal(receipt.decision, 'approve_once');

    await service.waitForIdle();
    assert.equal(requestReturned, true);
    // 决定后的重发必须被丢弃：界面上同一 authId 只有一张卡，且不会被重置。
    assert.equal(seenAuth.length, 1);
    assert.equal(seenAuth[0]?.event.authId, auth.authId);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('真实服务：停止在未发输入时返回 before_input，重复停止幂等', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const executor: GuiRunExecutor = async (args) => {
      const aborted = Promise.withResolvers<GuiRunExecutorResult>();
      args.signal.addEventListener('abort', () => {
        aborted.resolve({
          result: {
            runId: args.runId,
            terminal: 'Aborted',
            reason: 'user_stop',
            modelCalls: 0,
            steps: 0,
            budget: { stepsUsed: 0, durationMs: 10, tokensUsed: 0, costUsed: null },
            ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
            pendingSideEffects: [],
          },
          tracePath: `traces/${args.runId}/trace.jsonl`,
        });
      });
      return aborted.promise;
    };

    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const acceptance = await service.submitGoal({
      text: '停止我',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.ok(acceptance.runId);
    const first = await service.stopRun({ runId: acceptance.runId });
    // 立即第二次停止：运行可能还没收尾，必须返回同一个时间戳/边界。
    const second = await service.stopRun({ runId: acceptance.runId });
    assert.deepEqual(second, first);
    await service.waitForIdle();
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Aborted');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器启动前失败：仍发一条真实的 run.ended，会话记录失败', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const captured: Captured = { batches: [], capability: [] };
    const executor: GuiRunExecutor = async () => {
      throw new LingyiError(ERROR.MODEL_AUTH_FAILED, 'model endpoint is not configured');
    };
    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const acceptance = await service.submitGoal({
      text: '会失败',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await service.waitForIdle();

    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Failed');
    await service.subscribeRun({ runId, fromSeq: 0 });
    const events = captured.batches.flatMap((batch) => batch.events.map((entry) => entry.event));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, 'run.ended');
    if (events[0]?.type === 'run.ended') {
      assert.equal(events[0].terminal, 'Failed');
      assert.equal(events[0].errorCode, ERROR.MODEL_AUTH_FAILED);
    }
    await assert.rejects(() => service.runSnapshot({ runId }), /Trace/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：暂停→快照 paused→恢复→纠正→中断→停止', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const fingerprint = await envFingerprint();
    const captured: Captured = { batches: [], capability: [] };
    const ready = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const correctionSeen = Promise.withResolvers<string | undefined>();
    const interrupted = Promise.withResolvers<void>();
    const at = new Date(1_700_000_000_000).toISOString();

    const abortedResult = (args: GuiRunExecutorArgs): GuiRunExecutorResult => ({
      result: {
        runId: args.runId,
        terminal: 'Aborted',
        reason: 'user_stop',
        modelCalls: 0,
        steps: 1,
        budget: { stepsUsed: 1, durationMs: 1000, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    });

    const executor: GuiRunExecutor = async (args) => {
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: at,
        type: 'run.started',
        mode: 'explore',
        budgetPolicy: args.budget,
        envFingerprint: fingerprint,
      });
      args.events.emit(runStateEvent(args.runId, 'Observing', 'Deciding'));
      args.control.bind(
        { inputSent: () => false, waiting: () => true, sideEffect: () => 'readOnly' },
        () => interrupted.resolve(),
      );
      args.control.publish(liveProgress(args, 'Observing', fingerprint));
      ready.resolve();

      while (!args.control.pauseRequested() && !args.signal.aborted) await nextTurn();
      if (args.signal.aborted) return abortedResult(args);
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Paused',
        timestamp: at,
        type: 'run.state',
        from: 'Deciding',
        to: 'Paused',
        reason: 'pause',
      });
      args.control.publish(liveProgress(args, 'Paused', fingerprint));
      paused.resolve();
      try {
        await args.control.whenResumed(args.signal);
      } catch {
        return abortedResult(args);
      }
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Observing',
        timestamp: at,
        type: 'run.state',
        from: 'Paused',
        to: 'Observing',
        reason: 'resume',
      });
      args.control.publish(liveProgress(args, 'Observing', fingerprint));
      resumed.resolve();

      while (args.control.pendingCorrection() === undefined && !args.signal.aborted)
        await nextTurn();
      if (args.signal.aborted) return abortedResult(args);
      correctionSeen.resolve(args.control.consumeCorrection()?.text);
      while (!args.signal.aborted) await nextTurn();
      return abortedResult(args);
    };

    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const acceptance = await service.submitGoal({
      text: '暂停走查',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await ready.promise;

    // 运行中快照：无终态、事件水位与最近事件来自代理，状态取事件流。
    const running = await service.runSnapshot({ runId });
    assert.equal(running.report.terminal, undefined);
    assert.equal('terminal' in running.report, false);
    assert.equal(running.report.state, 'Deciding');
    assert.ok(running.lastSeq >= 2);
    assert.ok(running.recent.length >= 2);
    assert.deepEqual(running.pendingSideEffects, []);

    await service.pauseRun({ runId });
    await paused.promise;
    const pausedSnapshot = await service.runSnapshot({ runId });
    assert.equal(pausedSnapshot.report.state, 'Paused');
    const reopened = await service.openSession({ sessionId: acceptance.sessionId });
    assert.equal(reopened.activeRun?.report.state, 'Paused');

    const resumeReceipt = await service.resumeRun({ runId });
    assert.deepEqual(resumeReceipt, { resumed: true, pendingSideEffects: [], kind: 'continued' });
    await resumed.promise;

    const correction = await service.correctRun({ runId, text: '先打开设置' });
    assert.deepEqual(correction, {
      accepted: true,
      boundary: 'before_input',
      effectAt: 'next_decision',
    });
    assert.equal(await correctionSeen.promise, '先打开设置');

    const boundary = await service.interruptStep({ runId });
    assert.equal(boundary, 'wait_ended');
    await interrupted.promise;

    const stopReceipt = await service.stopRun({ runId });
    assert.equal(stopReceipt.boundary, 'before_input');
    await service.waitForIdle();
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Aborted');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：待确认副作用阻断恢复（RUN_RESUME_BLOCKED）', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const fingerprint = await envFingerprint();
    const ready = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const cleared = Promise.withResolvers<void>();
    const clearApplied = Promise.withResolvers<void>();
    const at = new Date(1_700_000_000_000).toISOString();
    const pending: PendingSideEffect = {
      stepId: 'S12',
      actionDigest: 'digest-s12',
      sideEffect: 'dangerous',
      status: 'possibly_executed',
      confirmation: 'pending',
      recordedAt: at,
    };

    const executor: GuiRunExecutor = async (args) => {
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: at,
        type: 'run.started',
        mode: 'explore',
        budgetPolicy: args.budget,
        envFingerprint: fingerprint,
      });
      args.control.publish(liveProgress(args, 'Observing', fingerprint));
      ready.resolve();
      while (!args.control.pauseRequested() && !args.signal.aborted) await nextTurn();
      args.control.publish(liveProgress(args, 'Paused', fingerprint, [pending]));
      paused.resolve();
      await cleared.promise;
      args.control.publish(liveProgress(args, 'Paused', fingerprint));
      clearApplied.resolve();
      await args.control.whenResumed(args.signal);
      while (!args.signal.aborted) await nextTurn();
      return {
        result: {
          runId: args.runId,
          terminal: 'Aborted',
          reason: 'user_stop',
          modelCalls: 0,
          steps: 0,
          budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };

    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const acceptance = await service.submitGoal({
      text: '副作用阻断',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await ready.promise;
    await service.pauseRun({ runId });
    await paused.promise;

    await assert.rejects(
      () => service.resumeRun({ runId, fromCheckpoint: true }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        return true;
      },
    );
    await assert.rejects(
      () => service.resumeRun({ runId }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.RUN_RESUME_BLOCKED);
        assert.match(error.detail ?? '', /S12/);
        return true;
      },
    );

    cleared.resolve();
    await clearApplied.promise;
    const receipt = await service.resumeRun({ runId });
    assert.deepEqual(receipt, { resumed: true, pendingSideEffects: [], kind: 'continued' });
    await service.stopRun({ runId });
    await service.waitForIdle();
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：没有活跃运行时报明确错误，不回退演示数据', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const executor: GuiRunExecutor = async (args) => ({
      result: {
        runId: args.runId,
        terminal: 'Done',
        modelCalls: 0,
        steps: 0,
        budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });

    for (const call of [
      () => service.correctRun({ runId: 'run-missing', text: '纠正' }),
      () => service.pauseRun({ runId: 'run-missing' }),
      () => service.resumeRun({ runId: 'run-missing' }),
      () => service.interruptStep({ runId: 'run-missing' }),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        return true;
      });
    }

    const acceptance = await service.submitGoal({
      text: '很快结束',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await service.waitForIdle();
    for (const call of [
      () => service.correctRun({ runId, text: '太晚了' }),
      () => service.pauseRun({ runId }),
      () => service.resumeRun({ runId }),
      () => service.interruptStep({ runId }),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.RUN_TRANSITION_INVALID);
        return true;
      });
    }
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：进程重启后从磁盘 checkpoint 重建运行', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const started = Promise.withResolvers<void>();
    const hangExecutor: GuiRunExecutor = async () => {
      started.resolve();
      return await new Promise<never>(() => undefined);
    };
    const first = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor: hangExecutor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const acceptance = await first.submitGoal({
      text: '重启后恢复',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await started.promise;
    await first.dispose();

    const ledger = { schemaVersion: 1 as const, entries: {}, pendingSideEffects: [] };
    await new FileCheckpointStore(dataRoot).write({
      runId,
      seq: 0,
      mode: 'explore',
      schemaVersion: 1,
      workflowState: { stepId: 'run-start', attempt: 0, counters: { rounds: 0, modelCalls: 0 } },
      ledger,
      ledgerHash: ledgerDigest(ledger),
      pendingSideEffects: [],
      budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
      envFingerprint: 'env-digest',
      traceSeq: 0,
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });

    const seen: GuiRunExecutorArgs[] = [];
    const resumeExecutor: GuiRunExecutor = async (args) => {
      seen.push(args);
      return {
        result: {
          runId: args.runId,
          terminal: 'Done',
          modelCalls: 0,
          steps: 4,
          budget: { stepsUsed: 4, durationMs: 0, tokensUsed: 0, costUsed: null },
          ledger,
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };
    const second = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor: resumeExecutor,
      clock: { now: () => 1_700_000_000_000 },
    });
    // 重启后的 session:open 必须直接给出可重建状态，而不是等用户点一次才发现。
    const recovered = await second.openSession({ sessionId: acceptance.sessionId });
    assert.deepEqual(recovered.runs[0]?.recovery, {
      available: true,
      resumedFrom: 0,
      pendingSideEffects: [],
    });
    const receipt = await second.resumeRun({ runId, fromCheckpoint: true });
    assert.deepEqual(receipt, {
      resumed: true,
      pendingSideEffects: [],
      kind: 'rebuilt',
      resumedFrom: 0,
    });
    await second.waitForIdle();
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.runId, runId);
    assert.equal(seen[0]?.resume?.runId, runId);
    const session = await second.openSession({ sessionId: acceptance.sessionId });
    assert.equal(session.items.filter((item) => item.kind === 'user_goal').length, 1);
    assert.equal(session.runs[0]?.terminal, 'Done');
    assert.equal(session.runs[0]?.recovery, undefined);
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：重启后有未确认副作用时恢复卡直接标记阻断', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const started = Promise.withResolvers<void>();
    const hangExecutor: GuiRunExecutor = async () => {
      started.resolve();
      return await new Promise<never>(() => undefined);
    };
    const first = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor: hangExecutor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const acceptance = await first.submitGoal({
      text: '待确认副作用重启',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await started.promise;
    await first.dispose();

    const pending: PendingSideEffect = {
      stepId: 'S12',
      actionDigest: 'digest-s12',
      sideEffect: 'dangerous',
      status: 'possibly_executed',
      confirmation: 'pending',
      recordedAt: new Date(1_700_000_000_000).toISOString(),
    };
    const ledger = { schemaVersion: 1 as const, entries: {}, pendingSideEffects: [pending] };
    await new FileCheckpointStore(dataRoot).write({
      runId,
      seq: 0,
      mode: 'explore',
      schemaVersion: 1,
      workflowState: { stepId: 'S12', attempt: 0, counters: { rounds: 0, modelCalls: 0 } },
      ledger,
      ledgerHash: ledgerDigest(ledger),
      pendingSideEffects: [pending],
      budget: { stepsUsed: 2, durationMs: 0, tokensUsed: 0, costUsed: null },
      envFingerprint: 'env-digest',
      traceSeq: 2,
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });

    const second = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor: hangExecutor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const recovered = await second.openSession({ sessionId: acceptance.sessionId });
    assert.equal(recovered.runs[0]?.recovery?.available, false);
    assert.equal(recovered.runs[0]?.recovery?.blockedReason, 'pending_side_effect');
    assert.equal(recovered.runs[0]?.recovery?.resumedFrom, 2);
    assert.deepEqual(recovered.runs[0]?.recovery?.pendingSideEffects, [pending]);
    await assert.rejects(
      () => second.resumeRun({ runId, fromCheckpoint: true }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.RUN_RESUME_BLOCKED);
        return true;
      },
    );
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('候选审查：get/edit/reject 走审查库并落盘审计', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const candidate = demoCandidateView.candidate;
    assert.equal(candidate.candidateType, 'workflow');
    if (candidate.candidateType !== 'workflow') return;
    const store = new CandidateStore(dataRoot, { clock: { now: () => 1_700_000_000_000 } });
    await store.save(candidate, {
      actor: 'test:compiler',
      at: new Date(1_700_000_000_000).toISOString(),
    });

    const executor: GuiRunExecutor = async (args) => ({
      result: {
        runId: args.runId,
        terminal: 'Done',
        modelCalls: 0,
        steps: 0,
        budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const view = await service.getCandidate({ candidateId: candidate.candidateId });
    assert.equal(view.candidate.candidateId, candidate.candidateId);
    assert.ok(view.publishBlockers.length > 0, '验证通过率不足时必须带发布阻塞项');
    assert.ok(
      view.evidence.every((entry) => entry.available === false),
      '不存在的帧不可声称可用',
    );

    const edited = await service.editCandidate({
      candidateId: candidate.candidateId,
      edits: [{ op: 'replace', path: '/steps/0/timeoutMs', value: 12_000 }],
    });
    assert.notEqual(edited.candidateId, candidate.candidateId);
    const child = await store.get(edited.candidateId);
    assert.equal(child.parentCandidateId, candidate.candidateId);
    assert.equal(child.status, 'draft');
    const firstStep = child.proposed.steps[0];
    assert.equal(firstStep?.timeoutMs, 12_000);

    await service.rejectCandidate({ candidateId: candidate.candidateId, reason: '参数不合规' });
    const rejected = await store.get(candidate.candidateId);
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.review?.reason, '参数不合规');
    const audit = await store.audit(candidate.candidateId);
    assert.deepEqual(
      audit.map((entry) => entry.action),
      ['created', 'edited', 'rejected'],
    );

    const acceptance = await service.submitGoal({
      text: '候选会话',
      mode: 'explore',
      budget: BUDGET,
    });
    await service.waitForIdle();
    const session = await service.openSession({ sessionId: acceptance.sessionId });
    assert.ok(
      session.candidates.some((entry) => entry.candidate.candidateId === candidate.candidateId),
      '会话重开时审查库候选必须出现在候选卡数据里',
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('发布前自动复跑 3 次，validation 由执行器写入', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const workflow = makeWorkflow({ steps: [clickStep('s1', { sideEffect: 'readOnly' })] });
    const candidate = workflowCandidateSchema.parse({
      schemaVersion: 1,
      candidateType: 'workflow',
      candidateId: 'cand-publish-1',
      origin: 'compile',
      proposed: workflow,
      diff: [],
      evidence: [],
      uncertainty: [],
      badges: [],
      status: 'ready_for_review',
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
    const store = new AssetStore(dataRoot, { clock: { now: () => 1_700_000_000_000 } });
    const saved = await store.saveCandidate(candidate);
    const calls: GuiRunExecutorArgs[] = [];
    const executor: GuiRunExecutor = async (args) => {
      calls.push(args);
      return {
        result: {
          runId: args.runId,
          terminal: 'Done',
          modelCalls: 0,
          steps: 1,
          budget: { stepsUsed: 1, durationMs: 10, tokensUsed: 0, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const published = await service.publishCandidate({
      candidateId: candidate.candidateId,
      acknowledgedBadges: [],
    });
    assert.equal(published.version, workflow.version);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((args) => args.mode === 'rerun'));
    assert.ok(calls.every((args) => args.rerun?.workflow.id === workflow.id));
    assert.ok(
      calls.every(
        (args) =>
          args.rerun?.workflowRef.id === workflow.id &&
          args.rerun?.workflowRef.version === workflow.version &&
          /^[0-9a-f]{64}$/.test(args.rerun?.workflowRef.contentHash ?? ''),
      ),
      '复跑引用必须指向候选 Workflow 的 id/版本并带内容哈希',
    );
    assert.ok(saved.contentHash.length > 0);
    const record = await store.candidates.get(candidate.candidateId);
    // 执行器写入逐次证据：status/attempts 齐全才算机器验证通过。
    assert.equal(record.validation?.runs, 3);
    assert.equal(record.validation?.passRate, 1);
    assert.equal(record.validation?.performedAt, new Date(1_700_000_000_000).toISOString());
    assert.equal(record.validation?.status, 'passed');
    assert.equal(record.validation?.attempts?.length, 3);
    assert.ok(
      record.validation?.attempts?.every(
        (attempt) => attempt.outcome === 'passed' && attempt.modelCalls === 0,
      ),
    );
    assert.equal(record.status, 'published');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('任一次复跑失败：写回 passRate 并拒绝发布', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const workflow = makeWorkflow({ steps: [clickStep('s1', { sideEffect: 'readOnly' })] });
    const candidate = workflowCandidateSchema.parse({
      schemaVersion: 1,
      candidateType: 'workflow',
      candidateId: 'cand-publish-2',
      origin: 'compile',
      proposed: workflow,
      diff: [],
      evidence: [],
      uncertainty: [],
      badges: [],
      status: 'ready_for_review',
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
    const store = new AssetStore(dataRoot, { clock: { now: () => 1_700_000_000_000 } });
    await store.saveCandidate(candidate);
    let calls = 0;
    const executor: GuiRunExecutor = async (args) => {
      calls += 1;
      return {
        result: {
          runId: args.runId,
          terminal: calls === 2 ? 'Failed' : 'Done',
          modelCalls: 0,
          steps: 1,
          budget: { stepsUsed: 1, durationMs: 10, tokensUsed: 0, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    await assert.rejects(
      service.publishCandidate({ candidateId: candidate.candidateId, acknowledgedBadges: [] }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CANDIDATE_INVALID);
        assert.equal(error.detail, 'validation_failed');
        return true;
      },
    );
    assert.equal(calls, 3);
    const record = await store.candidates.get(candidate.candidateId);
    assert.equal(record.validation?.runs, 3);
    assert.equal(record.validation?.passRate, 2 / 3);
    assert.equal(record.validation?.performedAt, new Date(1_700_000_000_000).toISOString());
    assert.equal(record.validation?.status, 'failed');
    assert.equal(record.validation?.attempts?.length, 3);
    assert.equal(record.status, 'ready_for_review');
    assert.ok(
      record.publishBlockers.some((blocker) => blocker.detail === 'validation_failed'),
      '失败结果必须留在候选记录里继续阻塞发布',
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('自动验证不执行未确认的危险步骤：零执行器调用即拒绝', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const workflow = makeWorkflow({
      steps: [clickStep('s1', { sideEffect: 'dangerous', unattendedAllowed: false })],
    });
    const candidate = workflowCandidateSchema.parse({
      schemaVersion: 1,
      candidateType: 'workflow',
      candidateId: 'cand-publish-3',
      origin: 'compile',
      proposed: workflow,
      diff: [],
      evidence: [],
      uncertainty: [],
      badges: [],
      status: 'ready_for_review',
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
    const store = new AssetStore(dataRoot, { clock: { now: () => 1_700_000_000_000 } });
    await store.saveCandidate(candidate);
    // 审查未逐项确认危险步骤：发布路径在跑复跑之前就拒绝，执行器零调用。
    // （已确认的危险步骤走授权门逐项放行，见 readyCandidate 的发布验证用例。）
    await store.candidates.approve(candidate.candidateId, {
      actor: 'test:reviewer',
      at: new Date(1_700_000_000_000).toISOString(),
    });
    let calls = 0;
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor: async () => {
        calls += 1;
        throw new Error('危险步骤不应进入执行器');
      },
      clock: { now: () => 1_700_000_000_000 },
    });

    await assert.rejects(
      service.publishCandidate({ candidateId: candidate.candidateId, acknowledgedBadges: [] }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CANDIDATE_INVALID);
        assert.equal(error.detail, 'dangerous_step_unconfirmed');
        return true;
      },
    );
    assert.equal(calls, 0);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('缺少 gui-runtime.json：提交目标报「未接线」，不返回假受理', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
    });
    await assert.rejects(
      () => service.submitGoal({ text: '没有配置', mode: 'explore', budget: BUDGET }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.match(error.message, /未接线/);
        assert.equal(error.detail, 'unwired');
        return true;
      },
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('gui-runtime.json 损坏：预算读取报错，不回退默认预算', async () => {
  const dataRoot = await tempDataRoot();
  try {
    await writeFile(path.join(dataRoot, 'gui-runtime.json'), '{ not json', 'utf8');
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
    });
    for (const payload of [{ mode: 'work' as const }, {}]) {
      await assert.rejects(
        () => service.getBudget(payload),
        (error: unknown) =>
          error instanceof LingyiError && error.code === ERROR.CONTRACT_PARAM_INVALID,
      );
    }
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('capability:get 在原生依赖加载失败时返回 lastError，而不是假能力', async () => {
  class BrokenDevice {
    capabilities(): DeviceCapabilities {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    async listWindows(): Promise<WindowSummary[]> {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    async bind(): Promise<never> {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    async probeInput(): Promise<never> {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    cancel(): void {}
    async dispose(): Promise<void> {}
  }

  const service = new RealGuiService({
    sink: sinkOf({ batches: [], capability: [] }),
    dataRoot: 'C:/tmp/no-device',
    device: new BrokenDevice(),
  });
  const snapshot = await service.getCapability();
  assert.equal(snapshot.lastError?.code, ERROR.DEVICE_MAA_LOAD_FAILED);
  await service.dispose();
});

test('listWindows 用运行配置的档案标注并优先排序，忽略渲染层的占位引用', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const seenFilters: WindowFilter[] = [];
    class TwoWindows {
      capabilities(): DeviceCapabilities {
        throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'not needed here');
      }
      async listWindows(filter: WindowFilter): Promise<WindowSummary[]> {
        seenFilters.push(filter);
        return [
          {
            hwndHex: '0x2',
            pid: 22,
            title: 'notepad',
            className: 'Notepad',
            processName: 'notepad.exe',
            clientArea: { width: 800, height: 600 },
            dpi: 96,
            minimized: false,
          },
          {
            hwndHex: '0x1',
            pid: 11,
            title: 'game',
            className: 'Engine',
            processName: 'SlayTheSpire2.exe',
            clientArea: { width: 1922, height: 1080 },
            dpi: 96,
            minimized: false,
          },
        ];
      }
      async bind(): Promise<never> {
        throw new Error('unused');
      }
      async probeInput(): Promise<never> {
        throw new Error('unused');
      }
      cancel(): void {}
      async dispose(): Promise<void> {}
    }

    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      device: new TwoWindows(),
    });
    const listed = await service.listWindows({
      gameProfileRef: { id: 'gui-runtime', version: '0.0.0', contentHash: '0'.repeat(64) },
    });
    assert.deepEqual(
      listed.map((window) => [window.title, window.matchesProfile]),
      [
        ['game', true],
        ['notepad', false],
      ],
    );
    assert.equal(seenFilters[0]?.gameProfileRef.contentHash, config.gameProfileRef.contentHash);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('GUI 探测：服务级设备注入 verifier 后，状态变化才接受（#92）', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const pending = Promise.withResolvers<Extract<CapabilityEvent, { type: 'probe.completed' }>>();
    const sink: EventSink = {
      runEvent() {},
      capabilityEvent(event) {
        if (event.type === 'probe.completed') pending.resolve(event);
      },
    };
    let evaluations = 0;
    let disposed = 0;
    const seams: GuiDeviceSeams = {
      createRecognizer: async (): Promise<CreatedRecognizer> => ({
        recognizer: {
          recognize: async () => {
            throw new Error('the injected evaluator decides; recognition is not used');
          },
        } as CreatedRecognizer['recognizer'],
        summary: READY_MAA,
        dispose: () => {
          disposed += 1;
        },
      }),
      // StateChangeVerifier 先求值后帧、再求值前帧：after=true、before=false 才算变化。
      createEvaluator: (): AssertionEvaluator => ({
        evaluate: async () => ({ passed: ++evaluations === 1, results: [] }),
      }),
      createDevice: ({ verifier }: { verifier: ProbeVerifier }) =>
        Object.assign(
          new MockDevice({
            verifier,
            // 若 verifier 没接到设备上，Mock 只会接受 foreground，断言就会失败。
            acceptedModes: ['foreground'],
          }),
          { dispose: async () => undefined },
        ),
    };
    const query: WindowQueryBackend = {
      query: async () => null,
      close: async () => undefined,
    };
    const service = new RealGuiService({
      sink,
      dataRoot,
      runtimeConfig: config,
      query,
      deviceSeams: seams,
    });

    await service.bindWindow({
      gameProfileRef: config.gameProfileRef,
      hwndHex: DEFAULT_MOCK_WINDOW.hwndHex,
    });
    const event = await pending.promise;
    assert.equal(event.result.status, 'verified');
    assert.equal(event.result.inputMode, 'post_message');
    assert.equal(event.result.attempts[0]?.stateChanged, true);
    assert.equal(evaluations, 2);
    await service.dispose();
    assert.equal(disposed, 1, '识别运行时必须随服务释放，不泄漏 Tasker/Resource');
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('GUI 探测：verifier 看不到状态变化时仍拒绝，不把未注入当拒绝（#92）', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const pending = Promise.withResolvers<Extract<CapabilityEvent, { type: 'probe.completed' }>>();
    const sink: EventSink = {
      runEvent() {},
      capabilityEvent(event) {
        if (event.type === 'probe.completed') pending.resolve(event);
      },
    };
    const seams: GuiDeviceSeams = {
      createRecognizer: async (): Promise<CreatedRecognizer> => ({
        recognizer: {
          recognize: async () => {
            throw new Error('the injected evaluator decides; recognition is not used');
          },
        } as CreatedRecognizer['recognizer'],
        summary: READY_MAA,
        dispose: () => undefined,
      }),
      // 前后帧都成立：StateChangeVerifier 判定“没有变化”。
      createEvaluator: (): AssertionEvaluator => ({
        evaluate: async () => ({ passed: true, results: [] }),
      }),
      createDevice: ({ verifier }: { verifier: ProbeVerifier }) =>
        Object.assign(
          new MockDevice({
            verifier,
            // 无 verifier 时这个设备会接受 post_message；拒绝必须来自 verifier。
            acceptedModes: ['post_message'],
          }),
          { dispose: async () => undefined },
        ),
    };
    const service = new RealGuiService({
      sink,
      dataRoot,
      runtimeConfig: config,
      query: { query: async () => null, close: async () => undefined },
      deviceSeams: seams,
    });

    await service.bindWindow({
      gameProfileRef: config.gameProfileRef,
      hwndHex: DEFAULT_MOCK_WINDOW.hwndHex,
    });
    const event = await pending.promise;
    assert.equal(event.result.status, 'no_accepted_mode');
    assert.ok(event.result.attempts.length > 0);
    assert.ok(event.result.attempts.every((attempt) => attempt.stateChanged === false));
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：gui-runtime.json 缺省 recognizer=maa，运行结束 close 端口', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    // 红检：旧实现把 recognizer 写死为 none，配置里也没有这个字段。
    assert.equal(config.recognizer, 'maa');
    const seen: string[] = [];
    const fake = fakeCliPorts(READY_MAA);
    const executor = createGuiRunExecutor({
      createPorts: async (options) => {
        seen.push(options.recognizer ?? '(unset)');
        return fake.ports;
      },
      run: async (params) => doneOutcome(params.config.runId ?? 'run-fake'),
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    await service.submitGoal({ text: '打开设置', mode: 'explore', budget: BUDGET });
    await service.waitForIdle();

    assert.deepEqual(seen, ['maa']);
    assert.equal(fake.closeCount(), 1);
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Done');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：显式 recognizer=none 透传到 createCliPorts', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot, { recognizer: 'none' });
    const seen: string[] = [];
    const fake = fakeCliPorts({
      choice: 'none',
      templatesDir: null,
      templateIds: [],
      ocrModelDir: null,
      ocrReady: false,
    });
    const executor = createGuiRunExecutor({
      createPorts: async (options) => {
        seen.push(options.recognizer ?? '(unset)');
        return fake.ports;
      },
      run: async (params) => doneOutcome(params.config.runId ?? 'run-fake'),
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });

    await service.submitGoal({ text: '像素断言', mode: 'explore', budget: BUDGET });
    await service.waitForIdle();

    assert.deepEqual(seen, ['none']);
    assert.equal(fake.closeCount(), 1);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('gui-runtime.json: 非法 recognizer 报 CONTRACT_PARAM_INVALID 并指明字段', async () => {
  const dataRoot = await tempDataRoot();
  try {
    await runtimeFile(dataRoot, { recognizer: 'auto' });
    await assert.rejects(
      () => loadGuiRuntimeConfig(dataRoot),
      (error: unknown) =>
        error instanceof LingyiError &&
        error.code === ERROR.CONTRACT_PARAM_INVALID &&
        error.message.includes('recognizer'),
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('gui-runtime.json: 模型超时缺省 120s、可配置，低于下限按字段拒绝（#91）', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const defaulted = await loadedConfig(dataRoot);
    assert.equal(defaulted.modelTimeoutMs, 120_000);
    assert.equal((await loadGuiWorkConfig(dataRoot)).modelTimeoutMs, 120_000);

    const configured = await loadedConfig(dataRoot, { modelTimeoutMs: 90_000 });
    assert.equal(configured.modelTimeoutMs, 90_000);
    assert.equal((await loadGuiWorkConfig(dataRoot)).modelTimeoutMs, 90_000);

    for (const bad of [999, 0, -1, 1.5, '60000']) {
      await assert.rejects(
        () => loadedConfig(dataRoot, { modelTimeoutMs: bad }),
        (error: unknown) =>
          error instanceof LingyiError &&
          error.code === ERROR.CONTRACT_PARAM_INVALID &&
          error.detail === 'modelTimeoutMs',
      );
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：modelTimeoutMs 透传到窗口运行（#91）', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot, { modelTimeoutMs: 75_000 });
    let seen: number | undefined;
    const fake = fakeCliPorts(READY_MAA);
    const executor = createGuiRunExecutor({
      createPorts: async () => fake.ports,
      run: async (params) => {
        seen = params.config.modelTimeoutMs;
        return doneOutcome(params.config.runId ?? 'run-fake');
      },
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });

    await service.submitGoal({ text: '带图决策', mode: 'explore', budget: BUDGET });
    await service.waitForIdle();

    assert.equal(seen, 75_000);
    assert.equal(fake.closeCount(), 1);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：OCR 模型缺失 → 运行失败（DEVICE_RECOGNITION_MODEL_MISSING），不降级且 close', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const missing: RecognitionSummary = {
      choice: 'maa',
      templatesDir: 'C:/tpl',
      templateIds: [],
      ocrModelDir: 'C:/models/ocr',
      ocrReady: false,
      ocrUnavailableDetail: 'ocr_model_missing',
      ocrUnavailableMessage:
        'OCR model files missing in C:/models/ocr: det.onnx, rec.onnx, keys.txt',
    };
    let runs = 0;
    const fake = fakeCliPorts(missing);
    const captured: Captured = { batches: [], capability: [] };
    const executor = createGuiRunExecutor({
      createPorts: async () => fake.ports,
      run: async () => {
        runs += 1;
        return doneOutcome('run-should-not-run');
      },
    });
    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const acceptance = await service.submitGoal({
      text: '打开设置',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.ok(acceptance.runId);
    await service.waitForIdle();

    // 没有「识别不可用但运行成功」的路径：循环根本没启动。
    assert.equal(runs, 0);
    assert.equal(fake.closeCount(), 1);
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Failed');

    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    const events = captured.batches.flatMap((batch) => batch.events.map((entry) => entry.event));
    const ended = events.find((event) => event.type === 'run.ended');
    assert.ok(ended !== undefined && ended.type === 'run.ended');
    assert.equal(ended.errorCode, ERROR.DEVICE_RECOGNITION_MODEL_MISSING);
    assert.match(ended.reason ?? '', /OCR 模型缺失：C:\/models\/ocr/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------------- rerun */

/** 复跑用的真实端口替身：Mock 设备 + 只按点击次数放行 goal 的模板识别。 */
function rerunCliPorts(args: {
  clock: Clock;
  events: LoopEventSink;
  mock: MockDevice;
  fingerprint: NonNullable<RunProgress['envFingerprint']>;
}): CliPorts {
  const outcome: ProbeOutcome = {
    inputMode: 'post_message',
    captureMode: 'frame_pool',
    cacheHit: false,
    evidenceRefs: [],
    envFingerprint: args.fingerprint,
    clientArea: { width: 400, height: 300 },
  };
  const recognizer = {
    recognize: async (request: RecognitionRequest): Promise<RecognitionResult> => {
      if (request.kind === 'template') {
        const clicks = args.mock.callsLog.filter((call) => call.method === 'click').length;
        const hit = request.templateId !== 'goal' || clicks >= 2;
        return { kind: 'template', hit, score: hit ? 1 : 0 };
      }
      if (request.kind === 'ocr') return { kind: 'ocr', hit: false, candidates: [] };
      if (request.kind === 'feature') return { kind: 'feature', hit: false, count: 0 };
      return { kind: 'color', hit: false, score: 0 };
    },
  };
  return {
    ports: {
      device: args.mock,
      host: {
        launch: async () => {
          throw new Error('a rerun reuses the open window');
        },
      } as unknown as HostPort,
      model: { profile: { id: 'rerun-test-model' } } as unknown as ModelPort,
      recognizer,
      authorization: new PolicyAuthorizationGate({ unattended: true }),
      probeCache: new MemoryProbeCacheStore(),
      clock: args.clock,
      events: args.events,
      createProbe: async () => ({ run: async () => outcome }),
    },
    model: {
      endpointId: '(none)',
      modelId: '(none)',
      imageInput: false,
      contextWindowTokens: 1,
      offered: [],
    },
    recognizer: 'maa',
    recognition: READY_MAA,
    close: async () => undefined,
  };
}

/** 保存并发布一个 Workflow，返回契约要求的引用（含内容哈希）。 */
async function publishedWorkflow(
  dataRoot: string,
): Promise<{ workflow: Workflow; workflowRef: WorkflowRef }> {
  const workflow = makeWorkflow({
    steps: [clickStep('open-panel'), clickStep('press-start')],
    goalAssertions: [labelAssertion('goal')],
  });
  const store = new AssetStore(dataRoot);
  const saved = await store.save({
    id: workflow.id,
    version: workflow.version,
    kind: 'workflow',
    files: [{ path: 'workflow.json', data: `${JSON.stringify(workflow)}\n` }],
  });
  await store.publish(saved.assetId, saved.version);
  return {
    workflow,
    workflowRef: {
      id: saved.assetId,
      version: saved.version,
      contentHash: saved.contentHash,
    },
  };
}

test('rerun：GUI 提交已发布 Workflow 经真实组合根跑到 Done，modelCalls=0，报告 mode=rerun', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const clock = { now: () => 1_700_000_000_000 };
    const fingerprint = await envFingerprint();
    const { workflowRef } = await publishedWorkflow(dataRoot);
    const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
    const captured: Captured = { batches: [], capability: [] };
    const executor = createGuiRunExecutor({
      createPorts: async (options) =>
        rerunCliPorts({ clock: options.clock, events: options.events, mock, fingerprint }),
    });
    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock,
    });

    // workflowRef 缺失是契约错误：这里先证明合法请求能受理。
    const acceptance = await service.submitGoal({
      text: '复跑已发布流程',
      mode: 'rerun',
      workflowRef,
    });
    assert.equal(acceptance.accepted, true);
    assert.ok(acceptance.runId);
    await service.waitForIdle();

    const view = await service.openSession({ sessionId: acceptance.sessionId });
    assert.equal(view.session.mode, 'rerun');
    assert.equal(view.runs[0]?.terminal, 'Done');

    const snapshot = await service.runSnapshot({ runId: acceptance.runId });
    assert.equal(snapshot.report.mode, 'rerun');
    assert.equal(snapshot.report.terminal, 'Done');
    assert.equal(snapshot.report.modelCalls, 0);
    assert.equal(snapshot.report.steps.total, 2);

    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    const events = captured.batches.flatMap((batch) => batch.events.map((entry) => entry.event));
    const decisions = events.filter((event) => event.type === 'decision.ready');
    assert.equal(decisions.length, 2);
    assert.ok(
      decisions.every((event) => event.type === 'decision.ready' && event.source === 'workflow'),
      'a rerun decides from the workflow, never the model',
    );

    const lines = (await readFile(snapshot.report.traceRef.path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; step?: { action?: { kind?: string } } });
    assert.equal(lines.filter((line) => line.type === 'modelCall').length, 0);
    const traceSteps = lines.filter((line) => line.type === 'step');
    assert.equal(traceSteps.length, 2);
    assert.ok(traceSteps.every((line) => line.step?.action?.kind === 'tap'));
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('rerun：workflowRef 缺失由 IPC 契约拒绝', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const executor: GuiRunExecutor = async () => {
      throw new Error('must not run');
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const router = createRouter({ service, register: () => undefined, log: () => undefined });
    const envelope = (await router.dispatch('lingyi:goal:submit', {
      requestId: 'req-1',
      payload: { text: '缺少引用', mode: 'rerun' },
    })) as { ok: boolean; code?: string };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.code, ERROR.IPC_PAYLOAD_INVALID);
    assert.deepEqual(await service.listSessions(), []);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('rerun：未发布、版本不符与哈希不符都在受理前显式报错', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const workflow = makeWorkflow({ steps: [clickStep('only')] });
    const store = new AssetStore(dataRoot);
    const saved = await store.save({
      id: workflow.id,
      version: workflow.version,
      kind: 'workflow',
      files: [{ path: 'workflow.json', data: `${JSON.stringify(workflow)}\n` }],
    });
    const executor: GuiRunExecutor = async () => {
      throw new Error('must not run');
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const rejectsWith = (code: string) => (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, code);
      return true;
    };

    // 已保存但未发布：CURRENT 指针不存在。
    await assert.rejects(
      () =>
        service.submitGoal({
          text: '未发布',
          mode: 'rerun',
          workflowRef: {
            id: saved.assetId,
            version: saved.version,
            contentHash: saved.contentHash,
          },
        }),
      rejectsWith(ERROR.STORE_VERSION_NOT_FOUND),
    );

    await store.publish(saved.assetId, saved.version);
    await assert.rejects(
      () =>
        service.submitGoal({
          text: '版本不符',
          mode: 'rerun',
          workflowRef: { id: saved.assetId, version: '9.9.9', contentHash: saved.contentHash },
        }),
      rejectsWith(ERROR.STORE_VERSION_NOT_FOUND),
    );
    await assert.rejects(
      () =>
        service.submitGoal({
          text: '哈希不符',
          mode: 'rerun',
          workflowRef: { id: saved.assetId, version: saved.version, contentHash: 'f'.repeat(64) },
        }),
      rejectsWith(ERROR.STORE_CHECKSUM_MISMATCH),
    );

    assert.deepEqual(await service.listSessions(), [], 'no phantom session may be recorded');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------- recording */

const RECORD_BINDING: WindowBinding = {
  bindingId: 'binding-rec',
  hwndHex: '0x2a',
  pid: 4242,
  title: '未命名 - 记事本',
  className: 'Notepad',
  processName: 'notepad.exe',
  clientArea: { width: 800, height: 600 },
  dpi: 96,
  windowMode: 'windowed',
  minimized: false,
  monitor: { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, primary: true },
  boundAt: '2026-12-10T00:00:00.000Z',
};

const RECORD_CAPABILITIES: DeviceCapabilities = {
  platform: 'windows',
  captureModes: ['frame_pool'],
  inputModes: ['foreground'],
  anchoredTouchAvailability: 'unavailable',
  anchoredTouchUnavailableReason: 'not_exposed',
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '1.8.0',
  binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
  windowsBuild: '10.0.26300',
};

/** 有空截图口的设备替身：录制装配要求 screenshot 存在，但假 recorder 不会真截。 */
class RecordableDevice {
  capabilities(): DeviceCapabilities {
    return RECORD_CAPABILITIES;
  }
  async listWindows(): Promise<WindowSummary[]> {
    return [];
  }
  async bind(): Promise<WindowBinding> {
    return RECORD_BINDING;
  }
  async probeInput(): Promise<never> {
    throw new LingyiError(ERROR.DEVICE_PROBE_FAILED, 'probe not used in recording tests');
  }
  cancel(): void {}
  async dispose(): Promise<void> {}
  async screenshot(): Promise<never> {
    throw new Error('the fake recorder never asks for a frame');
  }
}

type RecorderSpy = {
  readonly created: RecordingOptions[];
  readonly create: (options: RecordingOptions) => { record(): Promise<RecordingResult> };
};

/** 假 recorder：把 onStarted 交回调用方，stop 后按 3 步（1 点击 + 1 按键 + 1 等待）结束。 */
function recorderSpy(): RecorderSpy {
  const created: RecordingOptions[] = [];
  return {
    created,
    create: (options) => ({
      record: async () => {
        created.push(options);
        const stopped = Promise.withResolvers<void>();
        options.onStarted?.({ stop: async () => stopped.resolve() });
        await stopped.promise;
        const outDir = options.outDir ?? options.dataRoot;
        return {
          traceId: options.traceId ?? 'rec-fake',
          tracePath: path.join(outDir, 'trace.json'),
          stepsPath: path.join(outDir, 'trace.jsonl'),
          frameRoot: path.join(outDir, 'frames'),
          steps: 3,
          events: 5,
          stopReason: 'stop_file',
          stats: {
            events: 5,
            taps: 2,
            keys: 1,
            waits: 0,
            ignoredInjected: 0,
            ignoredPointer: 0,
            ignoredDrags: 0,
            ignoredModifierOnly: 0,
            unsupportedChords: 0,
            unmappedKeys: [],
            droppedHeldKeys: 0,
            droppedClicks: 0,
            focusLost: 0,
          },
          goalAssertions: 1,
          goalAssertion: undefined,
          frames: { settled: 2, unsettled: 0 },
        };
      },
    }),
  };
}

function recordingSeams(spy: RecorderSpy): {
  platform: 'win32';
  createRecorder: RecorderSpy['create'];
  gameIntegrity: () => Promise<'medium'>;
} {
  return {
    platform: 'win32',
    createRecorder: spy.create,
    gameIntegrity: async () => 'medium',
  };
}

test('录制：未绑定窗口时 start 显式失败，不启动钩子', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const spy = recorderSpy();
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      device: new RecordableDevice(),
      recording: recordingSeams(spy),
    });
    await assert.rejects(
      () => service.startRecording({ goalText: '没有绑定' }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        assert.match(error.message, /绑定/);
        return true;
      },
    );
    assert.equal(spy.created.length, 0);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('录制：缺少 gui-runtime.json 时 start 报未接线，不返回假 recordingId', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const spy = recorderSpy();
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      device: new RecordableDevice(),
      recording: recordingSeams(spy),
    });
    await assert.rejects(
      () => service.startRecording({}),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        assert.equal(error.detail, 'unwired');
        return true;
      },
    );
    assert.equal(spy.created.length, 0);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('录制：start→stop 回真实步骤数，status 如实反映活跃与结束，重复 stop 幂等', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const spy = recorderSpy();
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      device: new RecordableDevice(),
      recording: recordingSeams(spy),
    });
    await service.bindWindow({ gameProfileRef: config.gameProfileRef, hwndHex: '0x2a' });

    const started = await service.startRecording({ goalText: '录两下' });
    assert.equal(spy.created.length, 1);
    assert.equal(spy.created[0]?.goal.text, '录两下');
    assert.equal(spy.created[0]?.traceId, started.recordingId);
    assert.equal(
      started.tracePath,
      path.join(dataRoot, 'recordings', started.recordingId, 'trace.json'),
    );

    const during = await service.recordingStatus({ recordingId: started.recordingId });
    assert.deepEqual(during, {
      active: true,
      recordingId: started.recordingId,
      tracePath: started.tracePath,
    });
    // 同时只允许一个录制：第二个钩子会和第一个抢同一个目标窗口。
    await assert.rejects(
      () => service.startRecording({}),
      (error: unknown) =>
        error instanceof LingyiError &&
        error.code === ERROR.CONTRACT_PARAM_INVALID &&
        /已有录制进行中/.test(error.message),
    );

    // 不带 id 时也只看真实活跃录制，不猜。
    assert.deepEqual(await service.recordingStatus({}), {
      active: true,
      recordingId: started.recordingId,
      tracePath: started.tracePath,
    });

    const stopped = await service.stopRecording({ recordingId: started.recordingId });
    assert.deepEqual(stopped, { tracePath: started.tracePath, steps: 3, actions: 3 });
    assert.deepEqual(await service.recordingStatus({ recordingId: started.recordingId }), {
      active: false,
      recordingId: started.recordingId,
      tracePath: started.tracePath,
    });
    // 重复停止：同一份回执，不再驱动 recorder。
    assert.deepEqual(await service.stopRecording({ recordingId: started.recordingId }), stopped);
    assert.equal(spy.created.length, 1);

    // 未知 id 不伪造状态，stop 也明确报错。
    assert.deepEqual(await service.recordingStatus({ recordingId: 'rec-missing' }), {
      active: false,
    });
    await assert.rejects(
      () => service.stopRecording({ recordingId: 'rec-missing' }),
      (error: unknown) =>
        error instanceof LingyiError && error.code === ERROR.CONTRACT_PARAM_INVALID,
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('录制：goal:submit mode=record 不再报未接线，返回受理、无 runId、记下录制会话项', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const spy = recorderSpy();
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      device: new RecordableDevice(),
      recording: recordingSeams(spy),
    });
    await service.bindWindow({ gameProfileRef: config.gameProfileRef, hwndHex: '0x2a' });

    const acceptance = await service.submitGoal({ text: '录一段领取奖励', mode: 'record' });
    assert.equal(acceptance.accepted, true);
    assert.equal(acceptance.runId, undefined, '录制不是运行，不能编一个 runId');
    assert.equal(acceptance.warnings?.[0]?.severity, 'info');
    assert.match(acceptance.warnings?.[0]?.text ?? '', /停止/);
    assert.equal(spy.created.length, 1);
    assert.equal(spy.created[0]?.goal.text, '录一段领取奖励');

    const view = await service.openSession({ sessionId: acceptance.sessionId });
    assert.equal(view.session.mode, 'record');
    const item = view.items.find((entry) => entry.kind === 'user_goal');
    assert.ok(item !== undefined && item.kind === 'user_goal');
    assert.equal(item.mode, 'record');
    assert.equal(item.itemId, acceptance.messageId);

    const active = await service.recordingStatus({});
    assert.equal(active.active, true);
    assert.ok(active.recordingId);
    await service.stopRecording({ recordingId: active.recordingId });
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/** 发布前验证（Issue #107）：候选记录 + 已保存资产版本，状态 ready_for_review。 */
async function readyCandidate(
  dataRoot: string,
  clockMs = 1_700_000_000_000,
): Promise<{ store: AssetStore; candidateId: string; badges: readonly string[] }> {
  const store = new AssetStore(dataRoot, { clock: { now: () => clockMs } });
  const candidate = demoCandidateView.candidate;
  assert.equal(candidate.candidateType, 'workflow');
  if (candidate.candidateType !== 'workflow') throw new Error('unreachable');
  await store.saveCandidate(candidate);
  // 演示候选含一个危险步骤：先走审查逐项确认，发布门才允许继续。
  await store.candidates.approve(candidate.candidateId, {
    actor: 'test:reviewer',
    at: new Date(clockMs).toISOString(),
    acknowledgedDangerousStepIds: candidate.proposed.steps
      .filter((step) => step.sideEffect === 'dangerous')
      .map((step) => step.stepId),
  });
  return { store, candidateId: candidate.candidateId, badges: candidate.badges };
}

function doneRun(args: GuiRunExecutorArgs): GuiRunExecutorResult {
  return {
    result: {
      runId: args.runId,
      terminal: 'Done',
      modelCalls: 0,
      steps: 2,
      budget: { stepsUsed: 2, durationMs: 10, tokensUsed: 0, costUsed: null },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      pendingSideEffects: [],
    },
    tracePath: `traces/${args.runId}/trace.jsonl`,
  };
}

test('发布前自动验证：GUI 发布跑 3 次 rerun，逐次证据落盘后才发布', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const { store, candidateId, badges } = await readyCandidate(dataRoot);
    const calls: GuiRunExecutorArgs[] = [];
    const executor: GuiRunExecutor = async (args) => {
      calls.push(args);
      return doneRun(args);
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const published = await service.publishCandidate({
      candidateId,
      acknowledgedBadges: [...badges],
    });
    assert.equal(calls.length, 3, '发布前必须跑满 3 次复跑');
    assert.ok(
      calls.every((args) => args.mode === 'rerun' && args.rerun?.workflowRef.id === 'wf-daily'),
      '每次都是 Workflow replay，不是探索',
    );
    assert.equal(published.version, '1.5.0');

    const record = await store.candidates.get(candidateId);
    assert.equal(record.status, 'published');
    assert.equal(record.validation?.status, 'passed');
    assert.equal(record.validation?.runs, 3);
    assert.equal(record.validation?.passRate, 1);
    assert.equal(record.validation?.attempts?.length, 3);
    assert.ok(
      record.validation?.attempts?.every(
        (attempt) => attempt.outcome === 'passed' && attempt.modelCalls === 0,
      ),
    );
    assert.deepEqual(
      (await store.candidates.audit(candidateId)).map((entry) => entry.action),
      ['created', 'approved', 'validated', 'published'],
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('发布前验证任一次失败：发布被拒，候选保持 ready_for_review', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const { store, candidateId, badges } = await readyCandidate(dataRoot);
    let index = 0;
    const executor: GuiRunExecutor = async (args) => {
      index += 1;
      if (index === 2) {
        return {
          result: {
            runId: args.runId,
            terminal: 'Failed',
            reason: 'postcondition failed',
            modelCalls: 0,
            steps: 1,
            budget: { stepsUsed: 1, durationMs: 10, tokensUsed: 0, costUsed: null },
            ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
            pendingSideEffects: [],
          },
          tracePath: `traces/${args.runId}/trace.jsonl`,
        };
      }
      return doneRun(args);
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    await assert.rejects(
      service.publishCandidate({ candidateId, acknowledgedBadges: [...badges] }),
      (error) =>
        error instanceof LingyiError &&
        error.code === ERROR.CANDIDATE_INVALID &&
        error.detail === 'validation_failed',
    );
    const record = await store.candidates.get(candidateId);
    assert.equal(record.status, 'ready_for_review');
    assert.equal(record.validation?.status, 'failed');
    assert.equal(record.validation?.passRate, 2 / 3);
    assert.equal((await store.readPointer('wf-daily'))?.currentVersion === '1.5.0', false);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('候选验证可取消：candidate:validate 返回 cancelled 状态并停止复跑', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const { store, candidateId } = await readyCandidate(dataRoot);
    const started = Promise.withResolvers<void>();
    const executor: GuiRunExecutor = async (args) => {
      started.resolve();
      return await new Promise<GuiRunExecutorResult>((_resolve, reject) => {
        args.signal.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        });
      });
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const pending = service.validateCandidate({ candidateId });
    await started.promise;
    assert.equal(service.cancelCandidateValidation({ candidateId }), null);
    const summary = await pending;
    assert.equal(summary.status, 'cancelled');
    assert.equal(summary.runs, 1);
    assert.equal((await store.candidates.get(candidateId)).validation?.status, 'cancelled');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('发布前自动验证走真实组合根：3 条 rerun Trace、modelCalls=0 后才发布', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const clock = { now: () => 1_700_000_000_000 };
    const fingerprint = await envFingerprint();
    const workflow = makeWorkflow({
      steps: [clickStep('open-panel'), clickStep('press-start')],
      goalAssertions: [labelAssertion('goal')],
    });
    const store = new AssetStore(dataRoot, { clock });
    await store.saveCandidate(
      candidateRecordSchema.parse({
        schemaVersion: 1,
        candidateType: 'workflow',
        candidateId: 'cand-validation-e2e',
        origin: 'compile',
        proposed: workflow,
        diff: [],
        evidence: [],
        uncertainty: [],
        badges: [],
        status: 'ready_for_review',
        createdAt: '2026-12-11T07:00:00.000Z',
        publishBlockers: [],
      }),
    );
    const executor = createGuiRunExecutor({
      // 每次尝试用新设备：goal 断言按本次点击次数放行，三条 Trace 都跑满两步。
      createPorts: async (options) => {
        const mock = new MockDevice({ clock: options.clock.now, acceptedModes: ['post_message'] });
        return rerunCliPorts({ clock: options.clock, events: options.events, mock, fingerprint });
      },
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock,
    });

    const published = await service.publishCandidate({
      candidateId: 'cand-validation-e2e',
      acknowledgedBadges: [],
    });
    assert.equal(published.version, '1.0.0');

    const record = await store.candidates.get('cand-validation-e2e');
    const attempts = record.validation?.attempts ?? [];
    assert.equal(record.validation?.status, 'passed');
    assert.equal(attempts.length, 3);
    assert.ok(attempts.every((attempt) => attempt.modelCalls === 0));
    const traces = await Promise.all(
      attempts.map(async (attempt) => {
        assert.ok(attempt.tracePath !== undefined);
        return (await readFile(attempt.tracePath, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { type: string });
      }),
    );
    assert.equal(traces.length, 3);
    assert.ok(
      traces.every((lines) => lines.filter((line) => line.type === 'step').length === 2),
      `每次复跑都写出 2 个步骤: ${JSON.stringify(
        traces.map((lines) =>
          lines.reduce<Record<string, number>>((counts, line) => {
            counts[line.type] = (counts[line.type] ?? 0) + 1;
            return counts;
          }, {}),
        ),
      )}`,
    );
    assert.ok(
      traces.every((lines) => lines.filter((line) => line.type === 'modelCall').length === 0),
      '复跑 Trace 里没有模型调用',
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
