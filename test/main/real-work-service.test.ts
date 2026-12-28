import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  CreatedWorkPorts,
  WorkCompositionResult,
  WorkPorts,
  WorkPortsOptions,
} from '../../src/cli/composition.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import type { RunEvent } from '../../src/contracts/run.js';
import type { LoopResult } from '../../src/core/loop/loop.js';
import type { AuthorizationGate, Clock } from '../../src/core/loop/ports.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  createGuiRunExecutor,
  type GuiRunExecutor,
  type GuiRunExecutorArgs,
  type GuiWorkConfig,
  RealGuiService,
} from '../../src/main/services/real-service.js';

/**
 * GUI work 入口（Issue #44）：选工作区 → 发起 work run → 同会话第二轮带历史。
 * 执行器用替身，避免依赖真实模型与 Maa；服务层语义（会话、运行卡、工作区围栏）
 * 仍走真实实现。
 */

const NOW = 1_700_000_000_000;

function sinkOf(batches: RunEventBatch[]): EventSink {
  return {
    runEvent(batch) {
      batches.push(batch);
    },
    capabilityEvent() {},
  };
}

function doneResult(runId: string): LoopResult {
  return {
    runId,
    terminal: 'Done',
    modelCalls: 1,
    steps: 1,
    budget: { stepsUsed: 1, durationMs: 20, tokensUsed: 7, costUsed: null },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    pendingSideEffects: [],
  };
}

function workStart(args: GuiRunExecutorArgs): RunEvent {
  const workspace = args.workspace;
  assert.ok(workspace !== undefined, 'work run must carry a workspace');
  return {
    runId: args.runId,
    stepId: '',
    state: 'Probing',
    timestamp: new Date(NOW).toISOString(),
    type: 'run.started',
    mode: 'work',
    workspace,
  };
}

test('GUI work：同一会话两轮，第二轮执行器拿到第一轮历史', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-work-data-'));
  const workspace = await mkdtemp(path.join(tmpdir(), 'capyagent-work-ws-'));
  try {
    const batches: RunEventBatch[] = [];
    const calls: GuiRunExecutorArgs[] = [];
    const executor: GuiRunExecutor = async (args) => {
      calls.push(args);
      args.events.emit(workStart(args));
      return { result: doneResult(args.runId), tracePath: `traces/${args.runId}.jsonl` };
    };
    const service = new RealGuiService({
      sink: sinkOf(batches),
      dataRoot,
      clock: { now: () => NOW },
      executor,
    });

    const first = await service.submitGoal({
      text: '第一轮：读 package.json',
      mode: 'work',
      workspaceRoot: workspace,
    });
    assert.equal(first.accepted, true);
    assert.ok(first.runId);
    await service.waitForIdle();

    const second = await service.submitGoal({
      text: '第二轮：改 test 脚本',
      mode: 'work',
      workspaceRoot: workspace,
      sessionId: first.sessionId,
    });
    assert.equal(second.sessionId, first.sessionId);
    await service.waitForIdle();

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.mode, 'work');
    assert.equal(calls[1]?.mode, 'work');
    assert.equal(calls[0]?.history?.turns.length, 0);
    assert.equal(calls[1]?.history?.turns[0]?.goalText, '第一轮：读 package.json');
    assert.equal(calls[1]?.workspace?.root, calls[0]?.workspace?.root);
    // Work config carries no window fields; the executor never sees an exe/profile.
    const firstConfig = calls[0]?.config;
    assert.ok(firstConfig !== undefined);
    assert.equal('executable' in firstConfig, false);

    const session = await service.openSession({ sessionId: first.sessionId });
    assert.equal(session.session.mode, 'work');
    assert.equal(session.runs.length, 2);
    assert.deepEqual(
      session.items.map((item) => item.kind),
      ['user_goal', 'card', 'agent_conclusion', 'user_goal', 'card', 'agent_conclusion'],
    );

    const snapshot = await service.runSnapshot({ runId: first.runId });
    assert.equal(snapshot.report.mode, 'work');
    assert.equal(snapshot.report.workspace?.root, calls[0]?.workspace?.root);
    assert.equal('gameProfileRef' in snapshot.report, false);

    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test('GUI work：直接聊天只授权独立会话目录，重开后仍能读到脱敏回复', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-chat-'));
  const workspaces: NonNullable<GuiRunExecutorArgs['workspace']>[] = [];
  const privateText = /demo_value|private_value|ZGVtbzpwYXNz|a@example|private word|hidden|suffix/;
  const service = new RealGuiService({
    sink: sinkOf([]),
    dataRoot,
    executor: async (args) => {
      if (args.workspace) workspaces.push(args.workspace);
      args.events.emit({
        type: 'decision.ready',
        runId: args.runId,
        stepId: 'step-1',
        timestamp: new Date(NOW).toISOString(),
        state: 'Deciding',
        source: 'model',
        action: {
          kind: 'done',
          reason:
            '你好，联系 a@example.invalid。token=demo_value, "password":"private_value", Basic ZGVtbzpwYXNz\n' +
            JSON.stringify({ password: 'private word, "hidden" suffix', status: '已保存' }) +
            `\npassword=abc'private_value; token=abc"suffix; client_secret='hidden, suffix'，可继续`,
          expectedPost: [],
          sideEffect: 'readOnly',
        },
      });
      return { result: doneResult(args.runId), tracePath: `traces/${args.runId}.jsonl` };
    },
  });
  try {
    const { sessionId } = await service.submitGoal({ mode: 'work', text: '你好' });
    await service.waitForIdle();
    const root = workspaces[0]?.root;
    assert.ok(root);
    assert.equal(path.dirname(root), await realpath(dataRoot));
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(workspaces[0], { root, cwd: root, allowedRoots: [root] });
    await service.submitGoal({ mode: 'work', text: '继续', sessionId });
    await service.waitForIdle();
    assert.equal(workspaces[1]?.root, root);
    await service.submitGoal({ mode: 'work', text: '另一个会话' });
    await service.waitForIdle();
    assert.ok(workspaces[2] && workspaces[2].root !== root);
    const stored = await readFile(path.join(dataRoot, 'gui', 'sessions.json'), 'utf8');
    assert.doesNotMatch(stored, privateText);
    const reopened = new RealGuiService({ dataRoot, sink: sinkOf([]) });
    try {
      const saved = await reopened.openSession({ sessionId });
      const replies = saved.items.filter((item) => item.kind === 'agent_conclusion');
      assert.equal(replies.length, 2);
      for (const reply of replies) {
        assert.match(reply.summary, /^你好，联系 \[redacted\]/);
        assert.doesNotMatch(reply.summary, privateText);
        assert.match(reply.summary, /"status":"已保存"/);
        assert.match(reply.summary, /可继续$/);
      }
    } finally {
      await reopened.dispose();
    }
    await rm(root, { recursive: true });
    await symlink(dataRoot, root, 'junction');
    await assert.rejects(service.submitGoal({ mode: 'work', text: '继续', sessionId }), /工作区/);
    assert.equal(workspaces.length, 3);
  } finally {
    await service.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('GUI work：退出等候清理；模型先说完成但执行失败时不发布成功结论', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-exit-'));
  const started = Promise.withResolvers<void>();
  const batches: RunEventBatch[] = [];
  let cleanup = false;
  const service = new RealGuiService({
    dataRoot,
    sink: sinkOf(batches),
    executor: async ({ events, runId, signal }) => {
      const base = { runId, stepId: 'step-1', timestamp: new Date(NOW).toISOString() };
      events.emit({
        ...base,
        type: 'decision.ready',
        state: 'Deciding',
        source: 'model',
        action: { kind: 'done', reason: '写入成功', sideEffect: 'readOnly', expectedPost: [] },
      });
      events.emit({ ...base, type: 'run.ended', state: 'Done', terminal: 'Done' });
      const cancelled = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      started.resolve();
      await cancelled.promise;
      cleanup = true;
      throw new Error('写入失败');
    },
  });
  try {
    const { sessionId, runId } = await service.submitGoal({
      text: '写入',
      mode: 'work',
      workspaceRoot: dataRoot,
    });
    assert.ok(runId);
    await started.promise;
    await service.subscribeRun({ runId, fromSeq: 0 });
    const early = batches.some((b) => b.events.some((e) => e.event.type === 'run.ended'));
    const late = await service
      .correctRun({ runId, text: '收尾期间不能再纠正' })
      .catch((error: unknown) => error);
    await service.dispose();
    assert.ok(late instanceof CapyAgentError && late.code === ERROR.RUN_TRANSITION_INVALID);
    assert.equal(early, false);
    assert.ok(cleanup);
    const ends = batches.flatMap((b) => b.events).filter((e) => e.event.type === 'run.ended');
    assert.deepEqual(
      ends.map((e) => e.event.state),
      ['Failed'],
    );
    const reopened = new RealGuiService({ dataRoot, sink: sinkOf([]) });
    try {
      const view = await reopened.openSession({ sessionId });
      assert.equal(view.runs[0]?.terminal, 'Failed');
      assert.doesNotMatch(JSON.stringify(view.items), /写入成功/);
    } finally {
      await reopened.dispose();
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('GUI work：结论落盘失败只发 Failed，目录恢复后仍可发送并退出', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-save-'));
  const file = path.join(dataRoot, 'gui', 'sessions.json');
  const finish = Promise.withResolvers<void>();
  const batches: RunEventBatch[] = [];
  const service = new RealGuiService({
    dataRoot,
    sink: sinkOf(batches),
    executor: async ({ runId }) => {
      await finish.promise;
      return { result: doneResult(runId), tracePath: `traces/${runId}.jsonl` };
    },
  });
  try {
    const { runId } = await service.submitGoal({ text: '第一次', mode: 'work' });
    assert.ok(runId);
    await service.subscribeRun({ runId, fromSeq: 0 });
    await rename(file, `${file}.bak`);
    await mkdir(file);
    finish.resolve();
    await service.waitForIdle();
    const ends = batches.flatMap((b) => b.events).filter((e) => e.event.type === 'run.ended');
    assert.deepEqual(
      ends.map((e) => e.event.state),
      ['Failed'],
    );
    await rm(file, { recursive: true });
    await rename(`${file}.bak`, file);
    const next = await service.submitGoal({ text: '重试', mode: 'work' });
    await service.waitForIdle();
    const view = await service.openSession({ sessionId: next.sessionId });
    assert.equal(view.runs[0]?.terminal, 'Done');
  } finally {
    finish.resolve();
    await service.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('GUI work：工作区不存在/不是绝对路径时拒绝，且不写会话', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-work-data-'));
  const missing = path.join(dataRoot, 'missing-folder');
  try {
    const executor: GuiRunExecutor = async (args) => ({
      result: doneResult(args.runId),
      tracePath: `traces/${args.runId}.jsonl`,
    });
    const service = new RealGuiService({
      sink: sinkOf([]),
      dataRoot,
      clock: { now: () => NOW },
      executor,
    });

    await assert.rejects(
      service.submitGoal({ text: '不存在', mode: 'work', workspaceRoot: missing }),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'ENVIRONMENT_UNSUPPORTED',
    );
    await assert.rejects(
      service.submitGoal({ text: '相对路径', mode: 'work', workspaceRoot: 'relative/dir' }),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'ENVIRONMENT_UNSUPPORTED',
    );

    assert.deepEqual(await service.listSessions(), []);
    assert.deepEqual(await service.chooseWorkspace({}), {});
    const checked = await service.checkWorkspace({ path: missing });
    assert.deepEqual(checked, { ok: false, reason: 'missing' });

    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('work 执行器：不走预绑定入口，历史原样交给循环并释放本轮端口', async () => {
  const clock: Clock = { now: () => NOW };
  const authorization = {} as AuthorizationGate;
  let createOptions: WorkPortsOptions | undefined;
  let runConfig:
    | {
        workspaceRoot: string;
        allowedRoots: readonly string[];
        modelTimeoutMs?: number;
        history?: NonNullable<GuiRunExecutorArgs['history']>;
      }
    | undefined;
  let runPorts: WorkPorts | undefined;
  let closed = false;

  const workPorts = {
    host: {},
    model: { profile: { id: 'mock-model' } },
    authorization,
    clock,
    events: { emit: () => undefined },
  } as unknown as WorkPorts;

  const executor = createGuiRunExecutor({
    createPorts: async () => {
      throw new Error('work must not create device ports');
    },
    createWorkPorts: async (options) => {
      createOptions = options;
      const created = {
        ports: workPorts,
        close: async () => {
          closed = true;
        },
        model: {
          endpointId: 'mock',
          modelId: 'mock-model',
          imageInput: false,
          contextWindowTokens: 100_000,
          offered: ['mock-model'],
        },
      } as unknown as CreatedWorkPorts;
      return created;
    },
    runWork: async (args) => {
      runConfig = args.config;
      runPorts = args.ports;
      const completed = {
        result: doneResult(args.config.runId ?? 'run-work'),
        request: {},
        workspace: {
          root: args.config.workspaceRoot,
          cwd: args.config.workspaceRoot,
          allowedRoots: [...args.config.allowedRoots],
        },
        tracePath: 'traces/run-work.jsonl',
        checkpointRoot: 'checkpoints/run-work',
      } as unknown as WorkCompositionResult;
      return completed;
    },
  });

  const config = {
    dataRoot: 'C:/data',
    allowRoots: ['C:/ws'],
    hostIntegrity: 'medium',
    model: {},
    modelTimeoutMs: 60_000,
    foreground: false,
  } satisfies GuiWorkConfig;
  const outcome = await executor({
    runId: 'run-work',
    sessionId: 'ses-work',
    mode: 'work',
    goalText: '修测试',
    taskGoalType: 'work',
    goalAssertions: [],
    config,
    workspace: { root: 'C:/ws', cwd: 'C:/ws', allowedRoots: ['C:/ws'] },
    history: { turns: [], tokens: 0, compressed: false, droppedTurns: 0 },
    events: { emit: () => undefined },
    authorization,
    clock,
    signal: new AbortController().signal,
    control: {} as GuiRunExecutorArgs['control'],
    onStop: () => undefined,
  });

  assert.equal(outcome.tracePath, 'traces/run-work.jsonl');
  assert.equal(createOptions?.authorization, authorization);
  assert.deepEqual(createOptions?.allowRoots, ['C:/ws']);
  assert.deepEqual(createOptions?.allowedExecutables, []);
  assert.equal(runConfig?.workspaceRoot, 'C:/ws');
  assert.equal(runConfig?.modelTimeoutMs, 60_000);
  assert.equal(runPorts, workPorts);
  assert.equal(closed, true);
  assert.equal(runConfig?.history?.turns.length, 0);
});
