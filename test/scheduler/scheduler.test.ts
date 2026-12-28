import assert from 'node:assert/strict';
import test from 'node:test';
import type { TerminalState } from '../../src/contracts/common.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RunRequest } from '../../src/contracts/run.js';
import type { WorkflowStep } from '../../src/contracts/workflow.js';
import {
  type LoopRunner,
  RunController,
  type RunControlState,
} from '../../src/core/loop/controller.js';
import type { LoopResult } from '../../src/core/loop/loop.js';
import { ScheduleHistory } from '../../src/core/scheduler/history.js';
import {
  findUnattendedViolation,
  type MissedPolicy,
  type ScheduleJob,
  Scheduler,
} from '../../src/core/scheduler/scheduler.js';

/**
 * LY-13 / F-42：调度触发、运行锁、dangerous 拦截与历史记录。
 * 运行器是替身，不启动真实设备与模型；时钟由测试推进。
 */

type MutableClock = { now(): number; set(value: number): void };

function mutableClock(start: number): MutableClock {
  let current = start;
  return {
    now: () => current,
    set: (value: number) => {
      current = value;
    },
  };
}

function state(overrides: Partial<RunControlState> = {}): RunControlState {
  return {
    inputSent: () => false,
    waiting: () => false,
    sideEffect: () => 'readOnly',
    ...overrides,
  };
}

function request(): RunRequest {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    mode: 'rerun',
    goal: { text: 'collect daily reward', taskGoalType: 'daily' },
    workflowRef: { id: 'wf-1', version: '1.0.0', contentHash: 'b'.repeat(64) },
    gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'a'.repeat(64) },
    windowBindingId: 'binding-1',
    params: {},
    goalAssertions: [
      {
        kind: 'pixel',
        mode: 'point',
        color: '#ffffff',
        region: { x: 0, y: 0, width: 1, height: 1 },
        point: { x: 0.5, y: 0.5 },
      },
    ],
    authorizationRefs: [],
  };
}

function step(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    stepId: overrides.stepId ?? 'step-1',
    name: overrides.name ?? 'step',
    action: overrides.action ?? { kind: 'checkpoint', label: 'checkpoint' },
    preconditions: overrides.preconditions ?? [],
    postconditions: overrides.postconditions ?? [],
    ledgerWrites: overrides.ledgerWrites ?? [],
    timeoutMs: overrides.timeoutMs ?? 5_000,
    maxRetries: overrides.maxRetries ?? 0,
    backoff: overrides.backoff ?? { baseMs: 500, factor: 2, maxMs: 8_000 },
    sideEffect: overrides.sideEffect ?? 'readOnly',
    unattendedAllowed: overrides.unattendedAllowed ?? true,
    onFailure: overrides.onFailure ?? 'stop',
    ...(overrides.failureHandler === undefined ? {} : { failureHandler: overrides.failureHandler }),
  };
}

function job(overrides: Partial<ScheduleJob> = {}): ScheduleJob {
  return {
    id: overrides.id ?? 'daily',
    name: overrides.name ?? 'daily reward',
    cron: overrides.cron ?? '0 9 * * *',
    timeZone: overrides.timeZone ?? 'Asia/Hong_Kong',
    workflow: overrides.workflow ?? { steps: [step()] },
    request: overrides.request ?? request(),
    state: overrides.state ?? state(),
    ...(overrides.enabled === undefined ? {} : { enabled: overrides.enabled }),
    ...(overrides.missedPolicy === undefined ? {} : { missedPolicy: overrides.missedPolicy }),
  };
}

function result(overrides: Partial<LoopResult> = {}): LoopResult {
  return {
    runId: 'run-1',
    terminal: 'Done',
    modelCalls: 0,
    steps: 1,
    budget: {
      stepsUsed: 1,
      durationMs: 0,
      tokensUsed: 0,
      costUsed: null,
    },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    pendingSideEffects: [],
    ...overrides,
  } as LoopResult;
}

async function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

function controllerWith(run: LoopRunner, clock: { now(): number }): RunController {
  return new RunController({ run, clock });
}

test('Asia/Hong_Kong: a 09:00 local schedule fires at 01:00 UTC and records success', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 8, 23, 0, 0)); // 09 Dec 07:00 HKT
  const calls: RunRequest[] = [];
  const controller = controllerWith(async (args) => {
    calls.push(args.request);
    return result({ runId: args.runId });
  }, clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job());

  assert.equal(scheduler.nextRunAt('daily', clock.now()), Date.UTC(2026, 11, 9, 1, 0, 0));
  assert.deepEqual(scheduler.dueAt(Date.UTC(2026, 11, 9, 0, 59, 0)), []);

  clock.set(Date.UTC(2026, 11, 9, 1, 0, 0));
  const [triggered] = scheduler.tick(clock.now());

  assert.equal(triggered?.started, true);
  assert.equal(triggered?.scheduleId, 'daily');
  assert.equal(calls.length, 1);
  assert.equal(
    scheduler.list()[0]?.nextRunAt,
    new Date(Date.UTC(2026, 11, 10, 1, 0, 0)).toISOString(),
  );

  await settle();
  const entry = scheduler.historyLog.latest('daily');
  assert.equal(entry?.outcome, 'succeeded');
  assert.equal(entry?.trigger, 'scheduled');
  assert.equal(entry?.startedAt, Date.UTC(2026, 11, 9, 1, 0, 0));
  assert.deepEqual(scheduler.historyLog.listNotices(), []);
});

test('UTC: a 23:30 schedule fires on the same UTC day', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 23, 29, 0));
  let calls = 0;
  const controller = controllerWith(async () => {
    calls += 1;
    return result();
  }, clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job({ id: 'utc', cron: '30 23 * * *', timeZone: 'UTC' }));

  assert.equal(scheduler.nextRunAt('utc', clock.now()), Date.UTC(2026, 11, 9, 23, 30, 0));
  clock.set(Date.UTC(2026, 11, 9, 23, 30, 0));
  const [triggered] = scheduler.tick(clock.now());

  assert.equal(triggered?.started, true);
  assert.equal(calls, 1);
  await settle();
  assert.equal(scheduler.historyLog.latest('utc')?.outcome, 'succeeded');
});

test('dueAt follows the injected clock across minute boundaries without firing early', () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 10, 1, 0));
  const controller = controllerWith(async () => result(), clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job({ id: 'tick', cron: '*/10 * * * *', timeZone: 'UTC' }));

  assert.equal(scheduler.nextRunAt('tick', clock.now()), Date.UTC(2026, 11, 9, 10, 10, 0));
  assert.deepEqual(scheduler.dueAt(Date.UTC(2026, 11, 9, 10, 9, 59)), []);

  clock.set(Date.UTC(2026, 11, 9, 10, 10, 0));
  assert.deepEqual(
    scheduler.dueAt(clock.now()).map((due) => due.id),
    ['tick'],
  );
  const [triggered] = scheduler.tick(clock.now());
  assert.equal(triggered?.started, true);
  assert.equal(scheduler.nextRunAt('tick', clock.now()), Date.UTC(2026, 11, 9, 10, 20, 0));
});

test('a scheduled run holds the controller lock, so a manual start is rejected', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 9, 0, 0));
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const controller = controllerWith(async () => {
    calls += 1;
    await gate.promise;
    return result();
  }, clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job({ id: 'minute', cron: '* * * * *', timeZone: 'UTC' }));

  clock.set(clock.now() + 60_000);
  const [triggered] = scheduler.tick(clock.now());
  assert.equal(triggered?.started, true);
  assert.equal(controller.busy, true);

  assert.throws(
    () =>
      controller.start({
        request: request(),
        options: { signal: new AbortController().signal, runId: 'manual-1' },
        state: state(),
      }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.RUN_ALREADY_ACTIVE,
  );

  assert.equal(calls, 1, 'the manual attempt never reached the runner');
  gate.resolve();
  await settle();
  assert.equal(controller.busy, false);
});

test('a manual run first blocks the scheduled trigger with RUN_ALREADY_ACTIVE and leaves history', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 9, 0, 0));
  const gate = Promise.withResolvers<void>();
  const controller = controllerWith(async () => {
    await gate.promise;
    return result();
  }, clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job({ id: 'minute', cron: '* * * * *', timeZone: 'UTC' }));

  const manual = controller.start({
    request: request(),
    options: { signal: new AbortController().signal, runId: 'manual-1' },
    state: state(),
  });

  clock.set(clock.now() + 60_000);
  const [blocked] = scheduler.tick(clock.now());

  assert.equal(blocked?.started, false);
  assert.equal(blocked?.errorCode, ERROR.RUN_ALREADY_ACTIVE);
  const entry = scheduler.historyLog.latest('minute');
  assert.equal(entry?.outcome, 'blocked');
  assert.equal(entry?.errorCode, ERROR.RUN_ALREADY_ACTIVE);
  assert.equal(entry?.trigger, 'scheduled');
  assert.match(entry?.detail ?? '', /already has an active run/);
  const notice = scheduler.historyLog.listNotices().at(-1);
  assert.equal(notice?.severity, 'warning');
  assert.equal(notice?.code, ERROR.RUN_ALREADY_ACTIVE);

  gate.resolve();
  await manual.done;
});

test('runNow shares the same lock and records a blocked manual attempt', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 9, 0, 0));
  const gate = Promise.withResolvers<void>();
  const controller = controllerWith(async () => {
    await gate.promise;
    return result();
  }, clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job({ id: 'minute', cron: '* * * * *', timeZone: 'UTC' }));

  clock.set(clock.now() + 60_000);
  const [first] = scheduler.tick(clock.now());
  assert.equal(first?.started, true);

  const second = scheduler.runNow('minute');
  assert.equal(second.started, false);
  assert.equal(second.errorCode, ERROR.RUN_ALREADY_ACTIVE);
  assert.equal(scheduler.historyLog.latest('minute')?.trigger, 'manual');

  gate.resolve();
  await settle();
});

test('a Workflow with a dangerous step never starts a scheduled run', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 9, 0, 0));
  let calls = 0;
  const controller = controllerWith(async () => {
    calls += 1;
    return result();
  }, clock);
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(
    job({
      id: 'danger',
      cron: '* * * * *',
      timeZone: 'UTC',
      workflow: { steps: [step({ sideEffect: 'dangerous', unattendedAllowed: false })] },
    }),
  );

  clock.set(clock.now() + 60_000);
  const [blocked] = scheduler.tick(clock.now());

  assert.equal(blocked?.started, false);
  assert.equal(blocked?.errorCode, ERROR.AUTHORIZATION_REQUIRED);
  assert.equal(calls, 0);
  const entry = scheduler.historyLog.latest('danger');
  assert.equal(entry?.outcome, 'blocked');
  assert.match(entry?.detail ?? '', /dangerous/);
  const notice = scheduler.historyLog.listNotices().at(-1);
  assert.equal(notice?.severity, 'error');
  assert.equal(notice?.code, ERROR.AUTHORIZATION_REQUIRED);
});

test('findUnattendedViolation also refuses steps that are not unattended-allowed', () => {
  assert.equal(findUnattendedViolation([step()]), undefined);
  assert.match(
    findUnattendedViolation([step({ unattendedAllowed: false })]) ?? '',
    /不允许无人值守/,
  );
});

test('a failed run writes an error notice with the run error code', async () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 9, 0, 0));
  const controller = controllerWith(
    async () =>
      result({
        terminal: 'Failed' as TerminalState,
        errorCode: ERROR.WORKFLOW_ASSERTION_FAILED,
      }),
    clock,
  );
  const scheduler = new Scheduler({ controller, clock });
  scheduler.add(job({ id: 'fail', cron: '* * * * *', timeZone: 'UTC' }));

  clock.set(clock.now() + 60_000);
  scheduler.tick(clock.now());
  await settle();

  const entry = scheduler.historyLog.latest('fail');
  assert.equal(entry?.outcome, 'failed');
  assert.equal(entry?.terminal, 'Failed');
  assert.equal(entry?.errorCode, ERROR.WORKFLOW_ASSERTION_FAILED);
  const notice = scheduler.historyLog.listNotices().at(-1);
  assert.equal(notice?.severity, 'error');
  assert.equal(notice?.code, ERROR.WORKFLOW_ASSERTION_FAILED);
  assert.match(notice?.text ?? '', /执行失败/);
});

test('missedPolicy=fail refuses a late trigger and records SCHED_MISSED_POLICY_REJECTED', () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 8, 0, 0));
  let calls = 0;
  const controller = controllerWith(async () => {
    calls += 1;
    return result();
  }, clock);
  const scheduler = new Scheduler({ controller, clock, missedGraceMs: 0 });
  scheduler.add(
    job({
      id: 'late',
      cron: '0 9 * * *',
      timeZone: 'UTC',
      missedPolicy: 'fail' as MissedPolicy,
    }),
  );

  clock.set(Date.UTC(2026, 11, 9, 9, 0, 1));
  const [refused] = scheduler.tick(clock.now());

  assert.equal(refused?.started, false);
  assert.equal(refused?.errorCode, ERROR.SCHED_MISSED_POLICY_REJECTED);
  assert.equal(calls, 0);
  assert.equal(scheduler.historyLog.latest('late')?.outcome, 'failed');
  assert.equal(scheduler.historyLog.listNotices().at(-1)?.code, ERROR.SCHED_MISSED_POLICY_REJECTED);
});

test('history is bounded by retention and can be reloaded from JSONL', () => {
  const history = new ScheduleHistory({ retention: 2 });
  for (let index = 0; index < 3; index += 1) {
    history.record({
      scheduleId: 'job',
      trigger: 'manual',
      scheduledFor: index,
      startedAt: index,
      endedAt: index,
      outcome: 'succeeded',
    });
  }
  assert.equal(history.retainedCount, 2);
  assert.deepEqual(
    history.list().map((entry) => entry.scheduledFor),
    [1, 2],
  );

  const reloaded = new ScheduleHistory({ retention: 2 });
  assert.equal(reloaded.latest('missing'), undefined);
  assert.equal(reloaded.retainedCount, 0);
});

test('unknown ids are rejected instead of silently ignored', () => {
  const clock = mutableClock(Date.UTC(2026, 11, 9, 9, 0, 0));
  const scheduler = new Scheduler({
    controller: controllerWith(async () => result(), clock),
    clock,
  });
  assert.throws(
    () => scheduler.nextRunAt('missing', clock.now()),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  assert.equal(scheduler.remove('missing'), false);
});
