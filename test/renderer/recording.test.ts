import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GoalAcceptance } from '../../src/contracts/ipc.js';
import { RecordingBar } from '../../src/renderer/components/RecordingBar.js';
import {
  recordingAfterAcceptance,
  recordingFailure,
  recordingFromStatus,
  recordingStopped,
  recordingStopping,
} from '../../src/renderer/state/recording.js';

/**
 * 录制控制条：`goal:submit(mode=record)` 受理后没有 runId，界面必须进入录制态；
 * 停止录制拿回 trace/steps，失败保留 recordingId 供重试。
 */

const ACCEPTED_RECORD: GoalAcceptance = {
  sessionId: 'ses-1',
  messageId: 'msg-1',
  accepted: true,
};

test('record 受理且无 runId 时进入录制态，带 recordingId 与 trace 路径', () => {
  const state = recordingAfterAcceptance(
    ACCEPTED_RECORD,
    { active: true, recordingId: 'rec-1', tracePath: 'D:/data/recordings/rec-1/trace.json' },
    { goalText: '领取每日奖励', now: '2026-12-10T11:00:00.000Z' },
  );

  assert.deepEqual(state, {
    status: 'active',
    recordingId: 'rec-1',
    tracePath: 'D:/data/recordings/rec-1/trace.json',
    goalText: '领取每日奖励',
    startedAt: '2026-12-10T11:00:00.000Z',
    stopping: false,
  });
});

test('有 runId 或未受理时不会进入录制态', () => {
  const status = { active: true, recordingId: 'rec-1', tracePath: 'D:/x/trace.json' };
  assert.deepEqual(
    recordingAfterAcceptance({ ...ACCEPTED_RECORD, runId: 'run-1' }, status, {
      goalText: 'x',
      now: 'T',
    }),
    { status: 'idle' },
  );
  assert.deepEqual(
    recordingAfterAcceptance(
      { ...ACCEPTED_RECORD, accepted: false, code: 'CONTRACT_PARAM_INVALID' },
      status,
      {
        goalText: 'x',
        now: 'T',
      },
    ),
    { status: 'idle' },
  );
});

test('受理成功但主进程没有活跃录制时给明确错误', () => {
  const state = recordingAfterAcceptance(
    ACCEPTED_RECORD,
    { active: false },
    {
      goalText: 'x',
      now: 'T',
    },
  );
  assert.equal(state.status, 'error');
  if (state.status === 'error') {
    assert.equal(state.code, 'RECORD_NOT_ACTIVE');
  }
});

test('刷新恢复：活跃录制重建，同一 recordingId 保留目标与开始时间', () => {
  const previous = recordingAfterAcceptance(
    ACCEPTED_RECORD,
    { active: true, recordingId: 'rec-1', tracePath: 'D:/x/trace.json' },
    { goalText: '领取每日奖励', now: 'T0' },
  );
  const restored = recordingFromStatus(
    { active: true, recordingId: 'rec-1', tracePath: 'D:/x/trace.json' },
    previous,
  );
  assert.deepEqual(restored, previous);

  const other = recordingFromStatus(
    { active: true, recordingId: 'rec-2', tracePath: 'D:/y/trace.json' },
    previous,
  );
  assert.equal(other.status, 'active');
  if (other.status === 'active') {
    assert.equal(other.goalText, '');
    assert.equal(other.startedAt, '');
  }

  assert.deepEqual(recordingFromStatus({ active: false }, previous), { status: 'idle' });
});

test('停止成功：回执步骤数与动作数进入停止态', () => {
  const state = recordingStopped(
    'rec-1',
    { tracePath: 'D:/x/trace.json', steps: 6, actions: 4 },
    'T1',
  );
  assert.deepEqual(state, {
    status: 'stopped',
    recordingId: 'rec-1',
    tracePath: 'D:/x/trace.json',
    steps: 6,
    actions: 4,
    stoppedAt: 'T1',
  });
});

test('停止失败保留 recordingId 供重试，并带服务错误码', () => {
  const active = recordingAfterAcceptance(
    ACCEPTED_RECORD,
    { active: true, recordingId: 'rec-1', tracePath: 'D:/x/trace.json' },
    { goalText: '领取每日奖励', now: 'T0' },
  );
  const failed = recordingFailure(active, {
    code: 'CONTRACT_PARAM_INVALID',
    message: '录制不存在或已结束：rec-1',
  });
  assert.equal(failed.status, 'error');
  if (failed.status === 'error') {
    assert.equal(failed.recordingId, 'rec-1');
    assert.equal(failed.tracePath, 'D:/x/trace.json');
    assert.equal(failed.code, 'CONTRACT_PARAM_INVALID');
    assert.match(failed.message, /录制不存在或已结束/);
  }
});

test('录制控制条：录制中显示停止按钮与 Trace 路径', () => {
  const html = renderToStaticMarkup(
    RecordingBar({
      state: {
        status: 'active',
        recordingId: 'rec-1',
        tracePath: 'D:/data/recordings/rec-1/trace.json',
        goalText: '领取每日奖励',
        startedAt: 'T0',
        stopping: false,
      },
      onStop: () => undefined,
      onDismiss: () => undefined,
    }),
  );
  assert.match(html, /录制中/);
  assert.match(html, /rec-1/);
  assert.match(html, /D:\/data\/recordings\/rec-1\/trace\.json/);
  assert.match(html, /停止录制/);
  assert.doesNotMatch(html, /disabled=""/);
  assert.match(html, /请先切到目标窗口/);
  assert.match(html, /首帧落盘前的操作可能不会被记录/);
});

test('录制控制条：停止中禁用按钮，停止后显示步骤数', () => {
  const stopping = renderToStaticMarkup(
    RecordingBar({
      state: {
        status: 'active',
        recordingId: 'rec-1',
        tracePath: 'D:/x/trace.json',
        goalText: '',
        startedAt: '',
        stopping: true,
      },
      onStop: () => undefined,
      onDismiss: () => undefined,
    }),
  );
  assert.match(stopping, /正在停止/);
  assert.match(stopping, /disabled/);

  const stopped = renderToStaticMarkup(
    RecordingBar({
      state: {
        status: 'stopped',
        recordingId: 'rec-1',
        tracePath: 'D:/x/trace.json',
        steps: 6,
        actions: 4,
        stoppedAt: 'T1',
      },
      onStop: () => undefined,
      onDismiss: () => undefined,
    }),
  );
  assert.match(stopped, /录制已停止/);
  assert.match(stopped, /6 步/);
  assert.match(stopped, /4 个动作/);
});

test('录制控制条：停止失败显示错误码与重试', () => {
  const html = renderToStaticMarkup(
    RecordingBar({
      state: {
        status: 'error',
        recordingId: 'rec-1',
        tracePath: 'D:/x/trace.json',
        code: 'CONTRACT_PARAM_INVALID',
        message: '录制不存在或已结束：rec-1',
      },
      onStop: () => undefined,
      onDismiss: () => undefined,
    }),
  );
  assert.match(html, /CONTRACT_PARAM_INVALID/);
  assert.match(html, /重试停止/);
});

test('停止中 pending 保留 recordingId/trace；失败后重试刷新保留目标与开始时间', () => {
  const active = recordingAfterAcceptance(
    ACCEPTED_RECORD,
    { active: true, recordingId: 'rec-1', tracePath: 'D:/x/trace.json' },
    { goalText: '领取每日奖励', now: 'T0' },
  );
  const stopping = recordingStopping(active);
  assert.equal(stopping.status, 'active');
  if (stopping.status === 'active') {
    assert.equal(stopping.stopping, true);
    assert.equal(stopping.recordingId, 'rec-1');
    assert.equal(stopping.tracePath, 'D:/x/trace.json');
    assert.equal(stopping.goalText, '领取每日奖励');
    assert.equal(stopping.startedAt, 'T0');
  }

  const failed = recordingFailure(active, { code: 'DEVICE_TIMEOUT', message: '停止超时' });
  const retryPending = recordingStopping(failed);
  assert.equal(retryPending.status, 'active');
  if (retryPending.status === 'active') {
    assert.equal(retryPending.stopping, true);
    assert.equal(retryPending.recordingId, 'rec-1');
    assert.equal(retryPending.tracePath, 'D:/x/trace.json');
  }

  const refreshed = recordingFromStatus(
    { active: true, recordingId: 'rec-1', tracePath: 'D:/x/trace.json' },
    failed,
  );
  assert.equal(refreshed.status, 'active');
  if (refreshed.status === 'active') {
    assert.equal(refreshed.goalText, '领取每日奖励');
    assert.equal(refreshed.startedAt, 'T0');
  }
  assert.deepEqual(recordingStopping({ status: 'idle' }), { status: 'idle' });
});
