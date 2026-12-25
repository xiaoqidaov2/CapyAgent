import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RunRequest } from '../../src/contracts/run.js';
import type { WorkflowStep } from '../../src/contracts/workflow.js';
import { RunController } from '../../src/core/loop/controller.js';
import type { LoopResult } from '../../src/core/loop/loop.js';
import { ScheduleClaims, Scheduler } from '../../src/core/scheduler/scheduler.js';
import { ScheduleStore } from '../../src/main/services/schedule-store.js';

/** 调度存储（TRD §9.7）：原子写、跨进程队列、坏行隔离、整文件只读、合并写。 */

const RECORD = {
  scheduleId: 'sch-1',
  name: '每日委托',
  cron: '0 9 * * *',
  timeZone: 'Asia/Hong_Kong',
  goalText: '完成每日委托',
  createdAt: '2026-12-09T00:00:00.000Z',
};

const RECORD_2 = {
  ...RECORD,
  scheduleId: 'sch-2',
  name: '每日签到',
  goalText: '完成每日签到',
};

test('ScheduleStore：缺省为空，保存后可重建', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    const store = new ScheduleStore(file);
    assert.deepEqual(await store.load(), []);

    await store.save([RECORD], '2026-12-09T00:00:01.000Z');
    const reopened = new ScheduleStore(file);
    assert.deepEqual(await reopened.load(), [RECORD]);

    const raw = JSON.parse(await readFile(file, 'utf8')) as { schemaVersion: number };
    assert.equal(raw.schemaVersion, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ScheduleStore loads a legacy schedule without its task limits and drops them on save', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: RECORD.createdAt,
        schedules: [{ ...RECORD, budget: { maxSteps: 1, maxDurationMs: 1, maxTokens: 1 } }],
      }),
    );
    const store = new ScheduleStore(file);
    const loaded = await store.load();
    assert.deepEqual(loaded, [RECORD]);
    await store.save(loaded, RECORD.createdAt);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).schedules, [RECORD]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ScheduleStore：整文件坏 JSON / 不可解析结构直接拒绝并只读，不覆盖原文件', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    await writeFile(file, '{ not json', 'utf8');
    const store = new ScheduleStore(file);
    await assert.rejects(
      () => store.load(),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
    );
    assert.equal(store.isReadOnly, true);
    await assert.rejects(
      () => store.save([RECORD], '2026-12-09T00:00:01.000Z'),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
    );
    assert.equal(await readFile(file, 'utf8'), '{ not json');

    await writeFile(
      file,
      JSON.stringify({ schemaVersion: 99, updatedAt: '2026-12-09T00:00:00.000Z', schedules: [] }),
      'utf8',
    );
    await assert.rejects(
      () => new ScheduleStore(file).load(),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
    );
    assert.match(await readFile(file, 'utf8'), /"schemaVersion":99/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ScheduleStore：单条坏记录隔离到 sidecar，健康记录继续加载且可导出修复', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    await writeFile(
      file,
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: '2026-12-09T00:00:00.000Z',
          schedules: [RECORD, { scheduleId: 'broken', cron: 42 }, RECORD_2],
        },
        null,
        2,
      ),
      'utf8',
    );
    const store = new ScheduleStore(file);
    const loaded = await store.load();
    assert.deepEqual(
      loaded.map((record) => record.scheduleId),
      ['sch-1', 'sch-2'],
    );
    assert.equal(store.isReadOnly, false);
    assert.equal(store.corruptedRows.length, 1);
    assert.equal(store.corruptedRows[0]?.index, 1);
    assert.deepEqual(store.corruptedRows[0]?.raw, { scheduleId: 'broken', cron: 42 });

    // Automatically quarantined and explicitly exportable.
    assert.equal(existsSync(store.quarantineFile), true);
    const exported = await store.exportCorruption(path.join(root, 'repair.jsonl'));
    const lines = (await readFile(exported, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0] ?? '{}') as { raw?: unknown; issues?: string[] };
    assert.deepEqual(row.raw, { scheduleId: 'broken', cron: 42 });
    assert.ok((row.issues?.length ?? 0) > 0);

    // Saving healthy changes must preserve the main file and the isolated row.
    await store.save(
      [RECORD, RECORD_2, { ...RECORD, scheduleId: 'sch-3', name: '新任务' }],
      '2026-12-09T00:00:02.000Z',
    );
    const raw = JSON.parse(await readFile(file, 'utf8')) as { schedules: { scheduleId: string }[] };
    assert.deepEqual(
      raw.schedules.map((entry) => entry.scheduleId),
      ['sch-1', 'sch-2', 'sch-3'],
    );
    assert.equal(existsSync(store.quarantineFile), true);
    assert.match(await readFile(store.quarantineFile, 'utf8'), /"broken"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ScheduleStore：多实例合并写不丢并发创建/取消，写失败后队列尾可继续', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    let failOnce = true;
    const flaky = new ScheduleStore(file, {
      writeFile: async (target, data) => {
        if (failOnce) {
          failOnce = false;
          throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, 'simulated tail failure');
        }
        await writeFile(target, data, 'utf8');
      },
    });
    assert.deepEqual(await flaky.load(), []);

    const left = new ScheduleStore(file);
    const right = new ScheduleStore(file);
    assert.deepEqual(await left.load(), []);
    assert.deepEqual(await right.load(), []);

    await assert.rejects(
      () => flaky.save([RECORD_2], '2026-12-09T00:00:01.000Z'),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.STORE_ATOMIC_WRITE_FAILED,
    );
    // Same instance still accepts the next write after a failed tail.
    await flaky.save([RECORD_2], '2026-12-09T00:00:02.000Z');

    // Two instances loaded before either write must merge their deltas.
    await Promise.all([
      left.save([RECORD], '2026-12-09T00:00:03.000Z'),
      right.save([RECORD_2], '2026-12-09T00:00:04.000Z'),
    ]);
    const merged = await new ScheduleStore(file).load();
    assert.deepEqual(merged.map((record) => record.scheduleId).sort(), ['sch-1', 'sch-2']);

    // left still believes only sch-1 was loaded; cancelling it keeps sch-2.
    await left.save([], '2026-12-09T00:00:05.000Z');
    const afterCancel = await new ScheduleStore(file).load();
    assert.deepEqual(
      afterCancel.map((record) => record.scheduleId),
      ['sch-2'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('badRowAndFailedTail: 坏行隔离、写失败后重试、并发 create/cancel/tick 不丢且不重启两次', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    const claimFile = path.join(root, 'schedule-claims.jsonl');
    const now = Date.UTC(2026, 11, 9, 9, 0, 0);
    const addAt = Date.UTC(2026, 11, 9, 8, 0, 0);
    await writeFile(
      file,
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: new Date(now).toISOString(),
          schedules: [RECORD, { scheduleId: 'bad-row', cron: 7 }, RECORD_2],
        },
        null,
        2,
      ),
      'utf8',
    );

    let failWrites = 1;
    const store = new ScheduleStore(file, {
      writeFile: async (target, data) => {
        if (failWrites > 0) {
          failWrites -= 1;
          throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, 'write failed once');
        }
        await writeFile(target, data, 'utf8');
      },
    });
    const healthy = await store.load();
    assert.deepEqual(
      healthy.map((record) => record.scheduleId),
      ['sch-1', 'sch-2'],
    );

    // Concurrent create/cancel through two store instances; one write fails.
    const left = new ScheduleStore(file, {
      writeFile: async (target, data) => {
        if (failWrites > 0) {
          failWrites -= 1;
          throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, 'write failed once');
        }
        await writeFile(target, data, 'utf8');
      },
    });
    const right = new ScheduleStore(file);
    await left.load();
    await right.load();
    await assert.rejects(() =>
      left.update(
        (records) => [...records, { ...RECORD, scheduleId: 'sch-3', name: '新增' }],
        new Date(now).toISOString(),
      ),
    );
    await left.update(
      (records) => [...records, { ...RECORD, scheduleId: 'sch-3', name: '新增' }],
      new Date(now).toISOString(),
    );
    await right.update(
      (records) => records.filter((record) => record.scheduleId !== 'sch-1'),
      new Date(now).toISOString(),
    );
    const afterMutations = await new ScheduleStore(file).load();
    assert.deepEqual(afterMutations.map((record) => record.scheduleId).sort(), ['sch-2', 'sch-3']);

    // Scheduler restart with the same persistent claims must not fire the same
    // scheduled occurrence twice. A pending side effect blocks before launch.
    const step = (): WorkflowStep => ({
      stepId: 'step-1',
      name: 'step',
      action: { kind: 'checkpoint', label: 'cp' },
      preconditions: [],
      postconditions: [],
      ledgerWrites: [],
      timeoutMs: 1000,
      maxRetries: 0,
      backoff: { baseMs: 100, factor: 2, maxMs: 1000 },
      sideEffect: 'readOnly',
      unattendedAllowed: true,
      onFailure: 'stop',
    });
    const request: RunRequest = {
      schemaVersion: 1,
      sessionId: 'session-1',
      mode: 'rerun',
      goal: { text: 'daily', taskGoalType: 'daily' },
      workflowRef: { id: 'wf-1', version: '1.0.0', contentHash: 'b'.repeat(64) },
      gameProfileRef: { id: 'mock', version: '1.0.0', contentHash: 'a'.repeat(64) },
      windowBindingId: 'binding-1',
      params: {},
      goalAssertions: [],
      authorizationRefs: [],
    };
    const result: LoopResult = {
      runId: 'r',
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
    } as LoopResult;
    const mutableClock = (start: number) => {
      let current = start;
      return {
        now: () => current,
        set: (value: number) => {
          current = value;
        },
      };
    };
    const makeScheduler = (starts: { count: number }, pending = false) => {
      const clock = mutableClock(addAt);
      return {
        clock,
        scheduler: new Scheduler({
          controller: new RunController({
            clock,
            run: async () => {
              starts.count += 1;
              return result;
            },
          }),
          clock,
          claimFile,
          pendingSideEffects: () => pending,
        }),
      };
    };
    const job = {
      id: 'daily',
      name: 'daily',
      cron: '0 9 * * *',
      timeZone: 'UTC',
      workflow: { steps: [step()] },
      request,
      state: {
        inputSent: () => false,
        waiting: () => false,
        sideEffect: () => 'readOnly' as const,
      },
    };
    const firstStarts = { count: 0 };
    const first = makeScheduler(firstStarts, true);
    first.scheduler.add(job);
    first.clock.set(now);
    const blocked = first.scheduler.tick(now);
    assert.equal(firstStarts.count, 0);
    assert.equal(blocked[0]?.errorCode, ERROR.AUTHORIZATION_REQUIRED);

    const secondStarts = { count: 0 };
    const second = makeScheduler(secondStarts);
    second.scheduler.add(job);
    second.clock.set(now);
    const fired = second.scheduler.tick(now);
    assert.equal(fired[0]?.started, true);
    assert.equal(secondStarts.count, 1);
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Restart: same claim file + same scheduled time must not launch again.
    const restartedStarts = { count: 0 };
    const restarted = makeScheduler(restartedStarts);
    restarted.scheduler.add(job);
    restarted.clock.set(now);
    const duplicate = restarted.scheduler.tick(now);
    assert.equal(restartedStarts.count, 0);
    assert.equal(duplicate[0]?.started, false);
    assert.equal(duplicate[0]?.errorCode, ERROR.SCHED_LOCK_CONFLICT);
    assert.equal(new ScheduleClaims({ filePath: claimFile }).size, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
