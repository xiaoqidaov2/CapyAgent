import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR } from '../../src/contracts/errors.js';
import { ScheduleHistory } from '../../src/core/scheduler/history.js';

/**
 * LY-13：调度历史的写入、保留窗口与 JSONL 轮换。
 */

function entry(index: number, scheduleId = 'job') {
  return {
    scheduleId,
    trigger: 'scheduled' as const,
    runId: `run-${index}`,
    scheduledFor: index * 1_000,
    startedAt: index * 1_000,
    endedAt: index * 1_000 + 500,
    outcome: 'succeeded' as const,
    terminal: 'Done' as const,
  };
}

test('memory history keeps the newest records and exposes the latest outcome', () => {
  const history = new ScheduleHistory({ retention: 3 });
  for (let index = 0; index < 5; index += 1) {
    history.record(entry(index, `job-${index}`));
  }

  assert.equal(history.retainedCount, 3);
  assert.deepEqual(
    history.list().map((record) => record.scheduleId),
    ['job-2', 'job-3', 'job-4'],
  );
  assert.equal(history.latest('job-3')?.runId, 'run-3');
  assert.equal(history.lastOutcome('job-4'), 'succeeded');
  assert.equal(history.latest('job-0'), undefined);
  assert.deepEqual(
    history.list(1).map((record) => record.scheduleId),
    ['job-4'],
  );
});

test('retention also bounds notices', () => {
  const history = new ScheduleHistory({ retention: 2 });
  for (let index = 0; index < 3; index += 1) {
    history.notify({ severity: 'error', text: `failure ${index}` });
  }

  assert.deepEqual(
    history.listNotices().map((notice) => notice.text),
    ['failure 1', 'failure 2'],
  );
});

test('JSONL history rotates to the retained window and reloads', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capyagent-schedule-'));
  const filePath = path.join(root, 'schedule-history.jsonl');
  try {
    const history = new ScheduleHistory({ retention: 2, filePath });
    history.record(entry(1, 'a'));
    history.record(entry(2, 'b'));
    history.record(entry(3, 'c'));

    const lines = readFileSync(filePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0] ?? '{}').scheduleId, 'b');
    assert.equal(JSON.parse(lines[1] ?? '{}').scheduleId, 'c');

    const reloaded = new ScheduleHistory({ retention: 2, filePath });
    assert.equal(reloaded.retainedCount, 2);
    assert.deepEqual(
      reloaded.list().map((record) => record.scheduleId),
      ['b', 'c'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a half-written JSONL line is skipped instead of corrupting the history', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'capyagent-schedule-'));
  const filePath = path.join(root, 'schedule-history.jsonl');
  try {
    const history = new ScheduleHistory({ filePath });
    history.record(entry(1));
    appendFileSync(filePath, '{"scheduleId":"trunc');

    const reloaded = new ScheduleHistory({ filePath });
    assert.equal(reloaded.retainedCount, 1);
    assert.equal(reloaded.latest('job')?.outcome, 'succeeded');

    history.record({
      ...entry(2),
      outcome: 'failed',
      errorCode: ERROR.WORKFLOW_ASSERTION_FAILED,
    });
    assert.equal(history.latest('job')?.errorCode, ERROR.WORKFLOW_ASSERTION_FAILED);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an invalid retention or limit is rejected, never silently clamped', () => {
  assert.throws(() => new ScheduleHistory({ retention: 0 }), RangeError);
  const history = new ScheduleHistory();
  assert.throws(() => history.list(-1), RangeError);
  assert.deepEqual(history.list(0), []);
});
