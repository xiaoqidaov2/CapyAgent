import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { Workflow } from '../../src/contracts/workflow.js';
import { workflowSchema } from '../../src/contracts/workflow.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import type {
  GuiRunExecutor,
  GuiRunExecutorArgs,
  GuiRunExecutorResult,
  GuiRuntimeConfig,
} from '../../src/main/services/real-service.js';
import { loadGuiRuntimeConfig, RealGuiService } from '../../src/main/services/real-service.js';

/**
 * GUI 调度接线（LY-13）：真实列表、持久化、到点触发、dangerous 拒绝与运行锁冲突。
 * 执行器是替身；调度核心与存储都是真实实现。
 */

const GAME_PROFILE = path.resolve('docs/g0-evidence/game-profile.json');
const PIXEL = {
  kind: 'pixel' as const,
  mode: 'point' as const,
  color: '#ffffff',
  region: { x: 0, y: 0, width: 1, height: 1 },
  point: { x: 0.5, y: 0.5 },
};

type MutableClock = { now(): number; advance(ms: number): void };

function mutableClock(start: number): MutableClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

const SINK: EventSink = { runEvent: () => undefined, capabilityEvent: () => undefined };

async function tempDataRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'capyagent-schedule-'));
}

async function configOf(dataRoot: string): Promise<GuiRuntimeConfig> {
  await writeFile(
    path.join(dataRoot, 'gui-runtime.json'),
    JSON.stringify(
      {
        executable: 'C:/mock/mock-game.exe',
        gameProfilePath: GAME_PROFILE,
        goalAssertions: [PIXEL],
      },
      null,
      2,
    ),
    'utf8',
  );
  return loadGuiRuntimeConfig(dataRoot);
}

async function fingerprint() {
  const raw = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  return envFingerprintSchema.parse(JSON.parse(raw));
}

const doneExecutor: GuiRunExecutor = async (args) => {
  args.events.emit({
    runId: args.runId,
    stepId: '',
    state: 'Idle',
    timestamp: new Date(1_700_000_000_000).toISOString(),
    type: 'run.started',
    mode: 'explore',
    envFingerprint: await fingerprint(),
  });
  args.events.emit({
    runId: args.runId,
    stepId: '',
    state: 'Done',
    timestamp: new Date(1_700_000_001_000).toISOString(),
    type: 'run.ended',
    terminal: 'Done',
  });
  return {
    result: {
      runId: args.runId,
      terminal: 'Done',
      modelCalls: 1,
      steps: 1,
      budget: { stepsUsed: 1, durationMs: 1000, tokensUsed: 10, costUsed: null },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      pendingSideEffects: [],
    },
    tracePath: `traces/${args.runId}/trace.jsonl`,
  };
};

function dangerousWorkflow(): Workflow {
  return workflowSchema.parse({
    schemaVersion: 1,
    id: 'wf-danger',
    version: '1.0.0',
    name: '危险流程',
    compatibility: {
      platform: 'windows',
      gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'b'.repeat(64) },
      windowMode: ['windowed'],
      referenceClientArea: { width: 1280, height: 720 },
      aspectRatio: '16:9',
      dpi: 96,
      locale: 'zh-CN',
      screenshotSpace: { width: 1280, height: 720 },
    },
    params: [],
    steps: [
      {
        stepId: 's1',
        name: '删除存档',
        action: { kind: 'checkpoint', label: 'before-danger' },
        preconditions: [],
        postconditions: [],
        ledgerWrites: [],
        timeoutMs: 1000,
        maxRetries: 0,
        backoff: { baseMs: 500, factor: 2, maxMs: 8000 },
        sideEffect: 'dangerous',
        unattendedAllowed: false,
        onFailure: 'stop',
      },
    ],
    entryAssertions: [PIXEL],
    goalAssertions: [PIXEL],
    progressFields: ['screen.settings_open'],
    noProgressWindowSteps: 5,
  });
}

const REF = { id: 'wf-danger', version: '1.0.0', contentHash: 'c'.repeat(64) };

/** 与 dangerousWorkflow 同形，但步骤允许无人值守：用于证明「安全任务触发即复跑」。 */
function safeWorkflow(): Workflow {
  return workflowSchema.parse({
    schemaVersion: 1,
    id: 'wf-daily',
    version: '1.0.0',
    name: '每日委托复跑',
    compatibility: {
      platform: 'windows',
      gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'b'.repeat(64) },
      windowMode: ['windowed'],
      referenceClientArea: { width: 1280, height: 720 },
      aspectRatio: '16:9',
      dpi: 96,
      locale: 'zh-CN',
      screenshotSpace: { width: 1280, height: 720 },
    },
    params: [],
    steps: [
      {
        stepId: 's1',
        name: '领取委托',
        action: { kind: 'checkpoint', label: 'before-daily' },
        preconditions: [],
        postconditions: [],
        ledgerWrites: [],
        timeoutMs: 1000,
        maxRetries: 0,
        backoff: { baseMs: 500, factor: 2, maxMs: 8000 },
        sideEffect: 'readOnly',
        unattendedAllowed: true,
        onFailure: 'stop',
      },
    ],
    entryAssertions: [PIXEL],
    goalAssertions: [PIXEL],
    progressFields: ['screen.settings_open'],
    noProgressWindowSteps: 5,
  });
}

test('调度：创建后列表可见、JSON 落盘，重建服务后仍在', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const first = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    assert.deepEqual(await first.listSchedules(), []);

    const summary = await first.createSchedule({
      name: '每日委托',
      cron: '0 9 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '完成每日委托',
    });
    assert.equal(summary.name, '每日委托');
    assert.equal(summary.enabled, true);
    assert.ok(summary.nextRunAt);

    const listed = await first.listSchedules();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.scheduleId, summary.scheduleId);

    const raw = JSON.parse(await readFile(path.join(dataRoot, 'schedules.json'), 'utf8')) as {
      schedules: { scheduleId: string; goalText: string }[];
    };
    assert.equal(raw.schedules[0]?.scheduleId, summary.scheduleId);
    assert.equal(raw.schedules[0]?.goalText, '完成每日委托');
    await first.dispose();

    const second = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const reopened = await second.listSchedules();
    assert.deepEqual(reopened, listed);
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：并发创建不丢任务（多窗口同时写同一文件）', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const [first, second] = await Promise.all([
      service.createSchedule({
        name: '并发 A',
        cron: '0 9 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: 'A',
      }),
      service.createSchedule({
        name: '并发 B',
        cron: '0 10 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: 'B',
      }),
    ]);
    assert.notEqual(first.scheduleId, second.scheduleId);
    const listed = await service.listSchedules();
    assert.deepEqual(
      listed.map((entry) => entry.scheduleId).sort(),
      [first.scheduleId, second.scheduleId].sort(),
    );
    const raw = JSON.parse(await readFile(path.join(dataRoot, 'schedules.json'), 'utf8')) as {
      schedules: { scheduleId: string }[];
    };
    assert.equal(raw.schedules.length, 2);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：含 dangerous 步骤的 Workflow 拒绝创建，不写文件', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock: mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0)),
      resolveWorkflow: async () => dangerousWorkflow(),
    });

    await assert.rejects(
      () =>
        service.createSchedule({
          name: '危险任务',
          cron: '0 9 * * *',
          timeZone: 'Asia/Hong_Kong',
          goalText: '删除存档',
          workflowRef: REF,
        }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.AUTHORIZATION_REQUIRED);
        assert.equal(error.detail, 'dangerous_step_unconfirmed');
        return true;
      },
    );
    assert.deepEqual(await service.listSchedules(), []);
    await assert.rejects(() => readFile(path.join(dataRoot, 'schedules.json'), 'utf8'), /ENOENT/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：绑定 Workflow 的任务到点触发走 rerun，模型零调用', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const workflow = safeWorkflow();
    const ref = { id: workflow.id, version: workflow.version, contentHash: 'd'.repeat(64) };
    const calls: GuiRunExecutorArgs[] = [];
    const rerunExecutor: GuiRunExecutor = async (args) => {
      calls.push(args);
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: new Date(1_700_000_000_000).toISOString(),
        type: 'run.started',
        mode: 'rerun',
        envFingerprint: await fingerprint(),
      });
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Done',
        timestamp: new Date(1_700_000_001_000).toISOString(),
        type: 'run.ended',
        terminal: 'Done',
      });
      return {
        result: {
          runId: args.runId,
          terminal: 'Done',
          modelCalls: 0,
          steps: 1,
          budget: { stepsUsed: 1, durationMs: 1000, tokensUsed: 0, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      executor: rerunExecutor,
      resolveWorkflow: async () => workflow,
    });

    const created = await service.createSchedule({
      name: '每日复跑',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '忽略这段文字：复跑用 Workflow 的 goal',
      workflowRef: ref,
    });
    clock.advance(61_000);
    await service.tickSchedules();
    await service.waitForIdle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.mode, 'rerun');
    assert.deepEqual(calls[0]?.rerun?.workflowRef, ref);
    assert.equal(calls[0]?.rerun?.workflow.id, workflow.id);
    assert.deepEqual(calls[0]?.goalAssertions, workflow.goalAssertions);
    assert.equal(calls[0]?.goalText, workflow.name);

    const [listed] = await service.listSchedules();
    assert.equal(listed?.scheduleId, created.scheduleId);
    assert.equal(listed?.lastResult, 'succeeded');

    const sessions = await service.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, workflow.name);
    assert.equal(sessions[0]?.lastRun?.terminal, 'Done');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：重启后重新解析 Workflow 步骤，危险任务触发前被拦截', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const at = new Date(clock.now()).toISOString();
    await writeFile(
      path.join(dataRoot, 'schedules.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: at,
          schedules: [
            {
              scheduleId: 'sch-restart-1',
              name: '重启后的危险任务',
              cron: '* * * * *',
              timeZone: 'Asia/Hong_Kong',
              goalText: '删除存档',
              workflowRef: REF,
              createdAt: at,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    let calls = 0;
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      executor: async () => {
        calls += 1;
        throw new Error('危险任务不应启动');
      },
      resolveWorkflow: async () => dangerousWorkflow(),
    });

    const listed = await service.listSchedules();
    assert.equal(listed.length, 1);
    clock.advance(61_000);
    await service.tickSchedules();
    await service.waitForIdle();
    assert.equal(calls, 0);

    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { scheduleId: string; outcome: string; errorCode?: string },
      );
    const blocked = history.find((entry) => entry.scheduleId === 'sch-restart-1');
    assert.equal(blocked?.outcome, 'blocked');
    assert.equal(blocked?.errorCode, ERROR.AUTHORIZATION_REQUIRED);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：到点触发走 goal:submit 同一路径，历史与会话落盘', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      executor: doneExecutor,
    });

    const created = await service.createSchedule({
      name: '每分钟',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '检查每日委托',
    });
    clock.advance(61_000);
    await service.tickSchedules();
    await service.waitForIdle();

    const [listed] = await service.listSchedules();
    assert.equal(listed?.scheduleId, created.scheduleId);
    assert.equal(listed?.lastResult, 'succeeded');
    assert.notEqual(listed?.nextRunAt, created.nextRunAt);

    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { scheduleId: string; outcome: string });
    assert.equal(history.at(-1)?.scheduleId, created.scheduleId);
    assert.equal(history.at(-1)?.outcome, 'succeeded');

    const sessions = await service.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, '检查每日委托');
    assert.equal(sessions[0]?.lastRun?.terminal, 'Done');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：手动运行占用锁时触发被拒绝并留 blocked 历史', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const hanging: GuiRunExecutor = (args) => {
      const aborted = Promise.withResolvers<GuiRunExecutorResult>();
      args.signal.addEventListener('abort', () => {
        aborted.resolve({
          result: {
            runId: args.runId,
            terminal: 'Aborted',
            reason: 'user_stop',
            modelCalls: 0,
            steps: 0,
            budget: { stepsUsed: 0, durationMs: 1, tokensUsed: 0, costUsed: null },
            ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
            pendingSideEffects: [],
          },
          tracePath: `traces/${args.runId}/trace.jsonl`,
        });
      });
      return aborted.promise;
    };
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      executor: hanging,
    });

    const created = await service.createSchedule({
      name: '每分钟',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '检查每日委托',
    });
    clock.advance(61_000);

    const manual = await service.submitGoal({ text: '手动运行', mode: 'explore' });
    assert.equal(manual.accepted, true);
    await service.tickSchedules();

    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { scheduleId: string; outcome: string; errorCode?: string },
      );
    const blocked = history.find((entry) => entry.scheduleId === created.scheduleId);
    assert.equal(blocked?.outcome, 'blocked');
    assert.equal(blocked?.errorCode, ERROR.RUN_ALREADY_ACTIVE);

    assert.ok(manual.runId);
    await service.stopRun({ runId: manual.runId });
    await service.waitForIdle();
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：取消后列表为空，重建服务也不会恢复', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const created = await service.createSchedule({
      name: '待取消',
      cron: '0 9 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '取消我',
    });
    assert.equal(await service.cancelSchedule({ scheduleId: created.scheduleId }), null);
    assert.deepEqual(await service.listSchedules(), []);
    await assert.rejects(
      () => service.cancelSchedule({ scheduleId: created.scheduleId }),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
    );
    await service.dispose();

    const second = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    assert.deepEqual(await second.listSchedules(), []);
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------ 绑定 Workflow 的定时任务（#106） */

const BOUND_REF = { id: 'wf-daily', version: '3.0.0', contentHash: 'd'.repeat(64) };

/** 已发布 Workflow：goal 断言故意与 gui-runtime.json 不同，证明触发用的是它。 */
function publishedWorkflow(): Workflow {
  return workflowSchema.parse({
    schemaVersion: 1,
    id: BOUND_REF.id,
    version: BOUND_REF.version,
    name: '每日委托（已发布）',
    compatibility: {
      platform: 'windows',
      gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'b'.repeat(64) },
      windowMode: ['windowed'],
      referenceClientArea: { width: 1280, height: 720 },
      aspectRatio: '16:9',
      dpi: 96,
      locale: 'zh-CN',
      screenshotSpace: { width: 1280, height: 720 },
    },
    params: [],
    steps: [
      {
        stepId: 's1',
        name: '打开委托面板',
        action: { kind: 'checkpoint', label: 'before-reward' },
        preconditions: [],
        postconditions: [],
        ledgerWrites: [],
        timeoutMs: 1000,
        maxRetries: 0,
        backoff: { baseMs: 500, factor: 2, maxMs: 8000 },
        sideEffect: 'readOnly',
        unattendedAllowed: true,
        onFailure: 'stop',
      },
    ],
    entryAssertions: [PIXEL],
    goalAssertions: [{ ...PIXEL, color: '#123456' }],
    progressFields: ['screen.settings_open'],
    noProgressWindowSteps: 5,
  });
}

/** 记录执行器收到的参数，并按传入模式发事件，证明服务把 rerun 交给了执行体。 */
function captureExecutor(seen: GuiRunExecutorArgs[]): GuiRunExecutor {
  return async (args) => {
    seen.push(args);
    args.events.emit({
      runId: args.runId,
      stepId: '',
      state: 'Idle',
      timestamp: new Date(1_700_000_000_000).toISOString(),
      type: 'run.started',
      mode: args.mode,
      envFingerprint: await fingerprint(),
    });
    args.events.emit({
      runId: args.runId,
      stepId: '',
      state: 'Done',
      timestamp: new Date(1_700_000_001_000).toISOString(),
      type: 'run.ended',
      terminal: 'Done',
    });
    return {
      result: {
        runId: args.runId,
        terminal: 'Done',
        modelCalls: 0,
        steps: args.rerun === undefined ? 0 : 1,
        budget: { stepsUsed: 1, durationMs: 1000, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    };
  };
}

async function writeSchedulesFile(
  dataRoot: string,
  schedules: readonly Record<string, unknown>[],
): Promise<void> {
  await writeFile(
    path.join(dataRoot, 'schedules.json'),
    JSON.stringify(
      { schemaVersion: 1, updatedAt: new Date(1_700_000_000_000).toISOString(), schedules },
      null,
      2,
    ),
    'utf8',
  );
}

function boundRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheduleId: 'sch-bound',
    name: '每日委托定时',
    cron: '* * * * *',
    timeZone: 'Asia/Hong_Kong',
    goalText: '完成每日委托',
    workflowRef: BOUND_REF,
    createdAt: new Date(1_700_000_000_000).toISOString(),
    ...overrides,
  };
}

test('调度：绑定 Workflow 的触发走 rerun，goal 与断言来自 Workflow', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const workflow = publishedWorkflow();
    const seen: GuiRunExecutorArgs[] = [];
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      resolveWorkflow: async () => workflow,
      executor: captureExecutor(seen),
    });

    await service.createSchedule({
      name: '每日委托定时',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '完成每日委托',
      workflowRef: BOUND_REF,
    });
    clock.advance(61_000);
    await service.tickSchedules();
    await service.waitForIdle();

    assert.equal(seen.length, 1);
    const args = seen[0];
    assert.equal(args?.mode, 'rerun');
    assert.deepEqual(args?.rerun?.workflowRef, BOUND_REF);
    assert.equal(args?.rerun?.workflow.id, BOUND_REF.id);
    assert.deepEqual(args?.goalAssertions, workflow.goalAssertions);
    assert.equal(args?.goalText, workflow.name);

    const [session] = await service.listSessions();
    assert.equal(session?.mode, 'rerun');
    assert.equal(session?.lastRun?.terminal, 'Done');
    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { outcome: string });
    assert.equal(history.at(-1)?.outcome, 'succeeded');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：重启后 workflowRef 恢复，触发仍走 rerun 而不是 explore', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const workflow = publishedWorkflow();
    const first = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      resolveWorkflow: async () => workflow,
      executor: captureExecutor([]),
    });
    await first.createSchedule({
      name: '重启前创建',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '完成每日委托',
      workflowRef: BOUND_REF,
    });
    await first.dispose();

    const seen: GuiRunExecutorArgs[] = [];
    const second = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      resolveWorkflow: async (ref) => {
        assert.deepEqual(ref, BOUND_REF);
        return workflow;
      },
      executor: captureExecutor(seen),
    });
    const listed = await second.listSchedules();
    assert.equal(listed.length, 1);

    clock.advance(61_000);
    await second.tickSchedules();
    await second.waitForIdle();

    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.mode, 'rerun');
    assert.deepEqual(seen[0]?.rerun?.workflowRef, BOUND_REF);
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：重启恢复的步骤继续拦截危险步骤，不启动运行', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    await writeSchedulesFile(dataRoot, [
      boundRecord({ scheduleId: 'sch-danger', workflowRef: REF }),
    ]);
    const seen: GuiRunExecutorArgs[] = [];
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      resolveWorkflow: async () => dangerousWorkflow(),
      executor: captureExecutor(seen),
    });

    assert.equal((await service.listSchedules()).length, 1);
    clock.advance(61_000);
    await service.tickSchedules();
    await service.waitForIdle();

    assert.equal(seen.length, 0);
    assert.deepEqual(await service.listSessions(), []);
    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { scheduleId: string; outcome: string; errorCode?: string },
      );
    assert.equal(history.at(-1)?.scheduleId, 'sch-danger');
    assert.equal(history.at(-1)?.outcome, 'blocked');
    assert.equal(history.at(-1)?.errorCode, ERROR.AUTHORIZATION_REQUIRED);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：绑定 Workflow 解析失败显式报错，保留原记录且不降级 explore', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    await writeSchedulesFile(dataRoot, [boundRecord()]);
    const seen: GuiRunExecutorArgs[] = [];
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      resolveWorkflow: async () => {
        throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, 'Workflow wf-daily@3.0.0 未发布');
      },
      executor: captureExecutor(seen),
    });

    const isExplicit = (error: unknown): boolean => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.STORE_VERSION_NOT_FOUND);
      assert.match(error.message, /每日委托定时/);
      assert.match(error.message, /无法解析/);
      return true;
    };
    await assert.rejects(() => service.listSchedules(), isExplicit);
    clock.advance(61_000);
    await assert.rejects(() => service.tickSchedules(), isExplicit);

    assert.equal(seen.length, 0);
    assert.deepEqual(await service.listSessions(), []);
    const raw = JSON.parse(await readFile(path.join(dataRoot, 'schedules.json'), 'utf8')) as {
      schedules: { scheduleId: string; workflowRef: unknown }[];
    };
    assert.equal(raw.schedules.length, 1);
    assert.deepEqual(raw.schedules[0]?.workflowRef, BOUND_REF);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* ----------------------------------------------- T07 坏行隔离与跨实例合并 */

test('T07: 一条损坏日程被隔离，健康任务继续加载/创建，损坏行保留在 sidecar', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const at = new Date(clock.now()).toISOString();
    await writeFile(
      path.join(dataRoot, 'schedules.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: at,
          schedules: [
            {
              scheduleId: 'sch-healthy',
              name: '健康任务',
              cron: '0 9 * * *',
              timeZone: 'Asia/Hong_Kong',
              goalText: '继续运行',
              createdAt: at,
            },
            { scheduleId: 'sch-bad', cron: 12345 },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    const service = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const listed = await service.listSchedules();
    assert.deepEqual(
      listed.map((entry) => entry.scheduleId),
      ['sch-healthy'],
    );
    assert.match(
      await readFile(path.join(dataRoot, 'schedules.json.corrupt.jsonl'), 'utf8'),
      /sch-bad/,
    );

    const created = await service.createSchedule({
      name: '新任务',
      cron: '0 10 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '新目标',
    });
    const raw = JSON.parse(await readFile(path.join(dataRoot, 'schedules.json'), 'utf8')) as {
      schedules: { scheduleId: string }[];
    };
    assert.deepEqual(
      raw.schedules.map((entry) => entry.scheduleId).sort(),
      ['sch-healthy', created.scheduleId].sort(),
    );
    assert.match(
      await readFile(path.join(dataRoot, 'schedules.json.corrupt.jsonl'), 'utf8'),
      /sch-bad/,
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('T07: 两个服务实例并发创建/取消不丢任务（数据根合并写）', async () => {
  const dataRoot = await tempDataRoot();
  const clockA = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  const clockB = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 1));
  try {
    const config = await configOf(dataRoot);
    const first = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock: clockA,
    });
    const second = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock: clockB,
    });
    assert.deepEqual(await first.listSchedules(), []);
    assert.deepEqual(await second.listSchedules(), []);

    const [a, b] = await Promise.all([
      first.createSchedule({
        name: '实例 A',
        cron: '0 9 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: 'A',
      }),
      second.createSchedule({
        name: '实例 B',
        cron: '0 10 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: 'B',
      }),
    ]);
    assert.notEqual(a.scheduleId, b.scheduleId);

    const third = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock: clockA,
    });
    const both = await third.listSchedules();
    assert.deepEqual(
      both.map((entry) => entry.scheduleId).sort(),
      [a.scheduleId, b.scheduleId].sort(),
    );

    // A only knew about its own record; cancelling A must keep B.
    await first.cancelSchedule({ scheduleId: a.scheduleId });
    const fourth = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock: clockA,
    });
    assert.deepEqual(
      (await fourth.listSchedules()).map((entry) => entry.scheduleId),
      [b.scheduleId],
    );
    await first.dispose();
    await second.dispose();
    await third.dispose();
    await fourth.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
