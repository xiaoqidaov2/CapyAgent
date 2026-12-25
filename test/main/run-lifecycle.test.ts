import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { ExecutionRef } from '../../src/contracts/execution.js';
import {
  type LifecycleHandle,
  mutate,
  type PersistencePhase,
  type RecoveryMarker,
  RunLifecycle,
  type RunPhase,
  type TerminalRecord,
} from '../../src/main/services/run-lifecycle.js';

/**
 * T07 运行生命周期：requestId 幂等、终态落盘前不复用槽位（RF5）、
 * 失败写恢复标志并重试、启动后异常唯一终态/关句柄、退出排空与 10s 上限。
 */

function ref(requestId: string, extra: Partial<ExecutionRef> = {}): ExecutionRef {
  return { requestId, agentId: 'agent-1', ...extra };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  return Promise.withResolvers<T>();
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('finishBeforeReuse: 延迟终态写时并发 submit 等待落盘且终态只记录一次', async () => {
  const persistGate = deferred<void>();
  const terminalWrites: TerminalRecord[] = [];
  const starts: string[] = [];
  const dones: Array<ReturnType<typeof deferred<unknown>>> = [];
  const persistence: PersistencePhase[] = [];

  const lifecycle = new RunLifecycle({
    now: () => 1_700_000_000_000,
    start: (request) => {
      starts.push(request.requestId);
      const done = deferred<unknown>();
      dones.push(done);
      return { runId: `run-${starts.length}`, done: done.promise };
    },
    persistTerminal: async (record) => {
      terminalWrites.push(record);
      await persistGate.promise;
    },
    onPersistence: (phase) => {
      persistence.push(phase);
    },
  });

  const first = await lifecycle.command(ref('req-1', { runId: 'run-1' }), 'submit');
  assert.equal(first.status, 'accepted');
  assert.equal(starts.length, 1);

  dones[0]?.resolve({ terminal: 'Done' });
  await flush();
  assert.equal(lifecycle.state.persistence, 'finishing');
  assert.equal(terminalWrites.length, 1);

  // 终态写尚未完成：并发 submit 不得启动下一轮。
  const secondPromise = lifecycle.command(ref('req-2'), 'submit');
  await flush();
  assert.equal(starts.length, 1);
  assert.equal(terminalWrites.length, 1);
  assert.equal(lifecycle.terminalRecords.length, 1);

  persistGate.resolve();
  const second = await secondPromise;
  assert.equal(second.status, 'accepted');
  assert.equal(starts.length, 2);
  assert.equal(terminalWrites.length, 1, 'first terminal record is written exactly once');
  assert.equal(persistence.includes('finishing'), true);
  assert.equal(persistence.includes('persisted'), true);
  assert.equal(persistence.includes('released'), true);

  dones[1]?.resolve({ terminal: 'Done' });
  await flush();
  await lifecycle.dispose();
});

test('finishBeforeReuse: 终态写失败写恢复标志、阻塞复用，重试成功后新轮才启动', async () => {
  const recoveries: RecoveryMarker[] = [];
  let attempts = 0;
  let rejectWrite = true;
  const starts: string[] = [];
  const dones: Array<ReturnType<typeof deferred<unknown>>> = [];
  const emitted: TerminalRecord[] = [];

  const lifecycle = new RunLifecycle({
    now: () => 1_700_000_000_000,
    start: (request) => {
      starts.push(request.requestId);
      const done = deferred<unknown>();
      dones.push(done);
      return { runId: `run-${starts.length}`, requestId: request.requestId, done: done.promise };
    },
    persistTerminal: async () => {
      attempts += 1;
      if (rejectWrite) throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, 'disk full');
    },
    persistRecovery: async (marker) => {
      recoveries.push(marker);
    },
    emitTerminal: (record) => emitted.push(record),
  });

  const first = await lifecycle.command(ref('req-1', { runId: 'run-1' }), 'submit');
  assert.equal(first.status, 'accepted');
  dones[0]?.resolve({ terminal: 'Done' });
  await flush();
  await flush();

  assert.equal(attempts, 1);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.kind, 'terminal_persist_failed');
  assert.equal(recoveries[0]?.uncertain, true);
  assert.equal(recoveries[0]?.retryable, true);
  assert.equal(lifecycle.terminalRecords.length, 1);
  assert.equal(emitted.length, 1, 'terminal UI/hook emitted once even when disk write fails');
  assert.equal(lifecycle.state.runId, 'run-1', 'slot stays blocked until write succeeds');
  assert.equal(lifecycle.currentRecovery?.retryable, true);

  const blocked = await lifecycle.command(ref('req-2'), 'submit');
  assert.equal(blocked.status, 'rejected');
  assert.equal(blocked.code, ERROR.STORE_ATOMIC_WRITE_FAILED);
  assert.equal(starts.length, 1, 'new round must not start before terminal persisted');

  rejectWrite = false;
  assert.equal(await lifecycle.retryTerminal(), true);
  assert.equal(attempts, 2);
  assert.equal(lifecycle.state.phase, 'idle');
  assert.equal(
    lifecycle.terminalRecords.length,
    1,
    'retry does not duplicate the logical terminal record',
  );

  const next = await lifecycle.command(ref('req-3'), 'submit');
  assert.equal(next.status, 'accepted');
  assert.equal(starts.length, 2);
  dones[1]?.resolve({ terminal: 'Done' });
  await flush();
  await lifecycle.dispose();
});

test('requestId 幂等：同载荷返回同一回执，异载荷同 ID 拒绝', async () => {
  let starts = 0;
  const lifecycle = new RunLifecycle({
    start: async () => {
      starts += 1;
      return { runId: 'run-1', done: deferred<unknown>().promise };
    },
  });

  const first = await lifecycle.command(ref('same-id', { sessionId: 'ses-1' }), 'submit');
  const second = await lifecycle.command(ref('same-id', { sessionId: 'ses-1' }), 'submit');
  assert.deepEqual(second, first);
  assert.equal(starts, 1);

  const changed = await lifecycle.command(ref('same-id', { sessionId: 'ses-2' }), 'submit');
  assert.equal(changed.status, 'rejected');
  assert.equal(changed.code, ERROR.CONTRACT_PARAM_INVALID);
  assert.equal(changed.seq, first.seq);
  assert.equal(starts, 1);

  const otherKind = await lifecycle.command(ref('same-id', { sessionId: 'ses-1' }), 'pause');
  assert.equal(otherKind.status, 'rejected');
  assert.equal(otherKind.code, ERROR.CONTRACT_PARAM_INVALID);
  assert.equal(starts, 1);
});

test('启动后异常：唯一终态、清 retryId、关句柄，且之后可重新提交', async () => {
  const done = deferred<unknown>();
  const emitted: TerminalRecord[] = [];
  const transitions: RunPhase[] = [];
  let disposed = 0;
  let starts = 0;

  const lifecycle = new RunLifecycle({
    start: async () => {
      starts += 1;
      if (starts === 1) {
        const handle: LifecycleHandle = {
          runId: 'run-1',
          retryId: 'retry-1',
          done: done.promise,
          dispose: async () => {
            disposed += 1;
          },
        };
        return handle;
      }
      return { runId: 'run-2', done: deferred<unknown>().promise };
    },
    emitTerminal: (record) => emitted.push(record),
    onPhase: (phase) => transitions.push(phase),
  });

  const accepted = await lifecycle.command(ref('req-1', { runId: 'run-1' }), 'submit');
  assert.equal(accepted.status, 'accepted');
  assert.equal(lifecycle.retryId, 'retry-1');

  done.reject(new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'window closed'));
  await flush();
  await flush();

  assert.equal(lifecycle.terminalRecords.length, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.terminal, 'failed');
  assert.equal(emitted[0]?.errorCode, ERROR.DEVICE_WINDOW_LOST);
  assert.equal(disposed, 1, 'handle is closed after terminal');
  assert.equal(lifecycle.retryId, undefined, 'retry id cleared on terminal');
  assert.equal(transitions.includes('active'), true);
  assert.equal(transitions.includes('failed'), true);

  const next = await lifecycle.command(ref('req-2'), 'submit');
  assert.equal(next.status, 'accepted');
  assert.equal(starts, 2);
});

test('start 回调抛错也形成唯一终态并持久化，回执被拒绝', async () => {
  const emitted: TerminalRecord[] = [];
  const lifecycle = new RunLifecycle({
    start: async () => {
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'cannot start');
    },
    emitTerminal: (record) => emitted.push(record),
  });

  const receipt = await lifecycle.command(ref('req-1'), 'submit');
  assert.equal(receipt.status, 'rejected');
  assert.equal(receipt.code, ERROR.ENVIRONMENT_UNSUPPORTED);
  assert.equal(emitted.length, 1);
  assert.equal(lifecycle.terminalRecords.length, 1);
  assert.equal(lifecycle.terminalRecords[0]?.terminal, 'failed');
  assert.equal(lifecycle.state.phase, 'idle');
});

test('pause/resume/interrupt/stop：控制转发、取消终态唯一、重复 stop 幂等', async () => {
  const done = deferred<unknown>();
  const calls: string[] = [];
  const lifecycle = new RunLifecycle({
    start: async () => ({
      runId: 'run-1',
      done: done.promise,
      pause: () => {
        calls.push('pause');
      },
      resume: () => {
        calls.push('resume');
      },
      interrupt: () => {
        calls.push('interrupt');
      },
      stop: () => {
        calls.push('stop');
      },
    }),
  });

  await lifecycle.command(ref('submit'), 'submit');
  assert.equal((await lifecycle.command(ref('pause'), 'pause')).status, 'accepted');
  assert.equal((await lifecycle.command(ref('resume'), 'resume')).status, 'accepted');
  assert.equal((await lifecycle.command(ref('interrupt'), 'interrupt')).status, 'accepted');
  const stopping = await lifecycle.command(ref('stop-1'), 'stop');
  assert.equal(stopping.status, 'accepted');
  assert.equal(lifecycle.state.phase, 'stopping');
  const again = await lifecycle.command(ref('stop-2'), 'stop');
  assert.equal(again.status, 'accepted');
  assert.deepEqual(calls, ['pause', 'resume', 'interrupt', 'stop']);

  done.resolve({ terminal: 'Aborted' });
  await flush();
  await flush();
  assert.equal(lifecycle.terminalRecords.length, 1);
  assert.equal(lifecycle.terminalRecords[0]?.terminal, 'cancelled');
  assert.equal(lifecycle.state.phase, 'idle');

  const after = await lifecycle.command(ref('stop-3'), 'stop');
  assert.equal(after.status, 'rejected');
  assert.equal(after.code, ERROR.RUN_TRANSITION_INVALID);
});

test('mutate: 同键串行、失败不毒化尾链、调用方收到自身异常、异键并行', async () => {
  const gate = deferred<void>();
  const events: string[] = [];
  const lifecycle = new RunLifecycle();
  const first = lifecycle.mutate('a', async () => {
    events.push('a1-start');
    await gate.promise;
    events.push('a1-fail');
    throw new Error('first failed');
  });
  const second = lifecycle.mutate('a', async () => {
    events.push('a2');
    return 'ok';
  });
  const other = lifecycle.mutate('b', async () => {
    events.push('b');
    return 'b-ok';
  });
  assert.equal(await other, 'b-ok');
  assert.deepEqual(events, ['a1-start', 'b']);
  gate.resolve();
  await assert.rejects(first, /first failed/);
  assert.equal(await second, 'ok');
  assert.deepEqual(events, ['a1-start', 'b', 'a1-fail', 'a2']);

  let shared = 0;
  const order: number[] = [];
  await Promise.all([
    mutate('standalone', async () => {
      shared += 1;
      order.push(shared);
    }),
    mutate('standalone', async () => {
      shared += 1;
      order.push(shared);
    }),
  ]);
  assert.deepEqual(order, [1, 2]);
});

test('dispose: 停接单、按序取消子树/钩子/释放输入、flush 队列、幂等', async () => {
  const events: string[] = [];
  const done = deferred<unknown>();
  const lifecycle = new RunLifecycle({
    shutdownHooks: {
      cancelSubtrees: () => {
        events.push('cancelSubtrees');
      },
      cancelHooks: () => {
        events.push('cancelHooks');
      },
      releaseInput: () => {
        events.push('releaseInput');
      },
      flush: async () => {
        events.push('flush');
      },
    },
    start: async () => ({
      runId: 'run-1',
      done: done.promise,
      stop: async () => {
        events.push('stop');
        done.resolve({ terminal: 'Aborted' });
      },
    }),
  });

  await lifecycle.command(ref('submit'), 'submit');
  const queued = lifecycle.mutate('queue', async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    events.push('queue');
  });

  const firstDispose = lifecycle.dispose();
  const secondDispose = lifecycle.dispose();
  assert.equal(firstDispose, secondDispose, 'dispose is idempotent');
  const rejected = await lifecycle.command(ref('after-quit'), 'submit');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.code, ERROR.RUN_TRANSITION_INVALID);

  await firstDispose;
  await queued;
  assert.equal(lifecycle.disposed, true);
  assert.equal(lifecycle.terminalRecords.length, 1);
  assert.equal(lifecycle.terminalRecords[0]?.terminal, 'cancelled');
  const order = events.filter((name) => name !== 'queue');
  assert.deepEqual(order, ['cancelSubtrees', 'cancelHooks', 'stop', 'releaseInput', 'flush']);
  assert.equal(events.includes('queue'), true);
  assert.equal(events.indexOf('queue') < events.indexOf('flush'), true);
});

test('dispose: 10s 上限可配置，超时持久不确定标记并停止阻塞', async () => {
  const recoveries: RecoveryMarker[] = [];
  let persisted = false;
  const lifecycle = new RunLifecycle({
    shutdownTimeoutMs: 25,
    start: async () => ({
      runId: 'run-stuck',
      done: new Promise(() => undefined),
      stop: async () => undefined,
    }),
    persistRecovery: async (marker) => {
      recoveries.push(marker);
      persisted = true;
    },
  });
  await lifecycle.command(ref('submit'), 'submit');
  const started = Date.now();
  await lifecycle.dispose();
  assert.equal(Date.now() - started < 1000, true);
  assert.equal(persisted, true);
  assert.equal(lifecycle.shutdownIncomplete, true);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.kind, 'shutdown_timeout');
  assert.equal(recoveries[0]?.uncertain, true);
  assert.equal(recoveries[0]?.runId, 'run-stuck');
  assert.equal(lifecycle.disposed, true);
});

test('dataRoot 默认持久化终端记录与恢复标志且可重读', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-lifecycle-'));
  try {
    const done = deferred<unknown>();
    const second = new RunLifecycle({
      dataRoot: root,
      start: async () => ({ runId: 'run-disk-2', done: done.promise }),
    });
    await second.command(ref('r1'), 'submit');
    done.resolve({ terminal: 'Done' });
    await second.waitForRelease();
    const record = JSON.parse(
      await readFile(path.join(root, 'runs', 'run-disk-2', 'terminal.json'), 'utf8'),
    ) as TerminalRecord;
    assert.equal(record.runId, 'run-disk-2');
    assert.equal(record.terminal, 'succeeded');
    assert.deepEqual(await second.loadRecoveryMarkers(), []);
    await second.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
